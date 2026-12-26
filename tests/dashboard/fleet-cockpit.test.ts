import { describe, it, expect } from "vitest";
import {
  assignTier,
  buildCockpitModel,
  fleetLastAuditedAt,
  buildNeedsYouFeed,
} from "../../src/dashboard/fleet-cockpit.js";
import type {
  SiteCard,
  CockpitModel,
  CockpitSummary,
  PendingEntry,
} from "../../src/dashboard/fleet-cockpit.js";
import type { WebsiteRow } from "../../src/fleet/site-row.js";
import type { AttentionItem } from "../../src/alerts/attention.js";
import type { ReportRow } from "../../src/reports/report-fields.js";
import type { DigestSnapshot } from "../../src/alerts/digest-state.js";
import { siteSlug } from "../../src/fleet/site-row.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";
// The cockpit page renders `buildCockpitView`; the old string renderer went at
// the cutover (#582), and the lane's markup is pinned in cockpit/tests/home.
import { buildCockpitView } from "../../cockpit/src/lib/cockpit/view.js";

const NOW = new Date("2026-06-11T12:00:00Z");

/** A prior snapshot dating each site's vuln key well past DIRECT_VULN_WAIT_DAYS, so a
 *  direct vuln on it is no longer waiting and reaches the tiers. */
function escalated(...ids: string[]): DigestSnapshot {
  return Object.fromEntries(
    ids.map((id) => [`vuln:${id}`, { metric: 99, firstFlaggedAt: "2026-05-01" }]),
  );
}

function site(over: Partial<WebsiteRow> = {}): WebsiteRow {
  return makeWebsiteRow({
    pointOfContact: "Tucker",
    ga4PropertyId: "123456789",
    searchConsoleProperty: "sc-domain:acme.example.com",
    // The two roster identities the nightly sweeps need (#889): a healthy
    // maintained fixture carries both, so it reads healthy.
    gitRepo: "reddoorla/acme",
    netlifyId: "11111111-2222-3333-4444-555555555555",
    maintenanceFreq: "Monthly",
    reportRecipientsTo: "t@x.com",
    pScore: 95,
    rScore: 95,
    bpScore: 95,
    seoScore: 95,
    lastLighthouseAuditAt: "2026-06-10T12:00:00Z",
    a11yViolations: 0,
    depsDrifted: 0,
    depsMajorBehind: 0,
    securityVulnsCritical: 0,
    securityVulnsHigh: 0,
    securityVulnsModerate: 0,
    securityVulnsLow: 0,
    ...over,
  });
}

function item(over: Partial<AttentionItem> = {}): AttentionItem {
  return {
    key: "vuln:recSITE",
    kind: "vuln",
    siteName: "Acme Co",
    title: "1 critical/high vuln",
    severity: "critical",
    metric: 1,
    ...over,
  };
}

describe("assignTier — Require-Turnstile guardrail (watch half)", () => {
  it("raises a watch when the flag is on and the widget is not positively confirmed", () => {
    // null verdict (older package /health, or the sweep never ran)
    const unknown = assignTier(site({ requireTurnstile: true, turnstileWidget: null }), [], NOW);
    expect(unknown.tier).toBe("watch");
    expect(unknown.watchReasons).toEqual([
      "Require Turnstile on; widget not verified by a browser",
    ]);
    expect(unknown.watchAcceptKeys).toEqual(["turnstile-unverified"]);
    expect(unknown.watchSignals).toEqual(["turnstile-unverified"]);

    // a stale "fail" the collector downgraded (no attention item arrives) — distinct copy
    const staleFail = assignTier(
      site({
        requireTurnstile: true,
        turnstileWidget: "fail",
        formE2eCheckedAt: "2026-06-01T08:00:00Z",
      }),
      [],
      NOW,
    );
    expect(staleFail.tier).toBe("watch");
    expect(staleFail.watchReasons).toEqual([
      "Require Turnstile on; widget broken per a stale browser check",
    ]);

    // #1755: a "fail" no form-e2e run stamped is function-health's legacy flag, not a
    // browser's verdict, and says so
    const legacyFail = assignTier(
      site({ requireTurnstile: true, turnstileWidget: "fail", formE2eCheckedAt: null }),
      [],
      NOW,
    );
    expect(legacyFail.tier).toBe("watch");
    expect(legacyFail.watchReasons).toEqual([
      "Require Turnstile on; widget flagged by the legacy /health check, not verified by a browser",
    ]);
  });

  it("stays quiet when the flag is off (any widget state) or the widget is confirmed", () => {
    expect(
      assignTier(site({ requireTurnstile: false, turnstileWidget: "fail" }), [], NOW).tier,
    ).toBe("healthy");
    expect(assignTier(site({ requireTurnstile: false, turnstileWidget: null }), [], NOW).tier).toBe(
      "healthy",
    );
    expect(
      assignTier(site({ requireTurnstile: true, turnstileWidget: "pass" }), [], NOW).tier,
    ).toBe("healthy");
  });

  it("the watch is acceptable via its key, but an accept key can NEVER mute the alarm-tier item", () => {
    const accepted = assignTier(
      site({
        requireTurnstile: true,
        turnstileWidget: null,
        acceptedWatchConditions: ["turnstile-unverified"],
      }),
      [],
      NOW,
    );
    expect(accepted.tier).toBe("healthy");
    expect(accepted.acceptedReasons).toEqual([
      "Require Turnstile on; widget not verified by a browser",
    ]);

    // The confirmed-missing case arrives as an AttentionItem (collectTurnstileGuardrailAlerts);
    // the items short-circuit sits ABOVE the accept loop, so the same accept key changes nothing.
    const alarmed = assignTier(
      site({
        requireTurnstile: true,
        turnstileWidget: "fail",
        acceptedWatchConditions: ["turnstile-unverified", "turnstile"],
      }),
      [item({ key: "turnstile:recSITE", kind: "turnstile" })],
      NOW,
    );
    expect(alarmed.tier).toBe("broken");
  });
});

