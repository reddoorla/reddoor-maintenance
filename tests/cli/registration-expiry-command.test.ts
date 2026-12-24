import { describe, it, expect, vi, afterEach } from "vitest";
import {
  REGISTRATION_CONTROL_DOMAIN,
  runRegistrationExpiryCommand,
} from "../../src/cli/commands/registration-expiry.js";
import type { WebsiteRow } from "../../src/fleet/site-row.js";
import { openDb } from "../../src/db/client.js";
import { listSites, mirrorSiteInsert } from "../../src/db/fleet-state.js";
import { makeHealthMirror } from "../../src/audits/health-mirror.js";
import { collectRegistrationAlerts } from "../../src/alerts/production-signals.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";

const NOW = new Date("2026-12-24T12:00:00.000Z");
const inDays = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();
/** RDAP's shape, as Verisign answers it. */
const record = (days: number) => ({
  events: [
    { eventAction: "registration", eventDate: "2010-01-01T00:00:00Z" },
    { eventAction: "expiration", eventDate: inDays(days) },
  ],
});

const row = (id: string, over: Partial<WebsiteRow> = {}): WebsiteRow =>
  makeWebsiteRow({ id, name: id, url: `https://www.${id}.com/`, status: "maintained", ...over });

type Answer = unknown | Error;

function world(rows: WebsiteRow[], answers: Record<string, Answer>) {
  const asked: string[] = [];
  const writes: { siteId: string; fields: Record<string, unknown> }[] = [];
  return {
    asked,
    writes,
    deps: {
      roster: async () => rows,
      now: () => NOW,
      rdap: async (domain: string) => {
        asked.push(domain);
        const a = { [REGISTRATION_CONTROL_DOMAIN]: record(255), ...answers }[domain] ?? null;
        if (a instanceof Error) throw a;
        return a;
      },
      makeMirror: async () => async (siteId: string, fields: Record<string, unknown>) => {
        writes.push({ siteId, fields });
        return true;
      },
    },
  };
}

const run = (w: ReturnType<typeof world>, writeBack = true) =>
  runRegistrationExpiryCommand({ fleet: true, writeBack }, w.deps);

afterEach(() => vi.restoreAllMocks());

describe("registration-expiry", () => {
  it("refuses anything but --fleet with exit 2", async () => {
    expect((await runRegistrationExpiryCommand({ writeBack: true })).code).toBe(2);
  });

  it("prints days per domain, soonest first, and warns only inside 60 days", async () => {
    const w = world(
      ["d61", "d60", "d30", "d29"].map((id) => row(id)),
      {
        "d61.com": record(61),
        "d60.com": record(60),
        "d30.com": record(30),
        "d29.com": record(29),
      },
    );
    const { output, code } = await run(w);
    expect(code).toBe(0);
    expect(output.split("\n")).toEqual([
      "::warning::registration-expiry: d29.com (d29) 29 days, expires 2027-01-22",
      "::warning::registration-expiry: d30.com (d30) 30 days, expires 2027-01-23",
      "::warning::registration-expiry: d60.com (d60) 60 days, expires 2027-02-22",
      "d61.com (d61) 61 days, expires 2027-02-23",
      "REGISTRATION_EXPIRY_SUMMARY domains=4 known=4 unknown=0 within_60=3 within_30=2 mirrored=4 mirror_failed=0",
    ]);
  });

  it.each<[string, Answer]>([
    ["did not answer", null],
    ["threw", new Error("ETIMEDOUT")],
    ["published no expiry", { events: [{ eventAction: "registration", eventDate: inDays(1) }] }],
    [
      "published an unreadable date",
      { events: [{ eventAction: "expiration", eventDate: "soon" }] },
    ],
  ])("reads a registry that %s as unknown, and writes nothing", async (_name, answer) => {
    const w = world([row("acme")], { "acme.com": answer });
    const { output } = await run(w);
    expect(output).toContain("::warning::registration-expiry: acme.com (acme) unknown");
    expect(output).toContain("known=0 unknown=1");
    expect(w.writes).toEqual([]);
  });

  it("retries a dropped request once before calling it unknown", async () => {
    const w = world([row("acme")], {});
    let first = true;
    const rdap = async (domain: string) => {
      if (domain !== "acme.com") return record(255);
      if (!first) return record(90);
      first = false;
      return null;
    };
    const { output } = await runRegistrationExpiryCommand({ fleet: true }, { ...w.deps, rdap });
    expect(output).toContain("acme.com (acme) 90 days");
  });

  it("writes nothing and exits 1 when the control domain reads unknown", async () => {
    const w = world([row("acme")], { [REGISTRATION_CONTROL_DOMAIN]: null, "acme.com": record(9) });
    const { output, code } = await run(w);
    expect(code).toBe(1);
    expect(output).toContain("nothing written");
    expect(w.writes).toEqual([]);
  });

  it("only prints without --write-back", async () => {
    const w = world([row("acme")], { "acme.com": record(9) });
    expect((await run(w, false)).output).toContain("mirrored=0");
    expect(w.writes).toEqual([]);
  });

  it("asks once per registered domain, and writes every site on it", async () => {
    const w = world(
      [row("acme"), row("shop", { url: "https://shop.acme.com/", status: "launching" })],
      { "acme.com": record(90) },
    );
    await run(w);
    expect(w.asked).toEqual([REGISTRATION_CONTROL_DOMAIN, "acme.com"]);
    expect(w.writes.map((x) => x.siteId)).toEqual(["acme", "shop"]);
  });

  it("covers hosted-only sites, and skips archived, external and netlify.app rows", async () => {
    const w = world(
      [
        row("hosted", { status: "hosted-only" }),
        row("old", { status: "archived" }),
        row("theirs", { status: "external" }),
        row("mirror", { url: "https://acme.netlify.app/" }),
        row("blank", { url: "" }),
      ],
      { "hosted.com": record(90) },
    );
    await run(w);
    expect(w.asked).toEqual([REGISTRATION_CONTROL_DOMAIN, "hosted.com"]);
  });

  it("round-trips through site_health into the alert the operator reads", async () => {
    const db = await openDb({ url: ":memory:" });
    await mirrorSiteInsert(
      db,
      {
        id: "rec1",
        fields: { Name: "1836dig", url: "https://1836dig.com/", Status: "maintained" },
      },
      NOW.toISOString(),
    );
    const w = world(await listSites(db), { "1836dig.com": record(56) });
    await runRegistrationExpiryCommand(
      { fleet: true, writeBack: true },
      { ...w.deps, makeMirror: () => makeHealthMirror(async () => db) },
    );
    const [it_] = collectRegistrationAlerts(await listSites(db), "https://c.test", NOW);
    expect(it_!.title).toBe("the registration of 1836dig.com expires in 56 days (2027-02-18)");
    await db.destroy();
  });
});
