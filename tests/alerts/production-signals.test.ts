/**
 * P1-78c: the production signals the alarms never read (workspace
 * briefs/2026-10-26-p1-78c-production-signals.md). Each collector reads a stored
 * verdict only beside a fresh stamp, lands on the ladder where the plan's table puts
 * it, and is registered on the surfaces its level needs.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  collectA11yAlerts,
  collectA11yCoverageAlerts,
  collectDepsAlerts,
  collectDomainAlerts,
  collectFormTestAlerts,
  collectFunctionHealthAlerts,
  collectLinkAlerts,
  collectRegistrationAlerts,
  collectRenderAlerts,
  collectSearchConsoleAlerts,
  collectSmokeAlerts,
  collectTitleMetaAlerts,
  collectUptimeAlerts,
  type LatestDeps,
} from "../../src/alerts/production-signals.js";
import { levelOf } from "../../src/alerts/ladder.js";
import type { AttentionItem } from "../../src/alerts/attention.js";
import {
  buildCockpitModel,
  buildNeedsYouFeed,
  buildSiteAlarmContext,
} from "../../src/dashboard/fleet-cockpit.js";
import { collectAttention } from "../../src/reports/digest.js";
import { summarizeBrowser } from "../../src/audits/browser.js";
import { browserFieldsFromAudit } from "../../src/audits/browser-fields.js";
import { auditFields } from "../../src/fleet/site-fields.js";
import { auditNeedsCheckout } from "../../src/cli/commands/audit.js";
import { buildPmCockpit, formatPmCockpit } from "../../scripts/pm-cockpit.mjs";
import { NO_SEARCH_CONSOLE } from "../../src/fleet/opt-outs.js";
import type { AuditName } from "../../src/types.js";
import type { WebsiteRow } from "../../src/fleet/site-row.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";

const BASE = "https://cockpit.test";
const NOW = new Date("2026-10-26T12:00:00.000Z");
const FRESH = "2026-10-26T06:30:00.000Z";
/** Just past the 3-day window. */
const STALE = "2026-10-23T11:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

const site = (over: Partial<WebsiteRow> = {}): WebsiteRow =>
  makeWebsiteRow({ id: "recS", name: "Sonder", status: "maintained", ...over });

const keys = (items: AttentionItem[]) => items.map((i) => i.key);
const level = (it: AttentionItem) => levelOf(it, undefined, NOW);