describe("assignTier", () => {
  it("is 'attention' when the site has any attention item", () => {
    const r = assignTier(site(), [item()], NOW);
    expect(r.tier).toBe("attention");
    expect(r.watchReasons).toEqual([]);
  });

  it("is 'watch' on a Lighthouse score in [75,85) with no attention items", () => {
    const r = assignTier(site({ pScore: 80 }), [], NOW);
    expect(r.tier).toBe("watch");
    expect(r.watchReasons).toContain("Performance 80");
  });

  it("is 'watch' when the last commit is older than 30 days", () => {
    const r = assignTier(site({ lastCommitAt: "2026-04-01T00:00:00Z" }), [], NOW);
    expect(r.tier).toBe("watch");
    expect(r.watchReasons.some((s) => /ago/.test(s))).toBe(true);
  });

  it("does NOT treat a site with no last commit (null) as stale", () => {
    const r = assignTier(site({ lastCommitAt: null }), [], NOW);
    expect(r.tier).toBe("healthy");
  });

  it("is 'healthy' when clean and recently audited", () => {
    expect(assignTier(site(), [], NOW).tier).toBe("healthy");
  });

  it("a score below the floor (handled as an attention item) is NOT double-counted as watch", () => {
    // pScore 60 would be an attention item upstream; assignTier sees the item → attention.
    const r = assignTier(
      site({ pScore: 60 }),
      [item({ kind: "lighthouse", severity: "warning" })],
      NOW,
    );
    expect(r.tier).toBe("attention");
  });

  it("is 'broken' when the latest production deploy failed, which arrives as a deploy: item (P1-78b)", () => {
    const deploy = item({ key: "deploy:recSITE", kind: "deploy", severity: "warning" });
    expect(assignTier(site({ deployStatus: "error" }), [deploy], NOW).tier).toBe("broken");
    // The flag alone no longer tiers: the item carries it, dated, so it is never counted twice.
    expect(assignTier(site({ deployStatus: "failed" }), [], NOW).tier).toBe("healthy");
  });

  it("does NOT escalate a ready / building / unknown deploy to attention", () => {
    expect(assignTier(site({ deployStatus: "ready" }), [], NOW).tier).toBe("healthy");
    expect(assignTier(site({ deployStatus: "building" }), [], NOW).tier).toBe("healthy");
    expect(assignTier(site({ deployStatus: null }), [], NOW).tier).toBe("healthy");
  });

  it("mutes a pre-live 'launch period' site to 'pre-launch' for warning-level non-CI noise", () => {
    // The lifecycle short-circuit still beats expected pre-launch conditions:
    // early Lighthouse, Renovate churn, analytics warnings never read as broken.
    const r = assignTier(
      site({ status: "launching" }),
      [
        item({ kind: "lighthouse", severity: "warning", key: "lighthouse:recSITE:performance" }),
        item({ kind: "renovate", severity: "warning", key: "renovate:recSITE" }),
        item({ kind: "analytics", severity: "warning", key: "analytics:recSITE" }),
      ],
      NOW,
    );
    expect(r.tier).toBe("pre-launch");
    expect(r.watchReasons).toEqual([]);
  });

  it("mutes a 'launch period' site to 'pre-launch' even with a failed deploy", () => {
    expect(assignTier(site({ status: "launching", deployStatus: "error" }), [], NOW).tier).toBe(
      "pre-launch",
    );
  });

  it("a CRITICAL non-vuln item pierces the pre-launch mute (attention, not muted)", () => {
    expect(
      assignTier(
        site({ status: "launching" }),
        [item({ kind: "turnstile", severity: "critical", key: "turnstile:recSITE" })],
        NOW,
      ).tier,
    ).toBe("broken");
    expect(
      assignTier(
        site({ status: "launching" }),
        [item({ kind: "notify-bounce", severity: "critical", key: "notify-bounce:recSITE" })],
        NOW,
      ).tier,
    ).toBe("broken");
  });

  it("a vuln pierces the pre-launch mute ONLY once its Renovate auto-fix is exhausted", () => {
    // item() defaults to a critical vuln — pre-exhaustion, Renovate is still on it,
    // so even a day-zero critical CVE stays muted (the operator only hears about a
    // vuln after auto-fix tried and failed).
    expect(assignTier(site({ status: "launching" }), [item()], NOW).tier).toBe("pre-launch");
    expect(
      assignTier(site({ status: "launching" }), [item({ autoFixExhausted: true })], NOW).tier,
    ).toBe("attention");
  });

  it("default-branch CI red pierces the pre-launch mute despite its warning severity", () => {
    const r = assignTier(
      site({ status: "launching" }),
      [item({ kind: "ci", severity: "warning", key: "ci:recSITE" })],
      NOW,
    );
    expect(r.tier).toBe("attention");
  });

  it("accept keys can never mute a pierced pre-launch alarm", () => {
    // The pierce return sits ABOVE the accepted-watch loop, same invariant as the
    // live-site items short-circuit.
    const r = assignTier(
      site({
        status: "launching",
        acceptedWatchConditions: ["ci", "turnstile", "performance"],
      }),
      [item({ kind: "ci", severity: "warning", key: "ci:recSITE" })],
      NOW,
    );
    expect(r.tier).toBe("attention");
  });

  it("routes an accepted Lighthouse watch category to acceptedReasons and stays healthy", () => {
    const r = assignTier(
      site({ bpScore: 78, acceptedWatchConditions: ["Best Practices"] }),
      [],
      NOW,
    );
    expect(r.tier).toBe("healthy");
    expect(r.watchReasons).toEqual([]);
    expect(r.acceptedReasons).toEqual(["Best Practices 78"]);
  });

  // The ack names the report it accepts (#1608), so the fixture carries that report
  // in both columns: tonight's drift and the drift the operator reviewed.
  const ACKED_DRIFT = "ADDED  page landing (remote only)";
  const acked = (over: Partial<WebsiteRow> = {}) =>
    site({
      prismicModels: "fail",
      prismicModelsCheckedAt: "2026-06-11T06:00:00Z",
      prismicModelsDrift: ACKED_DRIFT,
      prismicAckUntil: "2026-06-20T00:00:00Z",
      prismicAckDrift: ACKED_DRIFT,
      ...over,
    });

  // An accepted Prismic divergence must not simply VANISH. The item is suppressed
  // upstream so the site stops nagging, and the card then has to say that a finding
  // exists and when the acceptance runs out — otherwise the operator sees a plain
  // green site and the only record of the decision is a cell nobody opens.
  it("shows an accepted Prismic divergence as a dated chip, not silence", () => {
    const r = assignTier(acked(), [], NOW);
    expect(r.tier).toBe("healthy");
    expect(r.acceptedReasons).toEqual(["Prismic drift accepted until 2026-06-20"]);
  });

  // #1679: the chip reads the digest's own coverage rule, not the date alone. An ack
  // is for the report the operator reviewed; a field dropped from another model
  // tonight is a new finding, and a chip saying "accepted" beside it is false.
  it("shows no chip when tonight's drift is not the report the ack names", () => {
    const r = assignTier(
      acked({ prismicModelsDrift: `${ACKED_DRIFT}\nREMOVED field hero.subtitle` }),
      [],
      NOW,
    );
    expect(r.acceptedReasons).toEqual([]);
  });

  it("shows no chip for an ack set before the ack recorded its finding", () => {
    const r = assignTier(acked({ prismicAckDrift: null }), [], NOW);
    expect(r.acceptedReasons).toEqual([]);
  });

  it("shows the chip on the card of a fresh fail the ack covers, and stays healthy", () => {
    const s = acked();
    const card = buildCockpitModel([s], [], {}, "https://x.example", NOW).cards[0]!;
    expect(card.items).toEqual([]);
    expect(card.tier).toBe("healthy");
    expect(card.acceptedReasons).toEqual(["Prismic drift accepted until 2026-06-20"]);
  });

  it("puts a new finding on an acked site's card, with no accepted chip", () => {
    const s = acked({ prismicModelsDrift: `${ACKED_DRIFT}\nREMOVED field hero.subtitle` });
    const card = buildCockpitModel([s], [], {}, "https://x.example", NOW).cards[0]!;
    expect(card.items.map((i) => i.key)).toEqual([`prismic-drift:${s.id}`]);
    expect(card.tier).toBe("attention");
    expect(card.acceptedReasons).toEqual([]);
  });

  // The one card path where the old date-only chip was visible: a `fail` gone stale on
  // a site no sweep covers (here, no URL) raises no item, so the site reads healthy and
  // the chip was the only Prismic word on its card, claiming an ack that covers nothing.
  it("shows no chip on an unswept site whose stale drift the ack does not cover", () => {
    const s = acked({
      url: "",
      prismicModelsCheckedAt: "2026-05-01T06:00:00Z",
      prismicModelsDrift: `${ACKED_DRIFT}\nREMOVED field hero.subtitle`,
    });
    const card = buildCockpitModel([s], [], {}, "https://x.example", NOW).cards[0]!;
    expect(card.items).toEqual([]);
    expect(card.acceptedReasons).toEqual([]);
  });

  it("drops the chip once the ack expires", () => {
    const r = assignTier(acked({ prismicAckUntil: "2026-06-01T00:00:00Z" }), [], NOW);
    expect(r.acceptedReasons).toEqual([]);
  });

  it("shows no chip for a passing site that happens to carry an ack date", () => {
    const r = assignTier(
      site({ prismicModels: "pass", prismicAckUntil: "2026-06-20T00:00:00Z" }),
      [],
      NOW,
    );
    expect(r.acceptedReasons).toEqual([]);
  });

  it("still watches an un-accepted Lighthouse category", () => {
    const r = assignTier(site({ bpScore: 78 }), [], NOW);
    expect(r.tier).toBe("watch");
    expect(r.watchReasons).toEqual(["Best Practices 78"]);
    expect(r.acceptedReasons).toEqual([]);
  });

  it("keeps watching an un-accepted reason while accepting another on the same site", () => {
    const r = assignTier(
      site({
        bpScore: 78,
        lastCommitAt: "2026-04-01T00:00:00Z",
        acceptedWatchConditions: ["Best Practices"],
      }),
      [],
      NOW,
    );
    expect(r.tier).toBe("watch");
    expect(r.watchReasons).not.toContain("Best Practices 78");
    expect(r.watchReasons.some((x) => x.startsWith("last commit"))).toBe(true);
    expect(r.acceptedReasons).toEqual(["Best Practices 78"]);
  });

  it("accepts the stale-repo condition", () => {
    const r = assignTier(
      site({ lastCommitAt: "2026-04-01T00:00:00Z", acceptedWatchConditions: ["stale repo"] }),
      [],
      NOW,
    );
    expect(r.tier).toBe("healthy");
    expect(r.acceptedReasons.some((x) => x.startsWith("last commit"))).toBe(true);
  });

  it("accepts the no-custom-domain condition", () => {
    const r = assignTier(
      site({
        status: "maintained",
        url: "https://foo.netlify.app/",
        acceptedWatchConditions: ["no custom domain"],
      }),
      [],
      NOW,
    );
    expect(r.tier).toBe("healthy");
    expect(r.acceptedReasons).toContain("on *.netlify.app (no custom domain)");
  });

  it("puts a maintained site with no GA4 property on Setup, naming the opt-out key; the site stays healthy (#672 step 2)", () => {
    const r = assignTier(site({ status: "maintained", ga4PropertyId: null }), [], NOW);
    expect(r.tier).toBe("healthy");
    expect(r.setup).toEqual([
      {
        signal: "no-analytics",
        reason: "GA4 property not recorded (reports carry no analytics)",
        acceptKey: "no analytics",
      },
    ]);
    expect(r.watchReasons).toEqual([]);
    expect(r.watchSignals).toEqual([]);
  });

  it("treats a blank GA4 property as missing", () => {
    const r = assignTier(site({ status: "maintained", ga4PropertyId: "  " }), [], NOW);
    expect(r.setup.map((i) => i.signal)).toEqual(["no-analytics"]);
  });

  it("an explicit 'no analytics' opt-out leaves the band but stays visible as a muted chip", () => {
    const r = assignTier(
      site({
        status: "maintained",
        ga4PropertyId: null,
        acceptedWatchConditions: ["no analytics"],
      }),
      [],
      NOW,
    );
    expect(r.tier).toBe("healthy");
    expect(r.acceptedReasons).toEqual(["GA4 property not recorded (reports carry no analytics)"]);
  });

  it.each(["building", "hosted-only", "external", "archived"] as const)(
    "does not ask a %s site for GA4 or Search Console",
    (status) => {
      const r = assignTier(
        site({ status, ga4PropertyId: null, searchConsoleProperty: null }),
        [],
        NOW,
      );
      expect(r.watchSignals).toEqual([]);
      expect(r.setup).toEqual([]);
      expect(r.acceptedReasons).toEqual([]);
      expect(r.tier).toBe("healthy");
    },
  );

  const NO_PROPERTY: Partial<WebsiteRow> = {
    url: "https://www.acme.example.com/",
    searchConsoleOutcome: "no-property",
    searchConsoleCheckedAt: "2026-06-01T09:00:00Z",
  };

  it("#943: a maintained site whose last lookup matched no property goes on Setup, naming its host and the opt-out key", () => {
    const r = assignTier(site({ status: "maintained", ...NO_PROPERTY }), [], NOW);
    expect(r.tier).toBe("healthy");
    expect(r.setup).toEqual([
      {
        signal: "search-console-no-property",
        reason: "Search Console: no property matched www.acme.example.com (lookup 2026-06-01)",
        acceptKey: "no search console",
      },
    ]);
    expect(r.watchReasons).toEqual([]);
  });

  it("#943: a blank or unrecorded property is no longer a watch on its own; only a lookup that matched nothing is", () => {
    for (const over of [
      { searchConsoleProperty: null },
      { searchConsoleProperty: "  " },
      { searchConsoleProperty: null, searchConsoleOutcome: "soft-fail" as const },
      {
        searchConsoleProperty: null,
        searchConsoleOutcome: "resolved" as const,
        searchConsoleCheckedAt: "2026-01-01T00:00:00Z",
      },
    ]) {
      const r = assignTier(site({ status: "maintained", ...over }), [], NOW);
      expect(r.tier).toBe("healthy");
      expect(r.watchSignals).toEqual([]);
      expect(r.setup).toEqual([]);
    }
  });

  it("an explicit 'no search console' opt-out wins: the no-property watch leaves the band as a muted chip, and GA4 is not opted out", () => {
    const optedOut = assignTier(
      site({
        status: "maintained",
        ...NO_PROPERTY,
        acceptedWatchConditions: ["no search console"],
      }),
      [],
      NOW,
    );
    expect(optedOut.tier).toBe("healthy");
    expect(optedOut.acceptedReasons).toEqual([
      "Search Console: no property matched www.acme.example.com (lookup 2026-06-01)",
    ]);
    const wrongKey = assignTier(
      site({
        status: "maintained",
        ...NO_PROPERTY,
        acceptedWatchConditions: ["no analytics"],
      }),
      [],
      NOW,
    );
    expect(wrongKey.tier).toBe("healthy");
    expect(wrongKey.setup.map((i) => i.signal)).toEqual(["search-console-no-property"]);
  });

  it("a no-property outcome without a readable timestamp is unknown, as on the setup line, not a watch", () => {
    for (const searchConsoleCheckedAt of [null, "not-a-date"]) {
      const r = assignTier(
        site({ status: "maintained", ...NO_PROPERTY, searchConsoleCheckedAt }),
        [],
        NOW,
      );
      expect(r.watchSignals).toEqual([]);
    }
  });

  it("does not raise the no-property watch for a non-maintained site", () => {
    for (const status of ["building", "hosted-only", "external", "archived"] as const) {
      expect(assignTier(site({ status, ...NO_PROPERTY }), [], NOW).watchSignals).toEqual([]);
    }
  });

  it("does not ask a launching site for GA4 or Search Console before go-live", () => {
    expect(
      assignTier(
        site({ status: "launching", ga4PropertyId: null, searchConsoleProperty: null }),
        [],
        NOW,
      ).tier,
    ).toBe("pre-launch");
  });

  it("matches accepted conditions case-insensitively", () => {
    const r = assignTier(
      site({ bpScore: 78, acceptedWatchConditions: ["best practices"] }),
      [],
      NOW,
    );
    expect(r.tier).toBe("healthy");
    expect(r.acceptedReasons).toEqual(["Best Practices 78"]);
  });

  it("does not list an accepted condition that isn't currently active", () => {
    const r = assignTier(
      site({ bpScore: 95, acceptedWatchConditions: ["Best Practices"] }),
      [],
      NOW,
    );
    expect(r.tier).toBe("healthy");
    expect(r.acceptedReasons).toEqual([]);
  });

  it("returns empty acceptedReasons when the site has attention items", () => {
    const r = assignTier(site({ acceptedWatchConditions: ["Best Practices"] }), [item()], NOW);
    expect(r.tier).toBe("attention");
    expect(r.acceptedReasons).toEqual([]);
  });
});

