import { createHash } from "node:crypto";
import type { LighthouseScoreWriteback } from "../reports/types.js";
import { canonicalizeStatus } from "./site-status.js";
import { toSearchConsoleOutcome, type SearchConsoleOutcome } from "./search-console-evidence.js";
import {
  trimToNull,
  parseNotifyRouting,
  toFrequency,
  toVerdict,
  toPrismicModelsVerdict,
  SEVERITY_RANK,
  parseA11ySkippedRoutes,
  parseStoredPackageList,
  parseSecurityAdvisories,
  parseSecurityLockfileAudit,
  type WebsiteRow,
  type PrismicModelsVerdict,
  type SecurityAdvisory,
  type A11ySkippedRoute,
  type SecurityLockfileAudit,
} from "./site-row.js";

// The site-row model and its pure coercers live in src/fleet/site-row.ts since
// #539 Phase 6 step 1 (#646) — they run on Turso reads too. Re-exported so every
// existing import from this module resolves unchanged.
export {
  siteSlug,
  trimToNull,
  parseNotifyRouting,
  ACTIVE_STATUSES,
  isDashboardVisible,
  PRE_LAUNCH_STATUSES,
  isPreLaunch,
  KNOWN_STATUSES,
  ARCHIVED_STATUSES,
  isArchivedStatus,
  isUnrecognizedStatus,
  toFrequency,
  toVerdict,
  toPrismicModelsVerdict,
  SEVERITY_RANK,
  normalizeSecurityAdvisory,
  allActionableVulnsTransitive,
  parseSecurityAdvisories,
  type Frequency,
  type Status,
  type NotifyRouting,
  type WebsiteRow,
  type PrismicModelsVerdict,
  type Severity,
  type SecurityAdvisory,
} from "./site-row.js";

export const WEBSITES_TABLE = "Websites";

export type FieldSet = Record<string, unknown>;

