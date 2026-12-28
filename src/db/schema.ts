// The hand-written shape Kysely types every query from. SQLite stores TEXT/INTEGER
// only, so these are the column *shapes* — the value domains (form_type, status,
// notify_status) are still narrowed at read time by the validators in
// src/reports/submission-row.ts. Keep this in lockstep with src/db/migrations.ts;
// drift is caught by the in-memory tests in tests/db/, not by codegen.

export interface SubmissionsTable {
  id: string;
  submission_id: number | null;
  site_id: string;
  form_type: string;
  name: string;
  email: string;
  phone: string | null;
  message: string | null;
  extra_fields: string | null;
  source_url: string | null;
  utm: string | null;
  submitted_at: string | null;
  status: string;
  notify_status: string;
  resend_message_id: string | null;
  spam_score: number | null;
  spam_reason: string | null;
  fanout_status: string | null;
  /** Resend's bounce classification (migrations 0018–0020), verbatim from
   *  `data.bounce` on the `email.bounced` webhook: `type` is Permanent /
   *  Transient / Undetermined, `subtype` the narrower reason (Suppressed,
   *  ContentRejected, MailboxFull …), `message` the receiving server's own
   *  text. All null for a complaint (which carries no bounce object) and for
   *  every row written before 0018. */
  bounce_type: string | null;
  bounce_subtype: string | null;
  bounce_message: string | null;
  /** ISO-8601 of the operator acknowledging this bounce as NOT a dead address
   *  (migration 0021). Set, the row keeps its bounce record but stops counting
   *  toward the notify-bounce alarm. A notification that failed to send is
   *  acknowledged here too. Null on every unacknowledged row. */
  bounce_ack_at: string | null;
}

export interface SpamScreenoutsTable {
  site_id: string;
  date: string;
  honeypot: number;
  too_fast: number;
  marked_spam: number;
}

export interface FleetEventsTable {
  id: string;
  ts: string;
  type: string;
  site_id: string | null;
  site_name: string | null;
  summary: string;
  data: string | null;
  created_at: string;
}

export interface MigrationsTable {
  id: string;
  applied_at: string;
}

/** A lead whose site lookup threw mid-ingest (migration 0006). `payload` and
 *  `turnstile` are JSON — the raw wire body and the verification computed at
 *  receipt — exactly what `db replay-deadletters` feeds back through
 *  `ingestSubmission` once the lookup recovers. */
export interface SubmissionDeadletterTable {
  id: string;
  site_slug: string;
  payload: string;
  turnstile: string;
  error: string;
  received_at: string;
  replayed_at: string | null;
  replay_outcome: string | null;
  replay_submission_id: string | null;
  /** Resolved by operator DECISION rather than by replay outcome (migrations
   *  0022-0024, #786). A slug that is genuinely dead but still deployed would
   *  otherwise queue leads forever, hold `db replay-deadletters` at exit 1, and
   *  keep a standing CRITICAL cockpit item. Distinct from `replayed_at`, which
   *  means the pipeline actually gave the lead an answer. `by`/`reason` are the
   *  audit trail: the decision has to outlive the person who made it. */
  abandoned_at: string | null;
  abandoned_by: string | null;
  abandoned_reason: string | null;
}

/** Operator-owned fleet config (migration 0007). PK = `rec…` id (D1), or
 *  `site_<ULID>` since #646 step 3 (src/fleet/site-id.ts). `legacy` holds the 33
 *  populated-but-code-unreferenced columns as a JSON object keyed by legacy
 *  column name; the plaintext DNS/cms credential cells never migrate
 *  (operator ruling 2026-08-23). */
