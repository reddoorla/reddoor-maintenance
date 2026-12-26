import type { Context, Config } from "@netlify/functions";
import { getSiteBySlug } from "../../src/db/fleet-state.js";
import { openDb, readDbConfig } from "../../src/db/client.js";
import {
  createSubmission,
  stampNotified,
  stampFanout,
  findRecentDuplicateSubmissions,
  listRecentSubmissionsForEmail,
  markSubmissionsSpamRetro,
} from "../../src/db/submissions.js";
import { recordScreenOut } from "../../src/db/screenouts.js";
import { createDeadLetter } from "../../src/db/deadletter.js";
import { ingestSubmission, parseScreenOut, ingestScreenOut } from "../../src/forms/ingest.js";
import { verifyTurnstileWithSecrets } from "../../src/forms/turnstile.js";
import { classifySpam } from "../../src/forms/spam-classifier.js";
import { readMeta } from "../../src/forms/meta.js";
import { forwardFormToWebhook, forwardNewsletterToWebhook } from "../../src/forms/webhook.js";
import { addMailchimpMember, mailchimpTagsFor } from "../../src/forms/mailchimp.js";
import { makeNotify } from "../../src/forms/notify.js";
import { verifyFormsToken, bearerToken } from "../../src/forms/token.js";
import { defaultResendClient, type ResendClient } from "../../src/reports/send/resend.js";
import { handlerError } from "../../src/dashboard/handler-helpers.js";

// Public, token-gated ingest. Path-routed on the function (a netlify.toml
// rewrite would hide ctx.params).
//
// RATE LIMITING — measured 2026-08-26, after three consecutive reviews flagged
// this and none recorded a number.
//
// Traffic is server-to-server: the caller is a fleet site's Netlify egress, not
// the visitor. So per-IP CANNOT throttle an abusive visitor — that is what the
// token, the site-side honeypot/timing and the spam classifier are for. What it
// does buy is a backstop against a leaked token being hammered from one host.
//
// The standing worry has been the other direction: that a legitimate burst trips
// 120/min and a real lead 429s. Against the live data that is not close. Across
// the WHOLE fleet since ingest went live (356 submissions, 2026-06-15 → 08-26):
//
//   busiest single minute ever ...... 4
//   busiest single day ever ......... 25
//
// 30× headroom on the all-time peak, and that peak is fleet-wide rather than
// per-site. Netlify's `rateLimit` still cannot key on a path param, so per-slug
// limiting means an application-level counter — i.e. a read on the lead path,
// which is the one path where added latency and added failure modes cost actual
// leads. Not worth it for a bound nothing has approached.
//
// Those counts are of ACCEPTED submissions. Netlify refuses a limited request at the
// edge, before this function runs, so a throttled lead leaves no row, no dead letter
// and no log here. The trace is on the sending site: its function log says
// "→ 429 … the lead was not stored" and its visitor is asked to wait a minute and
// try again (#906, src/forms/client.ts RATE_LIMITED_MESSAGE). Only on a site that
// runs the package version that added it, and only through createIngestAction or
// createIngestEndpoint; a site calling submitToIngest itself has to do both.
//
// REVISIT when a single minute clears ~40 (a third of the limit), when a visitor
// reports that wording, or if the endpoint ever takes browser-direct traffic, at which point per-IP starts
// meaning something and per-slug becomes worth its cost.
export const config: Config = {
  path: ["/api/forms/:slug", "/.netlify/functions/form-ingest"],
  rateLimit: {
    windowSize: 60,
    windowLimit: 120,
    aggregateBy: ["ip"],
  },
};