// NOTE: every `f["..."]` key below is a load-bearing magic string that must match
// the "Websites" column name `src/db/field-map.ts` maps EXACTLY — including the legacy
// misspelling `"maintenence freq"`, the mixed-case `"GA4 property ID"`, and the
// lowercase `"url"` / `"point of contact"`. A column rename there silently
// returns undefined here (→ null) with no error. If you rename a column, change
// it here too.
export function mapRow(rec: { id: string; fields: Record<string, unknown> }): WebsiteRow {
  const f = rec.fields;
  const name = String(f["Name"] ?? "");
  const attachments =
    (f["Header image"] as Array<{ url: string; filename: string; type: string }> | undefined) ?? [];
  // LAST, not first: attachment uploads APPEND, so the newest file is the
  // tail. Reading [0] served the OLDEST forever whenever a field held more than one —
  // which is how a pre-clean-plate header reached a live announcement (#574/#577).
  const header = attachments.at(-1) ?? null;
  return {
    id: rec.id,
    name,
    url: String(f["url"] ?? ""),
    status: canonicalizeStatus(f["Status"]),
    statusRaw: (f["Status"] as string | undefined) ?? null,
    pointOfContact: (f["point of contact"] as string | undefined) ?? null,
    maintenanceFreq: toFrequency(f["maintenence freq"], `${name} maintenance`),
    testingFreq: toFrequency(f["testing freq"], `${name} testing`),
    maintenanceFreqRaw: (f["maintenence freq"] as string | undefined) ?? null,
    testingFreqRaw: (f["testing freq"] as string | undefined) ?? null,
    maintenanceDay: (f["maintenance day"] as string | undefined) ?? null,
    testingDay: (f["testing day"] as string | undefined) ?? null,
    planName: trimToNull(f["Plan name"]),
    planAddons: listCell(f["Plan add-ons"]),
    planPeriod: trimToNull(f["Plan period"]),
    billingState: trimToNull(f["Billing state"]),
    ga4PropertyId: (f["GA4 property ID"] as string | undefined) ?? null,
    searchQuery: (f["Search query"] as string | undefined) ?? null,
    searchConsoleProperty: (f["Search Console property"] as string | undefined) ?? null,
    analyticsSoftFailAt: (f["Analytics soft-fail at"] as string | undefined) ?? null,
    // Trimmed for every reader at once (#2364): the sweeps refuse a padded `owner/repo`.
    gitRepo: trimToNull(f["Git repo"]),
    reportRecipientsTo: (f["Report recipients (To)"] as string | undefined) ?? null,
    reportRecipientsCc: (f["Report recipients (CC)"] as string | undefined) ?? null,
    reddoorContact: (f["Reddoor contact"] as string | undefined) ?? null,
    formsFrom: (f["Forms From"] as string | undefined) ?? null,
    // Tolerate BOTH the current Multiple-Select array shape AND a delimited long-text
    // string (comma/newline separated), so the field can migrate to a plain text column
    // with no code change here. Trim + drop empties either way. The array branch also
    // validates ELEMENT types: a collaborator/attachment-shaped field passes
    // Array.isArray with OBJECT elements, and an unchecked cast would make assignTier's
    // `.trim()` throw — one misconfigured row must not 500 the whole cockpit build.
    acceptedWatchConditions: listCell(f["Accepted Watch Conditions"]),
    headerImage: header,
    pScore: (f["pScore"] as number | undefined) ?? null,
    rScore: (f["rScore"] as number | undefined) ?? null,
    bpScore: (f["bpScore"] as number | undefined) ?? null,
    seoScore: (f["seoScore"] as number | undefined) ?? null,
    lastLighthouseAuditAt: (f["Last lighthouse audit at"] as string | undefined) ?? null,
    lighthouseFailingAudits: (f["Lighthouse failing audits"] as string | undefined) ?? null,
    a11yViolations: (f["A11y Violations"] as number | undefined) ?? null,
    a11yRoutesScanned: (f["A11y Routes Scanned"] as number | undefined) ?? null,
    a11yRoutesTotal: (f["A11y Routes Total"] as number | undefined) ?? null,
    a11yRoutesSkipped: parseA11ySkippedRoutes(f["A11y Routes Skipped"]),
    a11yCheckedAt: (f["A11y Checked At"] as string | undefined) ?? null,
    depsDrifted: (f["Deps Drifted"] as number | undefined) ?? null,
    depsMajorBehind: (f["Deps Major Behind"] as number | undefined) ?? null,
    depsOutdated: (f["Deps Outdated"] as number | undefined) ?? null,
    depsHeldPackages: parseStoredPackageList(f["Deps Held Packages"]),
    depsMajorOutdated: (f["Deps Major Outdated"] as number | undefined) ?? null,
    securityVulnsCritical: (f["Security Vulns Critical"] as number | undefined) ?? null,
    securityVulnsHigh: (f["Security Vulns High"] as number | undefined) ?? null,
    securityVulnsModerate: (f["Security Vulns Moderate"] as number | undefined) ?? null,
    securityVulnsLow: (f["Security Vulns Low"] as number | undefined) ?? null,
    securityAutoFixAttempts: (f["Security Auto-Fix Attempts"] as number | undefined) ?? null,
    lastSecurityAuditAt: (f["Last security audit at"] as string | undefined) ?? null,
    securityAdvisories: parseSecurityAdvisories(f["Security advisories"]),
    securityLockfileAudit: parseSecurityLockfileAudit(f["Security lockfile audit"]),
    certDaysRemaining: (f["Cert days remaining"] as number | undefined) ?? null,
    domainCheckedAt: (f["Domain checked at"] as string | undefined) ?? null,
    netlifyId: trimToNull(f["Netlify ID"]),
    deployStatus: (f["Deploy status"] as string | undefined) ?? null,
    lastDeployAt: (f["Last deploy at"] as string | undefined) ?? null,
    deployLogUrl: (f["Deploy log URL"] as string | undefined) ?? null,
    deployCheckedAt: (f["Deploy checked at"] as string | undefined) ?? null,
    functionHealth: toVerdict(f["Function health"]),
    cmsReachable: toVerdict(f["CMS Reachable"]),
    turnstileWidget: toVerdict(f["Turnstile widget"]),
    functionHealthCheckedAt: (f["Function health checked at"] as string | undefined) ?? null,
    crossbrowserOk:
      typeof f["Crossbrowser OK"] === "boolean" ? (f["Crossbrowser OK"] as boolean) : null,
    mobileOk: typeof f["Mobile OK"] === "boolean" ? (f["Mobile OK"] as boolean) : null,
    linksOk: typeof f["Links OK"] === "boolean" ? (f["Links OK"] as boolean) : null,
    brokenLinks: typeof f["Broken links"] === "number" ? (f["Broken links"] as number) : null,
    browserCheckedAt: (f["Browser checked at"] as string | undefined) ?? null,
    reachableOk: toVerdict(f["Uptime Reachable"]),
    unreachablePages: (f["Uptime Unreachable"] as string | undefined) ?? null,
    titleMetaOk: toVerdict(f["Titles & Meta OK"]),
    copyIntro: trimToNull(f["Copy — Intro"]),
    copyContact: trimToNull(f["Copy — Contact"]),
    copyFooter: trimToNull(f["Copy — Footer"]),
    launchedAt: (f["Launched at"] as string | undefined) ?? null,
    newsletterWebhook: trimToNull(f["Newsletter Webhook"]),
    formWebhook: trimToNull(f["Form Webhook"]),
    formWebhookTypes: listCell(f["Form Webhook Types"]),
    notifyRouting: parseNotifyRouting(f["Notify Routing"]),
    notifyRoutingRaw: trimToNull(f["Notify Routing"]),
    mailchimpApiKey: trimToNull(f["Mailchimp API Key"]),
    mailchimpAudienceId: trimToNull(f["Mailchimp Audience ID"]),
    // Boolean guard like crossbrowserOk, but defaults FALSE (not null) when absent: an
    // unset/unknown column must read as "not required" so the feature ships dark.
    requireTurnstile:
      typeof f["Require Turnstile"] === "boolean" ? (f["Require Turnstile"] as boolean) : false,
    renovateFailingCis: (f["Renovate Failing CIs"] as number | undefined) ?? null,
    defaultBranchCi: (f["Default Branch CI"] as string | undefined) ?? null,
    lastCommitAt: (f["Last Commit At"] as string | undefined) ?? null,
    githubSignalsAt: (f["GitHub Signals At"] as string | undefined) ?? null,
    smokeOk: toVerdict(f["Smoke OK"]),
    lastSmokeAt: (f["Last Smoke At"] as string | undefined) ?? null,
    formE2eOk: toVerdict(f["Form E2E OK"]),
    formE2eCheckedAt: (f["Form E2E checked at"] as string | undefined) ?? null,
    prismicModels: toPrismicModelsVerdict(f["Prismic Models"]),
    prismicModelsCheckedAt: (f["Prismic Models Checked At"] as string | undefined) ?? null,
    prismicModelsDrift: (f["Prismic Models Drift"] as string | undefined) ?? null,
    prismicAckUntil: (f["Prismic Ack Until"] as string | undefined) ?? null,
    prismicAckDrift: (f["Prismic Ack Drift"] as string | undefined) ?? null,
    urlResolves: toVerdict(f["URL Resolves"]),
    urlStatus: (f["URL Status"] as string | undefined) ?? null,
    urlCheckedAt: (f["URL Checked At"] as string | undefined) ?? null,
    searchConsoleOutcome: toSearchConsoleOutcome(f["Search Console Outcome"]),
    searchConsoleResolved: (f["Search Console Resolved"] as string | undefined) ?? null,
    searchConsoleCheckedAt: (f["Search Console Checked At"] as string | undefined) ?? null,
    registrationDomain: (f["Registration Domain"] as string | undefined) ?? null,
    registrationExpiresAt: (f["Registration Expires At"] as string | undefined) ?? null,
    registrationCheckedAt: (f["Registration Checked At"] as string | undefined) ?? null,
    nextMaintenanceAt: (f["Next maintenance at"] as string | undefined) ?? null,
    nextTestingAt: (f["Next testing at"] as string | undefined) ?? null,
  };
}