export interface SitesTable {
  id: string;
  slug: string;
  name: string;
  url: string | null;
  status: string | null;
  point_of_contact: string | null;
  maintenance_freq: string | null;
  testing_freq: string | null;
  maintenance_day: string | null;
  testing_day: string | null;
  plan_name: string | null;
  /** JSON array of add-on names, like accepted_watch_conditions; NULL = none given. */
  plan_addons: string | null;
  plan_period: string | null;
  billing_state: string | null;
  ga4_property_id: string | null;
  search_query: string | null;
  search_console_property: string | null;
  git_repo: string | null;
  netlify_id: string | null;
  report_recipients_to: string | null;
  report_recipients_cc: string | null;
  reddoor_contact: string | null;
  forms_from: string | null;
  copy_intro: string | null;
  copy_contact: string | null;
  copy_footer: string | null;
  newsletter_webhook: string | null;
  form_webhook: string | null;
  /** JSON array of form types, like accepted_watch_conditions; NULL = every type. */
  form_webhook_types: string | null;
  mailchimp_api_key: string | null;
  mailchimp_audience_id: string | null;
  notify_routing: string | null;
  require_turnstile: number;
  accepted_watch_conditions: string | null;
  prismic_ack_until: string | null;
  prismic_ack_drift: string | null;
  launched_at: string | null;
  header_image: Uint8Array | null;
  header_image_filename: string | null;
  header_image_type: string | null;
  header_image_generated_at: string | null;
  legacy: string | null;
}

/** Nightly-cron-owned health/telemetry (migration 0007) — one row per site,
 *  written as one batched upsert per sweep family. `analytics_soft_fail_at` is
 *  the "Analytics soft-fail at" column, written best-effort. */
export interface SiteHealthTable {
  site_id: string;
  p_score: number | null;
  r_score: number | null;
  bp_score: number | null;
  seo_score: number | null;
  lighthouse_at: string | null;
  lighthouse_failing_audits: string | null;
  a11y_violations: number | null;
  a11y_routes_scanned: number | null;
  a11y_routes_total: number | null;
  /** JSON `[{ route, reason, path? }]` (#910). */
  a11y_routes_skipped: string | null;
  a11y_checked_at: string | null;
  deps_drifted: number | null;
  deps_major_behind: number | null;
  deps_outdated: number | null;
  deps_major_outdated: number | null;
  /** P1-78a (0050): JSON `name@installed-major` list of packages a major behind. */
  deps_behind_packages: string | null;
  /** P1-78a (0051): when that list was last written. */
  deps_behind_packages_at: string | null;
  /** P1-98 (0055): JSON `name@installed-major` list of packages a major behind on purpose. */
  deps_held_packages: string | null;
  vulns_critical: number | null;
  vulns_high: number | null;
  vulns_moderate: number | null;
  vulns_low: number | null;
  security_audit_at: string | null;
  security_advisories: string | null;
  /** #1654 (migration 0046): pnpm's own security result on the last full merged night, JSON. */
  security_lockfile_audit: string | null;
  auto_fix_attempts: number | null;
  analytics_soft_fail_at: string | null;
  cert_days_remaining: number | null;
  domain_checked_at: string | null;
  deploy_status: string | null;
  last_deploy_at: string | null;
  deploy_log_url: string | null;
  deploy_checked_at: string | null;
  function_health: string | null;
  cms_reachable: string | null;
  turnstile_widget: string | null;
  function_health_checked_at: string | null;
  crossbrowser_ok: number | null;
  mobile_ok: number | null;
  links_ok: number | null;
  broken_links: number | null;
  browser_checked_at: string | null;
  uptime_reachable: string | null;
  uptime_unreachable: string | null;
  titles_meta_ok: string | null;
  smoke_ok: string | null;
  last_smoke_at: string | null;
  form_e2e_ok: string | null;
  form_e2e_checked_at: string | null;
  renovate_failing_cis: number | null;
  default_branch_ci: string | null;
  last_commit_at: string | null;
  github_signals_at: string | null;
  prismic_models: string | null;
  prismic_models_checked_at: string | null;
  prismic_models_drift: string | null;
  url_resolves: string | null;
  url_status: string | null;
  url_checked_at: string | null;
  search_console_outcome: string | null;
  search_console_resolved: string | null;
  search_console_checked_at: string | null;
  registration_domain: string | null;
  registration_expires_at: string | null;
  registration_checked_at: string | null;
}

/** Code-derived schedule (migration 0007) — written by the report cron (`nextDueDatesFields`). */
export interface SiteScheduleTable {
  site_id: string;
  next_maintenance_at: string | null;
  next_testing_at: string | null;
  computed_at: string | null;
}

