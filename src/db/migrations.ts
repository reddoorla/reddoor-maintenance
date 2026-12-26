/** Ordered, append-only list of standard-SQL migration scripts. Each runs once,
 *  tracked by `id` in the `_migrations` table (see migrate.ts). Statements use
 *  IF NOT EXISTS so even a partial re-apply is safe. Never edit a shipped script —
 *  add a new one. Every statement in a script MUST be independently idempotent:
 *  `migrate.ts` runs each script via `executeMultiple`, which is NOT transactional,
 *  so a mid-script failure can leave earlier statements applied and the id unrecorded
 *  — a re-run then re-executes the whole script. Standard SQLite SQL only (no
 *  Turso-specific syntax) so the host stays a connection-string swap. */
export type Migration = { id: string; sql: string };

/** The tables migration 0048 puts the cockpit's change counter on: every table the
 *  cockpit snapshot reads (src/dashboard/snapshot.ts). Frozen with the script. */
const COCKPIT_VERSION_TABLES_0048 = [
  "sites",
  "site_health",
  "site_schedule",
  "reports",
  "submissions",
  "spam_screenouts",
  "fleet_events",
  "submission_deadletter",
  "digest_state",
  "prospect_audits",
] as const;

export const MIGRATIONS: Migration[] = [
  {
    id: "0001_init",
    sql: `
      CREATE TABLE IF NOT EXISTS submissions (
        id TEXT PRIMARY KEY,
        submission_id INTEGER,
        site_id TEXT NOT NULL,
        form_type TEXT NOT NULL,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT,
        message TEXT,
        extra_fields TEXT,
        source_url TEXT,
        utm TEXT,
        submitted_at TEXT,
        status TEXT NOT NULL DEFAULT 'new',
        notify_status TEXT NOT NULL DEFAULT 'skipped',
        resend_message_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_submissions_site_submitted
        ON submissions (site_id, submitted_at DESC);
      CREATE INDEX IF NOT EXISTS idx_submissions_status
        ON submissions (status);
      CREATE TABLE IF NOT EXISTS spam_screenouts (
        site_id TEXT NOT NULL,
        date TEXT NOT NULL,
        honeypot INTEGER NOT NULL DEFAULT 0,
        too_fast INTEGER NOT NULL DEFAULT 0,
        marked_spam INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (site_id, date)
      );
    `,
  },
  {
    id: "0002_fleet_events",
    sql: `
      CREATE TABLE IF NOT EXISTS fleet_events (
        id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        type TEXT NOT NULL,
        site_id TEXT,
        site_name TEXT,
        summary TEXT NOT NULL,
        data TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fleet_events_ts ON fleet_events (ts);
    `,
  },
  {
    id: "0003_add_spam_score",
    // SQLite `ADD COLUMN` has no `IF NOT EXISTS`, so it is NOT self-idempotent: if the
    // `_migrations` marker is lost after the column is added (crash between statement
    // and marker write), a re-run would throw `duplicate column name`. `migrate.ts`
    // recognizes that error as already-applied and records the marker, keeping the
    // runner idempotent (see `isAlreadyAppliedError`).
    sql: `ALTER TABLE submissions ADD COLUMN spam_score REAL;`,
  },
  {
    id: "0004_add_spam_reason",
    sql: `ALTER TABLE submissions ADD COLUMN spam_reason TEXT;`,
  },
  {
    // Outcome of the newsletter fan-out (site webhook + Mailchimp). Before this the
    // results were console.error-only, so a rotated Mailchimp key or an outage would
    // silently stop signups reaching the audience with no trace anywhere the operator
    // looks — the row still read `notify=sent`, healthy. Same non-idempotent
    // ADD COLUMN caveat as 0003.
    id: "0005_add_fanout_status",
    sql: `ALTER TABLE submissions ADD COLUMN fanout_status TEXT;`,
  },
  {
    // A lead whose SITE LOOKUP fails must still land somewhere durable rather
    // than 502ing away unrecorded. Rows here are written only on that path and
    // replayed through the normal pipeline once the lookup recovers
    // (`db replay-deadletters`), producing an ordinary submissions row with real
    // spam classification and notify. Deliberately a separate table rather than a
    // nullable `submissions.site_id`: site_id is NOT NULL, every reader assumes a
    // real rec id, and a sentinel would collapse dashboard grouping (the "" key
    // hazard audit.ts already documents).
    //
    // `turnstile` stores the verification COMPUTED AT RECEIPT ({outcome, hostname}
    // JSON) — tokens expire in 300s, so replay could never re-verify; it replays
    // with the answer we already had.
    id: "0006_submission_deadletter",
    sql: `
      CREATE TABLE IF NOT EXISTS submission_deadletter (
        id TEXT PRIMARY KEY,
        site_slug TEXT NOT NULL,
        payload TEXT NOT NULL,
        turnstile TEXT NOT NULL,
        error TEXT NOT NULL,
        received_at TEXT NOT NULL,
        replayed_at TEXT,
        replay_outcome TEXT,
        replay_submission_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_deadletter_unreplayed
        ON submission_deadletter (replayed_at);
    `,
  },
  {
    // The fleet-state tables.
    // Split by WRITER, not topic (design D2, confirmed by the 2026-08-23 writer
    // map — every code-written column has exactly one writer):
    //   sites         — operator (dashboard editor / console / launch flow)
    //   site_health   — the nightly audit write-back, one batched upsert
    //   site_schedule — updateNextDueDates (report cron, derived)
    //   reports       — report drafting + the operator approve flow
    // PKs are the `rec…` ids (design D1): 278+ submissions rows already
    // reference them.
    //
    // Naming: snake_case throughout; misspelled legacy column names
    // ("maintenence") and display quirks die here. `sites.legacy` is a JSON
    // object holding the 33 populated-but-code-unreferenced columns (launch-era
    // checklist, hosting reference cells) keyed by their legacy column name —
    // data kept, schema not fossilized. The plaintext DNS/cms credential cells
    // deliberately do NOT migrate at all (operator ruling 2026-08-23).
    // `site_health.analytics_soft_fail_at` backs "Analytics soft-fail at".
    //
    // reports.checklist is JSON keyed by the STABLE checklist key ("deploy",
    // "cms", …, from src/reports/checklist.ts), not the legacy column name, so
    // "Test: Verified After Updates" does not leak into the store.
    id: "0007_fleet_state",
    sql: `
      CREATE TABLE IF NOT EXISTS sites (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        url TEXT,
        status TEXT,
        point_of_contact TEXT,
        maintenance_freq TEXT,
        testing_freq TEXT,
        maintenance_day TEXT,
        testing_day TEXT,
        ga4_property_id TEXT,
        search_query TEXT,
        search_console_property TEXT,
        git_repo TEXT,
        netlify_id TEXT,
        report_recipients_to TEXT,
        report_recipients_cc TEXT,
        copy_intro TEXT,
        copy_contact TEXT,
        copy_footer TEXT,
        newsletter_webhook TEXT,
        mailchimp_api_key TEXT,
        mailchimp_audience_id TEXT,
        notify_routing TEXT,
        require_turnstile INTEGER NOT NULL DEFAULT 0,
        accepted_watch_conditions TEXT,
        prismic_ack_until TEXT,
        launched_at TEXT,
        header_image BLOB,
        header_image_filename TEXT,
        header_image_type TEXT,
        header_image_generated_at TEXT,
        legacy TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sites_status ON sites (status);

      CREATE TABLE IF NOT EXISTS site_health (
        site_id TEXT PRIMARY KEY,
        p_score INTEGER,
        r_score INTEGER,
        bp_score INTEGER,
        seo_score INTEGER,
        lighthouse_at TEXT,
        a11y_violations INTEGER,
        deps_drifted INTEGER,
        deps_major_behind INTEGER,
        deps_outdated INTEGER,
        deps_major_outdated INTEGER,
        vulns_critical INTEGER,
        vulns_high INTEGER,
        vulns_moderate INTEGER,
        vulns_low INTEGER,
        security_audit_at TEXT,
        security_advisories TEXT,
        auto_fix_attempts INTEGER,
        analytics_soft_fail_at TEXT,
        cert_days_remaining INTEGER,
        domain_checked_at TEXT,
        deploy_status TEXT,
        last_deploy_at TEXT,
        deploy_log_url TEXT,
        deploy_checked_at TEXT,
        function_health TEXT,
        cms_reachable TEXT,
        turnstile_widget TEXT,
        function_health_checked_at TEXT,
        crossbrowser_ok INTEGER,
        mobile_ok INTEGER,
        links_ok INTEGER,
        broken_links INTEGER,
        browser_checked_at TEXT,
        uptime_reachable TEXT,
        titles_meta_ok TEXT,
        smoke_ok TEXT,
        last_smoke_at TEXT,
        form_e2e_ok TEXT,
        form_e2e_checked_at TEXT,
        renovate_failing_cis INTEGER,
        default_branch_ci TEXT,
        last_commit_at TEXT,
        github_signals_at TEXT,
        prismic_models TEXT,
        prismic_models_checked_at TEXT,
        prismic_models_drift TEXT
      );

      CREATE TABLE IF NOT EXISTS site_schedule (
        site_id TEXT PRIMARY KEY,
        next_maintenance_at TEXT,
        next_testing_at TEXT,
        computed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY,
        site_id TEXT,
        report_id TEXT,
        report_type TEXT,
        period TEXT,
        period_start TEXT,
        period_end TEXT,
        completed_on TEXT,
        lighthouse_performance INTEGER,
        lighthouse_accessibility INTEGER,
        lighthouse_best_practices INTEGER,
        lighthouse_seo INTEGER,
        ga_users_current INTEGER,
        ga_users_previous INTEGER,
        search_found_page1 INTEGER,
        search_position REAL,
        last_tested_date TEXT,
        commentary TEXT,
        subject_override TEXT,
        draft_ready INTEGER NOT NULL DEFAULT 0,
        approved_to_send INTEGER NOT NULL DEFAULT 0,
        approved_at TEXT,
        approved_by TEXT,
        send_override INTEGER NOT NULL DEFAULT 0,
        override_reason TEXT,
        override_by TEXT,
        override_at TEXT,
        sent_at TEXT,
        delivery_status TEXT,
        resend_message_id TEXT,
        checklist TEXT,
        checklist_auto_evidence TEXT,
        rendered_html TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_reports_site ON reports (site_id, period_start DESC);
    `,
  },
  {
    // Indexes the EXPLAIN-query-plan gate (tests/db/query-plans.test.ts) proved the
    // hot paths need — each serves a named query shape that otherwise full-scans
    // submissions, the one unbounded-growth table:
    //   submitted_at    — every windowed read (/submissions default page, digest
    //                     per-site counts, duplicate/repeat-sender scans)
    //   resend_message_id — the resend-webhook bounce lookup (markNotifyBouncedByMessageId)
    //   submission_id   — createSubmission's MAX(submission_id)+1 display number,
    //                     O(1) off the index instead of a scan per insert
    //   spam_reason (partial, covering) — listSpamReasonsFiltered's facet tally
    //                     reads ONLY spam_reason WHERE spam_reason IS NOT NULL;
    //                     partial keeps it to the spam subset
    //   spam_screenouts(date) — listScreenOutsSince windows on date, which the
    //                     (site_id, date) PK can't serve
    id: "0008_query_plan_indexes",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_submissions_submitted
        ON submissions (submitted_at DESC);
      CREATE INDEX IF NOT EXISTS idx_submissions_spam_reason
        ON submissions (spam_reason) WHERE spam_reason IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_submissions_resend_message
        ON submissions (resend_message_id);
      CREATE INDEX IF NOT EXISTS idx_submissions_display_number
        ON submissions (submission_id);
      CREATE INDEX IF NOT EXISTS idx_screenouts_date
        ON spam_screenouts (date);
    `,
  },
  {
    // Prospect audits (spec 2026-08-24): one row per `prospect-audit` CLI run.
    // `token` is the unguessable public handle for GET /r/{token}; `result_json`
    // is the full ProspectAuditResult, re-rendered on every request so report
    // styling updates apply to already-shared links.
    id: "0009_prospect_audits",
    sql: `
      CREATE TABLE IF NOT EXISTS prospect_audits (
        id TEXT PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        url TEXT NOT NULL,
        business TEXT,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'complete',
        result_json TEXT NOT NULL
      );
    `,
  },
  {
    // Cockpit /audits listing page (spec 2026-08-25, Piece 5):
    // listRecentProspectAudits orders by created_at DESC with no WHERE clause —
    // without this index that's a raw SCAN of prospect_audits followed by a temp
    // b-tree sort, which the EXPLAIN-query-plan gate (tests/db/query-plans.test.ts)
    // fails the build on. DESC matches the query's own ORDER BY so SQLite can walk
    // the index directly instead of sorting.
    id: "0010_prospect_audits_created_index",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_prospect_audits_created
        ON prospect_audits (created_at DESC);
    `,
  },
  {
    // #609 (#539 Phase 5): the digest's prior-run snapshot.
    //
    // A single row holding the whole snapshot as JSON, keyed by a constant id.
    // Both readers (runDigest's diff and the fleet homepage's NEW badges) need
    // the ENTIRE map, so a keyed table would buy nothing on reads and its
    // "give me everything" query would be a raw scan needing a justified entry
    // in the EXPLAIN gate's allowlist. One row by primary key needs neither.
    id: "0011_digest_state",
    sql: `
      CREATE TABLE IF NOT EXISTS digest_state (
        id TEXT PRIMARY KEY,
        snapshot TEXT NOT NULL,
        updated_at TEXT
      );
    `,
  },
  {
    // form_type was the one SubmissionFilter key with an equality predicate and no
    // index — countSubmissionsFiltered({formType}) raw-scanned `submissions`, twice
    // per load of the submissions page. It shipped green because the EXPLAIN gate
    // named its scenarios by hand and never wrote one for this shape; the gate is
    // now driven by a filter matrix, which is what surfaced it.
    //
    // `submissions` is the one unbounded-growth table in the schema — append-only,
    // one row per fleet lead forever — and Turso meters ROW SCANS, so this is the
    // cost that grows without a ceiling.
    id: "0012_submissions_form_type_index",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_submissions_form_type
        ON submissions (form_type);
    `,
  },
  {
    // `url` is stored exactly as audited, which makes it a record of the run and
    // a bad thing to group by: the table already holds beachfrontdentistry.com
    // and beachfrontdentistry.com/ as two histories of one practice, and both
    // spellings of ludlowkingsley.com. That costs nothing today because nothing
    // compares two audits of one site — and becomes a returning client with no
    // history the day the report offers a before and an after.
    //
    // Deliberately no SQL backfill. Doing it with lower()/replace()/rtrim()
    // would mangle any URL containing "www." or "http://" away from its start,
    // and a key that is quietly wrong is worse than one that is null. Existing
    // rows are backfilled once with the real siteKey().
    // Same ADD COLUMN caveat as 0003: no IF NOT EXISTS in SQLite, so the runner
    // treats "duplicate column name" as already-applied. Kept as its own
    // migration, separate from its index below, so that recovery path stays a
    // single statement.
    id: "0013_prospect_audits_site_key",
    sql: `ALTER TABLE prospect_audits ADD COLUMN site_key TEXT;`,
  },
  {
    id: "0014_prospect_audits_site_key_index",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_prospect_audits_site_key
        ON prospect_audits (site_key, created_at DESC);
    `,
  },
  {
    // Operator edits on a prospect report. One JSON blob rather than a side
    // table: the map is always read and written whole, and no query wants a
    // single override in isolation. Same shape of decision as `result_json`.
    //
    // THREE MIGRATIONS, NOT ONE. Verified against migrate.ts: it runs
    // `executeMultiple(m.sql)` inside a try, swallows any "duplicate column
    // name" error, then records the marker unconditionally. That recovery is
    // sound for ONE statement. With three, a crash partway through leaves the
    // marker unwritten; the re-run's first statement then throws duplicate,
    // executeMultiple aborts before the later statements, the catch swallows
    // it, and the marker IS written — leaving the remaining columns
    // permanently missing on a migration recorded as applied. Same rule as
    // 0003 and 0013.
    id: "0015_prospect_audits_overrides",
    sql: `ALTER TABLE prospect_audits ADD COLUMN overrides_json TEXT;`,
  },
  {
    id: "0016_prospect_audits_edited_at",
    sql: `ALTER TABLE prospect_audits ADD COLUMN edited_at TEXT;`,
  },
  {
    id: "0017_prospect_audits_opened_at",
    sql: `ALTER TABLE prospect_audits ADD COLUMN opened_at TEXT;`,
  },
  {
    // #783. Resend's `email.bounced` payload carries `data.bounce = { message,
    // subType, type }`; the webhook read only `data.email_id`, so the
    // classification was dropped and a dead mailbox stored identically to a
    // receiving server refusing our CONTENT. Espada sat under a CRITICAL
    // "check the point-of-contact address" for three days in September 2026
    // over an address that was fine — their inbound filter was refusing lead
    // notifications whose spam_score (30 and 55) sat under our auto-filter line.
    //
    // Nullable and never backfilled: every row written before this migration
    // has no classification, and `permanent` is counted only where the payload
    // actually SAID so. Inferring a diagnosis for the historical rows would
    // re-manufacture the exact wrong answer this change exists to stop.
    //
    // FOUR MIGRATIONS, NOT ONE — the same rule 0003, 0013 and 0015 carry, and
    // for the reason spelled out on 0015: `migrate.ts` swallows "duplicate
    // column name" and then records the marker unconditionally, which is sound
    // for ONE statement. Batched, a crash partway leaves the marker unwritten,
    // the re-run's first statement throws duplicate, `executeMultiple` aborts
    // before the rest, the catch swallows it and the marker IS written —
    // leaving the remaining columns permanently missing on a migration recorded
    // as applied.
    id: "0018_submissions_bounce_type",
    sql: `ALTER TABLE submissions ADD COLUMN bounce_type TEXT;`,
  },
  {
    id: "0019_submissions_bounce_subtype",
    sql: `ALTER TABLE submissions ADD COLUMN bounce_subtype TEXT;`,
  },
  {
    id: "0020_submissions_bounce_message",
    sql: `ALTER TABLE submissions ADD COLUMN bounce_message TEXT;`,
  },
  {
    // #783 item 3: the operator's exit. Before this, a diagnosed false alarm
    // could only be cleared by 14 days of aging or by a hand-written UPDATE
    // against the production `submissions` table — which is what actually
    // happened on 2026-09-14, flipping the two in-window rows from `bounced`
    // back to `sent` and destroying the evidence in the process.
    //
    // A stamp on the ROW rather than an `ack_until` on `sites` (the issue
    // offers both). The row marker clears the alarm EXACTLY — only the bounces
    // the operator actually looked at stop counting — where a site-level
    // window would mute every future bounce for its whole duration, including
    // a genuinely dead address appearing the next day. It also keeps the bounce
    // record intact, which the production workaround did not.
    id: "0021_submissions_bounce_ack_at",
    sql: `ALTER TABLE submissions ADD COLUMN bounce_ack_at TEXT;`,
  },
  {
    // #786, the other half of #785. That PR made `unknown-site` NON-terminal on
    // replay so both recovery orders are safe (`ensure-site` then replay, or
    // replay then `ensure-site`) — without it, replay-before-heal silently burns
    // every queued lead, and that is the order a person reaches for first.
    //
    // The cost, named at the time: a slug that is genuinely dead but still
    // deployed and posting grows the queue without bound, holds
    // `db replay-deadletters` at exit 1, and leaves a standing CRITICAL cockpit
    // item with no escape short of deleting rows by hand.
    //
    // `abandoned` is that escape — resolved by DECISION rather than by outcome.
    // Deliberately NOT reusing `replayed_at`/`replay_outcome`: those mean "the
    // pipeline gave this lead an answer", and a row marked replayed reads as a
    // lead that was placed, which is the opposite of what happened to it.
    //
    // who/when/why are three columns because the decision has to outlive the
    // person who made it; a bare timestamp would leave the next operator
    // guessing why a client's lead was written off.
    //
    // THREE MIGRATIONS, NOT ONE — the rule 0003, 0013 and 0015 already carry:
    // `migrate.ts` swallows "duplicate column name" then records the marker
    // unconditionally, which is only sound for a single statement.
    id: "0022_deadletter_abandoned_at",
    sql: `ALTER TABLE submission_deadletter ADD COLUMN abandoned_at TEXT;`,
  },
  {
    id: "0023_deadletter_abandoned_by",
    sql: `ALTER TABLE submission_deadletter ADD COLUMN abandoned_by TEXT;`,
  },
  {
    id: "0024_deadletter_abandoned_reason",
    sql: `ALTER TABLE submission_deadletter ADD COLUMN abandoned_reason TEXT;`,
  },
  {
    // #676. The searches behind "Where you stand" were chosen entirely by the
    // analyze stage from what it read on the site. For a client we know, better
    // ones can be written in two minutes — and a comparison over time needs the
    // terms to stay FIXED, which a model re-reading the site cannot promise.
    //
    // Stored on the ROW rather than only inside `result_json` for the two
    // reasons the issue names: a re-run can reuse them, and the /audits listing
    // can show which audits used chosen terms — that listing deliberately never
    // selects `result_json` (large, and useless to a list), so a value only
    // present in the blob could not reach it.
    //
    // JSON arrays in TEXT, NULL when nothing was chosen. Null is the load-
    // bearing state: it means the audit chose its own, which is not the same as
    // an operator supplying an empty list.
    //
    // TWO MIGRATIONS, NOT ONE — the rule 0003, 0013, 0015 and 0018 carry:
    // `migrate.ts` swallows "duplicate column name" and then records the marker
    // unconditionally, which is sound only for a single statement.
    id: "0025_prospect_audits_chosen_terms",
    sql: `ALTER TABLE prospect_audits ADD COLUMN chosen_terms TEXT;`,
  },
  {
    id: "0026_prospect_audits_chosen_questions",
    sql: `ALTER TABLE prospect_audits ADD COLUMN chosen_questions TEXT;`,
  },
  {
    // #539 Phase 6 step 2 (#646): the resend-webhook's REPORT lookup,
    // fleet-state's findReportByMessageId. Every Resend delivery/bounce event
    // that is not a lead notification runs it, so the EXPLAIN-query-plan gate
    // (tests/db/query-plans.test.ts) needs it served by an index rather than a
    // scan of the HTML-bearing reports table — the same reason 0008 indexed
    // submissions.resend_message_id for the bounce lookup. Single statement.
    id: "0027_reports_resend_message_index",
    sql: `CREATE INDEX IF NOT EXISTS idx_reports_resend_message ON reports (resend_message_id);`,
  },
  {
    // MED-11 of the 2026-09-02 review: `/s/:slug` built the fleet-wide unreplayed
    // dead-letter map on every load and read one key out of it. The per-slug
    // replacement (`countUnreplayedDeadLettersForSlug`) needs an index that
    // starts with `site_slug` — served by 0005's `idx_deadletter_unreplayed
    // (replayed_at)` it would visit every unreplayed row in the fleet and then
    // do a rowid lookup into the payload-bearing table for each, which is what
    // the grouped query's docblock says it exists to avoid.
    //
    // COVERING for the count: all three columns are in the index, so the query
    // never touches a row carrying a client's lead payload. Single statement.
    id: "0028_deadletter_slug_unreplayed_index",
    sql: `CREATE INDEX IF NOT EXISTS idx_deadletter_slug_unreplayed
            ON submission_deadletter (site_slug, replayed_at, abandoned_at);`,
  },
  {
    // #907: the prospect-audit daily cap is a reservation — a `running` row is
    // written before anything is spent. A cockpit dispatch reserves with this
    // NULL; the dispatched job's CLI claims that row by setting it, instead of
    // reserving a second one for the same audit. A CLI run started directly
    // reserves with it already set. Single statement: SQLite has no
    // ADD COLUMN IF NOT EXISTS, and a single-statement script cannot half-apply.
    id: "0029_prospect_audits_claimed_at",
    sql: `ALTER TABLE prospect_audits ADD COLUMN claimed_at TEXT;`,
  },
  {
    // #912: does the roster `url` resolve? Written nightly by `roster-urls` for
    // every non-archived site — `pass` / `fail`, or NULL for a blank url. One
    // column per migration, for the same reason as 0015 above.
    id: "0030_site_health_url_resolves",
    sql: `ALTER TABLE site_health ADD COLUMN url_resolves TEXT;`,
  },
  {
    // #912: what the probe saw — the status code, `404 netlify-site-not-found`,
    // `error: <code>`, `not an http(s) url` or `no url`.
    id: "0031_site_health_url_status",
    sql: `ALTER TABLE site_health ADD COLUMN url_status TEXT;`,
  },
  {
    // #912: when `roster-urls` last probed the row, stamped on every outcome.
    id: "0032_site_health_url_checked_at",
    sql: `ALTER TABLE site_health ADD COLUMN url_checked_at TEXT;`,
  },
  {
    // #910: how many routes the last a11y run scanned. Beside the total below,
    // it makes a 1-of-2 run a different row from a 2-of-2 run; the violation
    // count alone is the same number for both.
    id: "0033_site_health_a11y_routes_scanned",
    sql: `ALTER TABLE site_health ADD COLUMN a11y_routes_scanned INTEGER;`,
  },
  {
    // #910: how many routes the last a11y run was given (fixtures + the site's
    // own `reddoor.a11yRoutes`).
    id: "0034_site_health_a11y_routes_total",
    sql: `ALTER TABLE site_health ADD COLUMN a11y_routes_total INTEGER;`,
  },
  {
    // #943: what the last report draft's Search Console lookup resolved —
    // `resolved`, `no-property` or `soft-fail`. 0033–0034 are #1005's.
    id: "0035_site_health_search_console_outcome",
    sql: `ALTER TABLE site_health ADD COLUMN search_console_outcome TEXT;`,
  },
  {
    // #943: the property that lookup queried; NULL unless `resolved`.
    id: "0036_site_health_search_console_resolved",
    sql: `ALTER TABLE site_health ADD COLUMN search_console_resolved TEXT;`,
  },
  {
    // #943: when that lookup ran, stamped on every outcome.
    id: "0037_site_health_search_console_checked_at",
    sql: `ALTER TABLE site_health ADD COLUMN search_console_checked_at TEXT;`,
  },
  {
    // P1-28: when the operator decided a draft will not be sent. A withdrawn
    // draft is neither pending nor sendable, and it stops blocking the next
    // period's draft. NULL on every live row. One column per migration, for the
    // same reason as 0015 above.
    id: "0038_reports_withdrawn_at",
    sql: `ALTER TABLE reports ADD COLUMN withdrawn_at TEXT;`,
  },
  {
    // P1-28: who withdrew it (`dashboard`, the APPROVED_BY convention).
    id: "0039_reports_withdrawn_by",
    sql: `ALTER TABLE reports ADD COLUMN withdrawn_by TEXT;`,
  },
  {
    id: "0040_site_health_lighthouse_failing_audits",
    sql: `ALTER TABLE site_health ADD COLUMN lighthouse_failing_audits TEXT;`,
  },
  {
    // #1262: when an approval was last taken back before the send. NULL on a
    // row that was never unapproved.
    id: "0041_reports_unapproved_at",
    sql: `ALTER TABLE reports ADD COLUMN unapproved_at TEXT;`,
  },
  {
    // #1262: who took it back (`dashboard`, the APPROVED_BY convention).
    id: "0042_reports_unapproved_by",
    sql: `ALTER TABLE reports ADD COLUMN unapproved_by TEXT;`,
  },
  {
    // #1262 (Operator decisions 100): the send batch's claim, taken right before
    // Resend is called. An unapprove refuses a claimed row, so an in-flight send
    // wins. NULL until a send starts.
    id: "0043_reports_send_started_at",
    sql: `ALTER TABLE reports ADD COLUMN send_started_at TEXT;`,
  },
  {
    // OD 87: a known site's dead letter waits two replay cycles from its oldest
    // unreplayed row's `received_at`, which `/s/:slug` reads on every load. 0028's
    // index lacks `received_at`, so the per-slug `min(received_at)` would leave it
    // for a rowid lookup into the payload-bearing table on each of the slug's rows.
    // This one adds it last, so the per-slug count and min are both COVERING.
    // Single statement.
    id: "0044_deadletter_slug_received_index",
    sql: `CREATE INDEX IF NOT EXISTS idx_deadletter_slug_received
            ON submission_deadletter (site_slug, replayed_at, abandoned_at, received_at);`,
  },
  {
    // 0028's index is a strict prefix of 0044's, which serves every query it did.
    id: "0045_drop_deadletter_slug_unreplayed_index",
    sql: `DROP INDEX IF EXISTS idx_deadletter_slug_unreplayed;`,
  },
  {
    // #1654: pnpm's own security result on the last full merged night (JSON: its
    // per-severity counts and advisories before any merge lifted a severity), so a
    // night `pnpm audit` cannot run merges with it exactly. NULL until such a night.
    id: "0046_site_health_security_lockfile_audit",
    sql: `ALTER TABLE site_health ADD COLUMN security_lockfile_audit TEXT;`,
  },
  {
    // #1608: the Prismic drift report an ack accepts, copied from
    // site_health.prismic_models_drift when the ack is set. The ack mutes only that finding;
    // NULL covers nothing. 0046 is #1654's (site_health.security_lockfile_audit),
    // landing separately; ids are an applied-set, so either order is safe.
    id: "0047_sites_prismic_ack_drift",
    sql: `ALTER TABLE sites ADD COLUMN prismic_ack_drift TEXT;`,
  },
  {
    // The cockpit snapshot's change counter (the operator, 2026-10-21, workspace
    // decisions/2026-10-21-2339-cockpit-snapshot-version-stamp.md). One row, bumped
    // by a trigger on every insert, update and delete of every table the snapshot
    // reads, whoever writes, so the open cockpit can ask "has anything changed?" with
    // one primary-key read, and offer a reload when it has. The tables are frozen here, as a
    // shipped script must be; a table added to the snapshot later needs its own
    // migration, and tests/db/cockpit-version.test.ts fails until it has one.
    // Never drop cockpit_version by hand while the triggers exist: every write to
    // those tables, form-ingest's lead capture included, would then fail.
    id: "0048_cockpit_version",
    sql: [
      `CREATE TABLE IF NOT EXISTS cockpit_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        n INTEGER NOT NULL
      );`,
      `INSERT OR IGNORE INTO cockpit_version (id, n) VALUES (1, 0);`,
      ...COCKPIT_VERSION_TABLES_0048.flatMap((table) =>
        (["INSERT", "UPDATE", "DELETE"] as const).map(
          (op) =>
            `CREATE TRIGGER IF NOT EXISTS cockpit_version_${table}_${op.toLowerCase()}
              AFTER ${op} ON ${table}
              BEGIN UPDATE cockpit_version SET n = n + 1 WHERE id = 1; END;`,
        ),
      ),
    ].join("\n"),
  },
  {
    // P1-78a: one row of counts per night, the history the cockpit's trends and
    // the dependency age read. `night` is the Pacific date of the full conductor
    // run's start less 6 hours; `counts` is JSON of cumulative totals as of the
    // write. Never pruned: it IS the history. Counted by cockpit_version (the
    // overview reads it), so its triggers come in the same migration as the table.
    id: "0049_fleet_daily",
    sql: [
      `CREATE TABLE IF NOT EXISTS fleet_daily (
        night TEXT PRIMARY KEY,
        counts TEXT NOT NULL,
        written_at TEXT NOT NULL
      );`,
      ...(["INSERT", "UPDATE", "DELETE"] as const).map(
        (op) =>
          `CREATE TRIGGER IF NOT EXISTS cockpit_version_fleet_daily_${op.toLowerCase()}
            AFTER ${op} ON fleet_daily
            BEGIN UPDATE cockpit_version SET n = n + 1 WHERE id = 1; END;`,
      ),
    ].join("\n"),
  },
  {
    // P1-78a: the deps audit's packages a major behind, as JSON `name@installed-major`.
    // Written only when `pnpm outdated` ran, so a failed install keeps the stored list.
    id: "0050_site_health_deps_behind_packages",
    sql: `ALTER TABLE site_health ADD COLUMN deps_behind_packages TEXT;`,
  },
  {
    // P1-78a: when that list was last written. A night it did not advance is a
    // night with no reading.
    id: "0051_site_health_deps_behind_packages_at",
    sql: `ALTER TABLE site_health ADD COLUMN deps_behind_packages_at TEXT;`,
  },
  {
    // P1-78c: accessibility runs weekly in its own workflow, so its verdict needs a
    // stamp of its own to say whether it still claims the present (8 days).
    id: "0052_site_health_a11y_checked_at",
    sql: `ALTER TABLE site_health ADD COLUMN a11y_checked_at TEXT;`,
  },
  {
    // #910: the routes the last a11y run navigated to and did not scan, with why,
    // as JSON `[{ route, reason, path? }]`. The counts say coverage dropped; this says where.
    // A skip the site declared leaves the stored total too, so this is the only
    // column that still names it.
    id: "0053_site_health_a11y_routes_skipped",
    sql: `ALTER TABLE site_health ADD COLUMN a11y_routes_skipped TEXT;`,
  },
  {
    // P1-33(c): one row per `report --test-send`, the [TEST] email a report's
    // render sends to the operator alone. `verdict` is the operator's read of it:
    // 'awaiting' until `report --test-verdict` records 'clean' or 'problem' (with
    // `problem` saying what was wrong). `report --test-streak` counts clean rows
    // back from the newest, in (sent_at, id) order, which the index serves.
    // Counted by cockpit_version like every other table, so its triggers come in
    // the same migration as the table.
    id: "0054_report_test_sends",
    sql: [
      `CREATE TABLE IF NOT EXISTS report_test_sends (
        id TEXT PRIMARY KEY,
        report_id TEXT NOT NULL,
        site_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        sent_to TEXT NOT NULL,
        resend_message_id TEXT,
        sent_at TEXT NOT NULL,
        verdict TEXT NOT NULL DEFAULT 'awaiting'
          CHECK (verdict IN ('awaiting', 'clean', 'problem')),
        problem TEXT,
        verdict_at TEXT
      );`,
      `CREATE INDEX IF NOT EXISTS idx_report_test_sends_sent
        ON report_test_sends (sent_at, id);`,
      ...(["INSERT", "UPDATE", "DELETE"] as const).map(
        (op) =>
          `CREATE TRIGGER IF NOT EXISTS cockpit_version_report_test_sends_${op.toLowerCase()}
            AFTER ${op} ON report_test_sends
            BEGIN UPDATE cockpit_version SET n = n + 1 WHERE id = 1; END;`,
      ),
    ].join("\n"),
  },
  {
    // P1-98: the deps audit's packages a major behind ON PURPOSE (a preset
    // allowedVersions cap, or @types/node at the runtime major), as JSON
    // `name@installed-major`. Kept out of deps_behind_packages so Watch counts only
    // real drift; written beside it, so the runtime move shows them clearing.
    id: "0055_site_health_deps_held_packages",
    sql: `ALTER TABLE site_health ADD COLUMN deps_held_packages TEXT;`,
  },
  {
    // Gallery Sonder (2026-11-09): a per-site webhook that receives EVERY opted-in
    // form type with the full submission, beside the newsletter-only
    // `newsletter_webhook`, which keeps its body unchanged. `form_webhook_types` is
    // a JSON array like accepted_watch_conditions; NULL means every type.
    // One statement per ADD COLUMN migration (#1690), so the types are 0057.
    id: "0056_sites_form_webhook",
    sql: `ALTER TABLE sites ADD COLUMN form_webhook TEXT;`,
  },
  {
    id: "0057_sites_form_webhook_types",
    sql: `ALTER TABLE sites ADD COLUMN form_webhook_types TEXT;`,
  },
  {
    // P1-117: the due date (`YYYY-MM-DD`) a scheduled draft was made for. The
    // nightly drafts up to 7 days before it, and `--send-ready` holds an approved
    // report until the Pacific date reaches it. NULL on legacy, Launch and
    // Announcement rows, which send at the next send as before.
    id: "0058_reports_due_on",
    sql: `ALTER TABLE reports ADD COLUMN due_on TEXT;`,
  },
  {
    // W1 (audit-system review, 2026-11-23): a finished prospect audit is a DRAFT
    // until a person approves it. NULL is a draft, and the JSON route 404s a
    // draft to anyone not carrying PROSPECT_EDIT_TOKEN. One column per
    // migration, for the reason 0015 gives.
    id: "0059_prospect_audits_approved_at",
    sql: `ALTER TABLE prospect_audits ADD COLUMN approved_at TEXT;`,
  },
  {
    // W1: who approved it, as typed at `prospect-audit-review --approve --by`.
    id: "0060_prospect_audits_approved_by",
    sql: `ALTER TABLE prospect_audits ADD COLUMN approved_by TEXT;`,
  },
  {
    // W1: set when a report is taken down. A withdrawn report 404s to everyone;
    // the row and its result_json stay, so what was shown is still on record.
    id: "0061_prospect_audits_withdrawn_at",
    sql: `ALTER TABLE prospect_audits ADD COLUMN withdrawn_at TEXT;`,
  },
  {
    id: "0062_prospect_audits_withdrawn_by",
    sql: `ALTER TABLE prospect_audits ADD COLUMN withdrawn_by TEXT;`,
  },
  {
    // W1: the token of the newer report for the same site. The old link answers
    // with a pointer to it, but only while that newer report is approved and
    // not withdrawn; otherwise the old link 404s.
    id: "0063_prospect_audits_superseded_by",
    sql: `ALTER TABLE prospect_audits ADD COLUMN superseded_by TEXT;`,
  },
  {
    // P1-127: the site's Reddoor contact (Nicole, Tim or Erik), CC'd on every
    // report so a Reddoor person receives exactly what the client receives.
    // `point_of_contact` is the CLIENT; this is ours. Add-only.
    id: "0064_sites_reddoor_contact",
    sql: `ALTER TABLE sites ADD COLUMN reddoor_contact TEXT;`,
  },
  {
    // P1-127: the report's lead count for the last 30 complete Pacific days
    // (leadPeriods), stored with the draft like the GA visits beside it, so the
    // send renders the number that was approved. Add-only; one column per
    // migration, for the reason 0015 gives.
    id: "0065_reports_leads_current",
    sql: `ALTER TABLE reports ADD COLUMN leads_current INTEGER;`,
  },
  {
    // P1-127: the 30 days before that.
    id: "0066_reports_leads_previous",
    sql: `ALTER TABLE reports ADD COLUMN leads_previous INTEGER;`,
  },
  {
    // 2026-12-14 (Roalson): the address a site's form emails come from, when
    // its domain is verified in Resend (forms/sender.ts). NULL sends from
    // forms@reddoorla.com, as every site did before. Add-only.
    id: "0067_sites_forms_from",
    sql: `ALTER TABLE sites ADD COLUMN forms_from TEXT;`,
  },
  {
    // 2026-12-16: the header image exactly as the send attaches it (the plate
    // with the report type's headline stamped on, downscaled; render-from-row's
    // `prepareSentHeader`), written beside `rendered_html` by every path that
    // renders with sharp. The dashboard preview serves it in place of the
    // body's `cid:` header, which a browser cannot load; no function bundles
    // sharp, so the preview cannot make it. NULL on a body rendered before
    // this, where the preview falls back to the site's plate. Add-only.
    id: "0068_reports_preview_header",
    sql: `ALTER TABLE reports ADD COLUMN preview_header BLOB;`,
  },
  {
    // Roadmap R6 (B01-01, B03-04): what a client's site is on, for the operator to
    // fill once per site in Site details. NULL means nobody has said. No amount is
    // stored here, on his word (2026-12-23). One column per migration, for the
    // reason 0015 gives.
    id: "0070_sites_plan_name",
    sql: `ALTER TABLE sites ADD COLUMN plan_name TEXT;`,
  },
  {
    // The plan's add-ons, a JSON array like accepted_watch_conditions.
    id: "0071_sites_plan_addons",
    sql: `ALTER TABLE sites ADD COLUMN plan_addons TEXT;`,
  },
  {
    // How often the plan is billed: a FREQ_OPTIONS value.
    id: "0072_sites_plan_period",
    sql: `ALTER TABLE sites ADD COLUMN plan_period TEXT;`,
  },
  {
    // A BILLING_STATE_OPTIONS value, so a hold is a value and not a sentence.
    id: "0073_sites_billing_state",
    sql: `ALTER TABLE sites ADD COLUMN billing_state TEXT;`,
  },
  {
    // R26: when the domain's registration lapses, from RDAP
    // (audits/registration.ts). Not the TLS certificate, which renews itself.
    // Add-only; one column per migration, for the reason 0015 gives.
    id: "0074_site_health_registration_expires_at",
    sql: `ALTER TABLE site_health ADD COLUMN registration_expires_at TEXT;`,
  },
  {
    // R26: the last lookup that ANSWERED. A failed one writes nothing, so this
    // stamp ages and the domain reads unknown.
    id: "0075_site_health_registration_checked_at",
    sql: `ALTER TABLE site_health ADD COLUMN registration_checked_at TEXT;`,
  },
  {
    // R26: the domain those two are about, so a row whose url changes does not keep
    // the old domain's date.
    id: "0076_site_health_registration_domain",
    sql: `ALTER TABLE site_health ADD COLUMN registration_domain TEXT;`,
  },
  {
    // R22: the work done in the report's own period (WorkDone JSON,
    // reports/work-done.ts), counted once at draft, so the send renders what the
    // draft showed. NULL renders no block. Add-only.
    id: "0077_reports_work_done",
    sql: `ALTER TABLE reports ADD COLUMN work_done TEXT;`,
  },
  {
    // #1816: the sampled pages behind a failed uptime_reachable, as the browser audit's
    // note shows them, so the alarm names the page. Add-only.
    id: "0078_site_health_uptime_unreachable",
    sql: `ALTER TABLE site_health ADD COLUMN uptime_unreachable TEXT;`,
  },
  {
    // The run's real start, recorded by .github/workflows/fleet-nightly-start.yml from the
    // conductor run's own record, so the nightly bar reads when a fallback run actually
    // began (#2087). One row per night, the newest start kept. Counted by cockpit_version
    // (the overview reads it), so its triggers come in the same migration, as 0049's do.
    id: "0079_nightly_starts",
    sql: [
      `CREATE TABLE IF NOT EXISTS nightly_starts (
        night TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        run_id INTEGER NOT NULL
      );`,
      ...(["INSERT", "UPDATE", "DELETE"] as const).map(
        (op) =>
          `CREATE TRIGGER IF NOT EXISTS cockpit_version_nightly_starts_${op.toLowerCase()}
            AFTER ${op} ON nightly_starts
            BEGIN UPDATE cockpit_version SET n = n + 1 WHERE id = 1; END;`,
      ),
    ].join("\n"),
  },
];