// ── audit-field builders ─────────────────────────────────────────────────────
// One source of truth for the column-name → value mappings of each audit type.
// `auditFields` merges whichever are present into ONE write — so the field-name
// magic strings live in exactly one place.

/** `routesScanned` of `routesTotal` routes were scanned (#910); null when the
 *  audit result did not say. */
export type A11yCounts = {
  violations: number;
  routesScanned: number | null;
  routesTotal: number | null;
  /** The routes the run did not scan, with why; null when the details carry no list. */
  routesSkipped: A11ySkippedRoute[] | null;
};
export type DepsCounts = {
  drifted: number;
  majorBehind: number;
  outdated: number | null;
  majorOutdated: number | null;
  /** P1-78a: `name@installed-major` per package a major behind; null = not read
   *  this run (optional for callers that never had it). */
  behindPackages?: string[] | null;
  /** P1-98: `name@installed-major` per package a major behind on purpose; null = not read. */
  heldPackages?: string[] | null;
};
export type SecurityCounts = { critical: number; high: number; moderate: number; low: number };
export type DomainResult = { certDaysRemaining: number | null; checkedAt: string };
export type NetlifyDeployResult = {
  /** Netlify deploy state lower-cased (`ready`/`error`/`building`/…), null = none. */
  state: string | null;
  /** When the latest production deploy was published/created (ISO), null = unknown. */
  deployedAt: string | null;
  /** Link to the deploy / its build log, null = unknown. */
  logUrl: string | null;
  /** When the audit last ran. */
  checkedAt: string;
};
export type BrowserAuditFields = {
  /** null = no route sampled, not measured (#1815). */
  desktopOk: boolean | null;
  /** null = no route sampled, not measured (#1815). */
  mobileOk: boolean | null;
  /** null = no link checked, not measured (P1-78c). */
  linksOk: boolean | null;
  /** null = no route sampled, not measured (P1-78c). */
  reachableOk: boolean | null;
  /** The first pages behind a `reachableOk` fail, null when none failed (#1816). */
  unreachablePages: string | null;
  /** null = no route sampled, not measured (P1-78c). */
  titleMetaOk: boolean | null;
  brokenLinks: number;
  checkedAt: string;
};
export type FunctionHealthResult = {
  /** `pass` when `/health` answered `ok:true`, else `fail`. Never null — the audit only produces a
   *  result when it ran (a self-skip carries no details, so this extractor isn't reached). */
  functionHealth: "pass" | "fail";
  /** From the same body's `prismic` sub-status (R2.2): `"ok"` → `"pass"`, `"error"` → `"fail"`.
   *  Anything else (`"skipped"` — a placeholder repo with no live Prismic — or a raw `null`, e.g.
   *  the synthetic "deployed but erroring" body) → `null`: the CMS probe never actually ran, so it
   *  must NOT red CMS reachability for a site that simply hasn't wired Prismic yet. */
  cmsReachable: "pass" | "fail" | null;
  /** From the same body's `forms.turnstile` boolean: `true` → `"pass"`, `false` → `"fail"`.
   *  A missing/null `forms` block (older site package, or the synthetic "deployed but
   *  erroring" body) → `null` — the widget state is simply unknown, not a failure. */
  turnstileWidget: "pass" | "fail" | null;
  /** When the audit ran (freshness stamp for all three verdicts). */
  checkedAt: string;
};