describe("assignTier — generic accept-key matcher + discoverability", () => {
  it("accepts the no-custom-domain watch via the friendly alias 'netlify'", () => {
    const r = assignTier(
      site({
        status: "maintained",
        url: "https://foo.netlify.app/",
        acceptedWatchConditions: ["netlify"],
      }),
      [],
      NOW,
    );
    expect(r.tier).toBe("healthy");
    expect(r.acceptedReasons).toContain("on *.netlify.app (no custom domain)");
    expect(r.watchReasons).toEqual([]);
  });

  it("exposes the primary accept key aligned to each un-accepted watch reason", () => {
    const r = assignTier(site({ pScore: 80, bpScore: 78 }), [], NOW);
    expect(r.tier).toBe("watch");
    expect(r.watchReasons).toEqual(["Performance 80", "Best Practices 78"]);
    expect(r.watchAcceptKeys).toEqual(["performance", "best practices"]);
  });

  it("names a Setup item's primary accept key on the item itself", () => {
    const r = assignTier(site({ status: "maintained", url: "https://foo.netlify.app/" }), [], NOW);
    expect(r.setup).toEqual([
      {
        signal: "no-domain",
        reason: "on *.netlify.app (no custom domain)",
        acceptKey: "no custom domain",
      },
    ]);
  });

  it("keys Lighthouse acceptance on the category label, tolerating a changed score", () => {
    // Accepted earlier at some score; today it reads 78 (still in [75,85)) → muted.
    const r = assignTier(site({ pScore: 78, acceptedWatchConditions: ["performance"] }), [], NOW);
    expect(r.tier).toBe("healthy");
    expect(r.acceptedReasons).toEqual(["Performance 78"]);
    expect(r.watchAcceptKeys).toEqual([]);
  });

  it("surfaces the Lighthouse category label as its accept key when un-accepted", () => {
    const r = assignTier(site({ pScore: 80 }), [], NOW);
    expect(r.watchReasons).toEqual(["Performance 80"]);
    expect(r.watchAcceptKeys).toEqual(["performance"]);
  });

  it("accepts the stale-repo watch via the short alias 'stale'", () => {
    const r = assignTier(
      site({ lastCommitAt: "2026-01-01T00:00:00Z", acceptedWatchConditions: ["stale"] }),
      [],
      NOW,
    );
    expect(r.tier).toBe("healthy");
    expect(r.acceptedReasons.some((x) => x.startsWith("last commit"))).toBe(true);
  });

  it("mutes only the accepted ones among several simultaneous watch conditions", () => {
    const r = assignTier(
      site({
        status: "maintained",
        url: "https://foo.netlify.app/",
        bpScore: 78,
        lastCommitAt: "2026-01-01T00:00:00Z",
        acceptedWatchConditions: ["best practices", "stale"],
      }),
      [],
      NOW,
    );
    expect(r.acceptedReasons).toContain("Best Practices 78");
    expect(r.acceptedReasons.some((x) => x.startsWith("last commit"))).toBe(true);
    // Both watches accepted, and the netlify.app domain is a Setup gap, not a
    // watch: the site is healthy, with the gap on its checklist.
    expect(r.tier).toBe("healthy");
    expect(r.watchReasons).toEqual([]);
    expect(r.setup.map((i) => i.signal)).toEqual(["no-domain"]);
  });
});

