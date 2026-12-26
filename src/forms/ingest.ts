import { TEST_MODE_ID } from "./types.js";
import type { WebsiteRow } from "../fleet/site-row.js";
import type {
  SubmissionRow,
  SubmissionInput,
  NotifyStatus,
  SubmissionStatus,
} from "../reports/submission-row.js";
import { normalizeSubmission, type NormalizedSubmission } from "./payload.js";
import type { TurnstileOutcome, TurnstileVerification } from "./turnstile.js";
import { SPAM_THRESHOLD, type SpamVerdict } from "./spam-classifier.js";

/** How far back the duplicate-spray AND repeat-sender lookups scan. Sprays arrive in
 *  bursts but bots also re-run for weeks; 30 days catches repeats without an unbounded
 *  table scan. */
const DUPLICATE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export type IngestDeps = {
  getWebsiteBySlug: (slug: string) => Promise<WebsiteRow | null>;
  createSubmission: (input: SubmissionInput) => Promise<SubmissionRow>;
  /** Optional last-resort capture for a lead whose site lookup THREW (a store
   *  outage, not an unknown slug). When present, the lead is persisted here and
   *  the visitor still gets "accepted"; `db replay-deadletters` re-runs it once
   *  the lookup recovers. Absent → the error propagates exactly as before, so
   *  callers that never wired it are byte-for-byte unchanged. */
  deadLetter?: (input: {
    siteSlug: string;
    payload: unknown;
    turnstile: TurnstileVerification;
    error: string;
    receivedAt: Date;
  }) => Promise<{ id: string }>;
  notify: (
    site: WebsiteRow,
    submission: SubmissionRow,
  ) => Promise<{ status: NotifyStatus; messageId: string | null }>;
  stampNotified: (id: string, status: NotifyStatus, messageId: string | null) => Promise<void>;
  now: () => Date;
  /** Optional spam classifier. When present, its verdict drives the stored
   *  status/score/reason; absent → every submission scores 0 (fail-open, clean).
   *  Injected so the classifier stays a pure, transport-agnostic leaf. */
  classifySpam?: (n: NormalizedSubmission, turnstile: TurnstileOutcome) => SpamVerdict;
  /** Optional: fleet-wide duplicate/near-duplicate body lookup since `since`. Drives
   *  the duplicate-spray signal — the same pitch blasted to many sites shows up as
   *  identical (`exact`) or template-substituted (`similar`, token-set Jaccard) bodies.
   *  Statuses let the retro re-bucket pick still-'new' prior copies; siteId+email let
   *  the caller exempt a genuine same-sender resubmission on the same site. Absent →
   *  the check is skipped (fail-open clean). */
  findRecentDuplicates?: (
    message: string,
    since: Date,
  ) => Promise<{
    exact: Array<{ id: string; status: string; siteId: string; email: string }>;
    similar: Array<{ id: string; status: string; siteId: string; email: string }>;
  }>;
  /** Optional: recent non-newsletter submissions from the same email since `since`.
   *  Drives the cross-site repeat-sender signal — the fleet's sites are unrelated
   *  businesses, so one address contacting 2+ of them within the window is a
   *  solicitation tell. Absent → the check is skipped (fail-open clean). */
  listRecentSubmissionsForEmail?: (
    email: string,
    since: Date,
  ) => Promise<Array<{ id: string; siteId: string; status: string }>>;
  /** Optional: retroactively re-bucket prior still-'new' rows once a later copy
   *  identifies a spray (the first copy is delivered by design). Implementations
   *  must only touch status='new' rows. Best-effort — failures are swallowed. */
  retroBucket?: (ids: string[], reason: string) => Promise<void>;
  /** Optional: POST a newsletter submission to the site's configured webhook
   *  (best-effort). Omitted in tests/handlers that don't need it. */
  forwardNewsletter?: (
    webhookUrl: string,
    submission: SubmissionRow,
    site: WebsiteRow,
  ) => Promise<{ ok: boolean; status: number }>;
  /** Optional: POST a submission of ANY opted-in form type, with its full body,
   *  to the site's form webhook (`site.formWebhook`, best-effort). Separate from
   *  `forwardNewsletter` on purpose: a site wired to the newsletter webhook keeps
   *  receiving exactly the lean newsletter body it maps today. */
  forwardForm?: (
    webhookUrl: string,
    submission: SubmissionRow,
    site: WebsiteRow,
  ) => Promise<{ ok: boolean; status: number }>;
  /** Optional: add a newsletter submitter to the site's Mailchimp audience
   *  (best-effort). Omitted where unused. `tagged:false` reports a member who was
   *  upserted but could NOT be tagged — recorded separately, see FANOUT below. */
  addToMailchimp?: (
    site: WebsiteRow,
    submission: SubmissionRow,
  ) => Promise<{ ok: boolean; status: number; tagged?: boolean }>;
  /** Optional: persist the newsletter fan-out outcome on the row (see FANOUT below).
   *  Best-effort — failures are swallowed. Absent → the fan-out still runs, just
   *  unrecorded (older callers and most tests). */
  stampFanout?: (id: string, fanoutStatus: string) => Promise<void>;
  /** Optional: run the best-effort tail (notify → stamp → fan-out) AFTER the
   *  response instead of before it. Production passes Netlify's
   *  `context.waitUntil`, which keeps the invocation alive until the promise
   *  settles. Absent → the tail runs inline, exactly as it always did; this is a
   *  latency change, never a behavioural one.
   *
   *  Why it matters: the submitting site waits on this response under an abort
   *  budget (forms/client.ts `INGEST_TIMEOUT_MS`). Once the row is written the
   *  lead is captured, so every further second spent on email/webhook providers
   *  is time in which a captured lead can still be reported to the visitor as a
   *  failed submission — which is exactly what happened to 1836dig on
   *  2026-08-03. */
  defer?: (work: Promise<unknown>) => void;
};