export type SmokeResult = { ok: "pass" | "fail"; checkedAt: string };

/** `ok` null clears the single-select cell (n/a — no contact form); a fresh
 *  `checkedAt` still stamps the row so Plan 4 reads null+fresh as n/a. */
export type FormE2eResult = {
  /** Absent = no FORM verdict this run; the column and its stamp are left alone. */
  ok?: "pass" | "fail" | null;
  checkedAt: string;
  /** The `Turnstile widget` verdict, owned by this audit since #689 — see
   *  `formE2eFields`. Absent = no opinion this run (preserve); null = looked and
   *  could not tell (clear). */
  turnstileWidget?: "pass" | "fail" | null;
};

/** A multi-select cell (an array, or a delimited string) as its trimmed string
 *  items. Validates ELEMENT types (see `acceptedWatchConditions` in mapRow). */
function listCell(raw: unknown): string[] {
  const items = Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === "string")
    : typeof raw === "string"
      ? raw.split(/[\n,]/)
      : [];
  return items.map((s) => s.trim()).filter(Boolean);
}

function scoreFields(scores: LighthouseScoreWriteback, checkedAt?: string): FieldSet {
  // A null score CLEARS the cell (→ dashboard "—"), distinguishing a metric that
  // errored this run (e.g. NO_LCP → null performance) from a real low score. This
  // intentionally overwrites a prior value: a run that couldn't measure the metric
  // shouldn't keep showing a stale number.
  const fields: Record<string, number | string | null> = {
    pScore: scores.performance,
    rScore: scores.accessibility,
    bpScore: scores.bestPractices,
    seoScore: scores.seo,
    // The measurement's own time when the result carries it (#1886): the stamp guard in
    // mirrorHealthFields compares it with the stored one.
    "Last lighthouse audit at": checkedAt ?? new Date().toISOString(),
  };
  return fields as FieldSet;
}

