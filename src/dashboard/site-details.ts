import type { WebsiteRow } from "../fleet/site-row.js";
import { parseNotifyRouting } from "../fleet/site-row.js";
import { CANONICAL_STATUSES } from "../fleet/site-status.js";
import type { CellValue } from "../fleet/site-fields.js";
import { isOwnerRepo } from "../util/owner-repo.js";
import { isHttpUrl, isPublicHttpsUrl } from "../util/url.js";
import { normalizeSearchConsoleProperty } from "../reports/search/property.js";
import { SUBMISSION_FORM_TYPES } from "../forms/types.js";
import { isVerifiedSenderAddress } from "../forms/sender.js";

/**
 * Status options the editor offers, expressed as the values the "Status" column
 * actually STORES — this dropdown writes straight into it.
 *
 * Since stage 3 (the retired option names deleted from the field, the alias map
 * deleted from the code) these ARE the canonical names — so this list is exactly
 * the six canonical statuses.
 *
 * `render.ts` still preselects against `site.statusRaw` rather than
 * `site.status`. Those two now coincide for every canonical value, so the
 * distinction is dormant rather than load-bearing; it is kept
 * because the placeholder behaviour it produces — an unrecognized cell shows the
 * disabled "— select —" instead of being silently re-labelled — is what should
 * happen if a stale value ever reappears.
 */
export const SITE_STATUS_OPTIONS: readonly string[] = [...CANONICAL_STATUSES];
export const FREQ_OPTIONS = ["None", "Monthly", "Quarterly", "Yearly"] as const;
/** What a site's billing is doing. "Not billed" is an answer (Reddoor's own site);
 *  a site nobody has filled in stays NULL and shows "— not set —". */
export const BILLING_STATE_OPTIONS = ["Not billed", "Paid up", "Behind", "On hold"] as const;

/**
 * The options of the `Accepted Watch Conditions` multi-select. Spelled out
 * rather than derived: an unknown condition is rejected rather than sent.
 *
 * `no analytics` is the explicit opt-out from the GA4 setup requirement
 * (`src/dashboard/onboarding.ts`); `no search console` is the same for the
 * Search Console requirement. `no git repo` / `no netlify id` accept a
 * maintained site that genuinely has no repo or is not on Netlify (#889).
 * `url not deployed` mutes a roster url the nightly probe reads as failing
 * (#912), and only that: a stale probe still alarms.
 *
 * KNOWN GAP, operator-owned: `fleet-cockpit.ts` also supports a
 * `turnstile-unverified` accept key, and this field has no option for it — so
 * that one condition cannot be accepted from the console. Adding it here is a
 * one-line change.
 */
export const WATCH_CONDITION_OPTIONS: readonly string[] = [
  "Performance",
  "Accessibility",
  "Best Practices",
  "SEO",
  "stale repo",
  "no custom domain",
  "no analytics",
  "no search console",
  "no git repo",
  "no netlify id",
  "url not deployed",
] as const;

type FieldKind =
  | "text"
  | "email"
  | "emails"
  | "enum"
  | "gitrepo"
  | "url"
  | "webhookUrl"
  | "date"
  | "notifyRouting"
  | "bool"
  | "multiselect"
  | "list"
  | "secret"
  | "searchConsoleProperty"
  | "formsFrom";
export type EditableField = {
  column: string;
  kind: FieldKind;
  options?: readonly string[];
  maxLen?: number;
  /** An enum whose empty value is a clear: the column is nullable and NULL means
   *  nobody has said. Only such a field offers a "not set" choice. */
  optional?: true;
};

/**
 * The ONLY columns the dashboard editor may write. `column` is the EXACT legacy
 * column name (note the lowercase / em-dash / misspelled ones), kept in lockstep
 * with `mapRow` in src/fleet/site-fields.ts.
 */