const BASE = "https://reddoor-maintenance.netlify.app";

function report(over: Partial<ReportRow> = {}): ReportRow {
  return {
    id: "recRPT",
    siteId: "recSITE",
    reportType: "Maintenance",
    period: "2026-05",
    periodStart: null,
    periodEnd: null,
    gaUsersCurrent: null,
    gaUsersPrevious: null,
    draftReady: true,
    approvedToSend: false,
    sentAt: null,
    withdrawnAt: null,
    deliveryStatus: "pending",
    ...over,
  } as ReportRow;
}

describe("buildCockpitModel — preflight site-not-found (P1-163)", () => {
  // Every item the model carries, on a card or cardless.
  const allItems = (m: CockpitModel): AttentionItem[] => [
    ...m.cards.flatMap((c) => c.items),
    ...(m.cardless ?? []),
  ];
  const siteNotFound = (m: CockpitModel) =>
    allItems(m).filter((it) => it.kind === "preflight" && it.title.includes("site-not-found"));

  // Julia Johnson, 12-16: a Launch report approved while its site row was still
  // `building`. The send resolves the site against the whole roster (listSites) and
  // sent it; the cockpit mapped only visible rows and called it unlinked.
  it("raises no site-not-found for an approved report whose site row is `building`", () => {
    const m = buildCockpitModel(
      [
        site({ id: "recLIVE", name: "Live Co", status: "maintained" }),
        site({ id: "recBUILD", name: "Julia Johnson", status: "building" }),
      ],
      [report({ id: "recLAUNCH", siteId: "recBUILD", reportType: "Launch", approvedToSend: true })],
      {},
      BASE,
      NOW,
    );
    expect(siteNotFound(m)).toEqual([]);
  });

  it("still surfaces a `building` site's real send blocker, under the site's own name", () => {
    const m = buildCockpitModel(
      [
        site({
          id: "recBUILD",
          name: "Julia Johnson",
          status: "building",
          reportRecipientsTo: null,
        }),
      ],
      [report({ id: "recLAUNCH", siteId: "recBUILD", reportType: "Launch", approvedToSend: true })],
      {},
      BASE,
      NOW,
    );
    const preflight = allItems(m).filter((it) => it.kind === "preflight");
    expect(preflight.map((it) => [it.key, it.siteName, it.severity, it.url])).toEqual([
      ["preflight:recLAUNCH:approved", "Julia Johnson", "critical", `${BASE}/s/julia-johnson`],
    ]);
    expect(preflight[0]!.title).not.toContain("site-not-found");
  });

  it("still raises site-not-found for a report whose site id matches no row", () => {
    const m = buildCockpitModel(
      [site({ id: "recLIVE", name: "Live Co", status: "maintained" })],
      [report({ id: "recORPHAN", siteId: "recGHOST", approvedToSend: true })],
      {},
      BASE,
      NOW,
    );
    expect(siteNotFound(m).map((it) => [it.key, it.siteName, it.severity])).toEqual([
      ["preflight:recORPHAN:approved", "(unlinked site)", "critical"],
    ]);
  });
});