function a11yFields(counts: A11yCounts): FieldSet {
  return {
    "A11y Violations": counts.violations,
    "A11y Routes Scanned": counts.routesScanned,
    "A11y Routes Total": counts.routesTotal,
    // #910: written beside the counts every run, so a run that cannot say what it
    // skipped clears the last run's list rather than keeping it.
    "A11y Routes Skipped":
      counts.routesSkipped === null ? null : JSON.stringify(counts.routesSkipped),
    // P1-78c: the counts and their stamp travel together.
    "A11y Checked At": new Date().toISOString(),
  };
}

function depsFields(counts: DepsCounts): FieldSet {
  const fields: FieldSet = {
    "Deps Drifted": counts.drifted,
    "Deps Major Behind": counts.majorBehind,
  };
  // Only write the outdated count when it was determined — a null (no/stale
  // lockfile this run) must not clobber a previously-good value.
  if (counts.outdated !== null) {
    fields["Deps Outdated"] = counts.outdated;
  }
  // Same null-guard for the registry-major breakdown (same source signal).
  if (counts.majorOutdated !== null) {
    fields["Deps Major Outdated"] = counts.majorOutdated;
  }
  // P1-78a: the list and its stamp travel together, under the same guard, so a
  // stamp that did not advance means a night with no reading.
  if (counts.behindPackages != null) {
    fields["Deps Behind Packages"] = JSON.stringify(counts.behindPackages);
    fields["Deps Behind Packages At"] = new Date().toISOString();
  }
  // P1-98: the held list rides the same stamp, so its clearing is visible too.
  if (counts.heldPackages != null) {
    fields["Deps Held Packages"] = JSON.stringify(counts.heldPackages);
  }
  return fields;
}

/** Cap persisted advisories so the JSON field can't blow up on a badly-neglected site. */
const MAX_PERSISTED_ADVISORIES = 25;

function securityAdvisoryFields(advisories: SecurityAdvisory[]): FieldSet {
  const capped = [...advisories]
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
    .slice(0, MAX_PERSISTED_ADVISORIES);
  // Always write — an empty array ("[]") clears a stale list when a once-vulnerable site goes clean.
  return { "Security advisories": JSON.stringify(capped) };
}

function securityFields(counts: SecurityCounts, partial: boolean): FieldSet {
  const fields: FieldSet = {
    "Security Vulns Critical": counts.critical,
    "Security Vulns High": counts.high,
    "Security Vulns Moderate": counts.moderate,
    "Security Vulns Low": counts.low,
  };
  // Stamp freshness alongside the counts so the Security Updates auto-tick can require a recent
  // audit (a clean count from months ago must not silently keep ticking the box). A partial night
  // is not a recent audit of the tree: its lockfile side is as old as the stored one (#1561, #1654).
  if (!partial) fields["Last security audit at"] = new Date().toISOString();
  return fields;
}

function domainFields(result: DomainResult): FieldSet {
  const fields: FieldSet = { "Domain checked at": result.checkedAt };
  // Write the cert days UNCONDITIONALLY: a null (unresolved / no usable cert) must CLEAR any
  // previously-good value. Leaving a stale number in place — next to a freshly-stamped "Domain
  // checked at" — false-passes the Domain/DNS/SSL auto-tick (domainEvidence reads the stale
  // non-null value as a current pass) for a site that's actually down. null clears the cell.
  (fields as Record<string, number | null>)["Cert days remaining"] = result.certDaysRemaining;
  return fields;
}

function netlifyDeployFields(result: NetlifyDeployResult): FieldSet {
  // Write all three deploy fields UNCONDITIONALLY (null clears the cell): a null state /
  // deployedAt / logUrl this run means "couldn't read it" and must not leave a STALE value
  // sitting next to a fresh "Deploy checked at" — the dashboard would otherwise render a green
  // "ready" badge for a site whose latest deploy actually errored. FieldSet's type doesn't model
  // null, hence the cast through a widened record (same approach as domainFields).
  const fields: Record<string, string | null> = {
    "Deploy status": result.state,
    "Last deploy at": result.deployedAt,
    "Deploy log URL": result.logUrl,
    "Deploy checked at": result.checkedAt,
  };
  return fields as FieldSet;
}

function passFail(ok: boolean | null): "pass" | "fail" | null {
  return ok === null ? null : ok ? "pass" : "fail";
}

