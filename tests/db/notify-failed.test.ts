import { beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../../src/db/client.js";
import {
  ackNotifyBounce,
  countNotifyBouncedBySite,
  countNotifyBouncedForSite,
  createSubmission,
  getSubmissionById,
  listSubmissionsForSite,
  stampNotified,
} from "../../src/db/submissions.js";
import { readCockpitRollup, writeCockpitRollup } from "../../src/db/digest-state.js";
import { collectNotifyBounceAlerts } from "../../src/alerts/digest-collectors.js";
import { diffAttention } from "../../src/alerts/digest-state.js";
import { levelOf } from "../../src/alerts/ladder.js";
import { acknowledgeNotifyBounce } from "../../src/dashboard/submission-status.js";
import { readSiteAlarmInputs } from "../../src/dashboard/site-alarm.js";
import type { NotifyStatus, SubmissionStatus } from "../../src/reports/submission-row.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";

// Two inquiries of 2026-11-10 were stored, the email about each failed to send,
// and nobody saw them for six weeks: only `bounced` was ever counted.

const NOW = new Date("2026-12-24T13:00:00.000Z");
/** The bounce window's start on NOW, a month after the two leads came in. */
const SINCE = "2026-12-10";
const NOV_10 = "2026-11-10T21:47:05.419Z";
const SITE = makeWebsiteRow({ id: "recRed", name: "Reddoor", status: "maintained" });
const BASE = "https://cockpit.test";

let db: Db;
beforeEach(async () => {
  db = await openDb({ url: ":memory:" });
});

async function lead(
  notify: NotifyStatus,
  over: { siteId?: string; at?: string; status?: SubmissionStatus } = {},
): Promise<string> {
  const row = await createSubmission(db, {
    siteId: over.siteId ?? SITE.id,
    formType: "inquiry",
    name: "Lead",
    email: "lead@x.com",
    status: over.status ?? "new",
    submittedAt: new Date(over.at ?? NOV_10),
  });
  await stampNotified(db, row.id, notify, notify === "failed" ? null : `msg_${row.id}`);
  return row.id;
}

const alerts = async () =>
  collectNotifyBounceAlerts([SITE], await countNotifyBouncedBySite(db, SINCE), BASE);

describe("a lead whose notification failed to send", () => {
  it("raises an alarm however old it is, on both 11-10 leads", async () => {
    await lead("failed");
    await lead("failed", { at: "2026-11-10T21:47:38.358Z" });
    const [item, ...rest] = await alerts();
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      key: "notify-failed:recRed:2026-11-10T21:47:38.358Z",
      siteName: "Reddoor",
      url: "https://cockpit.test/s/reddoor",
      severity: "critical",
      metric: 2,
    });
    expect(item!.title).toMatch(/^2 leads came in/);
    expect(item!.title).not.toMatch(/bounce|address/);
    expect(levelOf(item!, undefined, NOW)).toBe("broken");
  });

  it("alarms at one: a failed send reached nobody, so there is no blip to wait out", async () => {
    await lead("failed");
    expect((await alerts())[0]!.title).toMatch(/^1 lead came in/);
  });

  it("says so when the cause is a site with nobody to email (#1626)", async () => {
    await lead("failed");
    const counts = await countNotifyBouncedBySite(db, SINCE);
    const title = (pointOfContact: string | null) =>
      collectNotifyBounceAlerts([{ ...SITE, pointOfContact }], counts, BASE)[0]!.title;
    expect(title(null)).toMatch(/no Point of Contact/);
    expect(title("owner@acme.com")).not.toMatch(/Point of Contact/);
    // One route resolves, so the site has an audience, and a lead on any other topic has none.
    const routed = (extra: object) =>
      collectNotifyBounceAlerts(
        [
          {
            ...SITE,
            pointOfContact: null,
            notifyRouting: { field: "topic", routes: { Sales: "s@acme.com" }, ...extra },
          },
        ],
        counts,
        BASE,
      )[0]!.title;
    expect(routed({})).toMatch(/no Point of Contact/);
    expect(routed({ default: "d@acme.com" })).not.toMatch(/Point of Contact/);
  });

  it.each(["sent", "skipped"] as const)("says nothing for one that was %s", async (s) => {
    await lead(s);
    expect((await countNotifyBouncedBySite(db, SINCE)).size).toBe(0);
  });

  it.each(["spam", "spam_auto"] as const)("says nothing for a %s row", async (status) => {
    await lead("failed", { status });
    expect(await alerts()).toEqual([]);
  });

  it("still alarms once the row is only marked read, as a bulk triage would", async () => {
    await lead("failed", { status: "read" });
    expect(await alerts()).toHaveLength(1);
  });

  it("is its own item beside bounces, and leaves the bounce count and window alone", async () => {
    await lead("failed");
    await lead("bounced");
    await lead("bounced", { at: "2026-12-20T00:00:00.000Z" });
    await lead("bounced", { at: "2026-12-21T00:00:00.000Z" });
    expect((await countNotifyBouncedBySite(db, SINCE)).get(SITE.id)).toEqual({
      total: 2,
      permanent: 0,
      failed: { n: 1, latest: NOV_10 },
    });
    expect((await alerts()).map((i) => [i.key, i.metric])).toEqual([
      [`notify-failed:recRed:${NOV_10}`, 1],
      ["notify-bounce:recRed", 2],
    ]);
  });

  it("clears when acknowledged, and keeps the record", async () => {
    const id = await lead("failed");
    const deps = {
      getSubmissionById: (sid: string) => getSubmissionById(db, sid),
      setSubmissionStatusRow: async () => {},
      ackNotifyBounce: (sid: string) => ackNotifyBounce(db, sid, NOW),
    };
    expect((await acknowledgeNotifyBounce(deps, id)).status).toBe("acked");
    expect(await alerts()).toEqual([]);
    const row = await getSubmissionById(db, id);
    expect(row).toMatchObject({ notifyStatus: "failed", bounceAckAt: NOW.toISOString() });
    expect((await acknowledgeNotifyBounce(deps, id)).status).toBe("noop");
  });

  it("is news again when the next one fails, though the count is the same", async () => {
    const first = await lead("failed");
    const { next } = diffAttention(await alerts(), {}, "2026-12-23");
    await ackNotifyBounce(db, first, NOW);
    await lead("failed", { at: "2026-12-23T18:00:00.000Z" });
    const later = diffAttention(await alerts(), next, "2026-12-24");
    expect(later.tagged).toMatchObject([{ metric: 1, status: "new" }]);
    expect(Object.values(later.next)).toMatchObject([{ firstFlaggedAt: "2026-12-24" }]);
  });

  it("stays on the site's list past its cap until acknowledged", async () => {
    const old = await lead("failed");
    const oldSpam = await lead("failed", { status: "spam" });
    await lead("failed", { siteId: "recOther" });
    await lead("sent", { at: "2026-12-20T00:00:00.000Z" });
    const newFailed = await lead("failed", { at: "2026-12-21T00:00:00.000Z" });
    const ids = async () => (await listSubmissionsForSite(db, SITE, 2)).map((r) => r.id);
    expect(await ids()).toEqual([newFailed, expect.any(String), old]);
    expect(await ids()).not.toContain(oldSpam);
    await ackNotifyBounce(db, old, NOW);
    expect(await ids()).toHaveLength(2);
  });

  it("does not let a healthy row be acknowledged", async () => {
    for (const s of ["sent", "skipped"] as const) {
      expect(await ackNotifyBounce(db, await lead(s), NOW)).toBe(false);
    }
  });

  it("reaches the site page: the per-site read agrees with the fleet's", async () => {
    await lead("failed");
    await lead("failed", { siteId: "recOther" });
    const one = await countNotifyBouncedForSite(db, SITE.id, SINCE);
    expect(one).toEqual((await countNotifyBouncedBySite(db, SINCE)).get(SITE.id));
    const inputs = await readSiteAlarmInputs(db, SITE, "reddoor", NOW);
    expect(collectNotifyBounceAlerts([SITE], inputs.notifyBounces, BASE)[0]!.key).toBe(
      `notify-failed:recRed:${NOV_10}`,
    );
  });

  it("reaches the cockpit: the count survives the nightly roll-up", async () => {
    await lead("failed");
    await writeCockpitRollup(db, {
      spamTotals: { honeypot: 0, tooFast: 0, markedSpam: 0 },
      notifyBounces: Object.fromEntries(await countNotifyBouncedBySite(db, SINCE)),
      windowDays: { screenOuts: 30, bounces: 14 },
      computedAt: NOW.toISOString(),
    });
    const rollup = await readCockpitRollup(db);
    const counts = new Map(Object.entries(rollup!.notifyBounces));
    expect(collectNotifyBounceAlerts([SITE], counts, BASE)).toHaveLength(1);
  });
});
