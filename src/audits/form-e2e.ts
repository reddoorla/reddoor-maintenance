import type { AuditResult } from "../types.js";
import type { AuditContext } from "./util/inject.js";
import { siteLabel } from "../util/site.js";
import { INGEST_TIMEOUT_MS } from "../forms/client.js";
import { HYDRATION_TIMEOUT_MS, waitForHydration } from "./util/hydration-wait.js";
import { defaultDiscoverDeps } from "./browser.js";
import { launchBrowser } from "../util/analytics-block.js";
import { discoverRoutes, type DiscoverDeps } from "./route-discovery.js";
import {
  checkTurnstileCoverage,
  coverageSummary,
  uncoveredPaths,
  type TurnstileCoverage,
} from "./turnstile-coverage.js";

/** Cloudflare's PUBLIC test sitekey — always issues a passing client token with no
 *  real challenge, so the probe can satisfy a site's Turnstile widget without any
 *  secret. The central `testMode` ingest branch (src/forms/ingest.ts, health-gate
 *  plan3 Task 5) skips Turnstile enforcement for testMode submissions, making the
 *  token's validity moot — it exists to get past the CLIENT widget only. */
export const CF_TEST_SITEKEY = "1x00000000000000000000AA";

/** Routes probed, in order, for a submittable contact form. `/contact` is the
 *  canonical reddoor-starter route and stays first so the common case still costs a
 *  single navigation. `/` catches one-page sites whose only form lives on the
 *  homepage (1836dig) — before this, `/contact` 404'd there and the site was
 *  silently recorded as "no contact form", so its only conversion path went
 *  unmonitored while the cockpit looked clean. */
export const CONTACT_PATHS: readonly string[] = ["/contact", "/"];

/** How many sitemap routes `discoverRoutes` samples when the probe looks for a
 *  form it was not told about. "/" is one of them and is already a contact
 *  route, so at most 14 are navigated. Sampled by path family, so a lone
 *  /join-the-team is reached before the fortieth /projects page. Only a site
 *  with no form at its contact or declared routes pays these navigations. */
export const FORM_DISCOVERY_ROUTE_CAP = 15;

/** The most time one site's discovery may take, its sitemap fetch included
 *  (#2005). Fourteen routes at 30 s each would be seven minutes on one hanging
 *  site, in a sweep that runs one site at a time inside a 30-minute step, and a
 *  step killed at its limit loses the whole night's write-back. */
export const FORM_DISCOVERY_BUDGET_MS = 90_000;

/** The pause before a declared route with no form is looked at once more. */
const SECOND_LOOK_MS = 2_000;

/** Persisted form-e2e verdict. `ok` is the single-select value: "pass"/"fail" when a
 *  form was found + submitted; null when NO contact form exists (n/a — paired with a
 *  fresh checkedAt so the writer stores "checked, no form" distinctly from "never ran"). */
export type FormE2eDetails = {
  /** Absent = this run had no FORM verdict (the testMode-undeclared skip), which
   *  leaves `Form E2E OK` and its stamp untouched. */
  ok?: "pass" | "fail" | null;
  formPresent?: boolean;
  checkedAt: string;
  /** The Turnstile widget verdict this run earned, written to the same Websites
   *  row and gated by the same `Form E2E checked at` stamp. Absent = this run had
   *  no opinion, which PRESERVES whatever verdict is already there rather than
   *  clearing it. See `turnstileVerdict`. */
  turnstileWidget?: "pass" | "fail" | null;
};

/** Outcome of driving one site's contact form. `formPresent:false` ⇒ n/a
 *  (persisted). `testModeUndeclared` ⇒ the site's /health does not declare
 *  `forms.testMode`, or (with `healthUnreadable`) could not be read at all, so
 *  the probe refused to submit — a plain skip, prior verdict preserved. With
 *  `declaredNone`, the site declared it has no form (`forms.none`) and the look
 *  found one, or could not run. `elapsedMs` times the submit itself (click → success
 *  banner) and feeds the budget-headroom check; absent means "not measured",
 *  which never manufactures a verdict. */
export type FormSubmitOutcome =
  | {
      formPresent: false;
      formsHealth?: FormsHealth;
      /** How many discovered routes past `CONTACT_PATHS` loaded and had no form;
       *  nothing was submitted. Absent = the runner did not look. */
      discoveredLooked?: number;
      /** How many routes were discovered, set only when some of them did not load
       *  (#1997). */
      discoveredTotal?: number;
    }
  | {
      /** No form was found, but these routes did not load, so the look cannot say
       *  the site has none (#1997). Nothing was filled or sent. */
      routesUnread: string[];
    }
  | {
      /** A form the probe may not submit: route discovery found it at this path,
       *  off `CONTACT_PATHS`, and /health does not list the path in
       *  `forms.paths`. Nothing was filled or sent. */
      undeclaredFormAt: string;
    }
  | {
      formPresent: true;
      success: boolean;
      /** The path of the form the probe drove, set only when it came from the
       *  site's `forms.paths` declaration (no form at `CONTACT_PATHS`):
       *  Williamson Construction's only form is on /join-the-team. */
      formAt?: string;
      /** The other routes in `forms.paths`, each loaded and seen to have its form,
       *  but not submitted (#2002). Absent = the site declares no other route. */
      declaredSeen?: string[];
      detail?: string;
      /** Click → success banner VISIBLE. A user-experience number: it includes the
       *  browser's own render of the banner, which no server budget governs. */
      elapsedMs?: number;
      /** Click → the action's POST response arrives. This is the span the site's
       *  `INGEST_TIMEOUT_MS` abort budget actually governs (it wraps the
       *  site→central fetch, which is nested inside this POST), so it — not
       *  `elapsedMs` — is what the budget check must compare against. Undefined
       *  when no POST was observed. */
      postElapsedMs?: number;
      /** The probe's filled values were wiped by a client re-render (2026-08-31:
       *  a hydration mismatch on reddoor's /contact recreated the form subtree,
       *  discarding the fills AND the injected hidden fields, so the click hit an
       *  empty form and native `required` validation blocked the submit) and were
       *  re-filled once before the click. On a pass this is production proof the
       *  wipe happens; on a failure it says one refill wasn't enough. */
      refilled?: boolean;
      /** Set with `refilled` when the probe could not confirm hydration before it
       *  filled: the site writes no `html[data-hydrated]` (or did not within the
       *  wait), so the wipe may still be the probe's own injection (#1148). */
      hydrationUnconfirmed?: boolean;
      synthesized?: string[];
      resynthesized?: string[];
      /** Set when the first attempt refused to click (the testMode marker was
       *  missing, nothing was sent) and this outcome is a fresh page's (#1737):
       *  what the first attempt saw. */
      retried?: string;
      /** The button the probe pressed to answer a cookie-consent gate that covered
       *  the page (#1736), e.g. "Reject". Absent = no gate appeared. */
      consentAnswered?: string;
      /** A cookie-consent gate covered the page and the probe could not answer it:
       *  it had no Accept or Reject button, or the button refused its click. */
      consentUnanswered?: true;
      /** What the site's REAL Turnstile widget did while the probe was on the
       *  page. The probe does NOT swap the sitekey — `testSitekey` only names the
       *  fake token VALUE it injects — so the real widget renders with the real
       *  `PUBLIC_TURNSTILE_SITE_KEY` on every run, and this records what it did.
       *  Undefined = not observed (an older runner, or the page never loaded). */
      turnstile?: TurnstileObservation;
      /** The `forms` block the preflight already read. Carried out rather than
       *  re-fetched so the verdict cannot disagree with the gate that admitted
       *  the probe. Undefined = an older runner that did not report it. */
      formsHealth?: FormsHealth;
    }
  | {
      testModeUndeclared: true;
      /** Set when /health could not be read at all, naming why (P1-68). */
      healthUnreadable?: string;
      /** Set when /health declares the site has no form (`forms.none`) and the
       *  look that checks the claim contradicted it or could not run. Either way
       *  the site stays uncovered: a declaration is believed only on evidence. */
      declaredNone?: { formAt: string } | { unverified: string };
    };

/**
 * The summary a self-skipped site emits — the site's `/health` does not declare
 * `forms.testMode`, so the probe refused to submit rather than post a real lead.
 *
 * Exported because `fleet-form-e2e.yml` COUNTS these lines to report how many
 * maintained sites had no end-to-end coverage tonight, and a self-skip is
 * written back like any other result, so nothing else distinguishes "probed and
 * fine" from "never probed". Hoisting it out of the return statement means the
 * gate test builds its fixture from the same string the audit prints: change the
 * wording and `tests/build/fleet-form-e2e-workflow.test.ts` goes red, instead of
 * the counter silently reporting `skipped=0` for a fleet nobody probed.
 */
export const FORM_E2E_TESTMODE_UNDECLARED_SUMMARY =
  "site /health does not declare forms.testMode — probe refused " +
  "(testMode forwarding not yet rolled out here)";

/**
 * The summary when the site's /health could not be read, so the probe refused to
 * submit without knowing whether the site declares testMode. Distinct from the
 * undeclared summary because the remedy is different: an undeclared site needs a
 * deploy, an unreadable one needs its /health looked at (P1-68: Vineyard declares
 * testMode and was listed as undeclared after its /health timed out once).
 * `fleet-form-e2e.yml` counts these by the "/health could not be read" phrase.
 */