/** The sites whose own server composes `message` and says so with
 *  `extra.composedMessage`. A list, not "any gated site": one whose `buildPayload`
 *  copies browser JSON into `extra` would let a bot set the flag and skip the
 *  duplicate scan (#1930). Slugs, as in `/api/forms/:slug`. */
export const COMPOSED_MESSAGE_SITES: ReadonlySet<string> = new Set(["reddoor"]);

export type IngestResult =
  | {
      status: "accepted";
      submissionId: string;
      notifyStatus: NotifyStatus | "deferred";
      /** What ingest decided about a stored submission (#2027). Absent when it decided
       *  nothing: a testMode probe, or a lead dead-lettered before its site was known.
       *  `turnstile` is `passedOnSiteHost`: a token that passed, on no other host. */
      verdict?: { spam: boolean; turnstile: boolean };
    }
  | { status: "rejected"; reason: "invalid-payload"; errors: string[] }
  /** #645. `deadLetterId` is present whenever the lead was captured on its way
   *  out — i.e. `deadLetter` was wired and the payload was not a testMode probe.
   *  The STATUS is unchanged on purpose: the handler still answers 404, so the
   *  sending site still learns its slug does not resolve. */
  | { status: "unknown-site"; slug: string; deadLetterId?: string };

export type ScreenOutDeps = {
  getWebsiteBySlug: (slug: string) => Promise<WebsiteRow | null>;
  recordScreenOut: (siteId: string, reason: "honeypot" | "too-fast") => Promise<void>;
};

export type ScreenOutResult =
  { status: "recorded"; slug: string } | { status: "unknown-site"; slug: string };

/** Extract the screen-out reason from a beacon body, or null if it isn't one.
 *  The beacon key is the reserved `_screenOut` (underscore-namespaced like `_meta`,
 *  see payload.ts). The bare `screenOut` key is the DEPRECATED pre-namespacing wire
 *  shape — sites run older package versions for a while, so the central receiver
 *  keeps accepting it. `_screenOut` wins when both are present. */
export function parseScreenOut(payload: unknown): "honeypot" | "too-fast" | null {
  if (!payload || typeof payload !== "object") return null;
  const body = payload as Record<string, unknown>;
  const v = "_screenOut" in body ? body["_screenOut"] : body["screenOut"];
  return v === "honeypot" || v === "too-fast" ? v : null;
}

/** Resolve the site and record a caught screen-out. Best-effort: a record failure is
 *  the caller's to swallow — a missed count must never error a screened bot. */
export async function ingestScreenOut(
  deps: ScreenOutDeps,
  slug: string,
  reason: "honeypot" | "too-fast",
): Promise<ScreenOutResult> {
  const site = await deps.getWebsiteBySlug(slug);
  if (!site) return { status: "unknown-site", slug };
  await deps.recordScreenOut(site.id, reason);
  return { status: "recorded", slug };
}

/**
 * Normalize → resolve site → persist → notify → stamp. The order is load-bearing:
 * the row is written BEFORE notify, and notify/stamp failures are swallowed (logged)
 * so a Resend or write-back hiccup can never turn an accepted lead into a 502.
 */