describe("buildCockpitModel", () => {
  it("only includes Status-visible sites (maintenance or launch period)", () => {
    const m = buildCockpitModel(
      [
        site({ id: "a", name: "Maintained", status: "maintained" }),
        site({ id: "b", name: "Launching", status: "launching" }),
        site({ id: "c", name: "Hosted", status: "hosted-only" }),
        site({ id: "d", name: "Deprecated", status: "archived" }),
        site({ id: "e", name: "NoStatus", status: null }),
        site({ id: "f", name: "Old Legacy", status: "archived" }),
      ],
      [],
      {},
      BASE,
      NOW,
    );
    expect(m.cards.map((c) => c.site.name).sort()).toEqual(["Launching", "Maintained"]);
  });

  it("lists archived (legacy/deprecated) rows on model.archived, A-Z, never as cards", () => {
    const m = buildCockpitModel(
      [
        site({ id: "l", name: "Old Legacy", status: "archived", statusRaw: "legacy" }),
        site({ id: "d", name: "Dead", status: "archived", statusRaw: "deprecated" }),
        site({ id: "a", name: "Maintained", status: "maintained" }),
      ],
      [],
      {},
      BASE,
      NOW,
    );
    expect(m.cards.map((c) => c.site.name)).toEqual(["Maintained"]);
    // `status` on an OffFleetSiteEntry is the RAW cell: the lane mirrors the
    // column, and `legacy`/`deprecated` are the one pair the canonical
    // vocabulary merges. Reporting both as "archived" would make the fleet's 7
    // legacy and 5 deprecated rows indistinguishable from each other.
    expect(m.archived).toEqual([
      { name: "Dead", slug: "dead", status: "deprecated" },
      { name: "Old Legacy", slug: "old-legacy", status: "legacy" },
    ]);
    // Archived statuses are RECOGNIZED — they never read as typos.
    expect(m.unrecognizedStatus).toEqual([]);
    expect(buildNeedsYouFeed(m)).toEqual([]);
  });

  it("surfaces a typo'd Status as an amber watch row instead of silently vanishing it", () => {
    const m = buildCockpitModel(
      [
        site({ id: "t", name: "Typo Site", status: "maintenence " as WebsiteRow["status"] }),
        site({ id: "a", name: "Maintained", status: "maintained" }),
      ],
      [],
      {},
      BASE,
      NOW,
    );
    expect(m.cards.map((c) => c.site.name)).toEqual(["Maintained"]);
    expect(m.unrecognizedStatus).toEqual([
      { siteId: "t", name: "Typo Site", slug: "typo-site", status: "maintenence " },
    ]);
    expect(m.archived).toEqual([]);
    const feed = buildNeedsYouFeed(m);
    const row = feed.find((r) => r.siteName === "Typo Site")!;
    expect(row.group).toBe("watch");
    expect(row.url).toBe("/s/typo-site");
    expect(row.reasons.join(" ")).toContain('Status "maintenence "');
  });

  it("tiers a vuln site as attention and a clean site as healthy", () => {
    const m = buildCockpitModel(
      [
        site({ id: "a", name: "Bad", securityVulnsCritical: 2, securityVulnsHigh: 1 }),
        site({ id: "b", name: "Good" }),
      ],
      [],
      escalated("a"),
      BASE,
      NOW,
    );
    const bad = m.cards.find((c) => c.site.name === "Bad")!;
    const good = m.cards.find((c) => c.site.name === "Good")!;
    expect(bad.tier).toBe("attention");
    expect(bad.items).toHaveLength(1);
    expect(good.tier).toBe("healthy");
    expect(m.summary).toMatchObject({ broken: 0, attention: 1, healthy: 1, criticalHighVulns: 3 });
  });

  it("surfaces bounced lead notifications as a CRITICAL item (notify-bounce wiring)", () => {
    const m = buildCockpitModel(
      [site({ id: "a", name: "Espada" }), site({ id: "b", name: "Fine" })],
      [],
      {},
      BASE,
      NOW,
      [],
      [],
      new Map([["a", { total: 4, permanent: 4 }]]),
    );
    const espada = m.cards.find((c) => c.site.name === "Espada")!;
    expect(espada.tier).toBe("broken");
    expect(espada.items.map((i) => i.key)).toContain("notify-bounce:a");
    const item = espada.items.find((i) => i.kind === "notify-bounce")!;
    expect(item.severity).toBe("critical");
    expect(item.metric).toBe(4);
    expect(m.cards.find((c) => c.site.name === "Fine")!.tier).toBe("healthy");
  });

  it("emits no notify-bounce item when the counts map is omitted (libSQL blip default)", () => {
    const m = buildCockpitModel([site({ id: "a", name: "Espada" })], [], {}, BASE, NOW);
    expect(m.cards[0]!.items.some((i) => i.kind === "notify-bounce")).toBe(false);
  });

  it("surfaces a dead-lettered lead as a CRITICAL item on its site's card (#645)", () => {
    // The collector keys by SLUG; the cockpit groups by siteName. A dead letter
    // for a site the fleet knows resolves to that site's card.
    const m = buildCockpitModel(
      [site({ id: "a", name: "Espada" }), site({ id: "b", name: "Fine" })],
      [],
      {},
      BASE,
      NOW,
      [],
      [],
      new Map(),
      new Map([["espada", 2]]),
    );
    const espada = m.cards.find((c) => c.site.name === "Espada")!;
    expect(espada.tier).toBe("broken");
    const item = espada.items.find((i) => i.kind === "deadletter")!;
    expect(item).toMatchObject({ key: "deadletter:espada", severity: "critical", metric: 2 });
    expect(m.cards.find((c) => c.site.name === "Fine")!.tier).toBe("healthy");
  });

  describe("OD 87: a known site's dead letter waits two replay cycles", () => {
    // NOW is 2026-06-11T12:00Z. The hold runs 12 h from the oldest unreplayed row.
    const model = (oldest: string) =>
      buildCockpitModel(
        [site({ id: "a", name: "Espada" })],
        [],
        {},
        BASE,
        NOW,
        [],
        [],
        new Map(),
        new Map([["espada", 2]]),
        new Map([["espada", oldest]]),
      );

    it("aged 11 h 59 m: off the card and out of the Needs-you feed", () => {
      const m = model("2026-06-11T00:01:00.000Z");
      expect(m.cards[0]!.tier).toBe("healthy");
      expect(m.cards[0]!.items.some((i) => i.kind === "deadletter")).toBe(false);
      expect(buildNeedsYouFeed(m)).toEqual([]);
    });

    it("an archived site's dead letter is held too, and alarms by its own name, not as NO fleet site", () => {
      // Replay places a lead by getSiteBySlug, which ignores status, so the cockpit
      // resolves dead-letter slugs against the whole roster, as the digest does.
      const archived = (oldest: string) =>
        buildCockpitModel(
          [
            site({ id: "a", name: "Espada" }),
            site({ id: "z", name: "Gone Co", status: "archived" }),
          ],
          [],
          {},
          BASE,
          NOW,
          [],
          [],
          new Map(),
          new Map([["gone-co", 1]]),
          new Map([["gone-co", oldest]]),
        );
      const held = archived("2026-06-11T00:01:00.000Z");
      expect(held.cardless!.map((i) => [i.siteName, i.waiting])).toEqual([["Gone Co", true]]);
      expect(buildCockpitView(held, NOW).cardless).toEqual([]);
      // Beside an unknown slug that is due, the lane counts only the due one.
      const mixed = buildCockpitModel(
        [site({ id: "a", name: "Espada" }), site({ id: "z", name: "Gone Co", status: "archived" })],
        [],
        {},
        BASE,
        NOW,
        [],
        [],
        new Map(),
        new Map([
          ["gone-co", 1],
          ["ghost-co", 1],
        ]),
        new Map([["gone-co", "2026-06-11T00:01:00.000Z"]]),
      );
      const lane = buildCockpitView(mixed, NOW).cardless;
      // A slug no site owns is never linked: it has no page.
      expect(lane.map((i) => [i.siteName, i.href])).toEqual([["(unknown site: ghost-co)", null]]);
      const due = archived("2026-06-11T00:00:00.000Z");
      expect(due.cardless!.map((i) => [i.siteName, i.waiting])).toEqual([["Gone Co", undefined]]);
      expect(due.cardless![0]!.title).not.toMatch(/NO fleet site/);
      // An archived site still has its page (getSiteBySlug ignores status).
      expect(buildCockpitView(due, NOW).cardless.map((i) => [i.siteName, i.href])).toEqual([
        ["Gone Co", `${BASE}/s/gone-co`],
      ]);
      // Only a dead letter links: another kind on no card, carrying a url, is not
      // known to have a page behind it (an "(unlinked site)" preflight, say).
      const other = {
        ...due,
        cardless: [
          ...due.cardless!,
          {
            key: "preflight:x",
            kind: "preflight" as const,
            siteName: "(unlinked site)",
            title: "preflight failed",
            url: `${BASE}/s/unlinked`,
            severity: "warning" as const,
            metric: 1,
          },
        ],
      };
      expect(buildCockpitView(other, NOW).cardless.map((i) => [i.siteName, i.href])).toEqual([
        ["Gone Co", `${BASE}/s/gone-co`],
        ["(unlinked site)", null],
      ]);
    });

    it("holds a dead letter on any site without a card, not only an archived one", () => {
      // isDashboardVisible is {maintained, launching}; a building site has no card
      // either, and replay places its leads all the same.
      const m = buildCockpitModel(
        [site({ id: "a", name: "Espada" }), site({ id: "b", name: "New Co", status: "building" })],
        [],
        {},
        BASE,
        NOW,
        [],
        [],
        new Map(),
        new Map([["new-co", 1]]),
        new Map([["new-co", "2026-06-11T00:01:00.000Z"]]),
      );
      expect(m.cardless!.map((i) => [i.siteName, i.waiting])).toEqual([["New Co", true]]);
    });

    it("where an archived row's name gives a visible site's slug, the visible site keeps it", () => {
      const m = buildCockpitModel(
        [site({ id: "a", name: "Espada" }), site({ id: "z", name: "ESPADA", status: "archived" })],
        [],
        {},
        BASE,
        NOW,
        [],
        [],
        new Map(),
        new Map([["espada", 2]]),
        new Map([["espada", "2026-06-10T08:00:00.000Z"]]),
      );
      const card = m.cards.find((c) => c.site.name === "Espada")!;
      expect(card.tier).toBe("broken");
      expect(card.items.map((i) => i.key)).toContain("deadletter:espada");
      expect(m.cardless ?? []).toEqual([]);
    });

    it("aged 12 h: CRITICAL on the card and in the feed, with the age in the title", () => {
      const m = model("2026-06-11T00:00:00.000Z");
      expect(m.cards[0]!.tier).toBe("broken");
      const item = m.cards[0]!.items.find((i) => i.kind === "deadletter")!;
      expect(item.severity).toBe("critical");
      expect(item.title).toMatch(/^2 leads dead-lettered, the oldest not replayed for 12 h/);
      expect(buildNeedsYouFeed(m).map((f) => f.siteName)).toEqual(["Espada"]);
    });
  });

  it("emits no deadletter item when the counts map is omitted (libSQL blip default)", () => {
    const m = buildCockpitModel([site({ id: "a", name: "Espada" })], [], {}, BASE, NOW);
    expect(m.cards[0]!.items.some((i) => i.kind === "deadletter")).toBe(false);
  });

  it("pierces the pre-launch mute — a dropped lead is never expected noise (#645)", () => {
    // A 'launching' site mutes expected pre-launch conditions. A lead that
    // reached nobody is not one of them, and pre-launch is exactly when a site's
    // Turso row is most likely to be half-created.
    const m = buildCockpitModel(
      [site({ id: "p", name: "Pre Launch", status: "launching" })],
      [],
      {},
      BASE,
      NOW,
      [],
      [],
      new Map(),
      new Map([["pre-launch", 1]]),
    );
    expect(m.cards[0]!.tier).toBe("broken");
    expect(m.cards[0]!.items.map((i) => i.kind)).toContain("deadletter");
  });

  it("mutes a 'launch period' site with only pre-launch noise, filtering it off the card", () => {
    const m = buildCockpitModel(
      [
        site({
          id: "p",
          name: "Launching",
          status: "launching",
          pScore: 60, // sub-floor Lighthouse — expected early, warning severity
          deployStatus: "error", // errored deploy — expected pre-launch
        }),
      ],
      [],
      {},
      BASE,
      NOW,
    );
    const card = m.cards.find((c) => c.site.name === "Launching")!;
    expect(card.tier).toBe("pre-launch");
    expect(card.items).toEqual([]); // muted noise never reaches the chips
    expect(m.summary.broken).toBe(0);
    expect(m.summary.preLaunch).toBe(1);
    // A still-muted pre-launch card must never surface as "needs you".
    const feed = buildNeedsYouFeed(m);
    expect(feed.some((r) => r.siteName === "Launching")).toBe(false);
  });

  it("a pre-exhaustion critical vuln does NOT pierce the pre-launch mute (Renovate is on it)", () => {
    // The operator only hears about a vuln once auto-fix is exhausted — a day-zero
    // critical CVE alone must not re-alarm a pre-launch site while the fleet is
    // still self-patching it. (The exhausted case pierces — next test.)
    const m = buildCockpitModel(
      [
        site({
          id: "p",
          name: "Launching",
          status: "launching",
          securityVulnsCritical: 2, // critical, but auto-fix has not been exhausted
        }),
      ],
      [],
      {},
      BASE,
      NOW,
    );
    const card = m.cards.find((c) => c.site.name === "Launching")!;
    expect(card.tier).toBe("pre-launch");
    expect(m.summary.broken).toBe(0);
    expect(m.summary.preLaunch).toBe(1);
    const feed = buildNeedsYouFeed(m);
    expect(feed.some((r) => r.siteName === "Launching")).toBe(false);
  });

  it("an EXHAUSTED vuln on a launch-period site pierces the mute into the attention band, critical-first (P1-78b)", () => {
    const m = buildCockpitModel(
      [
        site({
          id: "p",
          name: "Launching",
          status: "launching",
          securityVulnsCritical: 2,
          securityAutoFixAttempts: 3, // auto-fix exhausted → hard break
        }),
      ],
      [],
      {},
      BASE,
      NOW,
    );
    expect(m.cards.find((c) => c.site.name === "Launching")!.tier).toBe("attention");
    const feed = buildNeedsYouFeed(m);
    const row = feed.find((r) => r.siteName === "Launching")!;
    expect(row.group).toBe("attention");
    expect(row.hasCritical).toBe(true);
  });

  it("CI red pierces the pre-launch mute and the card carries ONLY the piercing item", () => {
    const m = buildCockpitModel(
      [
        site({
          id: "p",
          name: "Launching",
          status: "launching",
          defaultBranchCi: "failing", // factory's githubSignalsAt default is fresh
          pScore: 60, // sub-floor noise — stays filtered off the card
        }),
      ],
      [],
      {},
      BASE,
      NOW,
    );
    const card = m.cards.find((c) => c.site.name === "Launching")!;
    expect(card.tier).toBe("attention");
    expect(card.items).toHaveLength(1);
    expect(card.items[0]!.kind).toBe("ci");
  });

  it("tags items NEW/WORSE from the prior snapshot but never returns a written snapshot", () => {
    const prior: DigestSnapshot = { "vuln:a": { metric: 1, firstFlaggedAt: "2026-06-01" } };
    const m = buildCockpitModel(
      [site({ id: "a", name: "Bad", securityVulnsCritical: 3, securityVulnsHigh: 0 })], // metric 3 > prior 1
      [],
      prior,
      BASE,
      NOW,
    );
    expect(m.cards[0]!.items[0]!.status).toBe("worse");
    // model has no `next`/snapshot field — read-only contract
    expect((m as Record<string, unknown>).next).toBeUndefined();
  });

  it("sorts attention worst-first: critical before warning, then higher total metric", () => {
    const m = buildCockpitModel(
      [
        site({ id: "a", name: "WarnOnly", securityVulnsCritical: 0, securityVulnsHigh: 5 }),
        site({ id: "b", name: "CritLow", securityVulnsCritical: 1, securityVulnsHigh: 0 }),
        site({ id: "c", name: "CritHigh", securityVulnsCritical: 4, securityVulnsHigh: 0 }),
      ],
      [],
      escalated("a", "b", "c"),
      BASE,
      NOW,
    );
    const attn = m.cards.filter((c) => c.tier === "attention").map((c) => c.site.name);
    expect(attn).toEqual(["CritHigh", "CritLow", "WarnOnly"]);
  });

  it("orders tiers attention → watch → healthy, alphabetical within watch/healthy", () => {
    const m = buildCockpitModel(
      [
        site({ id: "h2", name: "Zeta" }),
        site({ id: "h1", name: "Alpha" }),
        site({ id: "w", name: "Mid", pScore: 80 }),
        site({ id: "a", name: "Bad", securityVulnsCritical: 1 }),
      ],
      [],
      escalated("a"),
      BASE,
      NOW,
    );
    expect(m.cards.map((c) => c.tier)).toEqual(["attention", "watch", "healthy", "healthy"]);
    expect(m.cards.map((c) => c.site.name)).toEqual(["Bad", "Mid", "Alpha", "Zeta"]);
  });

  it("builds pending entries from draft-ready∧¬approved∧¬sent reports, resolving the site name", () => {
    const m = buildCockpitModel(
      [site({ id: "recSITE", name: "Acme Co" })],
      [
        report({ id: "r1", siteId: "recSITE", period: "2026-05" }),
        report({ id: "r2", siteId: "recSITE", approvedToSend: true }), // already approved → excluded
        report({ id: "r3", siteId: "recSITE", sentAt: "2026-05-02" }), // already sent → excluded
      ],
      {},
      BASE,
      NOW,
    );
    expect(m.pending).toEqual([
      {
        reportId: "r1",
        siteId: "recSITE",
        siteName: "Acme Co",
        slug: "acme-co",
        reportType: "Maintenance",
        period: "2026-05",
      },
    ]);
    expect(m.summary.pending).toBe(1);
  });

  it("counts lighthouse-below-floor and delivery failures in the summary", () => {
    const m = buildCockpitModel(
      [site({ id: "a", name: "Slow", pScore: 60, bpScore: 50 })],
      [report({ id: "rb", siteId: "a", deliveryStatus: "bounced" })],
      {},
      BASE,
      NOW,
    );
    expect(m.summary.lighthouseBelowFloor).toBe(2); // pScore + bpScore both < 75
    expect(m.summary.deliveryFailures).toBe(1);
  });
});