export function formE2eHealthUnreadableSummary(reason: string): string {
  return `site /health could not be read (${reason}) — probe refused, so this site was not probed`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The failure detail when a contact route landed on another host and no contact
 *  or declared route carried a form. Nothing was filled or sent. */
export function offSiteRedirectDetail(host: string): string {
  return (
    `a contact route redirected off the site, to ${host}, and no contact or declared route had a form; ` +
    `the probe filled nothing there and sent nothing`
  );
}

/** The failure detail when /health declares form routes and none of them, nor a
 *  contact route, rendered a form with an email field. Nothing was sent. */
export function declaredFormMissingDetail(
  paths: readonly string[],
  /** Declared routes that rendered a `<form>` with no email field (#2000). */
  emailless: readonly string[] = [],
): string {
  if (emailless.length > 0)
    return (
      `/health declares a form at ${paths.join(", ")} (forms.paths), and ${emailless.join(", ")} has a <form> ` +
      `but no email field the probe knows (type="email" or name="email"); nothing was sent`
    );
  return (
    `/health declares a form at ${paths.join(", ")} (forms.paths), and no form rendered there ` +
    `or at ${CONTACT_PATHS.join(" or ")} (not found, an error, or a redirect off the site); nothing was sent`
  );
}

/** The failure detail when the submitted form worked but another route the site
 *  declares in `forms.paths` has lost its form (#2002). */
export function otherDeclaredFormMissingDetail(submitted: string, missing: readonly string[]) {
  return (
    `the form at ${submitted} submitted, but /health also declares a form at ${missing.join(", ")} ` +
    `(forms.paths), and none rendered there on two looks`
  );
}

/** The failure detail when the page moved to another host after it loaded (#2001). */
export function leftSiteDetail(host: string): string {
  return `the page left the site for ${host} before the submit, so the probe did not click and sent nothing`;
}

/**
 * The summary when the probe found no form but could not load every route that
 * would settle it: a contact route that errored, or a sitemap none of whose
 * routes loaded. Not n/a, which would clear the site's last verdict on a bad
 * night. `fleet-form-e2e.yml` counts these by the "no form found, but" phrase
 * and lists them as UNCOVERED.
 */
export function formE2eRoutesUnreadSummary(paths: readonly string[]): string {
  return `no form found, but ${paths.join(", ")} did not load — so this site was not probed`;
}

/**
 * The summary when route discovery found a form the site's /health does not
 * declare in `forms.paths`. `forms.testMode` vouches for the contact action
 * only, so the probe will not submit a form elsewhere on that word: a Netlify
 * Forms page or a third-party embed would take the probe as a real lead (the
 * 2026-11-09 review). `fleet-form-e2e.yml` counts these by the
 * "not declared in /health forms.paths" phrase and lists them as UNCOVERED.
 */
export function formE2eUndeclaredFormSummary(path: string): string {
  return (
    `form at ${path} is not declared in /health forms.paths — probe refused, ` +
    `so this site was not probed (declare the path once its action forwards testMode)`
  );
}

/**
 * The summary when a site's /health declares it has no form (`forms.none`) and
 * the probe's look did not bear that out. It STARTS with the undeclared summary
 * on purpose: `fleet-form-e2e.yml` counts that phrase into `skipped=` and the
 * UNCOVERED line, and a site whose "no form" claim is false, or unchecked, is
 * exactly a site that should be covered and is not.
 */
export function formE2eDeclaredNoneSummary(
  declaredNone: { formAt: string } | { unverified: string },
): string {
  const why =
    "formAt" in declaredNone
      ? `but ${declaredNone.formAt} has a contact form`
      : `but the look that checks it could not run: ${declaredNone.unverified}`;
  return `${FORM_E2E_TESTMODE_UNDECLARED_SUMMARY} — its /health declares no form (forms.none), ${why}`;
}

/**
 * What a browser saw the site's own Turnstile widget do. Only two of Cloudflare's
 * failure modes are BROWSER-INDEPENDENT, and the distinction is the whole point:
 *
 * - `110200` is a domain-binding rejection, emitted before any challenge is
 *   attempted. It means this hostname is not on the widget's allowlist, the widget
 *   mints NO token, and on a `Require Turnstile` site every real lead is bucketed
 *   as spam. It fires identically for a human and for automation, so a probe can
 *   assert on it.
 * - `600010` is a challenge failure, and Cloudflare returns it to ANY driven
 *   browser whatever the configuration — measured 2026-09-04 against the
 *   known-good reddoorla.com canary and against Playwright headed and headless,
 *   while the same page in an ordinary Chrome window minted a token siteverify
 *   accepted. It carries NO information about the site and must never be a verdict.
 *
 * A "pass" therefore needs POSITIVE evidence — the mount point AND Cloudflare's
 * script — never merely the absence of an error string. The SSR'd container alone
 * proves only that the env var is set.
 */
export type TurnstileObservation = {
  /** A `.cf-turnstile` mount point was in the DOM on the route the probe settled
   *  on. NOT sufficient on its own: the starter server-renders that div from
   *  `{#if turnstileSiteKey}`, so it is present whenever the env var is set —
   *  including when the widget never initialises. Pairing it with `scriptLoaded`
   *  is what makes "pass" positive evidence rather than the absence of a string. */
  containerPresent: boolean;
  /** Cloudflare's `api.js` was actually fetched and answered 2xx. Without it
   *  `window.turnstile` never exists, no widget is created and no token is ever
   *  minted — while the SSR'd container sits there looking healthy. */
  scriptLoaded: boolean;
  /** An uncaught (or logged) `110200` — this hostname is not on the widget. */
  hostnameRejected: boolean;
  /** The page reported the widget could not render. The starter catches a
   *  `loadTurnstile()` rejection and logs `[turnstile] widget did not render` at
   *  console.WARN — not error — so this is deliberately matched across every
   *  console level, not just errors. */
  initFailed: boolean;
  /** Cloudflare raised some OTHER error against the widget — an invalid, deleted,
   *  rotated or disabled sitekey (110100, 110110, 400020, 400070), or another
   *  `110xxx`. Its whole job is to deny the green: without it, a widget deleted at
   *  Cloudflare scores "pass", because api.js still answers 2xx (its URL carries no
   *  sitekey), the mount point is still server-rendered, and the pass arm's negative
   *  half was the absence of one six-digit string.
   *
   *  Never a fail. This fleet has MEASURED only 110200 and 600010 verbatim, and an
   *  unmeasured code does not get the authority to raise a red on a gated site — it
   *  lands as `null`, "looked, cannot tell", which the cockpit already renders as
   *  the amber `turnstile-unverified` watch. That asymmetry is what makes it safe to
   *  match a family by prefix rather than a list by measurement. */
  widgetError: boolean;
};

/**
 * Work a REAL submission does that a `testMode` probe never reaches. The marker
 * short-circuits in `ingestSubmission` right after site resolution, BEFORE the
 * spam classifier, the repeat-sender/duplicate scans and the row insert — so a
 * probe's elapsed time is a LOWER BOUND on what a visitor's submission costs,
 * and a green probe says nothing about the rest.
 *
 * That gap is exactly how 1836dig read `Form E2E OK: pass` at 13:24 on
 * 2026-08-03 while real submissions at 18:23 were being reported to the visitor
 * as failures: the probe never paid the sink work that pushed the real call
 * past the site's abort budget.
 *
 * Sized from the live fleet on 2026-08-03: scans ~0.4s + insert ~0.3s. Notify
 * (~0.8s) and the stamp (~0.3s) are NOT counted — `ingestSubmission` now hands
 * that tail to `deps.defer` (the handler's `context.waitUntil`), so it lands
 * after the response and costs the visitor nothing. Should the deferral ever be
 * removed, this constant has to grow back with it, or the projection
 * under-reports.
 *
 * Deliberately an ESTIMATE rather than a measurement: making testMode do the
 * real work would either persist bot-triggerable rows or send real email, which
 * is the whole reason the short-circuit sits where it does.
 */
export const TESTMODE_SKIPPED_WORK_MS = 1_000;

/** Fraction of the site's abort budget a projected real submission may consume
 *  before the probe warns. Half leaves a 2x margin for cold starts and provider
 *  jitter — this is a leading indicator, so it must fire while submissions still
 *  succeed, not once visitors are already seeing errors. */
export const BUDGET_WARN_RATIO = 0.5;

/** What a real submission would have cost, given a testMode probe's elapsed time. PURE. */
export function projectRealSubmissionMs(probeElapsedMs: number): number {
  return probeElapsedMs + TESTMODE_SKIPPED_WORK_MS;
}

/** Whether a probe of this duration leaves too little of the client abort budget
 *  (`INGEST_TIMEOUT_MS`, the site-side budget in forms/client.ts) for the real
 *  submission it stands in for. PURE — `budgetMs` is injectable for tests. */
export function isIngestBudgetThin(
  probeElapsedMs: number,
  budgetMs: number = INGEST_TIMEOUT_MS,
): boolean {
  return projectRealSubmissionMs(probeElapsedMs) > budgetMs * BUDGET_WARN_RATIO;
}

/** Operator-facing budget line. `BUDGET_THIN` is a stable grep token — the
 *  nightly fleet-form-e2e workflow raises it as a GitHub warning. */
function budgetThinSummary(probeElapsedMs: number): string {
  const s = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  return (
    `BUDGET_THIN: probe ${s(probeElapsedMs)} + ~${s(TESTMODE_SKIPPED_WORK_MS)} of sink work ` +
    `the probe skips ≈ ${s(projectRealSubmissionMs(probeElapsedMs))} projected against a ` +
    `${s(INGEST_TIMEOUT_MS)} abort budget — a real submission may be reported to the ` +
    `visitor as failed while central still captures the lead`
  );
}

/** Injected browser IO. The real impl drives Playwright; tests pass a fake. */
export type FormRunner = {
  submit: (opts: {
    baseUrl: string;
    testMode: boolean;
    testSitekey: string;
  }) => Promise<FormSubmitOutcome>;
  /** Visit each URL and report whether its lead forms carry a Turnstile mount.
   *  Run only for a site whose row requires Turnstile. Absent (an injected fake
   *  that does not model it) = no coverage pass. */
  coverage?: (urls: readonly string[]) => Promise<TurnstileCoverage>;
  close?: () => Promise<void>;
};

/** How many sitemap pages the coverage pass visits, sampled across path families
 *  so a CMS template is not crowded out by its forty siblings. reddoorla.com's
 *  sitemap had 51 URLs on 2026-11-03, 44 of them under /portfolio. */
export const COVERAGE_ROUTE_CAP = 25;

/**
 * Fold the coverage pass into the widget verdict. A lead form a browser saw with
 * no mount is a conclusive FAIL whatever /contact showed; a clean pass changes
 * nothing, because a mount being present is the widget verdict's own question
 * (script loaded, no widget error). PURE.
 */
export function applyCoverage(
  verdict: "pass" | "fail" | null,
  coverage: TurnstileCoverage | undefined,
): "pass" | "fail" | null {
  if (coverage && uncoveredPaths(coverage).length > 0) return "fail";
  return verdict;
}

/** The URLs a coverage pass visits: the contact routes and a sitemap sample. */
async function coverageUrls(ctx: AuditContext, deployedUrl: string): Promise<string[]> {
  const origin = new URL(deployedUrl).origin;
  const discovered = await discoverRoutes(
    deployedUrl,
    ctx.discoverDeps ?? defaultDiscoverDeps(),
    COVERAGE_ROUTE_CAP,
  );
  return [...new Set([...CONTACT_PATHS.map((p) => new URL(p, origin).href), ...discovered.routes])];
}

/**
 * The site's `/health` `forms` block, read once in the preflight. `testMode` gates
 * whether the probe may submit at all; `turnstile` is `!!PUBLIC_TURNSTILE_SITE_KEY`
 * on the deployed site — it says a sitekey is CONFIGURED and nothing more, since
 * /health never contacts Cloudflare. Null = absent or malformed (an older site
 * package whose /health has no such key). `unreadable` is set only when /health
 * itself could not be read (timeout, non-2xx, a body that is not a JSON object)
 * and names why: a site that does declare testMode can still be refused for the
 * night, and the skip must not call that "undeclared" (P1-68).
 */
export type FormsHealth = {
  testMode: boolean;
  turnstile: boolean | null;
  unreadable?: string;
  /** `forms.paths`: routes off `CONTACT_PATHS` whose forms the site declares
   *  forward the testMode marker, so the probe may submit them. Root-relative
   *  paths only; a malformed list is ignored whole, never half-read. */
  paths?: string[];
  /** `forms.none === true`: the site declares it ships no form at all (29 Navy
   *  deleted its /contact; CalTex never had one). Strictly `true`; anything else
   *  is absent. A claim, not a verdict: the runner looks before it believes it. */
  none?: true;
};

/**
 * The `Turnstile widget` verdict, from the two things one form-e2e run knows: what
 * the deployed site's /health declares, and what a real browser saw the real widget
 * do. PURE.
 *
 * Asymmetric on purpose, and each arm is a claim the evidence actually supports:
 *
 *   turnstile:false           → "fail"  no sitekey deployed. /health is CONCLUSIVE
 *                                       here — an empty env var cannot mint a token.
 *   hostnameRejected          → "fail"  a browser saw 110200 on the live hostname.
 *                                       The widget mints nothing; under Require
 *                                       Turnstile that is 100% lead loss.
 *   container + script, no widget → "pass"  a browser loaded Cloudflare's script and
 *   error                                the real mount point on the real hostname,
 *                                       and Cloudflare raised no error against the
 *                                       sitekey (see TURNSTILE_WIDGET_ERROR for
 *                                       exactly which codes that covers).
 *   container but no script   → null    the widget could never initialise. NOT a
 *                                       fail: a blocked runner looks identical.
 *   any other widget error    → null    the sitekey is invalid, deleted, rotated or
 *                                       disabled (110100 / 110110 / 400020 / 400070
 *                                       / any other 110xxx). Denies the green; not a
 *                                       red, because unlike 110200 this fleet has
 *                                       never measured one verbatim.
 *   turnstile:true, no browser→ null    a key is set and nothing looked. UNVERIFIED —
 *                                       never "pass", which is the whole lesson of
 *                                       #689.
 *   key set but no container  → null    the page carries no `.cf-turnstile` mount.
 *                                       Could be a form the widget isn't on; not
 *                                       evidence either way.
 *
 * What "pass" DOES NOT mean: that a human can solve the challenge. No automated
 * browser can establish that — Cloudflare answers automation with 600010 whatever
 * the config — so `pass` is precisely "the widget is deployed and is not
 * mis-hostnamed", which is the failure mode that silently loses leads. The runbook
 * (docs/runbooks/turnstile-widgets.md) states the same limit.
 */
/**
 * Matches ONLY Cloudflare's own domain-binding rejection. Anchored on the
 * `[Cloudflare Turnstile]` prefix on purpose: a bare `/110200/` would match any
 * page that happens to print those six digits (an order id, a phone number, a
 * stack offset), and this feeds a RED alarm on a gated site — a false positive
 * here reads as "your form is losing every lead". Verbatim sample, from
 * vida-legacy-foundation's live /contact on 2026-09-04:
 *
 *   TurnstileError: [Cloudflare Turnstile] Error: 110200.
 *
 * 600010 deliberately does NOT match: Cloudflare returns it to every driven
 * browser regardless of configuration, so it is the harness's signature, not the
 * site's. See TurnstileObservation.
 */
export const TURNSTILE_HOSTNAME_REJECTED = /\[Cloudflare Turnstile\][^\n]*?\b110200\b/;

/**
 * Every widget error that is NOT the hostname rejection above and NOT the harness's
 * own signature. Read off Cloudflare's published client-side error table, which is
 * NOT tidy by prefix — the two codes that mean "this sitekey is dead" live in two
 * different families:
 *
 *   110100 invalid sitekey        400020 invalid sitekey
 *   110110 sitekey not found      400070 sitekey DISABLED
 *   110420 invalid action
 *   110600 challenge timed out    ← retryable, and challenge-time rather than
 *   110620 interaction timed out    lookup-time. Matched anyway; see below.
 *
 * So the rest of `110xxx` by prefix (future configuration codes fail SAFE — the
 * previous draft matched only what had been measured, and a dead widget scored a
 * green one code along) plus those two 4000xx by exact value. NOT the whole
 * `4xxxxx`/`3xxxxx`/`2xxxxx` families, which are network and challenge conditions
 * rather than statements about the sitekey.
 *
 * Two codes above are timeouts, not configuration, and matching them is a
 * deliberate accepted cost: this arm only ever DENIES a green, never raises a red,
 * so its failure mode is one empty cell for a night. Their alternative — narrowing
 * to the four codes measured somewhere — is the failure mode that costs leads.
 * Neither is reachable here in any case: the fleet's widgets are invisible mode, so
 * nothing waits on a visitor to click (110620), and Cloudflare refuses a driven
 * browser with 600010 immediately rather than letting its challenge stall (110600).
 *
 * Deliberately NOT extended to `6xxxxx`: 600010 is Cloudflare's answer to every
 * driven browser (see TurnstileObservation), so matching it would set this flag on
 * EVERY nightly run and make "pass" unreachable — the audit would go inert with
 * nothing to show for it. That one exclusion is load-bearing; the rest is scope.
 *
 * Anchored on the `[Cloudflare Turnstile]` prefix for the same reason
 * TURNSTILE_HOSTNAME_REJECTED is: six loose digits are an order id on somebody's
 * page.
 */
export const TURNSTILE_WIDGET_ERROR =
  /\[Cloudflare Turnstile\][^\n]*?\b(?:110(?!200\b)\d{3}|400020|400070)\b/;

/** The starter's own tell that `loadTurnstile()` rejected — CSP, offline, a
 *  blocked host. Logged at console.WARN, not error, which is why the console
 *  channel below is not filtered to errors: narrowing it to `msg.type() ===
 *  "error"` is exactly how the first draft of this change let a widget that never
 *  initialised report a healthy `pass`. */
export const TURNSTILE_INIT_FAILED = /\[turnstile\] widget did not render/;

/** Cloudflare's challenge script. A 2xx for it is the difference between a mount
 *  point that becomes a widget and one that just sits in the DOM.
 *
 *  It MUST tolerate the redirect. Cloudflare answers the stable URL with a 302 to
 *  a build-hashed sibling — measured on reddoorla.com's live /contact,
 *  2026-09-16:
 *
 *    302  https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit
 *    200  https://challenges.cloudflare.com/turnstile/v0/g/330e41bb475c/api.js
 *
 *  An exact `/v0/api.js` match sees ONLY the 302. `turnstileScriptLoaded` is set
 *  from a 2xx, so it could never become true, and `turnstileVerdict` returned
 *  null for every site on every run — 45 of 45 `site_health` rows null, zero
 *  passes and zero fails fleet-wide, from #695 (2026-09-04) until this fix. The
 *  verdict RULE was right the whole time; the observation could not feed it, so
 *  the one gated site nagged "widget not verified by a browser" forever and the
 *  check could never say "this is right". Hence the optional path segments.
 *
 *  Scope is unchanged in every other direction: same host, same `/turnstile/v0/`
 *  prefix, same `api.js` leaf. `/turnstile/v0/siteverify` (server-side token
 *  verification, src/forms/turnstile.ts) still does not match. */
export const TURNSTILE_API_JS = /challenges\.cloudflare\.com\/turnstile\/v0\/(?:[\w.-]+\/)*api\.js/;

export function turnstileVerdict(
  health: FormsHealth,
  observed: TurnstileObservation | undefined,
): "pass" | "fail" | null {
  // No key deployed — conclusive from /health alone, no browser needed. Checked
  // FIRST so it still lands on a site the probe never opened a browser for.
  if (health.turnstile === false) return "fail";
  if (!observed) return null;
  // The only browser-independent defect. Everything below it is either positive
  // evidence or an absence of evidence — never a fail, because the remaining ways
  // a widget can look broken to a PROBE are indistinguishable from the probe's own
  // environment (a runner with blocked egress, a transient 5xx on api.js). A red
  // alarm manufactured by our own network is worse than no alarm.
  if (observed.hostnameRejected) return "fail";
  // "pass" requires POSITIVE evidence of a live widget: the mount point AND the
  // script that turns it into one. The container alone is server-rendered from
  // the env var, so accepting it would let a site whose api.js never loads —
  // hand-edited CSP, a 5xx, blocked egress — report a healthy widget that mints
  // no token at all. That is #689's exact shape, and this arm is where the first
  // draft of this change reintroduced it.
  if (!observed.containerPresent) return null;
  if (!observed.scriptLoaded || observed.initFailed) return null;
  // ...and the negative half has to be more than "no 110200". A widget deleted,
  // rotated or DISABLED at Cloudflare still serves api.js (2xx — the URL carries no
  // sitekey) and still SSRs its mount point, so without this the first draft's
  // defect survives one code along: a dead widget scoring green while a gated site
  // buckets every real lead. Denies the pass, never manufactures a fail.
  if (observed.widgetError) return null;
  return "pass";
}

/** Opt-in gate for the live Playwright fallback. `defaultFormRunner` drives a REAL
 *  browser against `site.deployedUrl` and submits the REAL production contact form.
 *  Both central prerequisites HAVE landed: ingest's `testMode` short-circuit
 *  (health-gate plan3 Task 5, `src/forms/ingest.ts`) and the starter's
 *  `buildPayload` forwarding (Task 6, `reddoor-starter/src/routes/contact/
 *  +page.server.ts`). But forwarding is PER-SITE — a site built before Task 6
 *  ignores the injected marker and would deliver the probe as a REAL lead. Two
 *  layers keep that impossible: (1) this env gate keeps the runner inert in any
 *  unfiltered `runAudits` call (e.g. the `init` recipe's final step) unless the
 *  operator/producer explicitly arms it (`REDDOOR_FORM_E2E_LIVE=1` — the nightly
 *  fleet-form-e2e workflow does); (2) even armed, the runner preflights the
 *  site's /health and refuses to submit unless it DECLARES `forms.testMode`
 *  (see `declaresTestModeForwarding`) — the declaration ships in the same deploy
 *  as the forwarding, so it is always truthful. */
const LIVE_ENV_VAR = "REDDOOR_FORM_E2E_LIVE";

function liveRunnerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LIVE_ENV_VAR] === "1" || env[LIVE_ENV_VAR] === "true";
}