export async function ingestSubmission(
  deps: IngestDeps,
  slug: string,
  rawPayload: unknown,
  turnstileInput: TurnstileOutcome | TurnstileVerification = "unverifiable",
): Promise<IngestResult> {
  // Accept either the full verification (the production handler) or a bare outcome
  // string (older callers and virtually every test) — a string simply has no solved-
  // hostname to check. Normalized once so the body has a single shape to reason about.
  const verification: TurnstileVerification =
    typeof turnstileInput === "string"
      ? { outcome: turnstileInput, hostname: null }
      : turnstileInput;
  const turnstile = verification.outcome;
  const normalized = normalizeSubmission(rawPayload);
  if (!normalized.ok) {
    return { status: "rejected", reason: "invalid-payload", errors: normalized.errors };
  }
  // Persist before enrich (#539 Phase 0). The lookup THROWING is a store outage,
  // not an answer: the row write comes later, so a thrown lookup would 502 the
  // visitor with nothing recorded anywhere. With `deadLetter` wired, the lead
  // lands there and the visitor gets an honest
  // "accepted"; `db replay-deadletters` runs it through this same function once
  // the lookup recovers, producing a normal row with real classification+notify.
  //
  // Three deliberate boundaries:
  // - A testMode probe rethrows: it persists nothing by design, so there is
  //   nothing to save, and swallowing the outage would green the form-e2e audit
  //   precisely when central ingest is degraded.
  // - `deadLetter` itself throwing propagates: both stores are down, and the 502
  //   is honest — there is nowhere left to put the lead.
  // - `deadLetter` absent → unchanged behaviour for every caller that never
  //   wired it.
  //
  // #645: the ONE writer, used by both ways a lookup can fail to place a lead.
  // Returns null when there is nothing to capture (no writer, or a probe).
  const captureDeadLetter = async (error: string): Promise<string | null> => {
    if (!deps.deadLetter || isTestMode(rawPayload)) return null;
    const dl = await deps.deadLetter({
      siteSlug: slug,
      payload: rawPayload,
      turnstile: verification,
      error,
      receivedAt: deps.now(),
    });
    console.error(`[ingest] lead for '${slug}' dead-lettered as ${dl.id}: ${error}`);
    return dl.id;
  };

  let site: WebsiteRow | null;
  try {
    site = await deps.getWebsiteBySlug(slug);
  } catch (err) {
    const id = await captureDeadLetter(String(err));
    if (id === null) throw err;
    return { status: "accepted", submissionId: id, notifyStatus: "skipped" };
  }
  // #645. A lookup that RESOLVES to null used to return empty-handed — no row,
  // no alarm, no way back. The comment that justified it ("a junk slug is a
  // rejection, not a lead to save") predates the flip, and two facts retire it:
  //
  //  1. `/api/forms/:slug` is TOKEN-GATED before this function runs, so the
  //     slugs that reach here belong to fleet sites, not to bots guessing.
  //  2. Post-#643 the lookup reads Turso only, so a real client site whose Turso
  //     row is missing — a half-finished `ensure-site`, a deleted row —
  //     is indistinguishable here from a typo, and dropping it loses a paying
  //     client's lead permanently and silently. It is the only failure in the
  //     fleet that does that.
  //
  // The STATUS stays `unknown-site`, so the handler still answers 404 and the
  // sending site still learns its slug does not resolve. What changes is that
  // the lead now exists somewhere: the row is the record, the `deadletter`
  // attention item is the alarm, `db replay-deadletters` is the recovery.
  //
  // Unlike the throw path, a dead-letter failure here PROPAGATES rather than
  // degrading: the lookup just succeeded, so Turso is up, and a write failure on
  // a healthy store is a real error the sending site should see.
  if (!site) {
    const id = await captureDeadLetter(`unknown-site: no fleet row for '${slug}'`);
    return id === null
      ? { status: "unknown-site", slug }
      : { status: "unknown-site", slug, deadLetterId: id };
  }

  // Synthetic end-to-end probe (the `form-e2e` fleet audit). A central-only marker
  // on the payload routes the submission away from EVERY real sink: no row is
  // persisted, no spam classification, no operator/autoresponder email, no
  // newsletter fan-out — and Turnstile enforcement is bypassed (the short-circuit
  // sits before that check). The marker therefore grants a bot NO benefit: it
  // reaches no inbox/DB/webhook, so skipping Turnstile costs nothing. This
  // suppression MUST be central — the submitting site alone cannot stop the real
  // inbox firing. Validity + site resolution are still enforced above (a junk body
  // is rejected, an unknown slug is unknown-site), so the marker can't smuggle
  // anything through. Return accepted+skipped so the probe asserts success.
  if (isTestMode(rawPayload)) {
    return { status: "accepted", submissionId: TEST_MODE_ID, notifyStatus: "skipped" };
  }

  const n = normalized.value;

  // A site still under construction is where the operator tests their OWN forms:
  // one address, several unrelated sites, minutes apart. That is byte-for-byte the
  // cross-site repeat-sender signature below, so a site in development reliably
  // auto-spams its own builder's test submissions — the row lands `spam_auto`,
  // notify is skipped and the cockpit hides it, which reads exactly like "the form
  // is broken" (it did, on 2026-08-17). Spam handling on a site with no real
  // visitors protects nothing, so skip ALL of it: content scoring, the Turnstile
  // escalation, the repeat-sender scan and the duplicate/spray scan — including
  // their retroactive re-bucketing of OTHER sites' rows, which a test submission
  // has no business triggering. Re-enabled the moment the site leaves development.
  const spamHandlingEnabled = site.status !== "building";

  // A `launching` site is where the same trap moved next: the operator tests it
  // from the address they used on other sites (hedloc, 2026-11-09,
  // sub_5cace6b7…, bucketed `repeat-sender`). Unlike a `building` site it is
  // deployed and reachable, and the autoresponder goes to whatever address a bot
  // types, so the classifier, Turnstile and duplicate scans stay on. Only the
  // signal whose signature IS the operator's testing pattern is off: the
  // cross-site repeat-sender scan. And its copies may be judged by the duplicate
  // scans but may not retro-bucket other sites' rows (the operator, 2026-11-10,
  // workspace decisions/2026-11-10-0008-launching-sites-spam-handling.md).
  const launching = site.status === "launching";

  // A message the SITE composed is not visitor text, so the duplicate scans below
  // must not judge its template. reddoor's landing-page modal writes the same
  // sentence for every visitor's step one and the same question labels and
  // options for every application, so the scan read each lead after the first in
  // a 30-day window as a spray and stored it `duplicate-body`/`similar-body`,
  // silently (2026-11-03, sub_4bc17c8e…, whose Turnstile token had PASSED). The
  // site says so with `extra.composedMessage: true`, and puts whatever the
  // visitor DID type (free-text answers, anything not on its own question list)
  // in `extra.visitorText`. Only a site on COMPOSED_MESSAGE_SITES is believed.
  //
  // Two halves. The STORED half is in findRecentDuplicateSubmissions: a composed
  // row is only ever matched by its visitorText, on every scan path, so no later
  // copy of the template can mark it or retro-bucket it. The INCOMING half is
  // here: on a site that requires Turnstile, a flagged copy whose token passed on
  // the site's own host is scanned on its visitorText alone, and not at all when
  // there is none. Only a pass counts (the operator, 2026-11-03, decisions
  // -2043 option a and -2317 option 1). "Unverifiable" was let through in review
  // round 2, to spare real leads during a siteverify outage, and failed review
  // twice: a bot can choose it, by replaying one solved token
  // (`timeout-or-duplicate`, round 4) or by sending a token from its own
  // Cloudflare widget (`invalid-input-secret`, round 5), and either way one token
  // delivered unlimited step ones, each with an autoresponder. An unverifiable
  // flagged copy is now judged like any other copy. What a bot controls is in
  // visitorText on the verified path, so a pitch typed into an answer is still
  // caught as a spray. Every other path — visitor-typed messages, ungated sites,
  // an absent, failed or unverifiable token, a foreign-host pass — scans the
  // whole message, exactly as before.
  //
  // Retro-bucketing is left to a flagged copy only when its token passed on the
  // site's own host: an unproven copy may be judged, but may not judge others.
  // Both fields are read from `extra` only: normalizeSubmission also copies
  // unknown TOP-level keys into extraFields.
  //
  // INGEST decides what is stored as composed, never the caller (review round 3).
  // The stored half trusts `extra_fields.composedMessage`, so a caller-supplied
  // flag that reached storage — a top-level key, or `extra` on an ungated site or
  // with a failed token — made the row invisible to every later scan: three
  // copies of a pitch on an ungated site all landed `new`. The stored row now
  // carries `composedMessage: true`, with the visitorText read from `extra`, only
  // when this copy got the visitorText scan; otherwise the flag is dropped and the
  // row is matched by its message like any other.
  const composedFlag = isComposedMessage(rawPayload);
  const gatedComposed = composedFlag && site.requireTurnstile && COMPOSED_MESSAGE_SITES.has(slug);
  const passedOnSiteHost =
    turnstile === "pass" &&
    (verification.hostname === null ||
      turnstileHostnameAcceptable(verification.hostname, site.url));
  const scanVisitorText = gatedComposed && passedOnSiteHost;
  const scanText = scanVisitorText ? composedVisitorText(rawPayload) : n.message;
  const mayRetroBucket = !launching && (!composedFlag || (gatedComposed && passedOnSiteHost));
  const stored: NormalizedSubmission = {
    ...n,
    extraFields: storedExtraFields(n.extraFields, composedFlag, scanVisitorText, rawPayload),
  };

  // Fold the content signals + the Turnstile verdict into ONE spam decision.
  // Absent classifier → treat as clean (fail-open). A throwing classifier is
  // swallowed the same way — a bug in the heuristic must never turn an
  // otherwise-good lead into a 500; it just scores clean. On a `requireTurnstile`
  // site, both an ACTUAL "fail" (forged token) AND an "absent" token escalate to
  // auto-spam regardless of score — a real browser that renders the widget ALWAYS
  // sends a token, so a completely missing one is the direct-POST-bot signature. A
  // present-but-"unverifiable" token (expired/duplicate — a real browser DID render
  // the widget) stays neutral, as does anything on a site that hasn't opted in.
  let verdict: SpamVerdict = { score: 0, reasons: [] };
  if (spamHandlingEnabled && deps.classifySpam) {
    try {
      verdict = deps.classifySpam(stored, turnstile);
    } catch (err) {
      console.error(`[ingest] classifySpam threw: ${String(err)}`);
    }
  }
  const reasons = [...verdict.reasons];
  let status: SubmissionStatus = verdict.score >= SPAM_THRESHOLD ? "spam_auto" : "new";
  if (
    spamHandlingEnabled &&
    site.requireTurnstile &&
    (turnstile === "fail" || turnstile === "absent")
  ) {
    status = "spam_auto";
    const reason = turnstile === "fail" ? "turnstile-required-failed" : "turnstile-required-absent";
    if (!reasons.includes(reason)) reasons.push(reason);
  } else if (
    spamHandlingEnabled &&
    site.requireTurnstile &&
    turnstile === "pass" &&
    verification.hostname !== null &&
    !turnstileHostnameAcceptable(verification.hostname, site.url)
  ) {
    // Defense-in-depth vs token farming: the token PASSED, but Cloudflare says it was
    // solved on a host unrelated to this site. Cloudflare domain-binds sitekeys, so
    // this only trips on a loose widget allowlist — still, a passing token from a
    // foreign host accompanying a gated site's submission is not a real visitor. A
    // null hostname (older responses) or an unparseable site.url skips the check
    // entirely (fail-open); subdomains of the site's host (www., previews) match.
    status = "spam_auto";
    if (!reasons.includes("turnstile-required-hostname"))
      reasons.push("turnstile-required-hostname");
  }

  // Cross-site repeat-sender signal: the fleet's sites are UNRELATED businesses
  // (art gallery, realtor, home builder…), so the same email writing to 2+ different
  // sites within the window is a solicitation tell no single-message scan can see.
  // Same-site repeats alone must NOT trigger — those are genuine follow-ups. The
  // operator explicitly accepts overblocking here (spam_auto is recoverable). Prior
  // still-'new' rows on OTHER sites are retro-bucketed too: the first copy of a
  // spray is delivered by design, so the copy that identifies it also cleans the
  // queue. The scan runs EVEN WHEN the incoming copy is already spam_auto — after the
  // classifier began catching whole spray families, an already-bucketed copy was
  // skipping this scan and the retro cleanup never fired for exactly the sprays it
  // was built for; escalation/reason still only applies when not already spam.
  // Best-effort — a lookup failure never blocks a lead.
  if (
    spamHandlingEnabled &&
    !launching &&
    n.formType !== "newsletter" &&
    deps.listRecentSubmissionsForEmail
  ) {
    try {
      const since = new Date(deps.now().getTime() - DUPLICATE_WINDOW_MS);
      const prior = await deps.listRecentSubmissionsForEmail(n.email, since);
      const otherSites = prior.filter((p) => p.siteId !== site.id);
      if (otherSites.length > 0) {
        if (status !== "spam_auto") {
          status = "spam_auto";
          if (!reasons.includes("repeat-sender")) reasons.push("repeat-sender");
        }
        const retroIds = otherSites.filter((p) => p.status === "new").map((p) => p.id);
        if (deps.retroBucket && retroIds.length > 0) {
          try {
            await deps.retroBucket(retroIds, "retro:repeat-sender");
          } catch (err) {
            console.error(`[ingest] retroBucket (repeat-sender) threw: ${String(err)}`);
          }
        }
      }
    } catch (err) {
      console.error(`[ingest] listRecentSubmissionsForEmail threw: ${String(err)}`);
    }
  }

  // Duplicate/spray signal: the same pitch blasted across the fleet (or repeated) is
  // a bot tell a lone content scan can't see. An identical body ('exact') OR a
  // template-substituted near-copy ('similar' — the live dog-harness spray differed
  // only in greeting; SEO sprays swap the target domain per site) → auto-spam
  // (recoverable). Prior still-'new' copies are retro-bucketed for the same reason
  // as above, and the scan runs even when the incoming copy is already spam_auto
  // (see the repeat-sender note). GENUINE-RESUBMIT EXEMPTION: a match from the SAME
  // sender on the SAME site is a real visitor double-submitting or resending after
  // silence, not spray evidence — without this exemption the resend was silently
  // bucketed AND retro-flipped the delivered original, vanishing an active lead
  // with no signal. Only cross-site or different-sender copies count. Guarded:
  // non-newsletter forms with a real body; the db helper ignores short bodies /
  // small token sets. Best-effort — a lookup failure never blocks a lead.
  if (
    spamHandlingEnabled &&
    n.formType !== "newsletter" &&
    scanText !== undefined &&
    deps.findRecentDuplicates
  ) {
    try {
      const since = new Date(deps.now().getTime() - DUPLICATE_WINDOW_MS);
      const dupes = await deps.findRecentDuplicates(scanText, since);
      const senderEmail = n.email.trim().toLowerCase();
      const isOwnResend = (m: { siteId: string; email: string }) =>
        m.siteId === site.id && m.email.trim().toLowerCase() === senderEmail;
      const exact = dupes.exact.filter((m) => !isOwnResend(m));
      const similar = dupes.similar.filter((m) => !isOwnResend(m));
      const reason =
        exact.length > 0 ? "duplicate-body" : similar.length > 0 ? "similar-body" : null;
      if (reason !== null) {
        if (status !== "spam_auto") {
          status = "spam_auto";
          if (!reasons.includes(reason)) reasons.push(reason);
        }
        const retroIds = [...exact, ...similar].filter((m) => m.status === "new").map((m) => m.id);
        if (deps.retroBucket && retroIds.length > 0 && mayRetroBucket) {
          try {
            await deps.retroBucket(retroIds, "retro:duplicate-body");
          } catch (err) {
            console.error(`[ingest] retroBucket (duplicate-body) threw: ${String(err)}`);
          }
        }
      }
    } catch (err) {
      console.error(`[ingest] findRecentDuplicates threw: ${String(err)}`);
    }
  }
  const spamReason = reasons.length > 0 ? reasons.join(",") : null;

  const row = await deps.createSubmission({
    siteId: site.id,
    formType: n.formType,
    name: n.name,
    email: n.email,
    extraFields: stored.extraFields,
    status,
    spamScore: verdict.score,
    spamReason,
    // Optional fields spread only when present — exactOptionalPropertyTypes
    // forbids assigning `undefined` to an optional `phone?: string` etc.
    ...(n.phone !== undefined ? { phone: n.phone } : {}),
    ...(n.message !== undefined ? { message: n.message } : {}),
    ...(n.sourceUrl !== undefined ? { sourceUrl: n.sourceUrl } : {}),
    ...(n.utm !== undefined ? { utm: n.utm } : {}),
    submittedAt: deps.now(),
  });

  // Auto-spam (and operator-marked spam) is captured but silent: no operator
  // email, no autoresponder, no newsletter fan-out. Skip notify entirely and
  // record the honest "skipped" stamp. notify.ts also nulls both builders for
  // these statuses (defense in depth), but short-circuiting here means the
  // injected notify dep is never even invoked for a spam row.
  const isSpam = row.status === "spam_auto" || row.status === "spam";
  const accepted = {
    status: "accepted" as const,
    submissionId: row.id,
    verdict: { spam: isSpam, turnstile: passedOnSiteHost },
  };

  // ── best-effort tail ───────────────────────────────────────────────────────
  // notify → stamp → newsletter fan-out. NOTHING below can cost the lead: the
  // row is already durable, and every step here is swallowed+logged rather than
  // allowed to turn an accepted lead into a 502. That is precisely why it does
  // not belong on the visitor's critical path — the submitting site waits on
  // this response under an abort budget (forms/client.ts INGEST_TIMEOUT_MS), so
  // Resend latency used to be able to make a captured lead read as a failed
  // submission in the visitor's browser (1836dig, 2026-08-03).
  //
  // `deps.defer` (Netlify's `context.waitUntil` in production) runs the tail
  // AFTER the response goes out. Absent — every test, and any runtime without
  // post-response execution — it runs inline exactly as before, so this is a
  // latency change and never a behavioural one.
  const runTail = async (): Promise<NotifyStatus> => {
    let notify: { status: NotifyStatus; messageId: string | null };
    if (isSpam) {
      notify = { status: "skipped", messageId: null };
    } else {
      try {
        notify = await deps.notify(site, row);
      } catch (err) {
        console.error(`[ingest] notify threw: ${String(err)}`);
        notify = { status: "failed", messageId: null };
      }
    }
    try {
      await deps.stampNotified(row.id, notify.status, notify.messageId);
    } catch (err) {
      console.error(`[ingest] stampNotified failed: ${String(err)}`);
    }

    await runFanout();
    return notify.status;
  };

  // Newsletter fan-out: each configured destination fires best-effort and is
  // swallowed+logged — the lead is already persisted; never turn it into a 502.
  // Guarded on the row status so a spam signup is never forwarded to a site
  // webhook or added to a Mailchimp audience.
  //
  // FANOUT provenance (2026-07-31): the outcome is ALSO recorded on the row, one
  // `<destination>:<outcome>` token per attempt, comma-joined in attempt order —
  // `webhook:ok,mailchimp:401`. Outcome is `ok`, the HTTP status of a non-2xx
  // (`0` for a network error / misconfiguration, see mailchimp.ts), or `threw`.
  // `mailchimp-tags:failed` is appended when the member was upserted but the tag
  // write did not land. Until this existed the results were console.error-only, so
  // an expired Mailchimp key stopped signups reaching the audience while the row
  // still read `notify=sent` — healthy-looking, with the failure visible nowhere the
  // operator ever looks. Nothing attempted → nothing stamped (null stays "no
  // destination configured", NOT "we tried and lost the answer"). The stamp is
  // best-effort like everything else here: a provenance write must never cost a lead.
  // A const arrow, not a hoisted declaration: `site` is narrowed non-null above,
  // and that narrowing only survives into a closure created after it. Declared
  // below runTail (which calls it) but before either call site, so there is no TDZ.
  const runFanout = async (): Promise<void> => {
    const fanout: string[] = [];
    if (n.formType === "newsletter" && !isSpam) {
      if (site.newsletterWebhook && deps.forwardNewsletter) {
        try {
          const fwd = await deps.forwardNewsletter(site.newsletterWebhook, row, site);
          if (!fwd.ok)
            console.error(`[ingest] newsletter webhook → ${fwd.status} for ${site.name}`);
          fanout.push(fwd.ok ? "webhook:ok" : `webhook:${fwd.status}`);
        } catch (err) {
          console.error(`[ingest] newsletter webhook threw: ${String(err)}`);
          fanout.push("webhook:threw");
        }
      }
      if (site.mailchimpApiKey && site.mailchimpAudienceId && deps.addToMailchimp) {
        try {
          const mc = await deps.addToMailchimp(site, row);
          if (!mc.ok) console.error(`[ingest] mailchimp add → ${mc.status} for ${site.name}`);
          fanout.push(mc.ok ? "mailchimp:ok" : `mailchimp:${mc.status}`);
          // Only meaningful alongside a successful add — a failed add was never tagged
          // either, and one token per real problem keeps the row readable.
          if (mc.ok && mc.tagged === false) {
            console.error(`[ingest] mailchimp tags not applied for ${site.name}`);
            fanout.push("mailchimp-tags:failed");
          }
        } catch (err) {
          console.error(`[ingest] mailchimp add threw: ${String(err)}`);
          fanout.push("mailchimp:threw");
        }
      }
    }
    // Form webhook (2026-11-09, Gallery Sonder): every form type the site opted
    // into, not only newsletter, with the full submission. Opt-in is the URL
    // itself; `formWebhookTypes` narrows it, and empty means every type. Spam is
    // never forwarded, exactly like the newsletter destinations above. Runs after
    // them so a newsletter-only site's stamp is token-for-token what it was.
    if (
      !isSpam &&
      site.formWebhook &&
      deps.forwardForm &&
      formWebhookWants(site.formWebhookTypes, n.formType)
    ) {
      try {
        const fwd = await deps.forwardForm(site.formWebhook, row, site);
        if (!fwd.ok) console.error(`[ingest] form webhook → ${fwd.status} for ${site.name}`);
        fanout.push(fwd.ok ? "form-webhook:ok" : `form-webhook:${fwd.status}`);
      } catch (err) {
        console.error(`[ingest] form webhook threw: ${String(err)}`);
        fanout.push("form-webhook:threw");
      }
    }
    if (fanout.length > 0 && deps.stampFanout) {
      try {
        await deps.stampFanout(row.id, fanout.join(","));
      } catch (err) {
        console.error(`[ingest] stampFanout failed: ${String(err)}`);
      }
    }
  };

  if (deps.defer) {
    // A rejection escaping here would land as an unhandled rejection in the
    // platform's post-response context, where nothing is left to catch it — so
    // the boundary is made unrejectable. Everything inside is already swallowed;
    // this guards the shape, not a known throw.
    deps.defer(
      runTail().catch((err) => {
        console.error(`[ingest] deferred tail threw: ${String(err)}`);
      }),
    );
    // The lead is durable and the response can go out now. The real notify
    // outcome lands on the ROW via stampNotified moments later — this field is
    // only ever read by callers wanting the in-request outcome, which by
    // definition does not exist once the tail is deferred.
    return { ...accepted, notifyStatus: "deferred" };
  }
  return { ...accepted, notifyStatus: await runTail() };
}