function browserFields(r: BrowserAuditFields): FieldSet {
  return {
    "Crossbrowser OK": r.desktopOk,
    "Mobile OK": r.mobileOk,
    "Links OK": r.linksOk,
    "Broken links": r.brokenLinks,
    "Browser checked at": r.checkedAt,
    // Tri-state single-select verdicts (empty = never ran, or ran and sampled nothing). The browser
    // audit only produces a BrowserAuditFields when it actually ran (hasBrowserResult guards on
    // checkedAt); a run that sampled no route stores null, not "fail" (P1-78c), so "site down"
    // never fires on an audit that measured nothing. "Links OK" above is null the same way.
    "Uptime Reachable": passFail(r.reachableOk),
    "Uptime Unreachable": r.unreachablePages,
    "Titles & Meta OK": passFail(r.titleMetaOk),
  } as FieldSet;
}

function functionHealthFields(r: FunctionHealthResult): FieldSet {
  // "CMS Reachable" is written UNCONDITIONALLY (null clears the cell): the audit only supplies a
  // result when it ran, but `cmsReachable` itself can legitimately be null this run (R2.2 — the CMS
  // probe never actually happened, e.g. a placeholder repo with no live Prismic). Clearing rather
  // than leaving a stale pass/fail sitting next to a freshly-stamped checked-at is what keeps a
  // placeholder site from showing a stale CMS verdict. FieldSet's type doesn't model null, hence the
  // cast through a widened record (same approach as domainFields/netlifyDeployFields).
  // "Function health" is never null — the audit only writes when it ran, so it's always a concrete
  // pass/fail. Written SEPARATELY from "Deploy status" so the Netlify build state keeps its own
  // meaning.
  const fields: Record<string, string | null> = {
    "Function health": r.functionHealth,
    "CMS Reachable": r.cmsReachable,
    // "Turnstile widget" is NOT written here any more. /health only knows whether
    // PUBLIC_TURNSTILE_SITE_KEY is a non-empty string — it never contacts
    // Cloudflare — so this audit cannot tell a working widget from one whose
    // hostname is not on the allowlist (#689). The column is owned by `form-e2e`,
    // which drives a real browser at the real widget and can. Writing it from
    // both would also make the verdict depend on run order: whichever wrote
    // last would win, so a null from this sweep could hide form-e2e's red.
    "Function health checked at": r.checkedAt,
  };
  return fields as FieldSet;
}

function smokeFields(r: SmokeResult): FieldSet {
  // The verdict is stored as the literal single-select option ("pass"/"fail"), so
  // no boolean→string coercion is needed. A skip never reaches here (it produces no
  // SmokeResult), so this column is only ever written with a concrete verdict.
  return { "Smoke OK": r.ok, "Last Smoke At": r.checkedAt };
}

function formE2eFields(r: FormE2eResult): FieldSet {
  // `ok` is already the single-select value ("pass"/"fail") or null. Writing null
  // CLEARS the cell (→ n/a, distinguished from "never ran" by the fresh checked-at
  // stamped alongside). FieldSet's type omits null, hence the widened-record cast
  // (same approach as domainFields / netlifyDeployFields).
  const fields: Record<string, string | null> = {};
  // The FORM verdict and its stamp move together, and only when this run produced
  // one. A run with no form verdict (the testMode-undeclared skip) writes neither,
  // which preserves both — refreshing the stamp while preserving a stale verdict
  // would present months-old evidence as fresh to auto-tick's `formsEvidence`.
  if (r.ok !== undefined) {
    fields["Form E2E OK"] = r.ok;
    fields["Form E2E checked at"] = r.checkedAt;
  }
  // The Turnstile verdict rides this audit because it is the only one that opens
  // a browser on the live form, where the site's REAL widget renders (the probe
  // never swaps the sitekey). Written only when this run had an opinion: the key
  // is ABSENT on a run that could not look, which preserves the prior verdict,
  // and an explicit null is the distinct "looked, could not tell" that clears it.
  if (r.turnstileWidget !== undefined) fields["Turnstile widget"] = r.turnstileWidget;
  return fields as FieldSet;
}

// ————————————————————————— Websites FieldSet builders —————————————————————————
//
// Pure builders for the column-named FieldSets the Turso mirrors take.

/** The `Analytics soft-fail at` FieldSet, as a pure function of the stamp (#782).
 *  Drafting writes THIS into Turso. `at` is an ISO timestamp when
 *  the site's last draft had a GA/Search soft-failure, `null` after a clean
 *  enrichment (the signal self-heals). */