/**
 * Submit the REAL production contact form against `site.deployedUrl` in test-mode
 * and reduce the outcome to a verdict. Checkout-free (drives the deployed URL, like
 * browser.ts). The submission carries a `testMode` marker that central ingest is
 * INTENDED to recognize and route away from every real sink (no inbox/DB/webhook,
 * Turnstile enforcement bypassed) once that branch exists — see `liveRunnerEnabled`
 * above for why the live Playwright fallback stays gated off until then. Tests that
 * inject `ctx.formRunner` bypass the gate entirely (it only guards the real,
 * dynamically-imported Playwright runner).
 *
 * - no deployedUrl → skip, NO details → writer preserves the prior verdict.
 * - no injected runner + live gate off → skip, NO details (not yet safe to run live).
 * - /health does not declare testMode → skip WITH details, but NO stamp: the form
 *   verdict is preserved and only `turnstileWidget` is written (null, clearing the
 *   value function-health used to keep alive in that column).
 * - /health could not be read → skip WITH details but no stamp and no
 *   `turnstileWidget`: nothing is written, so both verdicts are preserved (#1698).
 * - no contact form → skip WITH details (ok:null + fresh checkedAt) → persisted as n/a.
 * - form submitted, success → pass (ok:"pass"); not success → warn (ok:"fail").
 */
export async function formE2eAudit(ctx: AuditContext): Promise<AuditResult> {
  const { site } = ctx;
  const label = siteLabel(site);
  if (!site.deployedUrl) {
    return {
      audit: "form-e2e",
      site: label,
      status: "skip",
      summary: "no deployed URL",
      notApplicable: true,
    };
  }
  if (!ctx.formRunner && !liveRunnerEnabled()) {
    return {
      audit: "form-e2e",
      site: label,
      status: "skip",
      summary:
        "live form-e2e disabled (central testMode ingest suppression not yet wired — " +
        `set ${LIVE_ENV_VAR}=1 once it is)`,
    };
  }
  const now = ctx.now ?? new Date();
  const checkedAt = now.toISOString();
  const runner = ctx.formRunner ?? (await defaultFormRunner());
  try {
    const outcome = await runner.submit({
      baseUrl: site.deployedUrl,
      testMode: true,
      testSitekey: CF_TEST_SITEKEY,
    });
    if ("undeclaredFormAt" in outcome) {
      // A form the declaration does not cover. Not n/a (the site HAS a form)
      // and not submitted (its action may not forward the marker). Nothing is
      // written, like the unreadable skip below: both verdicts keep ageing on
      // their own stamp, and the workflow names the site as UNCOVERED.
      return {
        audit: "form-e2e",
        site: label,
        status: "skip",
        summary: formE2eUndeclaredFormSummary(outcome.undeclaredFormAt),
        details: { checkedAt } satisfies FormE2eDetails,
      };
    }
    if ("routesUnread" in outcome) {
      // Nothing is written, as above: a look that did not finish clears no verdict.
      return {
        audit: "form-e2e",
        site: label,
        status: "skip",
        summary: formE2eRoutesUnreadSummary(outcome.routesUnread),
        details: { checkedAt } satisfies FormE2eDetails,
      };
    }
    if ("testModeUndeclared" in outcome) {
      if (outcome.healthUnreadable !== undefined) {
        // An UNREADABLE /health is not an undeclared one: the site may declare
        // testMode and have earned its widget verdict, so one slow night must not
        // wipe it (#1698). `turnstileWidget` is left out, which preserves it, and
        // nothing is written: both verdicts keep ageing on their own stamp. The
        // details stay, so the fleet writer does not count this refused probe
        // toward its red gate, which fleet-form-e2e.yml keeps a warning by design.
        return {
          audit: "form-e2e",
          site: label,
          status: "skip",
          summary: formE2eHealthUnreadableSummary(outcome.healthUnreadable),
          details: { checkedAt } satisfies FormE2eDetails,
        };
      }
      // Not n/a — the site may well have a form; it hasn't rolled out testMode
      // forwarding, so probing it could submit a real lead. The FORM
      // verdict and its stamp are left untouched, which preserves them.
      //
      // The Turnstile verdict is explicitly CLEARED to null, and that is
      // load-bearing rather than tidy-mindedness. function-health used to rewrite
      // this cell nightly; now that it does not, a legacy "fail" on a site the
      // probe can never browse would be frozen there with nothing able to correct
      // it — and if that site were ever gated it would emit a CRITICAL, un-mutable
      // digest item every morning, forever. Writing null defuses that on the first
      // run and states the truth: nothing verified this widget.
      return {
        audit: "form-e2e",
        site: label,
        status: "skip",
        summary:
          outcome.declaredNone === undefined
            ? FORM_E2E_TESTMODE_UNDECLARED_SUMMARY
            : formE2eDeclaredNoneSummary(outcome.declaredNone),
        details: { checkedAt, turnstileWidget: null } satisfies FormE2eDetails,
      };
    }
    // A gated site's every form page must carry the widget, not only the one the
    // probe submitted (the 2026-11-03 forms review).
    // A pass that cannot run (the browser would not launch) says so and judges
    // nothing; it never throws away the submit outcome the run already earned.
    let coverage: TurnstileCoverage | undefined;
    let coverageError: string | undefined;
    if (site.requireTurnstile && runner.coverage) {
      try {
        coverage = await runner.coverage(await coverageUrls(ctx, site.deployedUrl));
      } catch (err) {
        coverageError = firstLine(err);
      }
    }
    const coverageNote = coverage
      ? ` — ${coverageSummary(coverage)}`
      : coverageError !== undefined
        ? ` — Turnstile coverage could not run: ${coverageError}`
        : "";
    const coverageFailed = coverage !== undefined && uncoveredPaths(coverage).length > 0;
    if (!outcome.formPresent) {
      return {
        audit: "form-e2e",
        site: label,
        // Still a warn when a form page lacks the widget: no CONTACT form says
        // nothing about a landing page's modal.
        status: coverageFailed ? "warn" : "skip",
        summary:
          `no contact form (n/a)` +
          (outcome.discoveredLooked !== undefined
            ? ` — none at ${CONTACT_PATHS.join(" or ")}, nor on ${outcome.discoveredLooked}${outcome.discoveredTotal === undefined ? "" : ` of ${outcome.discoveredTotal}`} discovered route(s)` +
              (outcome.discoveredTotal === undefined ? "" : " (the others did not load)")
            : "") +
          coverageNote,
        // By design, and still written: the "no form" verdict and its stamp land.
        notApplicable: true,
        details: {
          ok: null,
          formPresent: false,
          checkedAt,
          // Written here too: this path DOES refresh `Form E2E checked at`, and
          // the verdict must never be older than the stamp that ages it.
          // A site that declares it has no form has no widget to verify: "no key
          // deployed" is its expected state, not a fail.
          turnstileWidget: applyCoverage(
            outcome.formsHealth?.none === true && !outcome.formsHealth.testMode
              ? null
              : turnstileVerdict(
                  outcome.formsHealth ?? { testMode: true, turnstile: null },
                  undefined,
                ),
            coverage,
          ),
        } satisfies FormE2eDetails,
      };
    }
    const ok: "pass" | "fail" = outcome.success ? "pass" : "fail";
    const synthesizedNote =
      (outcome.formAt !== undefined
        ? ` — form at ${outcome.formAt}, declared in /health forms.paths (none at ${CONTACT_PATHS.join(" or ")})`
        : "") +
      (outcome.declaredSeen !== undefined
        ? ` — the form(s) declared at ${outcome.declaredSeen.join(", ")} also rendered, not submitted`
        : "") +
      (outcome.retried !== undefined
        ? ` — the first load refused to click, nothing sent (${outcome.retried}); this is a fresh load's result`
        : "") +
      (outcome.consentAnswered !== undefined
        ? ` — answered a cookie-consent dialog with "${outcome.consentAnswered}"`
        : "") +
      (outcome.synthesized?.length
        ? ` — synthesized required field(s): ${outcome.synthesized.join(", ")}`
        : "") +
      (outcome.resynthesized?.length
        ? ` — set again before submit (the page reverted it, or it became required after the first fill): ${outcome.resynthesized.join(", ")}`
        : "");
    // ALWAYS defined on this path, never omitted — because this path refreshes
    // `Form E2E checked at`, which is the clock the CRITICAL alarm ages the verdict
    // against. Omitting the verdict here would preserve an older one beside a fresh
    // stamp, i.e. present months-old evidence as current: the exact staleness bug
    // that made the column untrustworthy in the first place. A runner that reported
    // nothing (an injected fake) knows nothing, so it writes null — "looked, cannot
    // tell" — which is honest and cannot produce a red.
    //
    // The absent-means-preserve case is real, but it belongs to the exits that
    // return no `details` at all (no deployedUrl, the live gate off). The
    // testMode-undeclared skip above is a THIRD shape: it writes the verdict as
    // null without stamping, deliberately clearing the legacy value function-health
    // left in that column — which no writer could correct now that the column has
    // moved — while leaving `Form E2E checked at` alone so a stale form verdict
    // never looks fresh to auto-tick.ts's `formsEvidence`.
    const turnstileWidget = applyCoverage(
      turnstileVerdict(
        outcome.formsHealth ?? { testMode: true, turnstile: null },
        outcome.turnstile,
      ),
      coverage,
    );
    const details = { ok, formPresent: true, checkedAt, turnstileWidget } satisfies FormE2eDetails;
    if (!outcome.success) {
      return {
        audit: "form-e2e",
        site: label,
        status: "warn",
        summary: `form-e2e: synthetic submission failed${outcome.detail ? ` — ${outcome.detail}` : ""}${synthesizedNote}${coverageNote}`,
        details,
      };
    }
    // The submission worked, but a probe that already eats the abort budget means
    // real submissions — which pay the sink work this one skipped — are close to
    // being reported as failures. Warn on the RUN while leaving the persisted
    // verdict at "pass": the form does work, and flipping the cockpit to "fail"
    // would report a working form as broken.
    // Measured against the POST span, NOT click→banner. `INGEST_TIMEOUT_MS` aborts
    // the site→central fetch and nothing else, so comparing it to a window that
    // also contains Turnstile's token round-trip and the browser's render of the
    // success banner over-warns: the claim "may be reported to the visitor as
    // failed" is only true if the FETCH overruns. On 2026-08-17 vineyard-custom-homes
    // warned at 16.9s click→banner while its own function answered in 0.25s warm
    // / 2.0s cold — the warning was reporting page-render time as abort risk.
    // No POST observed → no claim to make.
    const thin =
      typeof outcome.postElapsedMs === "number" && isIngestBudgetThin(outcome.postElapsedMs)
        ? budgetThinSummary(outcome.postElapsedMs)
        : null;
    // Surfaced on a PASS too: a wiped-then-refilled run is the production
    // evidence that the re-render race exists on this site, and the nightly log
    // is where that evidence has to land for anyone to see it. It is evidence
    // only when the site confirmed hydration before the probe filled (#1148):
    // before the wait, the probe's own injected input caused the wipe it
    // reported here, and on a site without the marker it still can.
    const refillNote =
      (outcome.refilled
        ? " — fields were wiped by a client re-render and re-filled once" +
          (outcome.hydrationUnconfirmed ? HYDRATION_UNCONFIRMED_NOTE : "")
        : "") + synthesizedNote;
    return {
      audit: "form-e2e",
      site: label,
      status: thin || coverageFailed ? "warn" : "pass",
      summary: thin
        ? `form-e2e: synthetic submission succeeded — ${thin}${refillNote}${coverageNote}`
        : `form-e2e: synthetic submission succeeded${refillNote}${coverageNote}`,
      details,
    };
  } finally {
    await runner.close?.();
  }
}