/** Report rows (migration 0007). PK = `rec…` id, or `report_<ULID>` since
 *  #646 step 4 (src/fleet/report-id.ts). `checklist` is JSON keyed by the STABLE
 *  checklist key (src/reports/checklist.ts), not the legacy column name;
 *  `rendered_html` is the rendered report body. */
export interface ReportsTable {
  id: string;
  site_id: string | null;
  report_id: string | null;
  report_type: string | null;
  period: string | null;
  period_start: string | null;
  period_end: string | null;
  completed_on: string | null;
  lighthouse_performance: number | null;
  lighthouse_accessibility: number | null;
  lighthouse_best_practices: number | null;
  lighthouse_seo: number | null;
  ga_users_current: number | null;
  ga_users_previous: number | null;
  leads_current: number | null;
  leads_previous: number | null;
  /** R22 (migration 0077). `WorkDone` JSON (reports/work-done.ts). */
  work_done: string | null;
  search_found_page1: number | null;
  search_position: number | null;
  last_tested_date: string | null;
  commentary: string | null;
  subject_override: string | null;
  draft_ready: number;
  approved_to_send: number;
  approved_at: string | null;
  approved_by: string | null;
  send_override: number;
  override_reason: string | null;
  override_by: string | null;
  override_at: string | null;
  sent_at: string | null;
  delivery_status: string | null;
  resend_message_id: string | null;
  checklist: string | null;
  checklist_auto_evidence: string | null;
  rendered_html: string | null;
  /** Migration 0068. The header JPEG exactly as the send attaches it, stored
   *  beside `rendered_html` for the dashboard preview. Never selected by a list
   *  read: like the body, it is fetched only by the preview. */
  preview_header: Uint8Array | null;
  /** P1-28 (migrations 0038–0039). Set when the operator decided the draft will
   *  not be sent; NULL on every live row. */
  withdrawn_at: string | null;
  withdrawn_by: string | null;
  /** #1262 (migrations 0041–0042). The last time an approval was taken back
   *  before the send; NULL on a row that was never unapproved. */
  unapproved_at: string | null;
  unapproved_by: string | null;
  /** #1262 (migration 0043): when the send batch claimed the row, right before
   *  calling Resend. NULL until a send starts. */
  send_started_at: string | null;
  /** P1-117 (migration 0058): the due date a scheduled draft was made for,
   *  `YYYY-MM-DD`. The send holds an approved row until the Pacific date reaches
   *  it. NULL on rows drafted before P1-117 and on Launch/Announcement rows. */
  due_on: string | null;
}

/** One prospect-audit run (migration 0009). `token` is the 128-bit unguessable
 *  public handle for GET /r/{token}; `result_json` holds the full
 *  ProspectAuditResult (src/prospect/types.ts). */
export interface ProspectAuditsTable {
  id: string;
  token: string;
  url: string;
  /** One key per site, however its address was written (migration 0013). `url`
   *  records what we audited; this is what two audits of one site are grouped
   *  by. Null on rows written before the column existed. See siteKey(). */
  site_key: string | null;
  business: string | null;
  created_at: string;
  status: string;
  result_json: string;
  /** Operator edits, `{ "<key>": { original, text } }` as JSON. Null on every
   *  row written before migration 0015, and on any report never edited. */
  overrides_json: string | null;
  /** ISO-8601 of the last override write. Null when never edited. */
  edited_at: string | null;
  /** ISO-8601 of the last fetch that did NOT carry an edit session. Null when
   *  nobody outside the edit flow has opened it. */
  opened_at: string | null;
  /** #676. The operator's hand-chosen search terms and buyer questions, as JSON
   *  arrays. NULL means the audit generated its own — deliberately distinct
   *  from an empty list, because "we chose these with you" and "we chose these
   *  from your site" are different claims the report has to be able to make. */
  chosen_terms: string | null;
  chosen_questions: string | null;
  /** #907 (migration 0029). ISO-8601 of when the process that spends — the
   *  CLI — took ownership of a `running` reservation. NULL on a reservation the
   *  cockpit made at dispatch and no job has picked up yet, which is what lets
   *  that job claim it instead of reserving a second slot for the same audit.
   *  NULL on every row written before the column existed. */
  claimed_at: string | null;
  /** W1 (migrations 0059-0063). NULL `approved_at` is a DRAFT: the JSON route
   *  serves it only to a caller carrying PROSPECT_EDIT_TOKEN. `approved_by` is
   *  who pressed approve. */
  approved_at: string | null;
  approved_by: string | null;
  /** Set when the report was taken down. A withdrawn report 404s to everyone. */
  withdrawn_at: string | null;
  withdrawn_by: string | null;
  /** The token of the newer report for the same site, which the old link
   *  points at while that one is live. */
  superseded_by: string | null;
}