describe("assignTier — structured watchSignals", () => {
  it("tags 'lighthouse' for a watch-band score and 'stale' for an old commit", () => {
    const both = assignTier(site({ pScore: 80, lastCommitAt: "2026-01-01T00:00:00Z" }), [], NOW);
    expect(both.watchSignals).toContain("lighthouse");
    expect(both.watchSignals).toContain("stale");
  });

  it("is empty for attention and healthy sites with no watch condition", () => {
    expect(assignTier(site(), [item()], NOW).watchSignals).toEqual([]);
    expect(assignTier(site(), [], NOW).watchSignals).toEqual([]);
  });

  it("puts a maintenance site still on *.netlify.app (no custom domain) on Setup, not Watch", () => {
    const r = assignTier(
      site({ status: "maintained", url: "https://vineyard-custom-homes.netlify.app" }),
      [],
      NOW,
    );
    expect(r.tier).toBe("healthy");
    expect(r.watchSignals).not.toContain("no-domain");
    expect(r.setup.map((i) => i.signal)).toEqual(["no-domain"]);
  });

  it("does NOT flag a maintenance site that has a custom domain", () => {
    const r = assignTier(site({ status: "maintained", url: "https://acme.example.com" }), [], NOW);
    expect(r.setup.map((i) => i.signal)).not.toContain("no-domain");
  });

  it("does NOT flag a launch-period site on *.netlify.app (no domain is expected pre-launch)", () => {
    const r = assignTier(site({ status: "launching", url: "https://espada.netlify.app" }), [], NOW);
    expect(r.setup).toEqual([]);
    expect(r.watchSignals).not.toContain("no-domain");
  });
});