export const HYDRATION_UNCONFIRMED_NOTE =
  " (hydration unconfirmed: html[data-hydrated] not seen before filling, so the probe may have caused it)";

export const SYNTHETIC_TEXT = "Synthetic end-to-end health check — please ignore.";

export const SYNTHESIZE_REQUIRED_EXPR = `
  (function () {
    const f = document.querySelector("form");
    if (!f) return [];
    const done = [];
    const fire = (el) => {
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    const skip = ["hidden", "file", "submit", "button", "reset", "image"];
    const text = (el, type) => {
      if (type === "email") return "monitor+e2e@reddoorla.com";
      if (type === "tel") return "5555550123";
      if (type === "url") return "https://reddoorla.com";
      if (type === "number" || type === "range") return el.min || "1";
      if (type === "date") return el.min || "2026-01-01";
      const v = ${JSON.stringify(SYNTHETIC_TEXT)};
      return el.maxLength > 0 ? v.slice(0, el.maxLength) : v;
    };
    for (const el of Array.from(f.elements)) {
      if (!el.required || el.matches(":disabled") || !el.name) continue;
      const type = String(el.type || "").toLowerCase();
      if (el.tagName === "SELECT") {
        const current = el.selectedOptions[0];
        if (current && !current.disabled && el.value) continue;
        const opt = Array.from(el.options).find((o) => o.value !== "" && !o.disabled);
        if (!opt) continue;
        el.value = opt.value;
      } else if (type === "checkbox") {
        if (el.checked) continue;
        el.checked = true;
      } else if (type === "radio") {
        const group = Array.from(f.elements).filter((r) => r.type === "radio" && r.name === el.name);
        if (group.some((r) => r.checked)) continue;
        el.checked = true;
      } else if (skip.includes(type) || String(el.value).trim()) {
        continue;
      } else {
        const before = el.value;
        el.value = text(el, type);
        if (!String(el.value).trim() || !el.validity.valid) {
          el.value = before;
          continue;
        }
      }
      fire(el);
      if (!done.includes(el.name)) done.push(el.name);
    }
    return done;
  })();
`;

/** Minimum plausible fill time the site's bot-timing screen enforces (client.ts
 *  MIN_FILL_MS = 800). A too-fast submit is silently dropped (success shown, ingest
 *  never reached), so the probe waits past this before submitting. */
const FILL_SETTLE_MS = 1200;
const PAGE_TIMEOUT_MS = 30_000;
/** The cap on the dry run of the submit click. gallerysonder's gate mounts at 3 s. */
const TRIAL_CLICK_MS = 10_000;
/** The cap on filling a field the hydrated page does not have. Four such fields at
 *  Playwright's 30 s, twice on a retry, cost about four minutes (#1803). */
const ABSENT_FIELD_MS = 5_000;
/** How much later than the status region an answer must land to be called later. */
const STATUS_ORDER_SLACK_MS = 100;
const HEALTH_TIMEOUT_MS = 10_000;

/** An error's first line, for a detail that has to stay one line. */
function firstLine(e: unknown): string {
  return (String(e).split("\n")[0] ?? "").slice(0, 120);
}

/** A dialog that asks for cookie consent, by its accessible name or its text. */
const CONSENT_DIALOG = /cookie|consent/i;
const COOKIE_TEXT = /cookie/i;
/** Declining first: the probe is not a visitor, and accepting would load the
 *  site's analytics and count it as one. Anchored at the start of the button's
 *  name, so "Strictly necessary ▸" (an accordion) or "Allow notifications" is
 *  never taken for an answer. */
const CONSENT_DECLINE =
  /^\s*(reject|decline|deny|refuse)\b|^\s*(only )?(necessary|essential)( cookies)?( only)?\s*$/i;
const CONSENT_ACCEPT = /^\s*(accept|agree|allow all|allow cookies|got it|ok)\b/i;
/** How long the probe gives a consent gate's button to take its click. */
const CONSENT_CLICK_MS = 5_000;

/** What the consent handler did, read when the outcome is written. */
export type ConsentGates = {
  /** The button pressed, once a gate was answered. */
  answered?: string;
  /** A gate was seen that no button could answer (yet). Reported only while
   *  `answered` is unset, so a gate whose buttons arrived late is not blamed. */
  unanswerable: boolean;
  /** An answer was pressed, set before the press: its own POST may start first. */
  pressed?: true;
  /** The gate reloaded the page on its answer and came back, more than once. */
  returned?: true;
};

/** How many documents of one page a gate is answered in. A gate that reloads the
 *  page and forgets the answer would otherwise be answered forever. */
const MAX_CONSENT_ANSWERS = 2;

/** The probe could not get past the gate, or could not keep it away. */
const consentBlocked = (c: Pick<ConsentGates, "answered" | "unanswerable" | "returned">) =>
  c.returned === true || (c.unanswerable && c.answered === undefined);

/**
 * Answer a cookie-consent gate whenever one covers the page (#1736).
 *
 * gallerysonder mounts a full-screen `role="dialog"` named "Cookie consent" 3 s
 * after load, over the form, and every visitor must press Accept or Reject
 * before anything under it takes a click. The probe never did, so its submit
 * click waited out 30 s on "<div role=dialog …> intercepts pointer events" for
 * 14 nights while the form delivered. Playwright runs this handler before any
 * action it would otherwise block, whenever the gate appears, so a gate on a
 * timer is covered too. A gate with no button a visitor could press is left up,
 * and the click still fails: that site is broken for visitors as well.
 *
 * An answer can still land inside the real submit click, after the marker
 * check (gallerysonder's gate arrives that late), and a gate that reloads the
 * page on its answer then hands the click a fresh, unmarked form. The runner's
 * marker guard is an init script for that reason: it runs in every document,
 * a reload's included, so whatever the page submits carries the marker.
 */
export async function answerConsentGates(
  page: import("@playwright/test").Page,
): Promise<ConsentGates> {
  const gate = page
    .getByRole("dialog", { name: CONSENT_DIALOG })
    .or(page.getByRole("alertdialog", { name: CONSENT_DIALOG }))
    .or(page.locator('[role="dialog"], [role="alertdialog"]').filter({ hasText: COOKIE_TEXT }));
  let clickRefused = false;
  const seen: ConsentGates = {
    unanswerable: false,
  };
  // Per document and not per page: a gate that reloads the page on its answer and
  // forgets it shows again, and has to be answered again (#1800).
  let answeredHere = false;
  let answers = 0;
  page.on("domcontentloaded", () => {
    answeredHere = false;
    clickRefused = false;
  });
  await page.addLocatorHandler(
    gate,
    async (dialog) => {
      // Answered once already: this is the same gate on its way out. Svelte keeps an
      // outroing element in the DOM, inert, for its fade, so it still matches, and
      // a second click on it lands on the page beneath (gallerysonder, 2026-10-27).
      if (answeredHere) return;
      if (answers >= MAX_CONSENT_ANSWERS) {
        seen.returned = true;
        return;
      }
      // A button that refused its click once is not tried again: each try costs
      // CONSENT_CLICK_MS, and Playwright calls the handler on every retry of the
      // action. A gate seen with no button yet is looked at again (late buttons).
      if (clickRefused) return;
      // Never thrown: a handler's throw escapes the action as an unhandled
      // rejection, which crashed the whole run. The action it interrupted
      // reports the blocked click itself.
      try {
        const decline = dialog.getByRole("button", { name: CONSENT_DECLINE }).first();
        const button =
          (await decline.count()) > 0
            ? decline
            : dialog.getByRole("button", { name: CONSENT_ACCEPT }).first();
        if ((await button.count()) === 0) {
          seen.unanswerable = true;
          return;
        }
        const label = ((await button.textContent().catch(() => null)) ?? "").trim().slice(0, 40);
        seen.pressed = true;
        answeredHere = true;
        const clicked = await button
          .click({ timeout: CONSENT_CLICK_MS })
          .then(() => true)
          .catch(() => false);
        if (!clicked) {
          answeredHere = false;
          clickRefused = true;
          seen.unanswerable = true;
          return;
        }
        answers++;
        seen.answered = label;
      } catch {
        seen.unanswerable = true;
      }
    },
    // Playwright would otherwise wait for the gate to hide after every call. The
    // guard above covers a gate on its way out, and an unanswerable gate then
    // leaves the action to time out with its own "intercepts" reason.
    { noWaitAfter: true },
  );
  return seen;
}

/** A capturing `submit` listener that puts the testMode marker (and the
 *  Turnstile token value) on any form as it is submitted. It runs before the
 *  site's own submit handler, so the form that handler reads carries the
 *  marker. Sets `window.__formE2eMarkerGuard`, which injectExpr checks. */
export function markerGuardExpr(tokenValue: string): string {
  return `
    (function () {
      if (window.__formE2eMarkerGuard) return;
      window.__formE2eMarkerGuard = true;
      const add = (form, name, value) => {
        let el = form.querySelector('input[name="' + name + '"]');
        if (!el) {
          el = document.createElement("input");
          el.type = "hidden";
          el.name = name;
          form.appendChild(el);
        }
        el.value = value;
      };
      const mark = (form) => {
        add(form, "testMode", "true");
        add(form, "cf-turnstile-response", ${JSON.stringify(tokenValue)});
      };
      window.addEventListener(
        "submit",
        (e) => {
          if (e.target instanceof HTMLFormElement) mark(e.target);
        },
        true,
      );
      // form.submit() fires no submit event, so a site script calling it would send
      // an unmarked form (#1800).
      const submit = HTMLFormElement.prototype.submit;
      HTMLFormElement.prototype.submit = function () {
        mark(this);
        return submit.call(this);
      };
    })();
  `;
}

/** A thrown probe's detail: the error's first line, plus the actionability
 *  reason Playwright puts in its call log ("… intercepts pointer events"),
 *  which a plain cut at 120 characters dropped (#1736). */
export function probeErrorDetail(
  err: unknown,
  consent?: Pick<ConsentGates, "answered" | "unanswerable" | "returned">,
): string {
  const text = String(err);
  const head = (text.split("\n")[0] ?? "").slice(0, 120);
  const blocker = text
    .match(/[^\n]*intercepts pointer events/)?.[0]
    ?.trim()
    .slice(0, 200);
  return (
    head +
    (blocker ? ` — ${blocker}` : "") +
    (consent !== undefined && consentBlocked(consent)
      ? consent.returned
        ? " — a cookie-consent dialog came back after it was answered"
        : " — a cookie-consent dialog covered the page and the probe could not answer it"
      : "")
  );
}

/** The slice of a Playwright page the route probe needs. Declared structurally so
 *  the discovery loop is unit-testable without launching a browser; the real
 *  `Page` satisfies it. */
export type FormProbePage = {
  goto: (
    url: string,
    opts?: { waitUntil?: string; timeout?: number },
  ) => Promise<{ ok: () => boolean; status?: () => number } | null>;
  locator: (selector: string) => { count: () => Promise<number> };
  /** Where the page ended up. Optional so a fake can leave it out; the real
   *  `Page` has it, and findFormPath uses it to refuse a route that redirected
   *  to another site. */
  url?: () => string;
};

/** What `findFormPath` met on the way, for the caller to report. */
export type RouteLook = {
  /** The first host a route landed on that is not the site's and had a form. */
  host?: string;
  /** How many routes answered 2xx on the site itself. */
  loaded?: number;
  /** Routes that could not be read: an error status other than 404 or 410, a
   *  navigation that failed, or no time left. A form may be behind each. */
  unread?: string[];
  /** The unread routes the time budget cut off. Nothing is known about them. */
  outOfTime?: string[];
  /** Routes that rendered a `<form>` with no email field. */
  emailless?: string[];
};

/**
 * Navigate `paths` in order and return the URL of the first that renders a contact
 * form — a `<form>` carrying an email field. `null` means no candidate route has
 * one, which the caller reports as n/a (never a failure).
 *
 * A form without an email input does not count: several sites put a search or
 * newsletter `<form>` on the homepage, and submitting one as a "contact form"
 * would report a false pass. Navigation errors are misses, not aborts, so one dead
 * route cannot mask a form on the next.
 */
