/**
 * #1339. The nightly Search Console re-check writes nothing when its control misreads, and
 * its step is continue-on-error, so only the ageing stamp shows that it stopped.
 */
import { describe, it, expect } from "vitest";
import { collectSearchConsoleStale } from "../../src/alerts/digest-collectors.js";
import { levelOf } from "../../src/alerts/ladder.js";
import { collectAttention } from "../../src/reports/digest.js";
import { buildCockpitModel, buildSiteAlarmContext } from "../../src/dashboard/fleet-cockpit.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";
import type { WebsiteRow } from "../../src/fleet/site-row.js";

const NOW = new Date("2026-12-26T12:00:00Z");
const BASE = "https://dash.example.com";
const at = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const row = (over: Partial<WebsiteRow>) =>
  makeWebsiteRow({
    id: "a",
    name: "Acme",
    status: "maintained",
    ga4PropertyId: "123",
    searchConsoleOutcome: "no-property",
    searchConsoleCheckedAt: at(100),
    ...over,
  });
const collect = (...sites: WebsiteRow[]) => collectSearchConsoleStale(sites, BASE, NOW);

describe("collectSearchConsoleStale (#1339)", () => {
  it("is silent for 3 days after the last write, then speaks", () => {
    expect(collect(row({ searchConsoleCheckedAt: at(71) }))).toEqual([]);
    expect(collect(row({ searchConsoleCheckedAt: at(73) })).map((i) => i.key)).toEqual([
      "search-console-stale",
    ]);
  });

  it("counts only the rows the re-check reads, and names its step", () => {
    const [item, ...rest] = collect(
      row({ id: "a" }),
      row({ id: "b" }),
      row({ id: "fresh", searchConsoleCheckedAt: at(5) }),
      row({ id: "resolved", searchConsoleOutcome: "resolved" }),
      row({ id: "building", status: "building" }),
      row({ id: "opted-out", acceptedWatchConditions: ["no search console"] }),
      row({ id: "nothing-to-look-up", ga4PropertyId: null }),
      row({ id: "unstamped", searchConsoleCheckedAt: null }),
      row({ id: "unreadable", searchConsoleCheckedAt: "not a date" }),
    );
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ siteName: "(fleet)", metric: 2, url: `${BASE}/triage` });
    expect(item!.title).toContain("2 of 3 sites");
    expect(item!.title).toContain('"Re-check Search Console no-property sites to Turso"');
    expect(levelOf(item!, undefined, NOW)).toBe("attention");
  });

  it("reaches the digest, and the cockpit as a cardless item, but no site's own page", async () => {
    const digest = await collectAttention({
      reports: [],
      websites: [row({})],
      baseUrl: BASE,
      now: NOW,
      notifyBounces: new Map(),
      deadLetters: new Map(),
    });
    expect(digest.map((i) => i.key)).toContain("search-console-stale");
    const model = buildCockpitModel([row({})], [], {}, BASE, NOW);
    expect((model.cardless ?? []).map((i) => i.key)).toContain("search-console-stale");
    const page = buildSiteAlarmContext(row({}), [], BASE, NOW);
    expect(page.items.map((i) => i.key)).not.toContain("search-console-stale");
  });
});
