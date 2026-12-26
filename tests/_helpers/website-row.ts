import { watchedDomain } from "../../src/audits/registration.js";
import type { WebsiteRow } from "../../src/fleet/site-row.js";

/**
 * Shared WebsiteRow test factory. Every field of the real `WebsiteRow` type has a
 * sensible nulled/empty default here, so adding a NEW field to `WebsiteRow` only
 * needs THIS factory updated — not the ~8 test files that build site rows.
 *
 * Per-test tweaks come in via `over`; per-file defaults are themselves expressed as
 * an `over` layer at each call site (e.g. `makeWebsiteRow({ id: "rec1", ...over })`),
 * so the merge order is canonical → per-file → per-test, identical to the inline
 * literals these factories replaced.
 */
export function makeWebsiteRow(over: Partial<WebsiteRow> = {}): WebsiteRow {
  const row: WebsiteRow = {
    id: "recSITE",
    name: "Acme Co",
    url: "https://acme.example.com",
    status: "maintained",
    pointOfContact: null,
    maintenanceFreq: "None",
    testingFreq: "None",
    maintenanceFreqRaw: null,
    testingFreqRaw: null,
    maintenanceDay: null,
    testingDay: null,
    planName: null,
    planAddons: [],
    planPeriod: null,
    billingState: null,
    ga4PropertyId: null,
    searchQuery: null,
    searchConsoleProperty: null,
    analyticsSoftFailAt: null,
    gitRepo: null,
    reportRecipientsTo: null,
    reportRecipientsCc: null,
    reddoorContact: null,
    formsFrom: null,
    acceptedWatchConditions: [],
    headerImage: null,
    pScore: null,
    rScore: null,
    bpScore: null,
    seoScore: null,
    lastLighthouseAuditAt: null,
    a11yViolations: null,
    a11yRoutesScanned: null,
    a11yRoutesTotal: null,
    a11yRoutesSkipped: null,
    a11yCheckedAt: null,
    depsDrifted: null,
    depsMajorBehind: null,
    depsOutdated: null,
    depsMajorOutdated: null,
    depsHeldPackages: null,
    securityVulnsCritical: null,
    securityVulnsHigh: null,
    securityVulnsModerate: null,
    securityVulnsLow: null,
    securityAutoFixAttempts: null,
    lastSecurityAuditAt: null,
    securityAdvisories: null,
    certDaysRemaining: null,
    domainCheckedAt: null,
    netlifyId: null,
    deployStatus: null,
    lastDeployAt: null,
    deployLogUrl: null,
    deployCheckedAt: null,
    functionHealth: null,
    cmsReachable: null,
    turnstileWidget: null,
    functionHealthCheckedAt: null,
    crossbrowserOk: null,
    mobileOk: null,
    linksOk: null,
    brokenLinks: null,
    browserCheckedAt: null,
    reachableOk: null,
    unreachablePages: null,
    titleMetaOk: null,
    copyIntro: null,
    copyContact: null,
    copyFooter: null,
    launchedAt: null,
    newsletterWebhook: null,
    formWebhook: null,
    formWebhookTypes: [],
    notifyRouting: null,
    mailchimpApiKey: null,
    mailchimpAudienceId: null,
    requireTurnstile: false,
    renovateFailingCis: null,
    defaultBranchCi: null,
    lastCommitAt: null,
    // Default to a freshly-swept timestamp so the GitHub-signal collectors
    // (collectCiAlerts / collectRenovateAlerts, which now ignore a >3-day-stale
    // sweep) flag the signal fields the factory's callers set. A test exercising
    // the staleness gate overrides this with an old/null value via `over`.
    githubSignalsAt: new Date().toISOString(),
    smokeOk: null,
    lastSmokeAt: null,
    formE2eOk: null,
    formE2eCheckedAt: null,
    // Never swept, which is what every row looks like until the operator adds the
    // three `Prismic Models*` columns. `null` here is "no verdict", NOT "clean" —
    // a factory that defaulted to "pass" would hand every collector test a site
    // that silently claims to match Prismic.
    prismicModels: null,
    prismicModelsCheckedAt: null,
    prismicModelsDrift: null,
    prismicAckUntil: null,
    prismicAckDrift: null,
    urlResolves: null,
    urlStatus: null,
    // P1-78b: the cockpit now runs the roster url probe, whose fleet-wide
    // `url-probe-stale` fires when no row is fresh. A stamp far ahead of every test
    // clock reads as fresh (no verdict), so that alarm stays out of every fixture that
    // is not about it; a test of the probe sets its own stamp.
    urlCheckedAt: "2100-01-01T00:00:00.000Z",
    // R26: the same, for the fleet-wide `registration-unknown`.
    registrationDomain: watchedDomain({
      status: "maintained",
      url: over.url ?? "https://acme.example.com",
    }),
    registrationExpiresAt: "2100-01-01T00:00:00.000Z",
    registrationCheckedAt: "2100-01-01T00:00:00.000Z",
    searchConsoleOutcome: null,
    searchConsoleResolved: null,
    searchConsoleCheckedAt: null,
    lighthouseFailingAudits: null,
    nextMaintenanceAt: null,
    nextTestingAt: null,
    statusRaw: null,
    notifyRoutingRaw: null,
    ...over,
  };
  // `statusRaw` is the literal cell behind `status`. Deriving it keeps
  // every caller self-consistent for free: `makeWebsiteRow({ status: "archived" })`
  // gets the raw value that WOULD produce that status, matching what mapRow
  // hands the dashboard editor. A caller that needs an off-vocabulary raw cell
  // (a typo, or "legacy" specifically) passes `statusRaw` explicitly.
  if (over.statusRaw === undefined) {
    row.statusRaw = row.status;
  }
  // Same idea for `notifyRoutingRaw`: the literal cell behind the parsed routing.
  // A caller that sets `notifyRouting` gets the JSON that WOULD parse to it, so
  // the editor's round-trip fixture is self-consistent without every call site
  // spelling out both. A caller testing a MALFORMED cell (one that parses to
  // null but is not blank) passes `notifyRoutingRaw` explicitly.
  if (over.notifyRoutingRaw === undefined) {
    row.notifyRoutingRaw = row.notifyRouting === null ? null : JSON.stringify(row.notifyRouting);
  }
  return row;
}