export async function findFormPath(
  page: FormProbePage,
  baseUrl: string,
  paths: readonly string[] = CONTACT_PATHS,
  /** Filled in as the routes are looked at. A route that redirected off the site
   *  or did not load is skipped, which must never read as "no form" (an old
   *  domain that 301s everywhere would clear its failure). */
  look: RouteLook = {},
  /** When to stop looking (epoch ms). A route not reached by then is unread. */
  deadlineAt = Infinity,
): Promise<string | null> {
  for (const path of paths) {
    const url = new URL(path, baseUrl).toString();
    const unread = () => {
      const route = new URL(url).pathname;
      (look.unread ??= []).push(route);
      // 50 ms of slack: a navigation timer may end a moment before the clock does.
      if (Date.now() >= deadlineAt - 50) (look.outOfTime ??= []).push(route);
    };
    const left = deadlineAt - Date.now();
    if (left <= 0) {
      unread();
      continue;
    }
    const resp = await page
      .goto(url, { waitUntil: "domcontentloaded", timeout: Math.min(PAGE_TIMEOUT_MS, left) })
      .catch(() => null);
    if (!resp || !resp.ok()) {
      const status = resp?.status?.();
      if (status !== 404 && status !== 410) unread();
      continue;
    }
    // A route that redirected off the site (a careers link pointed at an
    // applicant-tracking host) is a miss: the fill and click below would act
    // on that host's form, which no testMode declaration covers.
    if (page.url && !isSameSitePost(page.url(), baseUrl)) {
      // Reported only when the foreign page carries a form the probe would have
      // filled before the guard (an old domain 301ing to its new site). A
      // formless one (a hosted booking page) is a plain miss, as it was before.
      if ((await contactFormOn(page)) === "form") look.host ??= hostOf(page.url());
      continue;
    }
    look.loaded = (look.loaded ?? 0) + 1;
    const found = await contactFormOn(page);
    if (found === "form") return url;
    if (found === "emailless") (look.emailless ??= []).push(new URL(url).pathname);
  }
  return null;
}

/** The contact-form test both the submit path and the forms.none look apply: a
 *  `<form>` on the page and an email field, its name in any case (#2000). */
async function contactFormOn(page: FormProbePage): Promise<"form" | "emailless" | "none"> {
  const forms = await page
    .locator("form")
    .count()
    .catch(() => 0);
  if (forms === 0) return "none";
  const emails = await page
    .locator('input[name="email" i], input[type="email"]')
    .count()
    .catch(() => 0);
  return emails > 0 ? "form" : "emailless";
}

/** The routes in `paths` that render no contact form on either of two looks. One
 *  bad load must not raise the alarm a lost form raises (#1999, #2002). */
async function routesWithoutForm(
  page: FormProbePage & { waitForTimeout: (ms: number) => Promise<void> },
  baseUrl: string,
  paths: readonly string[],
): Promise<string[]> {
  let missing = [...paths];
  for (let look = 1; look <= 2 && missing.length > 0; look++) {
    if (look > 1) await page.waitForTimeout(SECOND_LOOK_MS);
    const still: string[] = [];
    for (const p of missing) if ((await findFormPath(page, baseUrl, [p])) === null) still.push(p);
    missing = still;
  }
  return missing;
}

/**
 * The routes the probe LOOKS at, never submits on, once neither the contact
 * routes nor the declared `forms.paths` carry a form: a family-sampled slice of
 * the sitemap (or the homepage's links), minus the contact routes. A form found
 * there means the site is not n/a. Williamson Construction's only form, on
 * /join-the-team, was recorded "no contact form (n/a)" every night before this.
 */
export async function formDiscoveryPaths(
  baseUrl: string,
  deps: DiscoverDeps = defaultDiscoverDeps(),
  cap: number = FORM_DISCOVERY_ROUTE_CAP,
): Promise<string[]> {
  const tried = new Set(CONTACT_PATHS.map((p) => new URL(p, baseUrl).href));
  const { routes } = await discoverRoutes(baseUrl, deps, cap);
  return routes.filter((r) => !tried.has(new URL(r).href));
}

/** Look for a form along the discovered routes, inside one time budget. `unread`
 *  names the routes that leave the look unfinished: every one the budget cut off,
 *  and, when no route loaded, every one that failed. A 404 is a stale sitemap
 *  entry, and one failed route beside one that loaded is a miss. */
async function discoverForm(
  page: FormProbePage,
  baseUrl: string,
  budgetMs: number,
): Promise<{ at: string | null; loaded: number; total: number; unread: string[] }> {
  const deadlineAt = Date.now() + budgetMs;
  const paths = await formDiscoveryPaths(baseUrl);
  const look: RouteLook = {};
  const at = await findFormPath(page, baseUrl, paths, look, deadlineAt);
  const loaded = look.loaded ?? 0;
  const unread = (loaded === 0 ? look.unread : look.outOfTime) ?? [];
  return { at, loaded, total: paths.length, unread };
}

/**
 * GET `{baseUrl}/health` and report whether the site DECLARES that its contact
 * form forwards the `testMode` marker (`forms.testMode === true`, strict
 * boolean). The starter sets the flag in the same deploy whose `buildPayload`
 * forwards the marker, so a declaration is proof the injected field round-trips
 * to central ingest's short-circuit instead of landing as a real lead.
 * Fail-closed: unreachable /health, non-2xx, unparseable body, or a missing/
 * non-boolean flag all return false — the probe then refuses to submit.
 */
export async function declaresTestModeForwarding(baseUrl: string): Promise<boolean> {
  return (await readFormsHealth(baseUrl)).testMode;
}

/**
 * The site's `/health` `forms` block. One fetch answers BOTH questions the probe
 * needs: may it submit (`testMode`), and does the site claim a Turnstile sitekey
 * (`turnstile`). Split out from `declaresTestModeForwarding` — which stays as the
 * safety predicate it always was — so the turnstile verdict costs no extra request
 * and cannot disagree with the gate that let the probe run.
 *
 * Everything unreachable degrades to the SAFE side of each field independently:
 * `testMode:false` refuses the submit, `turnstile:null` means "unknown", never
 * "no key" — a network blip must not manufacture a `fail`. An unreadable /health
 * is read ONCE more before the refusal stands, and the refusal names why
 * (`unreadable`): on 2026-10-22 one 10 s timeout cost vineyard-custom-homes its
 * night's coverage under the "does not declare" wording (P1-68). A readable body
 * that declares nothing is final on the first read.
 */
export async function readFormsHealth(baseUrl: string): Promise<FormsHealth> {
  const first = await readFormsHealthOnce(baseUrl);
  return first.unreadable === undefined ? first : readFormsHealthOnce(baseUrl);
}