// #941. The watch filter chips key off `watchSignals`, and the attention short-circuit
// used to return it empty, so a broken site dropped out of every launch-completeness
// chip it belonged under. Every earlier filter test built a site whose only condition
// was the one under test, so no test mixed tiers.
describe("assignTier — an attention site still carries its watch tags (#941)", () => {
  it("an attention item keeps tier 'attention' on a site with a Setup gap, and the gap stays on Setup (#672 step 2)", () => {
    const r = assignTier(site({ status: "maintained", ga4PropertyId: null }), [item()], NOW);
    expect(r.tier).toBe("attention");
    expect(r.setup.map((i) => i.signal)).toEqual(["no-analytics"]);
    expect(r.watchSignals).toEqual([]);
    // Tier-scoped fields stay empty: the card is not on Watch, and nothing that
    // reads watchReasons (Needs-you feed, verdict, chips) may treat it as if it were.
    expect(r.watchReasons).toEqual([]);
    expect(r.watchAcceptKeys).toEqual([]);
    expect(r.acceptedReasons).toEqual([]);
  });

  it("an attention item keeps tier 'attention' and tags a stale repo", () => {
    const r = assignTier(site({ lastCommitAt: "2026-04-01T00:00:00Z" }), [item()], NOW);
    expect(r.tier).toBe("attention");
    expect(r.watchSignals).toEqual(["stale"]);
    expect(r.watchReasons).toEqual([]);
  });

  it("a confirmed Turnstile fail keeps tier 'attention' and tags turnstile-unverified", () => {
    // The fresh "fail" arrives as a CRITICAL item; the watch candidate still sees the
    // flag + "fail" widget and contributes its tag, never a watch reason.
    const r = assignTier(
      site({ requireTurnstile: true, turnstileWidget: "fail" }),
      [item({ key: "turnstile:recSITE", kind: "turnstile" })],
      NOW,
    );
    expect(r.tier).toBe("broken");
    expect(r.watchSignals).toEqual(["turnstile-unverified"]);
    expect(r.watchReasons).toEqual([]);
  });

  it("a failed deploy keeps tier 'broken' and a Setup gap stays on Setup", () => {
    const r = assignTier(
      site({ status: "maintained", url: "https://acme.netlify.app", deployStatus: "error" }),
      [item({ key: "deploy:recSITE", kind: "deploy", severity: "warning" })],
      NOW,
    );
    expect(r.tier).toBe("broken");
    expect(r.setup.map((i) => i.signal)).toEqual(["no-domain"]);
    expect(r.watchSignals).toEqual([]);
    expect(r.watchReasons).toEqual([]);
  });

  it("an accepted watch condition is not tagged on an attention site either", () => {
    const r = assignTier(
      site({
        status: "maintained",
        ga4PropertyId: null,
        acceptedWatchConditions: ["no analytics"],
      }),
      [item()],
      NOW,
    );
    expect(r.tier).toBe("attention");
    expect(r.watchSignals).toEqual([]);
    expect(r.setup).toEqual([]);
  });

  it("buildCockpitModel: the attention site carries its Setup gap but is counted only as attention", () => {
    const m = buildCockpitModel(
      [
        // Reddoor's shape: a genuine break plus a launch-completeness gap.
        site({
          id: "r",
          name: "Broken",
          defaultBranchCi: "failing",
          searchConsoleOutcome: "no-property",
          searchConsoleCheckedAt: "2026-06-01T09:00:00Z",
        }),
        site({ id: "h", name: "Fine" }),
      ],
      [],
      {},
      BASE,
      NOW,
    );
    const broken = m.cards.find((c) => c.site.name === "Broken")!;
    expect(broken.tier).toBe("attention");
    expect(broken.setup?.map((i) => i.signal)).toEqual(["search-console-no-property"]);
    expect(broken.watchReasons).toEqual([]);
    expect(m.summary).toMatchObject({ broken: 0, attention: 1, watch: 0, healthy: 1 });
    expect(m.cards.filter((c) => (c.setup ?? []).length > 0)).toHaveLength(1);
    const feed = buildNeedsYouFeed(m);
    expect(feed).toHaveLength(1);
    expect(feed[0]!.group).toBe("attention");
    expect(feed[0]!.reasons.some((r) => r.startsWith("Search Console"))).toBe(false);
  });
});

describe("buildCockpitModel — GitHub signals (slice 2b)", () => {
  it("tiers a day-one Renovate-failing site as watch and a CI-red site as attention, and counts them (P1-78b)", () => {
    const m = buildCockpitModel(
      [
        site({ id: "a", name: "Reno", renovateFailingCis: 2 }),
        site({ id: "b", name: "CiRed", defaultBranchCi: "failing" }),
      ],
      [],
      {},
      BASE,
      NOW,
    );
    expect(m.cards.find((c) => c.site.name === "Reno")!.tier).toBe("watch");
    expect(m.cards.find((c) => c.site.name === "CiRed")!.tier).toBe("attention");
    expect(m.summary).toMatchObject({
      renovateFailing: 2,
      ciRed: 1,
      broken: 0,
      attention: 1,
      watch: 1,
    });
  });

  it("uses lastCommitAt (not audit age) for Watch staleness; null commit is not stale", () => {
    const stale = buildCockpitModel(
      [site({ id: "s", name: "Stale", lastCommitAt: "2026-01-01T00:00:00Z" })],
      [],
      {},
      BASE,
      NOW,
    );
    expect(stale.cards[0]!.tier).toBe("watch");
    expect(stale.cards[0]!.watchSignals).toContain("stale");

    const noCommit = buildCockpitModel(
      [site({ id: "n", name: "NoCommit", lastCommitAt: null })],
      [],
      {},
      BASE,
      NOW,
    );
    expect(noCommit.cards[0]!.tier).toBe("healthy");
  });

  it("counts auto-fix-stuck sites in the summary", () => {
    const m = buildCockpitModel(
      [
        site({ id: "rS", name: "Stuck", securityVulnsCritical: 1, securityAutoFixAttempts: 3 }),
        site({ id: "rF", name: "Fresh", securityVulnsCritical: 1, securityAutoFixAttempts: 1 }),
      ],
      [],
      {},
      BASE,
      NOW,
    );
    expect(m.summary.autoFixStuck).toBe(1);
  });
});

function healthyCard(name: string, lastLighthouseAuditAt: string | null): SiteCard {
  return {
    site: makeWebsiteRow({ name, lastLighthouseAuditAt }),
    tier: "healthy",
    items: [],
    watchReasons: [],
    watchSignals: [],
    acceptedReasons: [],
  };
}

describe("fleetLastAuditedAt", () => {
  it("returns null for no cards", () => {
    expect(fleetLastAuditedAt([])).toBeNull();
  });
  it("returns null when every card has no audit timestamp", () => {
    expect(fleetLastAuditedAt([healthyCard("A", null), healthyCard("B", null)])).toBeNull();
  });
  it("returns the most recent ISO timestamp", () => {
    const cards = [
      healthyCard("A", "2026-06-20T10:00:00Z"),
      healthyCard("B", "2026-06-24T09:00:00Z"),
      healthyCard("C", null),
    ];
    expect(fleetLastAuditedAt(cards)).toBe("2026-06-24T09:00:00Z");
  });
  it("skips unparseable timestamps", () => {
    const cards = [healthyCard("A", "not-a-date"), healthyCard("B", "2026-06-01T00:00:00Z")];
    expect(fleetLastAuditedAt(cards)).toBe("2026-06-01T00:00:00Z");
  });
});

const ZERO_SUMMARY: CockpitSummary = {
  broken: 0,
  attention: 0,
  watch: 0,
  healthy: 0,
  preLaunch: 0,
  criticalHighVulns: 0,
  lighthouseBelowFloor: 0,
  deliveryFailures: 0,
  renovateFailing: 0,
  ciRed: 0,
  autoFixStuck: 0,
  pending: 0,
  newSubmissions: 0,
};

function feedModel(over: Partial<CockpitModel>): CockpitModel {
  return { summary: ZERO_SUMMARY, cards: [], pending: [], submissions: [], ...over };
}
function attnCard(name: string, items: AttentionItem[]): SiteCard {
  return {
    site: makeWebsiteRow({ id: "rec" + name, name }),
    tier: "broken",
    items,
    watchReasons: [],
    watchSignals: [],
    acceptedReasons: [],
  };
}
function watchCard(name: string, reasons: string[]): SiteCard {
  return {
    site: makeWebsiteRow({ id: "rec" + name, name }),
    tier: "watch",
    items: [],
    watchReasons: reasons,
    watchSignals: ["lighthouse"],
    acceptedReasons: [],
  };
}
function vuln(
  name: string,
  opts: { exhausted?: boolean; severity?: "critical" | "warning" } = {},
): AttentionItem {
  return {
    key: "vuln:" + name,
    kind: "vuln",
    siteName: name,
    title: (opts.severity ?? "critical") + " vuln",
    severity: opts.severity ?? "critical",
    metric: 1,
    autoFixExhausted: opts.exhausted ?? false,
  };
}
function ci(name: string): AttentionItem {
  return {
    key: "ci:" + name,
    kind: "ci",
    siteName: name,
    title: "CI red",
    severity: "critical",
    metric: 1,
  };
}
function delivery(name: string): AttentionItem {
  return {
    key: "delivery:" + name,
    kind: "delivery",
    siteName: name,
    title: "reports failing to send",
    severity: "warning",
    metric: 1,
  };
}
function pending(name: string, reportType = "Maintenance", period = "2026-Q2"): PendingEntry {
  return {
    reportId: "r-" + name,
    siteId: "rec" + name,
    siteName: name,
    slug: siteSlug(name),
    reportType: reportType as PendingEntry["reportType"],
    period,
  };
}