export function analyticsHealthFields(at: string | null): FieldSet {
  const fields: Record<string, string | null> = { "Analytics soft-fail at": at };
  return fields as FieldSet;
}

export function autoFixAttemptsFields(attempts: number): FieldSet {
  return { "Security Auto-Fix Attempts": attempts };
}

export function nextDueDatesFields(dates: {
  maintenanceAt: string | null;
  testingAt: string | null;
}): FieldSet {
  const fields: Record<string, string | null> = {
    "Next maintenance at": dates.maintenanceAt,
    "Next testing at": dates.testingAt,
  };
  return fields as FieldSet;
}

/** The cell shapes the site editor can write. `Require Turnstile` (boolean) and
 *  `Accepted Watch Conditions` (string[]) travel as themselves rather than being
 *  stringified at the boundary and coerced back later. */
export type CellValue = string | boolean | string[];

/**
 * All of a single audit run's results for one site, merged into ONE FieldSet so
 * the row is written in one update. Pass only the audit slices that produced real
 * values; omit a slice (or pass undefined) to leave those columns untouched.
 */
export type AuditFieldInputs = {
  scores?: LighthouseScoreWriteback;
  /** When lighthouse measured `scores` (its result's `details.checkedAt`). */
  lighthouseCheckedAt?: string;
  lighthouseFailingAudits?: string | null;
  a11y?: A11yCounts;
  deps?: DepsCounts;
  security?: SecurityCounts;
  securityAdvisories?: SecurityAdvisory[];
  /** The counts come from a partial night (#1654): written, but `Last security audit at` is
   *  left as stored. */
  securityPartial?: boolean;
  /** pnpm's own result after a full night (#1654): written when pnpm ran over every scope,
   *  null clears it when it did not, omitted on a partial night so the stored one stands. */
  securityLockfileAudit?: SecurityLockfileAudit | null;
  domain?: DomainResult;
  browser?: BrowserAuditFields;
  netlifyDeploy?: NetlifyDeployResult;
  functionHealth?: FunctionHealthResult;
  smoke?: SmokeResult;
  formE2e?: FormE2eResult;
};

export function auditFields(audits: AuditFieldInputs): FieldSet {
  const fields: FieldSet = {};
  if (audits.scores) Object.assign(fields, scoreFields(audits.scores, audits.lighthouseCheckedAt));
  if (audits.lighthouseFailingAudits !== undefined)
    fields["Lighthouse failing audits"] = audits.lighthouseFailingAudits;
  if (audits.a11y) Object.assign(fields, a11yFields(audits.a11y));
  if (audits.deps) Object.assign(fields, depsFields(audits.deps));
  if (audits.security)
    Object.assign(fields, securityFields(audits.security, audits.securityPartial === true));
  if (audits.securityLockfileAudit !== undefined)
    (fields as Record<string, string | null>)["Security lockfile audit"] =
      audits.securityLockfileAudit === null ? null : JSON.stringify(audits.securityLockfileAudit);
  // Separate slice (not folded into `security`) so the advisory list and the counts can be
  // written independently, but in practice the security audit supplies both together.
  if (audits.securityAdvisories)
    Object.assign(fields, securityAdvisoryFields(audits.securityAdvisories));
  if (audits.domain) Object.assign(fields, domainFields(audits.domain));
  if (audits.browser) Object.assign(fields, browserFields(audits.browser));
  if (audits.netlifyDeploy) Object.assign(fields, netlifyDeployFields(audits.netlifyDeploy));
  if (audits.functionHealth) Object.assign(fields, functionHealthFields(audits.functionHealth));
  if (audits.smoke) Object.assign(fields, smokeFields(audits.smoke));
  if (audits.formE2e) Object.assign(fields, formE2eFields(audits.formE2e));
  return fields;
}

/** The GitHub-signals sweep's FieldSet for one site (slice 2a). A null
 *  `lastCommitAt` is OMITTED so a not-determined-this-run value never clobbers a
 *  previously-good timestamp. */
export type GitHubSignalsWriteback = {
  renovateFailingCis: number;
  ciState: string;
  lastCommitAt: string | null;
  sweptAt: string;
};

