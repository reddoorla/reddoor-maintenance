import { beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../../src/db/client.js";
import {
  ackNotifyBounce,
  countNotifyBouncedBySite,
  countNotifyBouncedForSite,
  createSubmission,
  getSubmissionById,
  stampNotified,
} from "../../src/db/submissions.js";
import { readCockpitRollup, writeCockpitRollup } from "../../src/db/digest-state.js";
import { collectNotifyBounceAlerts } from "../../src/alerts/digest-collectors.js";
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
      key: "notify-failed:recRed",
      siteName: "Reddoor",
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
      failed: 1,
    });
    expect((await alerts()).map((i) => [i.key, i.metric])).toEqual([
      ["notify-failed:recRed", 1],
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

  it("does not let a healthy row be acknowledged", async () => {
    const id = await lead("sent");
    expect(await ackNotifyBounce(db, id, NOW)).toBe(false);
  });

  it("reaches the site page: the per-site read agrees with the fleet's", async () => {
    await lead("failed");
    await lead("failed", { siteId: "recOther" });
    const one = await countNotifyBouncedForSite(db, SITE.id, SINCE);
    expect(one).toEqual((await countNotifyBouncedBySite(db, SINCE)).get(SITE.id));
    const inputs = await readSiteAlarmInputs(db, SITE, "reddoor", NOW);
    expect(collectNotifyBounceAlerts([SITE], inputs.notifyBounces, BASE)[0]!.key).toBe(
      "notify-failed:recRed",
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