export const EDITABLE_SITE_FIELDS: Record<string, EditableField> = {
  // The site's own address, and the target EVERY deployed audit drives: the
  // inventory exposes it as `Site.deployedUrl` (src/inventory/select.ts), so
  // function-health, lighthouse, browser, domain and form-e2e all resolve
  // against it, so a site that MOVES must be correctable here. `kind: "url"`
  // applies the same scheme allowlist the audit target itself uses.
  url: { column: "url", kind: "url" },
  pointOfContact: { column: "point of contact", kind: "email" },
  reportRecipientsTo: { column: "Report recipients (To)", kind: "emails" },
  reportRecipientsCc: { column: "Report recipients (CC)", kind: "emails" },
  reddoorContact: { column: "Reddoor contact", kind: "emails" },
  // The sender of the site's form emails. Checked at save with the predicate
  // the send path applies (forms/sender.ts), so only a Resend-verified domain
  // saves; empty clears it back to forms@reddoorla.com.
  formsFrom: { column: "Forms From", kind: "formsFrom" },
  copyIntro: { column: "Copy — Intro", kind: "text", maxLen: 2000 },
  copyContact: { column: "Copy — Contact", kind: "text", maxLen: 2000 },
  copyFooter: { column: "Copy — Footer", kind: "text", maxLen: 2000 },
  searchQuery: { column: "Search query", kind: "text", maxLen: 500 },
  ga4PropertyId: { column: "GA4 property ID", kind: "text", maxLen: 500 },
  gitRepo: { column: "Git repo", kind: "gitrepo" },
  status: { column: "Status", kind: "enum", options: SITE_STATUS_OPTIONS },
  maintenanceFreq: { column: "maintenence freq", kind: "enum", options: FREQ_OPTIONS },
  testingFreq: { column: "testing freq", kind: "enum", options: FREQ_OPTIONS },
  // Roadmap R6. The plan's name is free text until the tiers have names; no amount
  // has a field here, on the operator's word (2026-12-23).
  planName: { column: "Plan name", kind: "text", maxLen: 200 },
  planAddons: { column: "Plan add-ons", kind: "list", maxLen: 500 },
  planPeriod: { column: "Plan period", kind: "enum", options: FREQ_OPTIONS, optional: true },
  billingState: {
    column: "Billing state",
    kind: "enum",
    options: BILLING_STATE_OPTIONS,
    optional: true,
  },
  // #539 Phase 4 — the fields the design lists as "the eight nothing renders
  // today". Kinds follow the column types: `maintenance day`/`testing day`
  // are dates, `Notify Routing` holds JSON, the rest are single-line text.
  //
  // `Mailchimp API Key` is deliberately absent: it is a live credential, and
  // every field in this map is rendered back into the page carrying its stored
  // value (see `inputRow` in render.ts). It needs a write-only kind first.
  netlifyId: { column: "Netlify ID", kind: "text", maxLen: 200 },
  searchConsoleProperty: { column: "Search Console property", kind: "searchConsoleProperty" },
  mailchimpAudienceId: { column: "Mailchimp Audience ID", kind: "text", maxLen: 200 },
  // Both webhooks are `webhookUrl`: the forwarders refuse anything but a public
  // https URL, so the editor refuses it too, at save, instead of storing a URL
  // every forward then fails on (#1971).
  newsletterWebhook: { column: "Newsletter Webhook", kind: "webhookUrl" },
  // Every opted-in form type, full body (forms/webhook.ts buildFormWebhookBody).
  formWebhook: { column: "Form Webhook", kind: "webhookUrl" },
  formWebhookTypes: {
    column: "Form Webhook Types",
    kind: "multiselect",
    options: SUBMISSION_FORM_TYPES,
  },
  maintenanceDay: { column: "maintenance day", kind: "date" },
  testingDay: { column: "testing day", kind: "date" },
  notifyRouting: { column: "Notify Routing", kind: "notifyRouting" },
  // The two non-text columns. They write a boolean and a string[] respectively,
  // which is why `mirrorSiteField` takes CellValue.
  requireTurnstile: { column: "Require Turnstile", kind: "bool" },
  acceptedWatchConditions: {
    column: "Accepted Watch Conditions",
    kind: "multiselect",
    options: WATCH_CONDITION_OPTIONS,
  },
  // A live credential. `secret` is what makes it safe to list here at all: the
  // renderer emits no value for it, and an empty submission leaves the stored
  // key alone instead of clearing it.
  mailchimpApiKey: { column: "Mailchimp API Key", kind: "secret", maxLen: 200 },
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A real calendar day in `YYYY-MM-DD`, not merely a parseable one.
 *
 * `new Date("2026-02-31")` does not throw — it rolls over to 2 March. These
 * columns feed the next-due schedule, so accepting a rolled-over day would
 * silently reschedule a site to a date the operator never chose. The round-trip
 * comparison below is what rejects it: a day that rolled is not the day that
 * went in.
 */
export function isCalendarDate(v: string): boolean {
  if (!ISO_DATE_RE.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
/**
 * Validate/normalize a raw value for a field kind. Returns the string to write, or
 * `null` when invalid. Empty (after trim) is allowed — it clears the cell — for
 * every kind EXCEPT `enum`, which must be one of its options.
 */
export function normalizeFieldValue(f: EditableField, raw: string): CellValue | null {
  const v = raw.trim();
  // Hard upper bound across every kind (text additionally enforces its own
  // tighter maxLen below) — a single absurdly long value can't reach the store.
  if (v.length > 2000) return null;
  switch (f.kind) {
    case "enum":
      // An optional enum's empty value clears the cell to NULL (field-map stores "" as NULL).
      if (v === "" && f.optional) return "";
      return f.options!.includes(v) ? v : null;
    case "email":
      return v === "" ? "" : EMAIL_RE.test(v) ? v : null;
    case "emails": {
      if (v === "") return "";
      const parts = v
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return parts.every((p) => EMAIL_RE.test(p)) ? parts.join(", ") : null;
    }
    case "gitrepo":
      // The ONE owner/repo validator (#724): `isOwnerRepo` in util/git, which
      // also rejects a `..` segment the bare two-segment regex used to admit.
      return v === "" ? "" : isOwnerRepo(v) ? v : null;
    case "url":
      // The SAME scheme allowlist the deployed-audit target uses: a `file://`
      // or `javascript:` cell is a local-file read or an injection sink, not a typo.
      return v === "" ? "" : isHttpUrl(v) ? v : null;
    case "webhookUrl":
      // The rule the forwarders apply before every POST (forms/webhook.ts
      // postJson), so a URL that saves is one they will send to: https only,
      // and no loopback/private/link-local host.
      return v === "" ? "" : isPublicHttpsUrl(v) ? v : null;
    case "date":
      return v === "" ? "" : isCalendarDate(v) ? v : null;
    case "notifyRouting":
      // Validated by the PRODUCTION reader, not by a second parser written to
      // agree with it. `parseNotifyRouting` returns null for anything it would
      // drop, so the editor cannot store a value that reads back as "no
      // routing" — which would look like a saved change while every form
      // notification kept going to the previous target.
      return v === "" ? "" : parseNotifyRouting(v) !== null ? v : null;
    case "bool":
      // A checkbox has no empty state, so "" is a malformed request rather than
      // a clear. Exactly two accepted spellings — anything else is refused
      // instead of guessed at, since guessing wrong here silently turns a site's
      // spam protection off.
      return v === "true" ? true : v === "false" ? false : null;
    case "multiselect": {
      if (v === "") return [];
      const parts = v
        .split(/[,\n]/)
        .map((x) => x.trim())
        .filter(Boolean);
      return parts.every((p) => f.options!.includes(p)) ? parts : null;
    }
    case "list":
      // A comma-separated list of free names, stored as an array; empty clears it.
      return v.length <= (f.maxLen ?? 500)
        ? [...new Set(v.split(/[,\n]/).map((x) => x.trim()))].filter(Boolean)
        : null;
    case "secret":
      // NOTE the caller contract: `""` here means "leave unchanged", and
      // `setSiteDetail` turns it into a no-op rather than a write. Every other
      // kind clears on empty; this one must not, because the field renders blank
      // on every page load (its value is never sent to the browser), so
      // clear-on-empty would let any unrelated save destroy a working key.
      return v.length <= (f.maxLen ?? 500) ? v : null;
    case "searchConsoleProperty":
      return v === "" ? "" : normalizeSearchConsoleProperty(v);
    case "formsFrom":
      return v === "" ? "" : isVerifiedSenderAddress(v) ? v : null;
    case "text":
      return v.length <= (f.maxLen ?? 500) ? v : null;
  }
}

/** Injected IO — the endpoint handler binds these to Turso; tests bind fakes. */
export type SiteDetailDeps = {
  getSite: (slug: string) => Promise<WebsiteRow | null>;
  updateField: (recordId: string, column: string, value: CellValue) => Promise<void>;
};

/** Typed into a `secret` field to ERASE it. A sentinel rather than a new
 *  control, because the secret input already fires its save listener on any
 *  keystroke — so clearing needs no change to the inline dashboard script, the
 *  one part of this page no test has ever executed (#591 shipped broken there).
 *
 *  Underscore-wrapped and lowercase so it cannot collide with a real key: every
 *  credential this field holds is a provider-issued token. */
export const CLEAR_SECRET = "__clear__";

export type SiteDetailResult =
  | { status: "updated"; slug: string; field: string }
  /** A `secret` field explicitly erased via the CLEAR_SECRET sentinel. Distinct
   *  from `updated` so the console can say "cleared" rather than implying a new
   *  value was stored. */
  | { status: "cleared"; slug: string; field: string }
  /** A `secret` field submitted empty: nothing was written, deliberately. */
  | { status: "unchanged"; slug: string; field: string }
  | { status: "bad-field"; slug: string; field: string }
  | { status: "invalid"; slug: string; field: string }
  | { status: "not-found"; slug: string };

/**
 * Write one allowlisted site-detail field from the dashboard editor.
 *
 * SAFETY: an unknown `field` is rejected BEFORE any read (a hand-crafted authed
 * POST can never write an arbitrary column), and the value is
 * validated/normalized per kind before the write — invalid input never reaches
 * the store.
 */
export async function setSiteDetail(
  deps: SiteDetailDeps,
  slug: string,
  field: string,
  rawValue: string,
): Promise<SiteDetailResult> {
  const f = EDITABLE_SITE_FIELDS[field];
  if (!f) return { status: "bad-field", slug, field };
  const value = normalizeFieldValue(f, rawValue);
  if (value === null) return { status: "invalid", slug, field };
  // A blank secret is "I did not change this", not "erase it" — the input is
  // rendered without a value, so it is blank on every load. Returning before the
  // read means an accidental save cannot even touch the record.
  if (f.kind === "secret" && value === "") return { status: "unchanged", slug, field };
  // ...so clearing one needs its own explicit gesture. A typed sentinel rather
  // than a new control: the secret input is the one field whose blur listener
  // already fires on any keystroke (it renders with no value, so anything typed
  // differs from its default), so this needs no change to the inline dashboard
  // script — which no test executes.
  if (f.kind === "secret" && value === CLEAR_SECRET) {
    const target = await deps.getSite(slug);
    if (!target) return { status: "not-found", slug };
    await deps.updateField(target.id, f.column, "");
    return { status: "cleared", slug, field };
  }
  const site = await deps.getSite(slug);
  if (!site) return { status: "not-found", slug };
  await deps.updateField(site.id, f.column, value);
  return { status: "updated", slug, field };
}