export function gitHubSignalsFields(signals: GitHubSignalsWriteback): FieldSet {
  const fields: FieldSet = {
    "Renovate Failing CIs": signals.renovateFailingCis,
    "Default Branch CI": signals.ciState,
    "GitHub Signals At": signals.sweptAt,
  };
  if (signals.lastCommitAt !== null) {
    fields["Last Commit At"] = signals.lastCommitAt;
  }
  return fields;
}

/** The `roster-urls` sweep's FieldSet for one site (#912). All three are
 *  written every time — a null verdict (blank url) clears yesterday's, and the
 *  timestamp is the age of the answer whatever it was. */
export type RosterUrlWriteback = {
  resolves: "pass" | "fail" | null;
  status: string;
  checkedAt: string;
};

export function rosterUrlFields(probe: RosterUrlWriteback): FieldSet {
  return {
    "URL Resolves": probe.resolves,
    "URL Status": probe.status,
    "URL Checked At": probe.checkedAt,
  };
}

/** What one draft's Search Console lookup resolved (#943). All three cells are
 *  written on every lookup that ran, so a soft-fail or a no-match replaces an
 *  older `resolved` rather than leaving it standing. */
export type SearchConsoleLookupWriteback = {
  outcome: SearchConsoleOutcome;
  property: string | null;
  checkedAt: string;
};

export function searchConsoleLookupFields(lookup: SearchConsoleLookupWriteback): FieldSet {
  return {
    "Search Console Outcome": lookup.outcome,
    "Search Console Resolved": lookup.outcome === "resolved" ? lookup.property : null,
    "Search Console Checked At": lookup.checkedAt,
  };
}

export function registrationFields(r: {
  domain: string;
  expiresAt: string;
  checkedAt: string;
}): FieldSet {
  return {
    "Registration Domain": r.domain,
    "Registration Expires At": r.expiresAt,
    "Registration Checked At": r.checkedAt,
  };
}

/** One site's Prismic model verdict, as the sweep hands it to the record.
 *
 *  `verdict: null` is a REQUEST TO BLANK the cell, not "leave it alone". There
 *  is no way to express "leave it alone" here on purpose. */
export type PrismicModelsWriteback = {
  verdict: PrismicModelsVerdict | null;
  checkedAt: string;
  /** The finding, the failure reason, or the skip reason — whichever this
   *  verdict has. `null` clears the column. */
  detail: string | null;
};

/** The sweep's report runs long on a badly drifted site (an empty Prismic
 *  repository sorts every local model into `toCreate`, with a line per field),
 *  so the detail is capped, with headroom for whatever renders it. */
const MAX_PRISMIC_DETAIL_CHARS = 50_000;

/**
 * Shorten a detail that will not fit, and SAY SO — with the original length, so
 * nobody mistakes the remainder for the whole. Same reasoning as the PR comment's
 * truncation notice: a report that was shortened without saying it was shortened
 * is a report that looks complete and is not.
 *
 * The cut is by code unit, so it can land between the halves of an astral
 * character; a lone surrogate is not valid text and can make a store reject the
 * write, losing the entire finding to a cosmetic detail.
 *
 * The notice carries a SHA-256 of the whole report. Without it two reports that
 * differ only past the cut, at the same length, store identical text, and an ack
 * of one (`prismicAckCovers`, which compares stored text) would mute the other
 * (#1608).
 */
function truncatePrismicDetail(detail: string): string {
  if (detail.length <= MAX_PRISMIC_DETAIL_CHARS) return detail;
  const sha = createHash("sha256").update(detail, "utf8").digest("hex");
  const notice =
    `\n…[truncated: this report is ${detail.length} characters (sha256 ${sha}) and only the first` +
    ` ${MAX_PRISMIC_DETAIL_CHARS} are kept here. Run \`reddoor-maint prismic-models\` in the` +
    ` site — dry is the default — for the whole thing.]`;
  let head = detail.slice(0, MAX_PRISMIC_DETAIL_CHARS - notice.length);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return head + notice;
}

export function prismicModelsFields(models: PrismicModelsWriteback): FieldSet {
  const fields: Record<string, string | null> = {
    "Prismic Models": models.verdict,
    "Prismic Models Checked At": models.checkedAt,
    "Prismic Models Drift": models.detail === null ? null : truncatePrismicDetail(models.detail),
  };
  return fields as FieldSet;
}

export function launchedFields(at: string): FieldSet {
  return { Status: "maintained", "Launched at": at };
}