async function readFormsHealthOnce(baseUrl: string): Promise<FormsHealth> {
  // One line: the workflow reads the reason back out of the printed summary.
  const unreadable = (why: string): FormsHealth => ({
    testMode: false,
    turnstile: null,
    unreadable: why.replace(/\s+/g, " ").trim(),
  });
  // undici says "fetch failed" for every network error; the code is in `cause`.
  const networkReason = (e: unknown): string => {
    const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
    if (typeof code === "string") return code;
    return e instanceof Error ? e.message : String(e);
  };
  // The timeout covers the body as well as the headers, so either read can hit it.
  const timedOut = (e: unknown) => e instanceof Error && e.name === "TimeoutError";
  const TIMED_OUT = `timed out after ${HEALTH_TIMEOUT_MS / 1000}s`;
  const unknown: FormsHealth = { testMode: false, turnstile: null };
  let res: Response;
  try {
    res = await fetch(new URL("/health", baseUrl), {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
  } catch (e) {
    return unreadable(timedOut(e) ? TIMED_OUT : networkReason(e));
  }
  if (!res.ok) return unreadable(`HTTP ${res.status}`);
  try {
    const body: unknown = await res.json();
    if (typeof body !== "object" || body === null) return unreadable("body is not a JSON object");
    const forms = (body as Record<string, unknown>).forms;
    if (typeof forms !== "object" || forms === null) return unknown;
    const f = forms as Record<string, unknown>;
    return {
      testMode: f.testMode === true,
      // Strictly boolean. A missing or malformed key is unknown, NOT false —
      // "no sitekey" is a conclusive fail downstream and must be earned.
      turnstile: typeof f.turnstile === "boolean" ? f.turnstile : null,
      ...declaredPaths(f.paths),
      ...(f.none === true ? { none: true as const } : {}),
    };
  } catch (e) {
    return unreadable(timedOut(e) ? TIMED_OUT : "body is not JSON");
  }
}

/** The most routes a site may declare in `forms.paths`. Each costs a navigation
 *  of up to 30 s, twice on a retry, in a sweep that runs one site at a time. */
export const MAX_DECLARED_FORM_PATHS = 5;

/** One declared route: a root-relative path of URL-safe characters only. The
 *  URL parser reads `/\host` and `/\t/host` as another origin, so a backslash,
 *  a control character or a leading `//` is refused, not normalised. */
const DECLARED_PATH = /^\/(?!\/)[A-Za-z0-9\-._~/%]*$/;

/** `forms.paths`, read strictly: one to `MAX_DECLARED_FORM_PATHS` paths, each
 *  matching `DECLARED_PATH` ("/join-the-team"). Anything else drops the whole
 *  list, so the probe submits only where the site plainly said it may. */
function declaredPaths(v: unknown): { paths?: string[] } {
  const ok =
    Array.isArray(v) &&
    v.length > 0 &&
    v.length <= MAX_DECLARED_FORM_PATHS &&
    v.every((p) => typeof p === "string" && DECLARED_PATH.test(p));
  return ok ? { paths: v as string[] } : {};
}

/** True when a POST body carries the probe's `testMode` marker, so the response read is
 *  the form's own action and not a same-site beacon or a pre-submit call that happened
 *  to answer first (#1610 review). Multipart, URL-encoded and JSON bodies all spell the
 *  field name. A body Playwright cannot read stays a candidate rather than be missed
 *  when it is multipart (a file upload, or one past Chromium's inline limit); a POST with no body at all is not one (#1668 review:
 *  a bodyless keepalive passed a form that sent nothing). `takesFiles: false` = the
 *  form has no file field, so its own body is readable and an unreadable one is some
 *  other upload (#1820). */
export function carriesProbeMarker(
  postData: string | null,
  contentType?: string,
  takesFiles = true,
): boolean {
  return postData === null
    ? takesFiles && /multipart\/form-data/i.test(contentType ?? "")
    : postData.includes("testMode");
}

/** True when a body sends `testMode` as a field: URL-encoded, multipart or JSON (a
 *  JSON string inside JSON included). Stricter than {@link carriesProbeMarker}, for
 *  a request to another host: a session recorder's page snapshot holds the marker
 *  input's name without sending the form (#1820). */
export function sendsMarkerField(postData: string | null): boolean {
  return (
    postData !== null &&
    /(?:^|&)testMode=|form-data; name="testMode"|\\*"testMode\\*"\s*:/.test(postData)
  );
}

/** The mailbox name in the address the probe types, which every body encoding
 *  leaves readable. */
const PROBE_MAILBOX = "monitor";
const PROBE_PHONE = "5555550123";

/** The name, address, phone number and message the probe types, as JSON, URL-encoded
 *  (once or twice over) and multipart bodies spell them. The whole entry and not a word of it: a page title
 *  can say "monitor". The phone may have been formatted by the site's own mask. */
const PROBE_ENTRY =
  /reddoor(?: |\+|%(?:25)?2[0B])monitor|monitor(?:\+|%(?:25)?2B|\\u002b)e2e|synthetic(?: |\+|%(?:25)?2[0B])end-to-end|555(?:%[0-9A-F]{2}|\D){0,4}555(?:%[0-9A-F]{2}|\D){0,3}0123/i;

/** True when `text` holds something the probe typed. A site can save a half-filled form
 *  as it is typed. */
const holdsProbeEntry = (text: string | null): boolean => text !== null && PROBE_ENTRY.test(text);

/** True when a readable body has no trace of the address the probe typed, so it is
 *  not the contact form's: a cookie-consent form, say, which the marker guard marks
 *  like any other (#1800). */
export function lacksProbeEmail(postData: string | null): boolean {
  return postData !== null && !postData.includes(PROBE_MAILBOX);
}

/**
 * Whether a request the page made before the probe clicked may have sent the form,
 * so that a retry could send it twice (#1737). A same-site analytics beacon has not
 * (#1803), and a self-submit by GET or to another host may have. PURE.
 */
export function maySendForm(
  req: { method: string; url: string; body: string | null; contentType?: string | undefined },
  baseUrl: string,
  formPath: string,
): boolean {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return false;
  }
  // On another host the marker proves nothing: the guard marks every form the page
  // submits, a tracking pixel's included. What the probe typed does, marked or not.
  if (!isSameSitePost(req.url, baseUrl))
    return holdsProbeEntry(url.search) || (req.method === "POST" && holdsProbeEntry(req.body));
  if (url.searchParams.has("testMode")) return true;
  if (req.method !== "POST") return false;
  return (
    url.pathname === formPath ||
    carriesProbeMarker(req.body, req.contentType) ||
    holdsProbeEntry(req.body)
  );
}

/** The failure a SvelteKit form action reports inside an HTTP 200: an enhanced
 *  submission answers `fail(502)` as `{"type":"failure","status":502,…}`, so the
 *  status line alone reads as success. Kit sends `"type":"error"` with a 4xx/5xx,
 *  which the status line already catches; a non-kit 2xx body saying so is read the
 *  same way. Returns the status the body names, or null for any other body. */
export function actionFailureStatus(body: string): number | null {
  try {
    const parsed = JSON.parse(body) as { type?: unknown; status?: unknown };
    if (parsed.type !== "failure" && parsed.type !== "error") return null;
    return typeof parsed.status === "number" ? parsed.status : 500;
  } catch {
    return null;
  }
}

/**
 * Whether a POST landed on the SITE's own host (the form action, or the apex/www
 * twin it redirects to) rather than a third party. PURE. The runner's failure
 * lines used to name whatever POST happened first: on 2026-08-31 that was
 * Google Analytics' collect beacon ("POST 204") and Cloudflare Turnstile
 * telemetry ("POST 200"), and both warn lines sent triage chasing the wrong
 * component while the real story was "the submission never left the page".
 * `www.` is stripped because at least one site (beachfront-dentistry) is probed
 * at `www.` while its action lands on the apex.
 */
export function isSameSitePost(postUrl: string, baseUrl: string): boolean {
  try {
    const host = (u: string) => new URL(u).hostname.replace(/^www\./, "");
    return host(postUrl) === host(baseUrl);
  } catch {
    return false;
  }
}

/** What the probe could still see about the form once the banner failed to show. */
export type NoBannerFormState = {
  formPresent: boolean;
  /** null when the form is gone (nothing left to validate). */
  checkValidity: boolean | null;
  /** Names of `required` fields that were empty at inspection time — empty
   *  required fields mean native validation blocked the submit client-side. */
  emptyRequired: string[];
};

/** Evidence gathered when the success banner never appeared. */
export type NoBannerEvidence = {
  /** The same-site action POST, if one happened. null ⇒ the submission never
   *  left the page — the failure is client-side, before the network. */
  post: { status: number; bodyBit?: string } | null;
  alertText: string | null;
  formState: NoBannerFormState | null;
  /** A Svelte hydration-mismatch warning was logged — the tell that the
   *  framework recreated the DOM under the probe's feet. */
  hydrationMismatch: boolean;
  refilled: boolean;
  hydrationUnconfirmed?: boolean;
  /** The `role="status"` region became visible, but the action POST failed
   *  (#1610): a site that renders its error in the same region as its thanks. */
  bannerShown?: boolean;
  /** The marker POST went out but got no answer within the cap (#1668). */
  postUnanswered?: boolean;
  /** The POST answered only after the status region showed (#1668). */
  postAfterStatus?: boolean;
  /** The host a marked POST went to instead of the probed site's (#1668 review). */
  offHostPost?: string;
};

/** Compose the failure detail line. PURE — the line must say WHY nothing
 *  happened, not just that it didn't; "no success banner — POST 204" cost the
 *  2026-08-31 triage a detour through two components that weren't involved. */
export function noBannerDetail(e: NoBannerEvidence): string {
  const bits: string[] = [
    e.post
      ? `POST ${e.post.status}${(e.post.status >= 400 || e.bannerShown) && e.post.bodyBit ? ` ${e.post.bodyBit}` : ""}`
      : e.postUnanswered
        ? "the POST was sent but got no answer"
        : e.offHostPost
          ? `no same-site POST: the marked POST went to ${e.offHostPost}, not the probed site`
          : "no same-site POST: the submission never left the page",
  ];
  if (e.post && e.postAfterStatus) bits.push("it answered after the status showed");
  if (e.alertText?.trim()) bits.push(`alert: ${e.alertText.trim().slice(0, 80)}`);
  if (e.formState) {
    if (!e.formState.formPresent) bits.push("the form is gone from the page");
    else if (e.formState.emptyRequired.length > 0)
      bits.push(`empty required: ${e.formState.emptyRequired.join(", ")}`);
    else if (e.formState.checkValidity === false) bits.push("form fails validation");
  }
  if (e.hydrationMismatch) bits.push("hydration mismatch warning seen");
  if (e.refilled)
    bits.push(
      "fields were wiped and re-filled once" +
        (e.hydrationUnconfirmed ? HYDRATION_UNCONFIRMED_NOTE : ""),
    );
  const head = !e.bannerShown
    ? "no success banner after submit"
    : e.post
      ? "the status region showed, but the submission failed"
      : e.postUnanswered
        ? "the status region showed, but its POST never answered"
        : e.offHostPost
          ? "the status region showed, but its POST went to another host"
          : "the status region showed, but no POST was sent";
  return `${head} — ${bits.join("; ")}`;
}

/**
 * The look behind a `forms.none` declaration: open the contact routes and report
 * the first that carries a contact form, by the same test `findFormPath` applies
 * before a real submission. `null` = none found, the only answer that admits n/a.
 * It never fills or submits, and anything that stops it from looking (a launch
 * that fails, a page that answers anything but 2xx, bar a /contact at 404/410,
 * a navigation that times out) is `unverified`, never "no form". It checks only
 * `CONTACT_PATHS`, as the submit path does, and only the top frame's DOM at
 * `domcontentloaded`, then along the sitemap (`formDiscoveryPaths`): a form off
 * both, one with no email field, one in
 * an iframe (a HubSpot or Jotform embed), or one a script renders later or a
 * modal opens is not seen, and a false `none` claim over one of those reads n/a.
 */
export async function lookForContactForm(
  opener: {
    launch: () => Promise<{ newPage: () => Promise<unknown>; close: () => Promise<void> }>;
  },
  baseUrl: string,
  /** Filled with how many discovered routes loaded, of how many, for the n/a line. */
  looked: { discovered?: number; total?: number } = {},
  discoveryBudgetMs = FORM_DISCOVERY_BUDGET_MS,
): Promise<{ formAt: string } | { unverified: string } | null> {
  let browser: Awaited<ReturnType<typeof opener.launch>> | undefined;
  try {
    browser = await opener.launch();
    const page = (await browser.newPage()) as FormProbePage;
    for (const path of CONTACT_PATHS) {
      const url = new URL(path, baseUrl).toString();
      // Unlike findFormPath, a route that could not be loaded is not a miss: only
      // a page that rendered (2xx), or a /contact that is gone (404/410), completes
      // the look. A 503 or a timeout must never read as "no form", and nor may a
      // missing home page: a site always has one, so a 404 on / means the probe is
      // looking at the wrong deploy, not that there is nothing to find.
      const resp = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: PAGE_TIMEOUT_MS,
      });
      const status = resp?.status?.();
      if (path !== "/" && (status === 404 || status === 410)) continue;
      if (!resp || !resp.ok()) return { unverified: `${url} answered ${status ?? "nothing"}` };
      if ((await contactFormOn(page)) === "form") return { formAt: url };
    }
    // Then along the sitemap, as the testMode path looks before its n/a, so a
    // `none` claim over a form on /join-the-team is not believed. One discovered
    // route that does not load is a miss here, as it is there: a stale sitemap
    // entry must not hold the site uncovered forever. None loading is no look, and
    // nor is one that ran out of time.
    const found = await discoverForm(page, baseUrl, discoveryBudgetMs);
    if (found.at !== null) return { formAt: found.at };
    if (found.unread.length > 0) return { unverified: `${found.unread.join(", ")} did not load` };
    looked.discovered = found.loaded;
    looked.total = found.total;
    return null;
  } catch (err) {
    return { unverified: firstLine(err) };
  } finally {
    await browser?.close().catch(() => {});
  }
}

/**
 * Real Playwright form runner. Lazily imports @playwright/test so unit tests (which
 * inject a fake runner) never load it — and so the audit's static import graph stays
 * central-dep-free for `test:dist`. Every failure degrades to `success:false` (never
 * throws past the audit), so a flaky run yields a non-pass (box stays manual), not a
 * false green.
 */