describe("buildNeedsYouFeed", () => {
  it("returns [] for an empty model", () => {
    expect(buildNeedsYouFeed(feedModel({}))).toEqual([]);
  });
  it("collapses multiple broken items of one site into a single row", () => {
    const feed = buildNeedsYouFeed(
      feedModel({ cards: [attnCard("Acme", [ci("Acme"), delivery("Acme")])] }),
    );
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({
      group: "broken",
      siteName: "Acme",
      url: "/s/" + siteSlug("Acme"),
    });
    expect(feed[0]!.reasons).toEqual(["CI red", "reports failing to send"]);
  });
  it("a vuln that reaches the card is Attention, exhausted or not, never a red card in the watch group (P1-78b)", () => {
    for (const exhausted of [false, true]) {
      const v = vuln("Acme", { exhausted });
      const tier = assignTier(site({ name: "Acme" }), [v], NOW).tier;
      expect(tier).toBe("attention");
      const feed = buildNeedsYouFeed(feedModel({ cards: [{ ...attnCard("Acme", [v]), tier }] }));
      expect(feed).toHaveLength(1);
      expect(feed[0]!.group).toBe("attention");
    }
  });
  it("keeps a hard-broken site broken and still names its escalated vuln", () => {
    const feed = buildNeedsYouFeed(
      feedModel({ cards: [attnCard("Acme", [ci("Acme"), vuln("Acme", { exhausted: false })])] }),
    );
    expect(feed).toHaveLength(1);
    expect(feed[0]!.group).toBe("broken");
    expect(feed[0]!.reasons).toEqual(["CI red", "critical vuln"]);
  });
  it("sorts a broken row with an escalated critical vuln among the critical rows", () => {
    const feed = buildNeedsYouFeed(
      feedModel({
        cards: [
          attnCard("Zeta", [delivery("Zeta"), vuln("Zeta", { exhausted: false })]),
          attnCard("Beta", [delivery("Beta")]),
        ],
      }),
    );
    expect(feed.map((f) => [f.siteName, f.hasCritical])).toEqual([
      ["Zeta", true],
      ["Beta", false],
    ]);
  });
  it("sorts a critical attention row above an older warning one (#1773)", () => {
    const criticalToday = {
      ...delivery("Zeta"),
      title: "critical preflight",
      severity: "critical" as const,
      firstFlaggedAt: "2026-06-11",
    };
    const warningOld = { ...delivery("Beta"), firstFlaggedAt: "2026-05-01" };
    const feed = buildNeedsYouFeed(
      feedModel({
        cards: [
          { ...attnCard("Beta", [warningOld]), tier: "attention" },
          { ...attnCard("Zeta", [criticalToday]), tier: "attention" },
        ],
      }),
    );
    expect(feed.map((f) => [f.siteName, f.group, f.hasCritical])).toEqual([
      ["Zeta", "attention", true],
      ["Beta", "attention", false],
    ]);
  });
  it("keeps the age order inside Attention when neither row is critical (#1773)", () => {
    const newer = { ...delivery("Zeta"), firstFlaggedAt: "2026-06-11" };
    const older = { ...delivery("Beta"), firstFlaggedAt: "2026-05-01" };
    const feed = buildNeedsYouFeed(
      feedModel({
        cards: [
          { ...attnCard("Zeta", [newer]), tier: "attention" },
          { ...attnCard("Beta", [older]), tier: "attention" },
        ],
      }),
    );
    expect(feed.map((f) => f.siteName)).toEqual(["Beta", "Zeta"]);
  });
  it("merges a broken site's pending report into the same broken row", () => {
    const feed = buildNeedsYouFeed(
      feedModel({
        cards: [attnCard("Acme", [ci("Acme")])],
        pending: [pending("Acme")],
      }),
    );
    expect(feed).toHaveLength(1);
    expect(feed[0]!.group).toBe("broken");
    expect(feed[0]!.reasons).toEqual(["CI red", "Maintenance 2026-Q2 ready"]);
  });
  it("a watch site with a pending report collapses to one watch row (worst band wins)", () => {
    const feed = buildNeedsYouFeed(
      feedModel({ cards: [watchCard("Delta", ["Performance 70"])], pending: [pending("Delta")] }),
    );
    expect(feed).toHaveLength(1);
    expect(feed[0]!.group).toBe("watch");
    expect(feed[0]!.reasons).toEqual(["Performance 70", "Maintenance 2026-Q2 ready"]);
  });
  it("surfaces an approval on an otherwise-healthy site", () => {
    const feed = buildNeedsYouFeed(feedModel({ pending: [pending("Beta")] }));
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ group: "approval", siteName: "Beta" });
    expect(feed[0]!.reasons).toEqual(["Maintenance 2026-Q2 ready"]);
  });
  it("surfaces a watch-tier site as watch", () => {
    const feed = buildNeedsYouFeed(feedModel({ cards: [watchCard("Gamma", ["Performance 68"])] }));
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ group: "watch", siteName: "Gamma" });
    expect(feed[0]!.reasons).toEqual(["Performance 68"]);
  });
  it("orders broken → watch → approval, critical-first within broken, then by name", () => {
    const feed = buildNeedsYouFeed(
      feedModel({
        cards: [
          watchCard("Zeta", ["SEO 80"]),
          attnCard("Delta", [delivery("Delta")]),
          attnCard("Apex", [ci("Apex")]),
        ],
        pending: [pending("Yara")],
      }),
    );
    expect(feed.map((f) => f.siteName)).toEqual(["Apex", "Delta", "Zeta", "Yara"]);
    expect(feed.map((f) => f.group)).toEqual(["broken", "broken", "watch", "approval"]);
  });
});

// #2178: "Acme Co" and "Acme-Co" both slug to `acme-co`. Keyed by slug, they shared one
// Needs-you row, so both read the certificate's reason. Keyed by site id they are two rows.
describe("buildNeedsYouFeed — two sites whose names slug alike are two rows (#2178)", () => {
  const CERT_10 = { certDaysRemaining: 10, domainCheckedAt: NOW.toISOString() };
  const model = () =>
    buildCockpitModel(
      [
        site({ id: "recCO", name: "Acme Co", ...CERT_10 }),
        site({
          id: "recDASH",
          name: "Acme-Co",
          a11yViolations: 4,
          a11yRoutesTotal: 3,
          a11yRoutesScanned: 3,
          a11yCheckedAt: NOW.toISOString(),
        }),
        site({ id: "recCTRL", name: "Control", ...CERT_10 }),
      ],
      [],
      {},
      BASE,
      NOW,
    );

  it("premise: both slug alike, and both are cards with items of their own", () => {
    expect(siteSlug("Acme Co")).toBe(siteSlug("Acme-Co"));
    const m = model();
    const items = (id: string) => m.cards.find((c) => c.site.id === id)!.items.map((i) => i.title);
    expect(items("recCO").join(" ")).toContain("TLS certificate");
    expect(items("recDASH").join(" ")).not.toContain("TLS certificate");
    expect(items("recDASH").length).toBeGreaterThan(0);
  });

  it("gives each its own row, with its own reasons, and the control site is unchanged", () => {
    const feed = buildNeedsYouFeed(model());
    const row = (id: string) => feed.filter((r) => r.siteId === id);
    expect(row("recCO")).toHaveLength(1);
    expect(row("recDASH")).toHaveLength(1);
    expect(row("recCO")[0]!.siteName).toBe("Acme Co");
    expect(row("recDASH")[0]!.siteName).toBe("Acme-Co");
    expect(row("recCO")[0]!.reasons.join(" ")).toContain("TLS certificate");
    expect(row("recDASH")[0]!.reasons.join(" ")).not.toContain("TLS certificate");
    expect(row("recCTRL")[0]!.reasons).toEqual(row("recCO")[0]!.reasons);
  });

  it("puts a report waiting on a site on that site's row, not its namesake's", () => {
    const m = model();
    m.pending = [
      {
        reportId: "r1",
        siteId: "recDASH",
        siteName: "Acme-Co",
        slug: "acme-co",
        reportType: "Maintenance",
        period: "2026-10",
      },
    ];
    const feed = buildNeedsYouFeed(m);
    expect(feed.find((r) => r.siteId === "recDASH")!.reasons).toContain(
      "Maintenance 2026-10 ready",
    );
    expect(feed.find((r) => r.siteId === "recCO")!.reasons).not.toContain(
      "Maintenance 2026-10 ready",
    );
  });

  it("keeps an unrecognized-status site and its namesake's card on two rows", () => {
    const m = buildCockpitModel(
      [
        site({ id: "recTYPO", name: "Acme Co", status: "maintenence" as WebsiteRow["status"] }),
        site({ id: "recDASH", name: "Acme-Co", ...CERT_10 }),
      ],
      [],
      {},
      BASE,
      NOW,
    );
    const feed = buildNeedsYouFeed(m);
    const typo = feed.filter((r) => r.siteId === "recTYPO");
    const dash = feed.filter((r) => r.siteId === "recDASH");
    expect(typo).toHaveLength(1);
    expect(dash).toHaveLength(1);
    expect(typo[0]!.reasons.join(" ")).toContain("is not a recognized value");
    expect(dash[0]!.reasons.join(" ")).not.toContain("is not a recognized value");
  });
});