// Log the unset-secret fail-open path once per warm instance (not per request).
// verifyTurnstile already returns "unverifiable" when the secret is missing, so
// this is an operator breadcrumb only — it never blocks a lead.
let warnedTurnstileUnset = false;

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export default async (req: Request, ctx: Context): Promise<Response> => {
  if (req.method === "GET") {
    return Response.json(
      {
        status: "ok",
        service: "reddoor-form-ingest",
        env: {
          TURSO_DATABASE_URL: typeof process.env.TURSO_DATABASE_URL === "string",
          RESEND_API_KEY: typeof process.env.RESEND_API_KEY === "string",
          FORMS_INGEST_TOKEN: typeof process.env.FORMS_INGEST_TOKEN === "string",
          TURNSTILE_SECRET_KEY: typeof process.env.TURNSTILE_SECRET_KEY === "string",
          TURNSTILE_SECRET_KEY_2: typeof process.env.TURNSTILE_SECRET_KEY_2 === "string",
          TURNSTILE_SECRET_KEY_3: typeof process.env.TURNSTILE_SECRET_KEY_3 === "string",
          TURNSTILE_SECRET_KEY_4: typeof process.env.TURNSTILE_SECRET_KEY_4 === "string",
        },
      },
      { status: 200 },
    );
  }
  if (req.method !== "POST") return json({ ok: false, error: "method-not-allowed" }, 405);

  const expected = process.env.FORMS_INGEST_TOKEN;
  if (!expected) {
    console.error("[form-ingest] FORMS_INGEST_TOKEN missing");
    return json({ ok: false, error: "unconfigured" }, 503);
  }
  const presented =
    req.headers.get("x-forms-token") ?? bearerToken(req.headers.get("authorization"));
  if (!verifyFormsToken(presented, expected)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  if (!process.env.TURSO_DATABASE_URL) {
    console.error("[form-ingest] TURSO_DATABASE_URL missing");
    return json({ ok: false, error: "db-env-missing" }, 500);
  }

  const slug = ctx.params?.slug;
  if (!slug) return json({ ok: false, error: "missing-slug" }, 400);

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return json({ ok: false, error: "invalid-json" }, 400);
  }

  try {
    const db = await openDb(readDbConfig());

    // #612: the site lookup is Turso-only, so a slug Turso does not know is an
    // unknown slug. `db replay-deadletters` resolves the same way (#645), so
    // live and recovery cannot disagree about what the fleet is.
    const lookupSite = (slug: string) => getSiteBySlug(db, slug);

    // Screen-out beacon: a no-PII { _screenOut: honeypot|too-fast } body is routed
    // to the per-site/day Spam Screenouts counter instead of the submission path.
    // (parseScreenOut also accepts the deprecated bare `screenOut` key that older
    // package versions on sites still send.)
    const screenOutReason = parseScreenOut(payload);
    if (screenOutReason) {
      const date = new Date().toISOString().slice(0, 10);
      const r = await ingestScreenOut(
        {
          getWebsiteBySlug: lookupSite,
          recordScreenOut: (siteId, reason) => recordScreenOut(db, siteId, reason, date),
        },
        slug,
        screenOutReason,
      );
      if (r.status === "unknown-site") return json({ ok: false, error: "unknown-site" }, 404);
      return json({ ok: true }, 200);
    }

    // Construct the Resend client defensively: a missing/broken RESEND_API_KEY
    // must NOT abort ingest (defaultResendClient throws when the key is unset).
    // null send → makeNotify marks the notification failed while the submission
    // is still persisted — capture the lead, never 502 it away.
    let send: ResendClient["send"] | null = null;
    try {
      send = defaultResendClient().send;
    } catch (err) {
      console.error(
        `[form-ingest] Resend unconfigured; submissions captured but not emailed: ${String(err)}`,
      );
    }
    // Tier A — verify the Cloudflare Turnstile token (fail-open). readMeta pulls
    // the forwarded { turnstileToken, clientIp } envelope off the payload (a
    // legacy userAgent from older senders is ignored); the IP is used transiently
    // here (remoteip) and is NEVER persisted. Unset secret / network error /
    // timeout / expired token → "unverifiable" (contributes 0 to the score); a
    // configured-secret-but-missing-token → "absent" (only a requireTurnstile site
    // acts on it — see ingest.ts). Neither ever blocks a lead on a non-opted site.
    // The verification also carries the solved-hostname from a passing token, which
    // ingest compares to a gated site's own host (turnstile-required-hostname).
    // Widgets cap at 10 hostnames, so the fleet spans several ("Forms 1",
    // "Site Forms 2", "Site Forms 3", ...) — one secret per widget, tried in order
    // (busiest-widget-first; a wrong-widget attempt is retried safely, see
    // verifyTurnstileWithSecrets).
    //
    // A widget the fleet is USING but whose secret is missing here is worse than
    // no Turnstile at all: its tokens are `invalid-input-secret` against every
    // secret we hold, which collapses to "unverifiable" — fail-open, so leads are
    // never lost, but the gate is silently off for that site. So when a widget is
    // added at Cloudflare, its secret is added to this list AND to the deploy env
    // in the same change. TURNSTILE_SECRET_KEY_3 ("Site Forms 3") was added
    // 2026-09-04 because "Forms 1" was full at the 10-hostname cap and "Site
    // Forms 2" had one slot left fleet-wide — see docs/runbooks/turnstile-widgets.md.
    // TURNSTILE_SECRET_KEY_4 ("Site Forms 4") was added 2026-12-15 when "Site
    // Forms 3" filled; its first site is FIT Health Club (P1-145).
    const turnstileSecrets = [
      process.env.TURNSTILE_SECRET_KEY,
      process.env.TURNSTILE_SECRET_KEY_2,
      process.env.TURNSTILE_SECRET_KEY_3,
      process.env.TURNSTILE_SECRET_KEY_4,
    ];
    if (!turnstileSecrets.some((s) => s?.trim()) && !warnedTurnstileUnset) {
      console.warn(
        "[form-ingest] TURNSTILE_SECRET_KEY unset; Turnstile verification disabled (fail-open)",
      );
      warnedTurnstileUnset = true;
    }
    const meta = readMeta(payload);
    const turnstile = await verifyTurnstileWithSecrets({
      secrets: turnstileSecrets,
      token: meta.turnstileToken,
      remoteip: meta.clientIp ?? undefined,
    });

    const result = await ingestSubmission(
      {
        getWebsiteBySlug: lookupSite,
        createSubmission: (input) => createSubmission(db, input),
        // Last-resort lead capture when the site lookup throws: the lead lands in
        // submission_deadletter instead of 502ing away unrecorded. Replayed via
        // `db replay-deadletters`.
        deadLetter: (input) => createDeadLetter(db, input),
        notify: makeNotify(send),
        stampNotified: (id, status, messageId) => stampNotified(db, id, status, messageId),
        now: () => new Date(),
        forwardNewsletter: (url, submission, site) =>
          forwardNewsletterToWebhook(url, submission, site),
        forwardForm: (url, submission, site) => forwardFormToWebhook(url, submission, site),
        addToMailchimp: (site, submission) =>
          addMailchimpMember({
            apiKey: site.mailchimpApiKey ?? "",
            audienceId: site.mailchimpAudienceId ?? "",
            email: submission.email,
            name: submission.name,
            // Tag the member as a website-form signup so the audience can be
            // segmented by origin — an untagged member is indistinguishable from
            // an import or a manual add once it's in the list.
            tags: mailchimpTagsFor(submission.formType),
          }),
        // Record what the fan-out actually did (see ingest.ts FANOUT) — without this
        // a Mailchimp outage or an expired key is console.error-only, invisible to
        // the dashboard and to anyone reading the row later.
        stampFanout: (id, fanoutStatus) => stampFanout(db, id, fanoutStatus),
        // Tier B — pure heuristic classifier folded into the ingest decision.
        // ingestSubmission calls this with the SAME Turnstile outcome (the 4th
        // arg below) and derives status (+ requireTurnstile escalation, read off
        // the resolved site — no per-handler wiring needed).
        classifySpam: (n, outcome) =>
          classifySpam({
            name: n.name,
            email: n.email,
            // message is optional on NormalizedSubmission; exactOptionalPropertyTypes
            // forbids passing `undefined`, so spread only when present.
            ...(n.message !== undefined ? { message: n.message } : {}),
            formType: n.formType,
            extraFields: n.extraFields,
            turnstile: outcome,
          }),
        // Post-response execution for the best-effort tail (notify → stamp →
        // fan-out). The submitting site waits on this response under an abort
        // budget; once the row is written the lead is captured, so any further
        // second spent on Resend/Mailchimp/webhooks is a second in which a
        // CAPTURED lead can still be reported to the visitor as a failed
        // submission (1836dig, 2026-08-03). waitUntil keeps this invocation
        // alive until the tail settles. Capability-guarded: a runtime without it
        // (netlify dev on an older CLI, a future handler ported elsewhere) falls
        // back to the inline tail rather than silently dropping the work — a
        // slow notification is recoverable, a lost one is not.
        ...(typeof ctx.waitUntil === "function"
          ? { defer: (work: Promise<unknown>) => ctx.waitUntil(work) }
          : {}),
        // Tier C — structural anti-spray signals: fleet-wide duplicate/near-duplicate
        // body lookup, cross-site repeat-sender lookup, and the retroactive re-bucket
        // that cleans prior still-'new' copies once a later copy identifies a spray.
        findRecentDuplicates: (message, since) =>
          findRecentDuplicateSubmissions(db, message, since.toISOString()),
        listRecentSubmissionsForEmail: (email, since) =>
          listRecentSubmissionsForEmail(db, email, since.toISOString()),
        retroBucket: (ids, reason) => markSubmissionsSpamRetro(db, ids, reason),
      },
      slug,
      payload,
      turnstile,
    );

    if (result.status === "unknown-site") return json({ ok: false, error: "unknown-site" }, 404);
    if (result.status === "rejected")
      return json({ ok: false, error: "invalid-payload", details: result.errors }, 400);
    // The verdict is for the site's SERVER, the only caller that holds the token
    // (#2027). No score and no reasons: a site that echoed them to the browser would
    // hand a bot what to tune. createIngestAction/-Endpoint echo none of this.
    return json({ ok: true, id: result.submissionId, ...result.verdict }, 200);
  } catch (err) {
    return handlerError("form-ingest", err);
  }
};