/** Whether a site's form webhook takes `formType`: an empty type list means
 *  every type (the URL is the opt-in), otherwise only the listed ones. PURE. */
export function formWebhookWants(types: readonly string[], formType: string): boolean {
  return types.length === 0 || types.includes(formType);
}

/** True when `a` and `b` are the same host or one is a subdomain of the other
 *  (case-insensitive): `www.reddoorla.com` vs `reddoorla.com` matches both ways.
 *  Exported for tests. PURE. */
export function hostsMatch(a: string, b: string): boolean {
  const ha = a.trim().toLowerCase();
  const hb = b.trim().toLowerCase();
  if (ha.length === 0 || hb.length === 0) return false;
  return ha === hb || ha.endsWith(`.${hb}`) || hb.endsWith(`.${ha}`);
}

/** Whether a passing token's solved-hostname is acceptable for the site at `siteUrl`.
 *  An unparseable/hostless `siteUrl` returns TRUE — the check self-disables rather
 *  than punishing a possibly-real visitor for an operator data problem (fail-open,
 *  same philosophy as verifyTurnstile). PURE. */
export function turnstileHostnameAcceptable(tokenHostname: string, siteUrl: string): boolean {
  let siteHost: string;
  try {
    siteHost = new URL(siteUrl).hostname;
  } catch {
    return true;
  }
  if (!siteHost) return true;
  return hostsMatch(tokenHostname, siteHost);
}