describe("site down (uptime, Broken)", () => {
  it("a fresh uptime fail is Broken", () => {
    const [it] = collectUptimeAlerts(
      [site({ reachableOk: "fail", browserCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(it!.key).toBe("uptime:recS");
    expect(level(it!)).toBe("broken");
  });

  // Round 6: one dead sitemap page fails uptime while the homepage answers, so the title
  // says what was seen and never claims the site is down.
  it("titles what it observed, a sampled page, not 'site down'", () => {
    const [it] = collectUptimeAlerts(
      [site({ reachableOk: "fail", browserCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(it!.title).toBe("a sampled page did not answer 2xx or 3xx");
  });

  it("names the pages the run stored, and stays Broken (#1816)", () => {
    const [it] = collectUptimeAlerts(
      [
        site({
          reachableOk: "fail",
          unreachablePages: "https://acme.example/blog/old → 404",
          browserCheckedAt: FRESH,
        }),
      ],
      BASE,
      NOW,
    );
    expect(it!.title).toBe(
      "a sampled page did not answer 2xx or 3xx: https://acme.example/blog/old → 404",
    );
    expect(it!.key).toBe("uptime:recS");
    expect(level(it!)).toBe("broken");
  });

  it("names the first of several pages, so the title stays short enough for a subject line", () => {
    const title = (unreachablePages: string) =>
      collectUptimeAlerts(
        [site({ reachableOk: "fail", unreachablePages, browserCheckedAt: FRESH })],
        BASE,
        NOW,
      )[0]!.title;
    const first = "a sampled page did not answer 2xx or 3xx: https://acme.example/a → 404";
    expect(title("https://acme.example/a → 404; https://acme.example/b → 500")).toBe(
      `${first}, and others`,
    );
  });

  it("an unreachable route never reads healthy: the cockpit card is Broken", () => {
    const m = buildCockpitModel(
      [site({ reachableOk: "fail", browserCheckedAt: FRESH })],
      [],
      {},
      BASE,
      NOW,
    );
    expect(m.cards[0]!.tier).toBe("broken");
  });

  it("a null stamp reads nothing, never a pass and never down", () => {
    expect(
      collectUptimeAlerts([site({ reachableOk: "fail", browserCheckedAt: null })], BASE, NOW),
    ).toEqual([]);
  });

  it("a stale fail reads nothing", () => {
    expect(
      collectUptimeAlerts([site({ reachableOk: "fail", browserCheckedAt: STALE })], BASE, NOW),
    ).toEqual([]);
  });

  it("a launching site's audits are not alarms", () => {
    expect(
      collectUptimeAlerts(
        [site({ status: "launching", reachableOk: "fail", browserCheckedAt: FRESH })],
        BASE,
        NOW,
      ),
    ).toEqual([]);
  });
});

describe("the writer stores null when nothing was sampled", () => {
  it("an audit that sampled no route stores no uptime verdict, so it never reads site down", () => {
    const summary = summarizeBrowser([], [], {});
    const fields = browserFieldsFromAudit({
      audit: "browser",
      site: "sonder",
      status: "warn",
      summary: "",
      details: { ...summary, checkedAt: FRESH },
    });
    expect(fields.reachableOk).toBeNull();
    expect(fields.linksOk).toBeNull();
    expect(fields.titleMetaOk).toBeNull();
    const cells = auditFields({ browser: fields });
    expect(cells["Uptime Reachable"]).toBeNull();
    expect(cells["Titles & Meta OK"]).toBeNull();
    expect(cells["Links OK"]).toBeNull();
    // #1815: nor any render verdict, so it never reads "pages fail to render".
    expect(cells["Crossbrowser OK"]).toBeNull();
    expect(cells["Mobile OK"]).toBeNull();
  });

  it("a stored false is still a fail", () => {
    const fields = browserFieldsFromAudit({
      audit: "browser",
      site: "sonder",
      status: "warn",
      summary: "",
      details: {
        desktopOk: false,
        mobileOk: false,
        reachableOk: false,
        linksOk: false,
        titleMetaOk: false,
        checkedAt: FRESH,
      },
    });
    const cells = auditFields({ browser: fields });
    expect(cells["Crossbrowser OK"]).toBe(false);
    expect(cells["Mobile OK"]).toBe(false);
    expect(cells["Uptime Reachable"]).toBe("fail");
    expect(cells["Links OK"]).toBe(false);
  });

  // Round 6: only an explicit null means "not measured"; a details object missing the key
  // is a fail, as it was before P1-78c.
  it("a missing verdict key is still a fail, not 'not measured'", () => {
    const fields = browserFieldsFromAudit({
      audit: "browser",
      site: "sonder",
      status: "warn",
      summary: "",
      details: { checkedAt: FRESH },
    });
    const cells = auditFields({ browser: fields });
    expect(cells["Uptime Reachable"]).toBe("fail");
    expect(cells["Links OK"]).toBe(false);
  });
});

describe("domain and certificate", () => {
  // Netlify renews at about 30 days left (2026-11-03: Data Dynamiq and MSOT read 30 and
  // renewed that day), so 21 to 30 is renewal's usual lag: no alarm ("just wait").
  it("a certificate at 7 days is Broken, at 8 Attention, at 20 Attention, at 21 and 30 nothing", () => {
    const at = (days: number) =>
      collectDomainAlerts([site({ certDaysRemaining: days, domainCheckedAt: FRESH })], BASE, NOW);
    expect(at(7).map(level)).toEqual(["broken"]);
    expect(keys(at(7))).toEqual(["cert-expiring:recS"]);
    expect(at(8).map(level)).toEqual(["attention"]);
    expect(keys(at(8))).toEqual(["cert:recS"]);
    expect(at(20).map(level)).toEqual(["attention"]);
    expect(keys(at(20))).toEqual(["cert:recS"]);
    expect(at(21)).toEqual([]);
    expect(at(30)).toEqual([]);
  });

  it("an expired certificate is Broken and says so", () => {
    const [it] = collectDomainAlerts(
      [site({ certDaysRemaining: -2, domainCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(level(it!)).toBe("broken");
    expect(it!.title).toContain("expired");
  });

  // Round 6: the boundary. A certificate one day past expiry is expired, never "-1 days".
  it("a certificate one day past expiry says expired", () => {
    const [it] = collectDomainAlerts(
      [site({ certDaysRemaining: -1, domainCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(it!.title).toBe("TLS certificate expired");
  });

  // Round 6: the site alarm sorts by severity, so a Broken item that is not critical ranks
  // under a broken link (review round 5 pinned uptime's; these are the other three).
  it("a dead domain, an expiring certificate and an unreachable CMS are critical", () => {
    const dead = collectDomainAlerts(
      [site({ certDaysRemaining: null, domainCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(keys(dead)).toEqual(["domain:recS"]);
    expect(dead[0]!.severity).toBe("critical");
    const expiring = collectDomainAlerts(
      [site({ certDaysRemaining: 3, domainCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(expiring[0]!.severity).toBe("critical");
    const cms = collectFunctionHealthAlerts(
      [site({ cmsReachable: "fail", functionHealthCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(keys(cms)).toEqual(["cms:recS"]);
    expect(cms[0]!.severity).toBe("critical");
  });

  // Round 6: a base URL configured with a trailing slash still links to /s/<slug>.
  it("links to the site page whether or not the base URL ends in a slash", () => {
    const at = (base: string) =>
      collectDomainAlerts([site({ certDaysRemaining: 3, domainCheckedAt: FRESH })], base, NOW)[0]!
        .url;
    expect(at("https://cockpit.test/")).toBe("https://cockpit.test/s/sonder");
    expect(at("https://cockpit.test")).toBe("https://cockpit.test/s/sonder");
  });

  it("a fresh run with no certificate days is a dead domain, Broken", () => {
    const [it] = collectDomainAlerts(
      [site({ certDaysRemaining: null, domainCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(it!.key).toBe("domain:recS");
    expect(level(it!)).toBe("broken");
  });

  it("no certificate days beside a stale stamp is not a dead domain: nothing ran", () => {
    expect(
      collectDomainAlerts([site({ certDaysRemaining: null, domainCheckedAt: STALE })], BASE, NOW),
    ).toEqual([]);
    expect(
      collectDomainAlerts([site({ certDaysRemaining: 3, domainCheckedAt: null })], BASE, NOW),
    ).toEqual([]);
  });
});

describe("server function and CMS (Broken)", () => {
  it("a fresh function-health fail and a fresh CMS fail are each Broken", () => {
    const fn = collectFunctionHealthAlerts(
      [site({ functionHealth: "fail", cmsReachable: "pass", functionHealthCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(keys(fn)).toEqual(["function-health:recS"]);
    const cms = collectFunctionHealthAlerts(
      [site({ functionHealth: "fail", cmsReachable: "fail", functionHealthCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(keys(cms)).toEqual(["cms:recS"]);
    expect([...fn, ...cms].map(level)).toEqual(["broken", "broken"]);
  });

  it("a stale stamp reads nothing", () => {
    expect(
      collectFunctionHealthAlerts(
        [site({ functionHealth: "fail", cmsReachable: "fail", functionHealthCheckedAt: STALE })],
        BASE,
        NOW,
      ),
    ).toEqual([]);
  });
});

describe("pages fail to render (Broken)", () => {
  it("a fresh desktop or mobile fail is Broken, naming where", () => {
    const [it] = collectRenderAlerts(
      [site({ crossbrowserOk: true, mobileOk: false, browserCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(level(it!)).toBe("broken");
    expect(it!.title).toContain("mobile");
    expect(
      collectRenderAlerts(
        [site({ crossbrowserOk: false, mobileOk: true, browserCheckedAt: STALE })],
        BASE,
        NOW,
      ),
    ).toEqual([]);
  });
});

describe("the live form test (Broken)", () => {
  it("a fresh fail is Broken", () => {
    const [it] = collectFormTestAlerts(
      [site({ formE2eOk: "fail", formE2eCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(level(it!)).toBe("broken");
  });

  it("a fail stamped 4 days ago reads nothing", () => {
    expect(
      collectFormTestAlerts([site({ formE2eOk: "fail", formE2eCheckedAt: ago(4) })], BASE, NOW),
    ).toEqual([]);
  });

  it("no form (null verdict, fresh stamp) is not an alarm", () => {
    expect(
      collectFormTestAlerts([site({ formE2eOk: null, formE2eCheckedAt: FRESH })], BASE, NOW),
    ).toEqual([]);
  });
});

describe("broken links (Attention)", () => {
  it("a fresh links fail with broken links named is Attention", () => {
    const [it] = collectLinkAlerts(
      [site({ linksOk: false, brokenLinks: 2, browserCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(level(it!)).toBe("attention");
    expect(it!.title).toBe("2 broken links");
  });

  it("one broken link is singular", () => {
    const [it] = collectLinkAlerts(
      [site({ linksOk: false, brokenLinks: 1, browserCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(it!.title).toBe("1 broken link");
  });

  it("a links fail that named no broken link (no link checked) is nothing", () => {
    expect(
      collectLinkAlerts(
        [site({ linksOk: false, brokenLinks: 0, browserCheckedAt: FRESH })],
        BASE,
        NOW,
      ),
    ).toEqual([]);
    expect(
      collectLinkAlerts(
        [site({ linksOk: null, brokenLinks: 0, browserCheckedAt: FRESH })],
        BASE,
        NOW,
      ),
    ).toEqual([]);
  });
});

describe("titles and meta (Attention)", () => {
  it("a fresh fail is Attention; a stale one nothing", () => {
    const [it] = collectTitleMetaAlerts(
      [site({ titleMetaOk: "fail", browserCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(level(it!)).toBe("attention");
    expect(
      collectTitleMetaAlerts([site({ titleMetaOk: "fail", browserCheckedAt: STALE })], BASE, NOW),
    ).toEqual([]);
  });
});

describe("accessibility (Attention, weekly)", () => {
  const complete = { a11yViolations: 3, a11yRoutesScanned: 8, a11yRoutesTotal: 8 };

  it("violations from a complete run stamped within 8 days are Attention", () => {
    const [it] = collectA11yAlerts([site({ ...complete, a11yCheckedAt: ago(5) })], BASE, NOW);
    expect(level(it!)).toBe("attention");
    expect(it!.title).toBe("3 accessibility findings");
    const [one] = collectA11yAlerts(
      [site({ ...complete, a11yViolations: 1, a11yCheckedAt: ago(5) })],
      BASE,
      NOW,
    );
    expect(one!.title).toBe("1 accessibility finding");
    expect(
      collectA11yAlerts([site({ ...complete, a11yCheckedAt: ago(7.9) })], BASE, NOW),
    ).toHaveLength(1);
  });

  it("a stale or missing stamp reads nothing", () => {
    expect(collectA11yAlerts([site({ ...complete, a11yCheckedAt: ago(8.1) })], BASE, NOW)).toEqual(
      [],
    );
    expect(collectA11yAlerts([site({ ...complete, a11yCheckedAt: null })], BASE, NOW)).toEqual([]);
  });

  it("a run that scanned no route (0 of 0) is not a clean scan: it raises nothing (#1814)", () => {
    const noRoute = { a11yViolations: 3, a11yRoutesScanned: 0, a11yRoutesTotal: 0 };
    expect(collectA11yAlerts([site({ ...noRoute, a11yCheckedAt: FRESH })], BASE, NOW)).toEqual([]);
  });

  it("a partial run (fewer routes scanned than given) is not measured", () => {
    expect(
      collectA11yAlerts(
        [site({ ...complete, a11yRoutesScanned: 7, a11yCheckedAt: FRESH })],
        BASE,
        NOW,
      ),
    ).toEqual([]);
    expect(
      collectA11yAlerts(
        [site({ ...complete, a11yRoutesScanned: null, a11yCheckedAt: FRESH })],
        BASE,
        NOW,
      ),
    ).toEqual([]);
  });
});

describe("accessibility coverage lost (#910, Attention)", () => {
  const halfScanned = { a11yViolations: 0, a11yRoutesScanned: 1, a11yRoutesTotal: 2 };

  it("a fresh run that scanned 1 of 2 routes is Attention, keyed apart from findings", () => {
    const [it, ...rest] = collectA11yCoverageAlerts(
      [site({ ...halfScanned, a11yCheckedAt: ago(5) })],
      BASE,
      NOW,
    );
    expect(rest).toEqual([]);
    expect(it!.key).toBe("a11y-coverage:recS");
    expect(level(it!)).toBe("attention");
    expect(it!.severity).toBe("warning");
    expect(it!.title).toBe("accessibility scan reached only 1 of 2 routes");
    expect(it!.metric).toBe(1);
  });

  it("a run that scanned every route it was given raises nothing", () => {
    expect(
      collectA11yCoverageAlerts(
        [site({ ...halfScanned, a11yRoutesScanned: 2, a11yCheckedAt: FRESH })],
        BASE,
        NOW,
      ),
    ).toEqual([]);
  });

  it("0 of 2 is a coverage loss too, metric the routes lost", () => {
    const items = collectA11yCoverageAlerts(
      [site({ ...halfScanned, a11yRoutesScanned: 0, a11yCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(keys(items)).toEqual(["a11y-coverage:recS"]);
    expect(items[0]!.metric).toBe(2);
  });

  it("a stale, missing or count-less run claims nothing", () => {
    for (const over of [
      { a11yCheckedAt: ago(8.1) },
      { a11yCheckedAt: null },
      { a11yCheckedAt: FRESH, a11yRoutesScanned: null },
      { a11yCheckedAt: FRESH, a11yRoutesTotal: null },
    ]) {
      expect(collectA11yCoverageAlerts([site({ ...halfScanned, ...over })], BASE, NOW)).toEqual([]);
    }
  });

  it("a partial run's findings raise the same a11y item a complete run does, metric the count", () => {
    const partial = site({ ...halfScanned, a11yViolations: 4, a11yCheckedAt: FRESH });
    expect(collectA11yAlerts([partial], BASE, NOW)).toEqual([]);
    const items = collectA11yCoverageAlerts([partial], BASE, NOW);
    expect(keys(items)).toEqual(["a11y-coverage:recS", "a11y:recS"]);
    expect(items[0]!.title).toBe("accessibility scan reached only 1 of 2 routes");
    const findings = items[1]!;
    expect(findings.title).toBe("4 accessibility findings from a partial scan");
    expect(findings.metric).toBe(4);
    expect(findings.severity).toBe("warning");
    expect(level(findings)).toBe("attention");
    const one = collectA11yCoverageAlerts(
      [
        site({
          a11yViolations: 1,
          a11yRoutesScanned: 2,
          a11yRoutesTotal: 3,
          a11yCheckedAt: FRESH,
        }),
      ],
      BASE,
      NOW,
    );
    expect(one[1]!.title).toBe("1 accessibility finding from a partial scan");
  });

  // Round 3: the NEW/WORSE diff reads key and metric, never the title.
  it("a rise in a partial run's findings reads WORSE, and so does losing another route", () => {
    const week = (violations: number, scanned: number) =>
      collectA11yCoverageAlerts(
        [
          site({
            a11yViolations: violations,
            a11yRoutesScanned: scanned,
            a11yRoutesTotal: 3,
            a11yCheckedAt: FRESH,
          }),
        ],
        BASE,
        NOW,
      );
    const byKey = (items: AttentionItem[]) =>
      Object.fromEntries(items.map((i) => [i.key, i.metric]));
    expect(byKey(week(0, 2))).toEqual({ "a11y-coverage:recS": 1 });
    expect(byKey(week(4, 2))).toEqual({ "a11y-coverage:recS": 1, "a11y:recS": 4 });
    expect(byKey(week(4, 1))).toEqual({ "a11y-coverage:recS": 2, "a11y:recS": 4 });
  });

  it("says what clears it", () => {
    const [it] = collectA11yCoverageAlerts(
      [site({ ...halfScanned, a11yCheckedAt: FRESH })],
      BASE,
      NOW,
    );
    expect(it!.ask).toContain("reddoor.absentFixtures");
  });

  it("reaches the cockpit card, the Needs-you feed, the site page and the digest", async () => {
    const partial = site({ ...halfScanned, a11yCheckedAt: FRESH });
    const m = buildCockpitModel([partial], [], {}, BASE, NOW);
    expect(keys(m.cards[0]!.items)).toContain("a11y-coverage:recS");
    expect(m.cards[0]!.tier).toBe("attention");
    const feed = buildNeedsYouFeed(m).find((f) => f.slug === "sonder");
    expect(feed?.group).toBe("attention");
    expect(feed?.reasons).toContain("accessibility scan reached only 1 of 2 routes");
    expect(keys(buildSiteAlarmContext(partial, [], BASE, NOW).items)).toContain(
      "a11y-coverage:recS",
    );
    const digest = await collectAttention({
      baseUrl: BASE,
      websites: [partial],
      reports: [],
      now: NOW,
      notifyBounces: new Map(),
      deadLetters: new Map(),
    });
    expect(keys(digest)).toContain("a11y-coverage:recS");
  });
});

describe("dependencies behind (Attention past 90 days, else Watch)", () => {
  const reading = (
    firstSeen: Record<string, string>,
    packages: string[] | null = null,
  ): LatestDeps => ({
    night: "2026-10-25",
    sites: {
      recS: {
        name: "Sonder",
        packages: packages ?? Object.keys(firstSeen),
        at: FRESH,
        firstSeen,
      },
    },
  });

  it("a package 91 calendar days behind is Attention; 90 or 89 is Watch", () => {
    const at = (first: string) =>
      collectDepsAlerts([site()], reading({ "svelte@4": first }), BASE, NOW);
    expect(keys(at("2026-07-26").far)).toEqual(["deps-far:recS"]);
    expect(at("2026-07-26").far.map(level)).toEqual(["attention"]);
    expect(at("2026-07-27").far).toEqual([]);
    expect(keys(at("2026-07-28").behind)).toEqual(["deps:recS"]);
    expect(at("2026-07-28").behind.map(level)).toEqual(["watch"]);
  });

  it("a site whose packages rotate, each under 90 days, never reaches Attention", () => {
    const d = collectDepsAlerts(
      [site()],
      reading({ "vite@5": "2026-08-01", "svelte@4": "2026-09-15", "kit@1": "2026-10-20" }),
      BASE,
      NOW,
    );
    expect(d.far).toEqual([]);
    expect(d.behind).toHaveLength(1);
    // Round 6: the Watch line counts its packages, as title and as metric.
    expect(d.behind[0]!.title).toBe("3 packages a major behind");
    expect(d.behind[0]!.metric).toBe(3);
  });

  it("a night with no reading uses the run carried through it, unreset", () => {
    const d = collectDepsAlerts([site()], reading({ "svelte@4": "2026-07-01" }, null), BASE, NOW);
    // packages: null (no reading tonight): the carried run still ages.
    const noReading: LatestDeps = {
      night: "2026-10-25",
      sites: {
        recS: {
          name: "Sonder",
          packages: null,
          at: FRESH,
          firstSeen: { "svelte@4": "2026-07-01" },
        },
      },
    };
    expect(keys(collectDepsAlerts([site()], noReading, BASE, NOW).far)).toEqual(["deps-far:recS"]);
    expect(keys(d.far)).toEqual(["deps-far:recS"]);
  });

  it("a stale list or no fleet_daily row reads nothing", () => {
    const stale: LatestDeps = {
      night: "2026-10-25",
      sites: {
        recS: {
          name: "Sonder",
          packages: ["svelte@4"],
          at: STALE,
          firstSeen: { "svelte@4": "2026-01-01" },
        },
      },
    };
    expect(collectDepsAlerts([site()], stale, BASE, NOW)).toEqual({ far: [], behind: [] });
    expect(collectDepsAlerts([site()], null, BASE, NOW)).toEqual({ far: [], behind: [] });
  });
});

describe("Watch signals", () => {
  it("a fresh smoke fail is Watch, never Attention", () => {
    const [it] = collectSmokeAlerts([site({ smokeOk: "fail", lastSmokeAt: FRESH })], BASE, NOW);
    expect(level(it!)).toBe("watch");
  });

  it("a prior smoke fail stamped more than 3 days ago reads nothing", () => {
    expect(
      collectSmokeAlerts([site({ smokeOk: "fail", lastSmokeAt: ago(3.5) })], BASE, NOW),
    ).toEqual([]);
  });

  it("a Search Console soft-fail within the report cadence is Watch; resolved and no-property are not", () => {
    const sc = (outcome: WebsiteRow["searchConsoleOutcome"], at = FRESH) =>
      collectSearchConsoleAlerts(
        [
          site({
            searchConsoleOutcome: outcome,
            searchConsoleCheckedAt: at,
            maintenanceFreq: "Monthly",
          }),
        ],
        BASE,
        NOW,
      );
    expect(sc("soft-fail").map(level)).toEqual(["watch"]);
    expect(sc("resolved")).toEqual([]);
    expect(sc("no-property")).toEqual([]);
    expect(sc("soft-fail", ago(60))).toEqual([]);
    // Round 6: the window is the report cadence, not the nightly 3 days.
    expect(sc("soft-fail", ago(10)).map(level)).toEqual(["watch"]);
  });
});

/** One maintained site carrying every new signal at once. */
const everything = site({
  reachableOk: "fail",
  browserCheckedAt: FRESH,
  certDaysRemaining: 5,
  domainCheckedAt: FRESH,
  functionHealth: "fail",
  cmsReachable: "pass",
  functionHealthCheckedAt: FRESH,
  crossbrowserOk: false,
  mobileOk: true,
  formE2eOk: "fail",
  formE2eCheckedAt: FRESH,
  linksOk: false,
  brokenLinks: 1,
  titleMetaOk: "fail",
  a11yViolations: 2,
  a11yRoutesScanned: 4,
  a11yRoutesTotal: 4,
  a11yCheckedAt: FRESH,
  smokeOk: "fail",
  lastSmokeAt: FRESH,
  searchConsoleOutcome: "soft-fail",
  searchConsoleCheckedAt: FRESH,
  maintenanceFreq: "Monthly",
});
/** The CMS down on its own row, since a CMS outage is one item (review round 5). */
const cmsDown = site({
  id: "recC",
  name: "Cms Co",
  functionHealth: "fail",
  cmsReachable: "fail",
  functionHealthCheckedAt: FRESH,
});
const farDeps: LatestDeps = {
  night: "2026-10-25",
  sites: {
    recS: {
      name: "Sonder",
      packages: ["svelte@4"],
      at: FRESH,
      firstSeen: { "svelte@4": "2026-06-01" },
    },
  },
};
const BROKEN_AND_ATTENTION = [
  "uptime:recS",
  "cert-expiring:recS",
  "function-health:recS",
  "render:recS",
  "links:recS",
  "titles:recS",
  "a11y:recS",
  "deps-far:recS",
];

describe("registration: Broken and Attention in both lists, Watch in the cockpit's only", () => {
  it("the cockpit carries every new signal, Watch included", () => {
    const m = buildCockpitModel(
      [everything, cmsDown],
      [],
      {},
      BASE,
      NOW,
      [],
      [],
      new Map(),
      new Map(),
      new Map(),
      farDeps,
    );
    const card = m.cards.find((c) => c.site.id === "recS")!;
    const onCard = keys(card.items);
    for (const k of BROKEN_AND_ATTENTION) expect(onCard).toContain(k);
    expect(onCard).toContain("search-console:recS");
    expect(card.tier).toBe("broken");
    expect(keys(m.cards.find((c) => c.site.id === "recC")!.items)).toContain("cms:recC");
  });

  it("the digest collects every Broken and Attention signal, so each one ages", async () => {
    const items = await collectAttention({
      baseUrl: BASE,
      websites: [everything, cmsDown],
      reports: [],
      now: NOW,
      notifyBounces: new Map(),
      deadLetters: new Map(),
      fleetDeps: farDeps,
    });
    const k = keys(items);
    for (const want of BROKEN_AND_ATTENTION) expect(k).toContain(want);
    expect(k).toContain("cms:recC");
  });

  it("the digest never collects a Watch signal (smoke, dependencies behind, Search Console)", async () => {
    const behind: LatestDeps = {
      night: "2026-10-25",
      sites: {
        recS: {
          name: "Sonder",
          packages: ["svelte@4"],
          at: FRESH,
          firstSeen: { "svelte@4": "2026-10-20" },
        },
      },
    };
    const items = await collectAttention({
      baseUrl: BASE,
      websites: [everything],
      reports: [],
      now: NOW,
      notifyBounces: new Map(),
      deadLetters: new Map(),
      fleetDeps: behind,
    });
    const k = keys(items);
    expect(k).not.toContain("smoke:recS");
    expect(k).not.toContain("deps:recS");
    expect(k).not.toContain("search-console:recS");
  });
});

describe("the form test and smoke are built but not wired (the operator, 2026-10-26)", () => {
  // Every 10-26 failure of both was false (#1736, #1737, #1777): each is registered
  // by a one-line follow-up once its probe is fixed.
  it("neither reaches the cockpit nor the digest", async () => {
    const m = buildCockpitModel([everything], [], {}, BASE, NOW);
    const onCard = keys(m.cards[0]!.items);
    expect(onCard).not.toContain("form:recS");
    expect(onCard).not.toContain("smoke:recS");
    const items = await collectAttention({
      baseUrl: BASE,
      websites: [everything],
      reports: [],
      now: NOW,
      notifyBounces: new Map(),
      deadLetters: new Map(),
    });
    expect(keys(items)).not.toContain("form:recS");
  });
});

describe("review round 1 (P1-78c)", () => {
  const behind: LatestDeps = {
    night: "2026-10-25",
    sites: {
      recS: {
        name: "Sonder",
        packages: ["svelte@4"],
        at: FRESH,
        firstSeen: { "svelte@4": "2026-09-01" },
      },
    },
  };
  // The snapshot the digest writes: it never holds a cockpit-only key.
  const prior = { "vuln:other": { metric: 1, firstFlaggedAt: "2026-10-01" } };

  it("a cockpit-only Watch item is standing and undated on the card, never NEW", () => {
    const m = buildCockpitModel(
      [site()],
      [],
      prior,
      BASE,
      NOW,
      [],
      [],
      new Map(),
      new Map(),
      new Map(),
      behind,
    );
    const it = m.cards[0]!.items.find((i) => i.key === "deps:recS")!;
    expect(it.status).toBe("standing");
    expect(it.firstFlaggedAt).toBeUndefined();
  });

  it("pm-cockpit prints it undated and never counts it new", () => {
    const out = formatPmCockpit(
      buildPmCockpit(
        {
          websites: [site()],
          reports: [],
          prior,
          baseUrl: BASE,
          newSubmissions: [],
          recentEvents: [],
          notifyBounces: new Map(),
          deadLetters: new Map(),
          deadLetterOldest: new Map(),
          deps: behind,
        },
        NOW,
        "2026-10-26T00:00:00Z",
      ),
    );
    expect(out).toContain("1 package a major behind (undated)");
    expect(out).toContain("new=0");
    expect(out).not.toContain("NEW Sonder");
  });

  it("an opted-out site's Search Console soft-fail is not a Watch item", () => {
    expect(
      collectSearchConsoleAlerts(
        [
          site({
            searchConsoleOutcome: "soft-fail",
            searchConsoleCheckedAt: FRESH,
            maintenanceFreq: "Monthly",
            acceptedWatchConditions: [NO_SEARCH_CONSOLE],
          }),
        ],
        BASE,
        NOW,
      ),
    ).toEqual([]);
  });

  it("certificate days are aged by the stamp: 9 days stored 2.5 days ago is Broken at 7", () => {
    const [it] = collectDomainAlerts(
      [site({ certDaysRemaining: 9, domainCheckedAt: ago(2.5) })],
      BASE,
      NOW,
    );
    expect(it!.key).toBe("cert-expiring:recS");
    expect(it!.title).toBe("TLS certificate expires in 7 days");
  });
});

describe("fleet-lighthouse stays checkout-free", () => {
  it("its --only list needs no checkout (a11y and smoke would clone every site)", () => {
    const yml = readFileSync(".github/workflows/fleet-lighthouse.yml", "utf8");
    const only = /--only ([a-z,-]+)/.exec(yml)![1]!.split(",") as AuditName[];
    expect(only).not.toContain("a11y");
    expect(
      auditNeedsCheckout(
        { name: "s", path: "/x", deployedUrl: "https://s.example", netlifyId: "n" } as never,
        only,
      ),
    ).toBe(false);
  });
});

describe("domain registration lapsing (R26, Attention at 60 days and again at 30)", () => {
  const DIG = {
    url: "https://1836dig.com/",
    registrationDomain: "1836dig.com",
    registrationCheckedAt: FRESH,
  };
  const expiring = (days: number, over: Partial<WebsiteRow> = {}) =>
    collectRegistrationAlerts(
      [site({ ...DIG, registrationExpiresAt: ago(-days), ...over })],
      BASE,
      NOW,
    );

  it("counts whole days, so a time of day never moves a threshold", () => {
    expect(expiring(60 + 23 / 24)).toHaveLength(1);
    expect(expiring(30 + 23 / 24)[0]).toMatchObject({ metric: 2 });
  });

  it("is quiet at 61 days", () => {
    expect(expiring(61)).toEqual([]);
  });

  it.each([
    [60, "warning", 1],
    [59, "warning", 1],
    [31, "warning", 1],
    [30, "critical", 2],
    [29, "critical", 2],
    [1, "critical", 2],
  ])("alerts at %i days: %s, metric %i", (days, severity, metric) => {
    const [it] = expiring(days);
    expect(it).toMatchObject({ key: "registration:recS", severity, metric });
    expect(it!.title).toContain(`1836dig.com expires in ${days} day`);
    expect(level(it!)).toBe("attention");
  });

  it.each([0, -2])("says a registration at %i days has lapsed", (days) => {
    expect(expiring(days)[0]).toMatchObject({ severity: "critical", metric: 2 });
    expect(expiring(days)[0]!.title).toContain("has lapsed");
  });

  it("keeps alerting on a known date when later lookups fail", () => {
    expect(keys(expiring(40, { registrationCheckedAt: STALE }))).toEqual(["registration:recS"]);
  });

  it.each<[string, Partial<WebsiteRow>]>([
    ["no lookup has answered in 3 days", { registrationCheckedAt: STALE }],
    [
      "no lookup ever answered",
      { registrationDomain: null, registrationExpiresAt: null, registrationCheckedAt: null },
    ],
    ["the date is another domain's (the url changed)", { registrationDomain: "old.com" }],
    ["the stored date is unreadable", { registrationExpiresAt: "soon" }],
  ])("says unknown, not fine, when %s", (_why, over) => {
    const items = expiring(300, over);
    expect(items).toEqual([
      expect.objectContaining({ key: "registration-unknown", siteName: "(fleet)", metric: 1 }),
    ]);
    expect(items[0]!.title).toContain("unknown for 1 of 1 domains (1836dig.com)");
    expect(level(items[0]!)).toBe("attention");
  });

  it("counts each unknown domain once, however many sites are on it", () => {
    const none = { registrationDomain: null, registrationCheckedAt: null };
    const [it] = collectRegistrationAlerts(
      ["https://acme.com/", "https://shop.acme.com/", "https://other.com/"].map((url, i) =>
        site({ id: `rec${i}`, url, ...none }),
      ),
      BASE,
      NOW,
    );
    expect(it).toMatchObject({ metric: 2, severity: "warning" });
    expect(it!.title).toContain("2 of 2 domains (acme.com, other.com)");
  });

  it("does not report the old domain's lapse as the new one's when the url changed", () => {
    expect(keys(expiring(17, { registrationDomain: "old.com" }))).toEqual(["registration-unknown"]);
  });

  it.each(["maintained", "hosted-only", "launching", "building"] as const)(
    "an unknown on a %s site reaches the digest and the cockpit's fleet-wide items",
    async (status) => {
      const s = site({ status, registrationDomain: null, registrationCheckedAt: null });
      const m = buildCockpitModel([s], [], {}, BASE, NOW);
      expect(keys(m.cardless ?? [])).toContain("registration-unknown");
      expect(keys(buildSiteAlarmContext(s, [], BASE, NOW).items)).not.toContain(
        "registration-unknown",
      );
      const digest = await collectAttention({
        baseUrl: BASE,
        websites: [s],
        reports: [],
        now: NOW,
        notifyBounces: new Map(),
        deadLetters: new Map(),
      });
      expect(keys(digest)).toContain("registration-unknown");
    },
  );

  it("covers a hosted-only site and leaves archived, external and netlify.app rows alone", () => {
    expect(expiring(40, { status: "hosted-only" })).toHaveLength(1);
    expect(expiring(40, { status: "building" })).toHaveLength(1);
    expect(expiring(40, { status: "archived" })).toEqual([]);
    expect(expiring(40, { status: "external" })).toEqual([]);
    expect(expiring(40, { url: "https://x.netlify.app/" })).toEqual([]);
  });

  it("reaches the cockpit card, the Needs-you feed, the site page and the digest", async () => {
    const s = site({ ...DIG, registrationExpiresAt: ago(-40) });
    const m = buildCockpitModel([s], [], {}, BASE, NOW);
    expect(keys(m.cards[0]!.items)).toContain("registration:recS");
    expect(buildNeedsYouFeed(m).find((f) => f.slug === "sonder")?.group).toBe("attention");
    expect(keys(buildSiteAlarmContext(s, [], BASE, NOW).items)).toContain("registration:recS");
    const digest = await collectAttention({
      baseUrl: BASE,
      websites: [s],
      reports: [],
      now: NOW,
      notifyBounces: new Map(),
      deadLetters: new Map(),
    });
    expect(keys(digest)).toContain("registration:recS");
  });
});