export async function defaultFormRunner(
  opts: {
    hydrationTimeoutMs?: number;
    /** Test-only: the pause after the fills (default FILL_SETTLE_MS). A local
     *  fixture has no bot-timing screen to beat. */
    settleMs?: number;
    /** Test-only: the cap on the action POST, the submit click and the success
     *  banner (default PAGE_TIMEOUT_MS), so a fixture that must fail does not
     *  wait out 30 s to do it. */
    submitTimeoutMs?: number;
    /** Test-only: the cap on each field fill. Default: Playwright's own (30 s),
     *  which is how four fills that found no field took #1737's two minutes. */
    fillTimeoutMs?: number;
    /** Test-only: the cap on route discovery (default FORM_DISCOVERY_BUDGET_MS). */
    discoveryBudgetMs?: number;
  } = {},
): Promise<FormRunner> {
  const { chromium } = await import("@playwright/test");
  const hydrationTimeoutMs = opts.hydrationTimeoutMs ?? HYDRATION_TIMEOUT_MS;
  const settleMs = opts.settleMs ?? FILL_SETTLE_MS;
  const submitTimeoutMs = opts.submitTimeoutMs ?? PAGE_TIMEOUT_MS;
  const fillTimeoutMs = opts.fillTimeoutMs;
  const discoveryBudgetMs = opts.discoveryBudgetMs ?? FORM_DISCOVERY_BUDGET_MS;
  /** Where the form was, filled in by `probe` for `submit` to report. */
  type Located = { formAt?: string; discoveredLooked?: number; discoveredTotal?: number };
  const runner = {
    coverage: (urls: readonly string[]) => checkTurnstileCoverage(urls, { hydrationTimeoutMs }),
    async submit(o: Parameters<FormRunner["submit"]>[0]): Promise<FormSubmitOutcome> {
      const located: Located = {};
      const out = await runner.probe(o, located);
      if (!("formPresent" in out)) return out;
      if (out.formPresent)
        return located.formAt === undefined ? out : { ...out, formAt: located.formAt };
      return located.discoveredLooked === undefined
        ? out
        : {
            ...out,
            discoveredLooked: located.discoveredLooked,
            ...(located.discoveredTotal !== undefined &&
            located.discoveredTotal !== located.discoveredLooked
              ? { discoveredTotal: located.discoveredTotal }
              : {}),
          };
    },
    async probe(
      { baseUrl, testSitekey }: Parameters<FormRunner["submit"]>[0],
      located: Located,
    ): Promise<FormSubmitOutcome> {
      // Per-site safety preflight — refuse before a browser launches to submit.
      const formsHealth = await readFormsHealth(baseUrl);
      if (!formsHealth.testMode) {
        if (formsHealth.unreadable !== undefined)
          return { testModeUndeclared: true, healthUnreadable: formsHealth.unreadable };
        if (formsHealth.none !== true) return { testModeUndeclared: true };
        // The site declares it has no form. Believed only on evidence: look at
        // the routes the probe would submit on, and submit nothing either way
        // (no marker guard, no fill, no click). None found is n/a, the verdict a
        // testMode site with no form already earns; a form found, or a look that
        // could not run, stays uncovered.
        const looked: { discovered?: number; total?: number } = {};
        const declaredNone = await lookForContactForm(
          { launch: () => launchBrowser(chromium) },
          baseUrl,
          looked,
          discoveryBudgetMs,
        );
        if (declaredNone !== null) return { testModeUndeclared: true, declaredNone };
        if (looked.discovered !== undefined) located.discoveredLooked = looked.discovered;
        if (looked.total !== undefined) located.discoveredTotal = looked.total;
        return { formPresent: false, formsHealth };
      }
      // Hoisted above the try: the catch below reports what the widget did, and
      // the listener that sets this is attached inside.
      let turnstileHostnameRejected = false;
      let turnstileScriptLoaded = false;
      let turnstileInitFailed = false;
      let turnstileWidgetError = false;
      // Hoisted for the same reason as the flags, not merely for tidiness: this is
      // the ONE signal the verdict short-circuits on, so a throw AFTER the sample
      // used to discard a container the run had already seen and hand back
      // "looked, cannot tell" — clearing a verdict it had positively earned.
      let containerPresent = false;
      const synthesized: string[] = [];
      let resynthesized: string[] = [];
      /** What the first attempt saw when it refused to click (#1737). */
      let firstRefusal: string | undefined;
      const retried = () => (firstRefusal === undefined ? {} : { retried: firstRefusal });
      // Hoisted with the rest: a click a consent gate blocked throws, and the
      // catch below names the gate.
      let consent: ConsentGates = { unanswerable: false };
      // An unanswered gate is named only on a failure, and only if no answer came
      // later: a dialog that merely mentions cookies must not mark a pass.
      const consentNote = (failed: boolean) => ({
        ...(consent.answered !== undefined ? { consentAnswered: consent.answered } : {}),
        ...(failed && consentBlocked(consent) ? { consentUnanswered: true as const } : {}),
      });
      const browser = await launchBrowser(chromium);
      try {
        // At most two attempts, and the second only after the first refused to
        // click and saw no same-site POST (#1737): such a refusal sent nothing,
        // so a fresh page cannot double-submit. Anything that clicked returns
        // from the first. What the verdict reads is reset, so attempt 2 is
        // judged on what attempt 2 saw.
        for (let attempt = 1; ; attempt++) {
          delete located.formAt;
          delete located.discoveredLooked;
          delete located.discoveredTotal;
          synthesized.length = 0;
          resynthesized.length = 0;
          containerPresent = false;
          turnstileHostnameRejected = false;
          turnstileScriptLoaded = false;
          turnstileInitFailed = false;
          turnstileWidgetError = false;
          const ctx = await browser.newContext();
          const page = await ctx.newPage();
          consent = await answerConsentGates(page);
          // The token VALUE the probe injects (see injectExpr below for why).
          const tokenValue = `testmode-${testSitekey}`;
          // The marker guard, in every document this page loads (#1736 review): a
          // capturing submit listener that puts the marker on whatever form is
          // submitted. injectExpr below installs the same guard only in the
          // document it runs in, and a reload (a consent answer, a site script)
          // would take that one away before the click.
          await page.addInitScript(markerGuardExpr(tokenValue));
          // The tell that the framework recreated the DOM under the probe (Svelte 5
          // logs a svelte.dev/e/hydration_mismatch warning when it does). Recorded
          // for the failure detail — on 2026-08-31 this was the discriminator
          // between reddoor's failing probe and its passing ones.
          let hydrationMismatch = false;
          let firstPageError: string | undefined;
          // A request this page made that may have sent the form: a refusal after
          // one is never retried (#1737 review).
          let formMaySent = false;
          let formPath = "";
          page.on("request", (req) => {
            formMaySent ||= maySendForm(
              {
                method: req.method(),
                url: req.url(),
                body: req.postData(),
                contentType: req.headers()["content-type"],
              },
              baseUrl,
              formPath,
            );
          });
          // The site's REAL Turnstile widget renders here — the probe never swaps
          // the sitekey (see the note on TurnstileObservation), so this is the one
          // place in the fleet that sees a production widget on its production
          // hostname. Attached at page creation, BEFORE any navigation: api.js
          // throws during load, so a listener added later misses it entirely.
          // Both channels, because Cloudflare surfaces the rejection as an uncaught
          // error AND (separately) as a console error next to the 400 from
          // challenges.cloudflare.com; either alone is enough, and the flag is
          // monotonic so a double report is harmless.
          const noteTurnstile = (text: string) => {
            if (TURNSTILE_HOSTNAME_REJECTED.test(text)) turnstileHostnameRejected = true;
            if (TURNSTILE_INIT_FAILED.test(text)) turnstileInitFailed = true;
            if (TURNSTILE_WIDGET_ERROR.test(text)) turnstileWidgetError = true;
          };
          page.on("pageerror", (err) => {
            firstPageError ??= firstLine(err?.message ?? err);
            noteTurnstile(String(err?.message ?? err));
          });
          page.on("console", (msg) => {
            if (msg.text().includes("hydration_mismatch")) hydrationMismatch = true;
            // EVERY level, not just errors: the starter reports a failed widget load
            // at console.warn, and narrowing this to errors is how a widget that
            // never initialised earned a "pass" in the first draft. The regexes are
            // the guard, not the log level.
            noteTurnstile(msg.text());
          });
          // Did Cloudflare's script actually arrive? A 2xx here is what turns the
          // server-rendered mount point into a real widget; without it `window
          // .turnstile` never exists and no token is ever minted, while the div sits
          // in the DOM looking exactly like a healthy site.
          page.on("response", (res) => {
            if (TURNSTILE_API_JS.test(res.url()) && res.status() >= 200 && res.status() < 300) {
              turnstileScriptLoaded = true;
            }
          });
          // Probe each candidate route; none carrying a form ⇒ no contact form (n/a).
          // findFormPath leaves the page on the route it selected, so the fills below
          // act on the form it found. No form there ⇒ the routes the site
          // declares in `forms.paths`, which it vouches forward the marker.
          const probePage = page as unknown as FormProbePage;
          const contactLook: RouteLook = {};
          let found = await findFormPath(probePage, baseUrl, CONTACT_PATHS, contactLook);
          if (!found && formsHealth.paths) {
            let declaredLook: RouteLook = {};
            found = await findFormPath(probePage, baseUrl, formsHealth.paths, declaredLook);
            // Nothing was sent, so a second look is safe, and one timeout or 5xx
            // does not raise the alarm a lost form raises (#1999).
            if (!found && attempt === 1) {
              await page.waitForTimeout(SECOND_LOOK_MS);
              declaredLook = {};
              found = await findFormPath(probePage, baseUrl, formsHealth.paths, declaredLook);
            }
            if (found) located.formAt = new URL(found).pathname;
            // The site says a form is there and none rendered: its form is down
            // (a 404, a 500, a redirect away), which is a failure, never the
            // n/a that would clear its last pass. Nothing was sent.
            else if (attempt === 1)
              return {
                formPresent: true,
                success: false,
                ...consentNote(true),
                detail: declaredFormMissingDetail(formsHealth.paths, declaredLook.emailless),
                turnstile: {
                  containerPresent,
                  scriptLoaded: turnstileScriptLoaded,
                  hostnameRejected: turnstileHostnameRejected,
                  initFailed: turnstileInitFailed,
                  widgetError: turnstileWidgetError,
                },
                formsHealth,
              };
          }
          if (!found && contactLook.host !== undefined && attempt === 1)
            // A contact route that left the site (an old domain 301ing to a new
            // one), with no form on a contact or declared route either, is a
            // failure, as it was when the probe followed it, never n/a. Checked
            // after the declared routes, so a site that vouches for one is tested.
            return {
              formPresent: true,
              success: false,
              ...consentNote(true),
              detail: offSiteRedirectDetail(contactLook.host),
              turnstile: {
                containerPresent,
                scriptLoaded: turnstileScriptLoaded,
                hostnameRejected: turnstileHostnameRejected,
                initFailed: turnstileInitFailed,
                widgetError: turnstileWidgetError,
              },
              formsHealth,
            };
          if (!found && attempt === 1) {
            // Still none: look along the sitemap before calling the site formless,
            // and submit nothing found there (see formE2eUndeclaredFormSummary).
            const discovered = await discoverForm(probePage, baseUrl, discoveryBudgetMs);
            if (discovered.at) return { undeclaredFormAt: new URL(discovered.at).pathname };
            // A contact route that errored, or a sitemap none of whose routes
            // loaded, may hold the form: n/a would clear the last verdict on it.
            const unread = [...(contactLook.unread ?? []), ...discovered.unread];
            if (unread.length > 0) return { routesUnread: unread };
            located.discoveredLooked = discovered.loaded;
            located.discoveredTotal = discovered.total;
          }
          if (!found) {
            // The fresh load found no form where the first found one: that is not
            // "no contact form" (n/a), it is the same failure seen twice (review).
            if (attempt > 1)
              return {
                formPresent: true,
                success: false,
                ...retried(),
                ...consentNote(true),
                detail:
                  "the first load refused to click (testMode marker missing), so nothing was sent;" +
                  ` on a fresh load no contact form was found at all; the first: ${firstRefusal}`,
                turnstile: {
                  containerPresent,
                  scriptLoaded: turnstileScriptLoaded,
                  hostnameRejected: turnstileHostnameRejected,
                  initFailed: turnstileInitFailed,
                  widgetError: turnstileWidgetError,
                },
                formsHealth,
              };
            return { formPresent: false, formsHealth };
          }

          formPath = new URL(found).pathname;

          // Sampled on the route findFormPath SETTLED on, so a `.cf-turnstile` seen
          // on `/contact` is never attributed to a `/` probe or vice versa. The
          // container is server-rendered by the starter's TurnstileWidget (its
          // `{#if turnstileSiteKey}` runs during SSR), so it is present at
          // domcontentloaded and needs no wait — unlike the iframe, which invisible
          // mode never leaves behind and which is therefore NOT a health signal.
          containerPresent = await page
            .locator(".cf-turnstile")
            .count()
            .then((n) => n > 0)
            .catch(() => false);
          // Read at the END of the run, not here: api.js is async and the response
          // may land after this point, whereas the container is server-rendered and
          // must be sampled on the settled route.
          const turnstileSeen = (): TurnstileObservation => ({
            containerPresent,
            scriptLoaded: turnstileScriptLoaded,
            hostnameRejected: turnstileHostnameRejected,
            initFailed: turnstileInitFailed,
            widgetError: turnstileWidgetError,
          });

          // Inject the testMode marker + a Turnstile token into the submitted form.
          // The site declared forwarding (preflight above), so the marker routes the
          // submission away from every real sink via central ingest's testMode
          // short-circuit; that branch also skips Turnstile enforcement, making the
          // token's value inconsequential — the CF public test sitekey documents the
          // zero-secret path past the client widget. String-form evaluate
          // (mirrors browser.ts) so the browser-context code isn't type-checked
          // against the Node lib (no DOM globals in this project's tsconfig). The
          // token value is a hardcoded constant (never user input), so inlining it
          // via JSON.stringify into the expression string is safe.
          const injectExpr = `
          (function () {
            const f = document.querySelector("form");
            if (!f) return;
            const mark = (form) => {
              const add = (name, value) => {
                let el = form.querySelector('input[name="' + name + '"]');
                if (!el) {
                  el = document.createElement("input");
                  el.type = "hidden";
                  el.name = name;
                  form.appendChild(el);
                }
                el.value = value;
              };
              add("testMode", "true");
              add("cf-turnstile-response", ${JSON.stringify(tokenValue)});
            };
            mark(f);
            // The click blurs the last filled field, and a page that re-renders on
            // that change event drops the hidden inputs added above. A capturing
            // listener on window runs before the site's own submit handler, so the
            // form it reads carries the marker whatever happened since.
            if (!window.__formE2eMarkerGuard) {
              window.__formE2eMarkerGuard = true;
              window.addEventListener(
                "submit",
                (e) => {
                  if (e.target instanceof HTMLFormElement) mark(e.target);
                },
                true,
              );
            }
          })();
        `;
          // Fills are per-field best-effort (a site may lack a phone field), but
          // WHICH fills landed is tracked so the pre-click verification below knows
          // exactly what to expect. The whole sequence is re-runnable on purpose.
          // The name as written wins, and any other case only when there is none
          // (#2000): an `EMAIL` newsletter box above the form must not take the fill.
          const field = async (name: string, value: string) => {
            const has = async (selector: string) =>
              (await page
                .locator(selector)
                .count()
                .catch(() => 1)) > 0;
            const exact = `[name="${name}"]`;
            if (await has(exact)) return { selector: exact, value };
            const anyCase = `[name="${name}" i]`;
            return (await has(anyCase))
              ? { selector: anyCase, value }
              : { selector: exact, value, timeout: ABSENT_FIELD_MS };
          };
          // A route is checked for a move off the site when it loads. A script or
          // meta refresh can still move it later, and what follows would then act
          // on another host's form (#2001). Asked before the fills, before a refill
          // and just before the click.
          const leftSite = (): FormSubmitOutcome | null =>
            isSameSitePost(page.url(), baseUrl)
              ? null
              : {
                  formPresent: true,
                  success: false,
                  ...retried(),
                  ...consentNote(true),
                  detail: leftSiteDetail(hostOf(page.url())),
                  turnstile: turnstileSeen(),
                  formsHealth,
                };
          const filled: { selector: string; value: string; timeout?: number }[] = [];
          const fillAll = async () => {
            for (const f of fills) {
              const landed = await page
                .fill(
                  f.selector,
                  f.value,
                  fillTimeoutMs !== undefined
                    ? { timeout: fillTimeoutMs }
                    : f.timeout !== undefined
                      ? { timeout: f.timeout }
                      : {},
                )
                .then(() => true)
                .catch(() => false);
              if (landed && !filled.some((s) => s.selector === f.selector)) filled.push(f);
            }
            const more = (await page
              .evaluate(SYNTHESIZE_REQUIRED_EXPR)
              .catch(() => [])) as string[];
            for (const name of more) if (!synthesized.includes(name)) synthesized.push(name);
            await page.evaluate(injectExpr);
          };
          // Nothing is filled or injected until the page has hydrated (#1148). The
          // hidden inputs injectExpr appends are nodes the server never rendered, so
          // Svelte 5 claiming the tree after they land is a hydration mismatch: it
          // re-mounts the form and wipes the fills, and the check below then reported
          // the probe's own wipe as `refilled` — 5 of 5 runs on Mantis (2026-10-04).
          // `hydrationTimeoutMs: 0` skips the wait; the fixture test uses it as the
          // control that shows the wipe is still detectable.
          const hydration =
            hydrationTimeoutMs > 0
              ? await waitForHydration(page, { timeoutMs: hydrationTimeoutMs })
              : "settled";
          const leftBeforeFill = leftSite();
          if (leftBeforeFill) return leftBeforeFill;
          const fills = [
            await field("name", "Reddoor Monitor"),
            await field("email", "monitor+e2e@reddoorla.com"),
            await field("phone", PROBE_PHONE),
            await field("message", SYNTHETIC_TEXT),
          ];
          // Set before the fills: the first of them can answer a consent gate that was
          // already up, and so reload the page.
          await page.evaluate("window.__formE2eDocument = true").catch(() => {});
          const fillStartedAt = Date.now();
          await fillAll();
          const fillMs = Date.now() - fillStartedAt;

          // Beat the bot-timing screen, then submit and wait for the success banner
          // (role="status") the starter renders on a successful action.
          await page.waitForTimeout(settleMs);

          // A dry run of the submit click: everything the click waits for, a consent
          // gate answered included, and no click. A gate that reloads the page on its
          // answer does it here, so the fresh form is filled below and not sent empty
          // (#1800). Its failure is the real click's to report.
          const submitButton = page.locator('button[type="submit"], input[type="submit"]').first();
          if ((await submitButton.count().catch(() => 0)) > 0)
            await submitButton
              .click({ trial: true, timeout: Math.min(TRIAL_CLICK_MS, submitTimeoutMs) })
              .catch(() => {});
          // Asked of the document, not counted by its load event: the dry run can end on
          // the new page before that page has finished parsing.
          const reloaded =
            (await page
              .evaluate('window.__formE2eDocument ? "same" : "new"')
              .catch(() => "new")) === "new";
          if (reloaded) {
            await page
              .waitForLoadState("domcontentloaded", { timeout: TRIAL_CLICK_MS })
              .catch(() => {});
            if (hydrationTimeoutMs > 0)
              await waitForHydration(page, { timeoutMs: hydrationTimeoutMs });
          }

          // Asked here too, or the refill below would type into the other host's form.
          const leftBeforeRefill = leftSite();
          if (leftBeforeRefill) return leftBeforeRefill;

          // Verify the fills survived the settle, and refill once if not. A client
          // re-render during the settle discards everything fillAll did — seen live
          // on 2026-08-31, when a hydration mismatch on reddoor's /contact recreated
          // the form: the click then hit empty `required` fields, native validation
          // blocked the submit, and the night's warn line ("no success banner —
          // POST 200") pointed at a Turnstile telemetry POST instead. The race is
          // widest on slow runners (hydration lands late), which is exactly where
          // the nightly runs.
          // `cf-turnstile-response` is deliberately NOT verified: the Turnstile
          // widget inserts its OWN input with that name while it renders (an
          // erroring widget included), and a first-match lookup then reads the
          // widget's value — the 2026-08-31 live check false-positived "wiped" on
          // every run because of it. `testMode` only ever exists because this
          // probe added it, so it is the sound canary for a re-render wipe.
          const expected = [...filled, { selector: 'input[name="testMode"]', value: "true" }];
          // The two checks below swallow a throw on purpose (0 wiped, marker absent),
          // and #1737's three refusals could not say whether they had. Kept for the
          // refusal's detail.
          let wipeCheckError: string | undefined;
          let markerCheckError: string | undefined;
          const wipedCount = (await page
            .evaluate(
              `
          (function () {
            const expected = ${JSON.stringify(expected)};
            let wiped = 0;
            for (const { selector, value } of expected) {
              const el = document.querySelector(selector);
              if (!el || el.value !== value) wiped++;
            }
            return wiped;
          })();
        `,
            )
            .catch((e: unknown) => {
              wipeCheckError = firstLine(e);
              return 0;
            })) as number;
          resynthesized =
            wipedCount > 0
              ? []
              : ((await page.evaluate(SYNTHESIZE_REQUIRED_EXPR).catch(() => [])) as string[]);
          for (const name of resynthesized) if (!synthesized.includes(name)) synthesized.push(name);
          // A reload is not a re-render: the consent note says why the page was new.
          const refilled = wipedCount > 0 && !reloaded;
          const hydrationUnconfirmed = refilled && hydration !== "marker";
          if (wipedCount > 0) {
            await fillAll();
          } else if (resynthesized.length > 0) await page.evaluate(injectExpr);
          // A new document starts the site's bot-timing clock again, whether or not its
          // fields had to be filled again.
          if (reloaded) await page.waitForTimeout(settleMs);
          // Read here, not at the click, so nothing comes between the marker check and
          // the click. A region already showing says nothing about the order (#1818).
          const statusRegion = page.locator('[role="status"]').first();
          const statusWasVisible = await statusRegion.isVisible().catch(() => false);
          const takesFiles =
            (await page
              .locator('form input[type="file"]')
              .count()
              .catch(() => 1)) > 0;
          // The last thing before the click: the marker must be on the form. A page
          // that re-renders on a change event drops the hidden input this probe
          // added, and an unmarked submission is a real lead to the client. Refuse
          // to click rather than send one.
          const markerPresent = (await page
            .evaluate(
              `(function () {
              const el = document.querySelector('form [name="testMode"]');
              return !!el && el.value === "true";
            })();`,
            )
            .catch((e: unknown) => {
              markerCheckError = firstLine(e);
              return false;
            })) as boolean;
          const leftBeforeClick = leftSite();
          if (leftBeforeClick) return leftBeforeClick;
          if (!markerPresent) {
            const where = (await page
              .evaluate(
                `(function () { return { url: location.href, forms: document.forms.length }; })();`,
              )
              .catch((e: unknown) => ({ error: firstLine(e) }))) as
              { url: string; forms: number } | { error: string };
            const evidence = [
              `fills landed ${filled.length}/${fills.length} in ${(fillMs / 1000).toFixed(1)} s`,
              "error" in where
                ? `page unreadable: ${where.error}`
                : `page ${where.url} with ${where.forms} <form>`,
              ...(wipeCheckError ? [`wipe check threw: ${wipeCheckError}`] : []),
              ...(markerCheckError ? [`marker check threw: ${markerCheckError}`] : []),
              ...(firstPageError ? [`first page error: ${firstPageError}`] : []),
              ...(formMaySent && attempt === 1
                ? ["the page may already have sent the form, so no retry"]
                : []),
            ].join("; ");
            if (attempt === 1 && !formMaySent) {
              firstRefusal = evidence;
              await ctx.close().catch(() => {});
              continue;
            }
            return {
              formPresent: true,
              success: false,
              ...(refilled ? { refilled } : {}),
              ...(hydrationUnconfirmed ? { hydrationUnconfirmed } : {}),
              ...(synthesized.length > 0 ? { synthesized } : {}),
              ...(resynthesized.length > 0 ? { resynthesized } : {}),
              detail:
                "testMode marker missing from the form at submit — did not click, so no unmarked probe was sent" +
                ` (${evidence}${firstRefusal === undefined ? "" : `; on a fresh load too, the first: ${firstRefusal}`})`,
              turnstile: turnstileSeen(),
              formsHealth,
            };
          }
          // Capture the action POST so a failure names the real server response
          // (espada 2026-07-10: three "no success banner" warns were undiagnosable
          // without it — the POST status/alert text is the evidence). SAME-SITE
          // only: an any-POST predicate matched Google Analytics' beacon and
          // Turnstile telemetry first, so the 2026-08-31 warn lines ("POST 204",
          // "POST 200") named third parties while the action POST never fired —
          // and BUDGET_THIN could time a beacon instead of the action.
          // Stamped as a side-effect rather than awaited here on purpose: awaiting
          // the POST before the banner would serialize two 30s timeouts in the
          // no-POST case and double the worst-case run. `startedAt` is assigned at
          // the click below — a same-site POST before the click is unlikely but
          // free to happen, and `Date.now() - 0` would be the epoch — an absurd
          // "elapsed" that would trip BUDGET_THIN, the exact false warn this
          // measurement exists to kill. Un-clicked → leave it undefined; the
          // audit treats absent timing as "no claim to make".
          let startedAt = 0;
          let postElapsedMs: number | undefined;
          // The consent dialog's own form is marked like any other, so its POST is told
          // apart by what it lacks: the address the probe typed (#1800).
          const emailFilled = filled.some((f) => f.value.includes(PROBE_MAILBOX));
          const isMarkerPost = (req: {
            method(): string;
            url(): string;
            postData(): string | null;
            headers(): Record<string, string>;
          }) =>
            req.method() === "POST" &&
            isSameSitePost(req.url(), baseUrl) &&
            carriesProbeMarker(req.postData(), req.headers()["content-type"], takesFiles) &&
            !(consent.pressed && emailFilled && lacksProbeEmail(req.postData()));
          // Sent, as against answered: "no POST was sent" and "it never answered"
          // are different failures (#1668).
          let markerPostSent = false;
          // A marked POST to another host is not the site's action, but the detail
          // must not then say nothing was sent (#1668 review). Only after the click:
          // a recorder's batch before it is not the form's.
          let offHostPost: string | undefined;
          // Where a 307/308 sent the action's own POST. It explains the failure even
          // though a same-site POST went first; a copy to another host does not.
          let redirectedTo: string | undefined;
          page.on("request", (req) => {
            const from = req.redirectedFrom();
            if (from && isMarkerPost(from) && !isSameSitePost(req.url(), baseUrl))
              redirectedTo ??= new URL(req.url()).host;
            if (isMarkerPost(req)) markerPostSent = true;
            else if (
              startedAt > 0 &&
              req.method() === "POST" &&
              !isSameSitePost(req.url(), baseUrl) &&
              sendsMarkerField(req.postData())
            )
              offHostPost ??= new URL(req.url()).host;
          });
          const postResponse = page
            .waitForResponse(
              // A 307 or 308 sends the same POST on, marker and all, so the answer to
              // judge is the one it leads to (#1817).
              (r) => isMarkerPost(r.request()) && r.status() !== 307 && r.status() !== 308,
              { timeout: submitTimeoutMs },
            )
            .then((r) => {
              if (startedAt > 0) postElapsedMs = Date.now() - startedAt;
              return r;
            })
            .catch(() => null);
          // Both standard submit controls: reddoor-website uses `<input type="submit">`
          // (its first enrolled run timed out matching button-only and false-failed).
          // Timed from the click so `elapsedMs` measures what a visitor waits for —
          // the site action plus its central ingest call — and not the page load,
          // the fills, or the deliberate FILL_SETTLE_MS pause.
          startedAt = Date.now();
          await submitButton.click({ timeout: submitTimeoutMs });
          const ok = await statusRegion
            .waitFor({ state: "visible", timeout: submitTimeoutMs })
            .then(() => true)
            .catch(() => false);
          const elapsedMs = Date.now() - startedAt;
          // The banner alone is not the verdict (#1610, #1668): a site can render
          // its error into the same `role="status"` region as its thanks, before or
          // without its POST. A pass is the marker POST answering below 400 (a
          // native form's 303 included), however long after the region showed, up
          // to the submit cap. The wait costs nothing when the POST has answered.
          const settledPost = ok ? await postResponse : null;
          // Compared by their stamps, with slack for two browser messages that arrive
          // out of order: a page that shows its error just after the answer (#1818).
          const postAfterStatus =
            ok &&
            !statusWasVisible &&
            postElapsedMs !== undefined &&
            postElapsedMs > elapsedMs + STATUS_ORDER_SLACK_MS;
          // A SvelteKit action's failure arrives as a 200 whose JSON says so.
          const bodyFailure =
            settledPost !== null && settledPost.status() < 400
              ? actionFailureStatus(await settledPost.text().catch(() => ""))
              : null;
          const bannerLied =
            ok && (settledPost === null || settledPost.status() >= 400 || bodyFailure !== null);
          if (ok && !bannerLied) {
            // The submission counts for the route it was made on. Each other route
            // the site declares is loaded too, so a lost form is noticed, and is
            // not submitted: one test lead per site a night (#2002).
            const others = (formsHealth.paths ?? []).filter(
              (p) => new URL(p, baseUrl).href !== found,
            );
            const missing =
              others.length > 0
                ? await routesWithoutForm(
                    (await ctx.newPage()) as unknown as Parameters<typeof routesWithoutForm>[0],
                    baseUrl,
                    others,
                  )
                : [];
            return {
              formPresent: true,
              success: missing.length === 0,
              ...(missing.length > 0
                ? { detail: otherDeclaredFormMissingDetail(new URL(found).pathname, missing) }
                : {}),
              ...(others.length > 0 && missing.length === 0 ? { declaredSeen: others } : {}),
              elapsedMs,
              ...retried(),
              ...(postElapsedMs !== undefined ? { postElapsedMs } : {}),
              ...(refilled ? { refilled } : {}),
              ...(hydrationUnconfirmed ? { hydrationUnconfirmed } : {}),
              ...(synthesized.length > 0 ? { synthesized } : {}),
              ...(resynthesized.length > 0 ? { resynthesized } : {}),
              ...consentNote(false),
              turnstile: turnstileSeen(),
              formsHealth,
            };
          }
          const actionResp = await postResponse;
          const alertText = await page
            .locator('[role="alert"]')
            .first()
            .textContent({ timeout: 1000 })
            .catch(() => null);
          // What is the form's state NOW? Empty required fields mean native
          // validation blocked the submit client-side — the one answer "POST
          // status alone" can never give.
          const formState = (await page
            .evaluate(
              `
          (function () {
            const f = document.querySelector("form");
            if (!f) return { formPresent: false, checkValidity: null, emptyRequired: [] };
            const emptyRequired = [];
            for (const el of f.querySelectorAll("input, textarea, select")) {
              if (el.required && !String(el.value).trim())
                emptyRequired.push(el.name || el.id || el.type);
            }
            return { formPresent: true, checkValidity: f.checkValidity(), emptyRequired };
          })();
        `,
            )
            .catch(() => null)) as NoBannerFormState | null;
          const wentTo = redirectedTo ?? (markerPostSent ? undefined : offHostPost);
          const post = actionResp
            ? {
                status: actionResp.status(),
                ...(actionResp.status() >= 400 || bodyFailure !== null
                  ? { bodyBit: (await actionResp.text().catch(() => "")).slice(0, 80) }
                  : {}),
              }
            : null;
          return {
            formPresent: true,
            success: false,
            ...(refilled ? { refilled } : {}),
            ...(hydrationUnconfirmed ? { hydrationUnconfirmed } : {}),
            ...(synthesized.length > 0 ? { synthesized } : {}),
            ...(resynthesized.length > 0 ? { resynthesized } : {}),
            ...consentNote(true),
            ...retried(),
            detail: noBannerDetail({
              post,
              alertText,
              formState,
              hydrationMismatch,
              refilled,
              hydrationUnconfirmed,
              ...(bannerLied ? { bannerShown: true } : {}),
              ...(actionResp === null && markerPostSent && !wentTo ? { postUnanswered: true } : {}),
              ...(actionResp === null && wentTo ? { offHostPost: wentTo } : {}),
              ...(bannerLied && postAfterStatus ? { postAfterStatus: true } : {}),
            }),
            turnstile: turnstileSeen(),
            formsHealth,
          };
        }
      } catch (err) {
        // A thrown probe still carries whatever the widget did — every signal is
        // hoisted above the try and monotonic, so evidence gathered before the
        // throw is real and must not be discarded. That includes the container:
        // the submit `.click()` has a 30s timeout and can throw long after the
        // sample, and reporting a hard `false` there sent the verdict down its
        // `!containerPresent` short-circuit and CLEARED a "pass" the same run had
        // just earned. A throw before the sample still reports false, which is the
        // honest answer for a run that never looked.
        return {
          formPresent: true,
          success: false,
          detail: probeErrorDetail(err, consent),
          ...retried(),
          ...consentNote(true),
          ...(synthesized.length > 0 ? { synthesized } : {}),
          ...(resynthesized.length > 0 ? { resynthesized } : {}),
          turnstile: {
            containerPresent,
            scriptLoaded: turnstileScriptLoaded,
            hostnameRejected: turnstileHostnameRejected,
            initFailed: turnstileInitFailed,
            widgetError: turnstileWidgetError,
          },
          formsHealth,
        };
      } finally {
        await browser.close().catch(() => {});
      }
    },
  };
  return { coverage: runner.coverage, submit: runner.submit };
}