/** True when an untrusted ingest payload carries the synthetic-probe marker
 *  (top-level `testMode: true`). Read from the RAW payload so the branch never
 *  depends on normalization internals; any non-`true` value is ignored (a real
 *  visitor's form never sets it — the starter only forwards it when the submitted
 *  form field `testMode` equals "true"). */
export function isTestMode(rawPayload: unknown): boolean {
  if (!rawPayload || typeof rawPayload !== "object") return false;
  return (rawPayload as Record<string, unknown>).testMode === true;
}

/** True when the SITE says it composed `message` itself: `extra.composedMessage`
 *  is literally `true` on the raw payload. Only the `extra` envelope counts (see
 *  the note at `scanVisitorText`). PURE. */
export function isComposedMessage(rawPayload: unknown): boolean {
  return rawExtra(rawPayload)?.composedMessage === true;
}

/** The visitor-typed part of a site-composed message: `extra.visitorText` when it
 *  is a non-blank string, else undefined (nothing to scan). PURE. */
export function composedVisitorText(rawPayload: unknown): string | undefined {
  const v = rawExtra(rawPayload)?.visitorText;
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function rawExtra(rawPayload: unknown): Record<string, unknown> | undefined {
  if (!rawPayload || typeof rawPayload !== "object") return undefined;
  const extra = (rawPayload as Record<string, unknown>).extra;
  return extra && typeof extra === "object" ? (extra as Record<string, unknown>) : undefined;
}

/** The extraFields ingest stores (and classifies): the caller's, with
 *  `composedMessage` dropped, then set — with `visitorText` taken from `extra` —
 *  only when this copy was scanned on its visitorText. So the stored half's
 *  "composed" is always ingest's own verdict (see the note at `scanVisitorText`).
 *  A flagged copy that failed the gate also loses its `visitorText`: it is a copy
 *  of message text, and left in an unflagged row the classifier scores it twice
 *  (review round 4: an absent-token reddoor application, 35 → 60). PURE. */
function storedExtraFields(
  extraFields: Record<string, unknown>,
  flagged: boolean,
  composed: boolean,
  rawPayload: unknown,
): Record<string, unknown> {
  const { composedMessage: _drop, ...rest } = extraFields;
  if (!composed) {
    if (!flagged) return rest;
    const { visitorText: _copy, ...unflagged } = rest;
    return unflagged;
  }
  return { ...rest, composedMessage: true, visitorText: composedVisitorText(rawPayload) ?? "" };
}