/** The digest's prior-run snapshot (migration 0011). One row, `id` = the
 *  constant singleton key; `snapshot` is the whole DigestSnapshot as JSON. */
export interface DigestStateTable {
  id: string;
  snapshot: string;
  updated_at: string | null;
}

export interface FleetDailyTable {
  /** Migration 0049: the Pacific date the night's full conductor run names. */
  night: string;
  /** JSON, `FleetDailyCounts` in src/fleet-daily/types.ts. */
  counts: string;
  written_at: string;
}

/** Migration 0079: the conductor run's real start, one row per night (src/fleet-daily/start.ts). */
export interface NightlyStartsTable {
  /** The Pacific date of the night the run belongs to (`nightOf`). */
  night: string;
  /** When the run began, ISO UTC (its conduct job's start). */
  started_at: string;
  run_id: number;
}

/** Migration 0048: one row (`id` 1), whose `n` a trigger on every table the
 *  cockpit snapshot reads bumps on every write. Only its changing means anything. */
export interface CockpitVersionTable {
  id: number;
  n: number;
}

/** Migration 0054 (P1-33(c)): one row per `report --test-send`. */
export interface ReportTestSendsTable {
  id: string;
  /** `reports.id` of the row that was rendered. */
  report_id: string;
  site_id: string;
  /** The subject as sent, `[TEST] ` prefix included. */
  subject: string;
  /** The one address it went to: `operatorEmail()` at send time. */
  sent_to: string;
  resend_message_id: string | null;
  sent_at: string;
  verdict: "awaiting" | "clean" | "problem";
  /** What was wrong, when `verdict` is 'problem'. */
  problem: string | null;
  verdict_at: string | null;
}

/** Every table the app owns, as a RUNTIME value (#612 review).
 *
 *  The `Database` interface below is types-only, so nothing could assert that a
 *  backup actually covered it — `tables=N` was printed by the verifier and never
 *  checked, meaning a table a migration failed to create would ride green
 *  forever. The compile-time check under this list makes forgetting an entry a
 *  build error naming the missing table. */
export const DATABASE_TABLES = [
  "submissions",
  "spam_screenouts",
  "fleet_events",
  "_migrations",
  "submission_deadletter",
  "sites",
  "site_health",
  "site_schedule",
  "reports",
  "prospect_audits",
  "digest_state",
  "cockpit_version",
  "fleet_daily",
  "report_test_sends",
  "nightly_starts",
] as const;

export type DatabaseTable = (typeof DATABASE_TABLES)[number];

export interface Database {
  submissions: SubmissionsTable;
  spam_screenouts: SpamScreenoutsTable;
  fleet_events: FleetEventsTable;
  _migrations: MigrationsTable;
  submission_deadletter: SubmissionDeadletterTable;
  sites: SitesTable;
  site_health: SiteHealthTable;
  site_schedule: SiteScheduleTable;
  reports: ReportsTable;
  prospect_audits: ProspectAuditsTable;
  digest_state: DigestStateTable;
  cockpit_version: CockpitVersionTable;
  fleet_daily: FleetDailyTable;
  report_test_sends: ReportTestSendsTable;
  nightly_starts: NightlyStartsTable;
}

/** Compile-time exhaustiveness: if a table is added to `Database` and not to
 *  `DATABASE_TABLES`, this errors and NAMES it. */
type MissingFromDatabaseTables = Exclude<keyof Database, DatabaseTable>;
const _everyTableIsListed: MissingFromDatabaseTables extends never
  ? true
  : MissingFromDatabaseTables = true;
void _everyTableIsListed;
