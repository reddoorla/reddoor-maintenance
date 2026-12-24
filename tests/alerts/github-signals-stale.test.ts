/**
 * R5 (O02-11). Three days after the GitHub sweep stops, "Renovate PRs failing CI" and
 * "Default-branch CI failing" leave the digest and the cockpit. One fleet item must say
 * so: the pattern `url-probe-stale` set for the roster url probe.
 */
import { describe, it, expect } from "vitest";
import {
  collectCiAlerts,
  collectGitHubSignalsStale,
  collectRenovateAlerts,
} from "../../src/alerts/digest-collectors.js";
import { collectAttention } from "../../src/reports/digest.js";
import { buildCockpitModel, buildSiteAlarmContext } from "../../src/dashboard/fleet-cockpit.js";
import { levelOf } from "../../src/alerts/ladder.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";
import type { WebsiteRow } from "../../src/fleet/site-row.js";

const NOW = new Date("2026-12-24T12:00:00Z");
const BASE = "https://dash.example.com";
const at = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const row = (over: Partial<WebsiteRow>) =>
  makeWebsiteRow({
    id: "a",
    name: "Acme",
    gitRepo: "reddoorla/acme",
    renovateFailingCis: 2,
    defaultBranchCi: "failing",
    githubSignalsAt: at(1),
    ...over,
  });
const keys = (sites: WebsiteRow[]) =>
  [
    ...collectRenovateAlerts(sites, BASE, NOW),
    ...collectCiAlerts(sites, BASE, NOW),
    ...collectGitHubSignalsStale(sites, BASE, NOW),
  ].map((i) => i.key);

describe("collectGitHubSignalsStale", () => {
  it("is silent on a fresh sweep, and speaks the moment the two lines drop", () => {
    expect(keys([row({ githubSignalsAt: at(71) })])).toEqual(["renovate:a", "ci:a"]);
    expect(keys([row({ githubSignalsAt: at(73) })])).toEqual(["github-signals-stale"]);
  });

  it("is one fleet item that counts the stale rows and names the step", () => {
    const [it0, ...rest] = collectGitHubSignalsStale(
      [
        row({ id: "a", githubSignalsAt: at(100) }),
        row({ id: "b", githubSignalsAt: "not a date" }),
        row({ id: "c", githubSignalsAt: null }),
        row({ id: "d", status: "archived", githubSignalsAt: null }),
        row({ id: "e", gitRepo: null, githubSignalsAt: null }),
      ],
      BASE,
      NOW,
    );
    expect(rest).toEqual([]);
    expect(it0).toMatchObject({ siteName: "(fleet)", metric: 3, url: `${BASE}/triage` });
    expect(it0!.title).toContain("3 of 3");
    expect(it0!.title).toContain("Sweep GitHub signals to Turso");
    expect(levelOf(it0!, undefined, NOW)).toBe("attention");
  });

  it("ignores a row added since the last sweep while the rest of the fleet is fresh", () => {
    expect(
      collectGitHubSignalsStale([row({}), row({ id: "n", githubSignalsAt: null })], BASE, NOW),
    ).toEqual([]);
  });
});

describe("where it is read", () => {
  const stale = row({ githubSignalsAt: at(100) });

  it("reaches the digest", async () => {
    const items = await collectAttention({
      reports: [],
      websites: [stale],
      baseUrl: BASE,
      now: NOW,
      notifyBounces: new Map(),
      deadLetters: new Map(),
    });
    expect(items.map((i) => i.key)).toContain("github-signals-stale");
  });

  it("reaches the cockpit as a cardless item, and no site's own page", () => {
    const model = buildCockpitModel([stale], [], {}, BASE, NOW);
    expect((model.cardless ?? []).map((i) => i.key)).toEqual(["github-signals-stale"]);
    // Off the card list (still in build), yet counted, as the digest counts it.
    const building = row({ id: "b", name: "Built", status: "building", githubSignalsAt: at(100) });
    const both = buildCockpitModel([stale, building], [], {}, BASE, NOW);
    expect(both.cardless?.[0]?.metric).toBe(2);
    const page = buildSiteAlarmContext(stale, [], BASE, NOW);
    expect(page.items.map((i) => i.key)).not.toContain("github-signals-stale");
  });
});
