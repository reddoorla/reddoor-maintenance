import { describe, it, expect } from "vitest";
import { createClient } from "@libsql/client";
import { runMigrations } from "../../src/db/migrate.js";

describe("runMigrations", () => {
  it("creates the tables on a fresh in-memory db and reports what it ran", async () => {
    const client = createClient({ url: ":memory:" });
    const ran = await runMigrations(client);
    expect(ran).toEqual([
      "0001_init",
      "0002_fleet_events",
      "0003_add_spam_score",
      "0004_add_spam_reason",
      "0005_add_fanout_status",
      "0006_submission_deadletter",
      "0007_fleet_state",
      "0008_query_plan_indexes",
      "0009_prospect_audits",
      "0010_prospect_audits_created_index",
      "0011_digest_state",
      "0012_submissions_form_type_index",
      "0013_prospect_audits_site_key",
      "0014_prospect_audits_site_key_index",
      "0015_prospect_audits_overrides",
      "0016_prospect_audits_edited_at",
      "0017_prospect_audits_opened_at",
      "0018_submissions_bounce_type",
      "0019_submissions_bounce_subtype",
      "0020_submissions_bounce_message",
      "0021_submissions_bounce_ack_at",
      "0022_deadletter_abandoned_at",
      "0023_deadletter_abandoned_by",
      "0024_deadletter_abandoned_reason",
      "0025_prospect_audits_chosen_terms",
      "0026_prospect_audits_chosen_questions",
      "0027_reports_resend_message_index",
      "0028_deadletter_slug_unreplayed_index",
      "0029_prospect_audits_claimed_at",
      "0030_site_health_url_resolves",
      "0031_site_health_url_status",
      "0032_site_health_url_checked_at",
      "0033_site_health_a11y_routes_scanned",
      "0034_site_health_a11y_routes_total",
      "0035_site_health_search_console_outcome",
      "0036_site_health_search_console_resolved",
      "0037_site_health_search_console_checked_at",
      "0038_reports_withdrawn_at",
      "0039_reports_withdrawn_by",
      "0040_site_health_lighthouse_failing_audits",
      "0041_reports_unapproved_at",
      "0042_reports_unapproved_by",
      "0043_reports_send_started_at",
      "0044_deadletter_slug_received_index",
      "0045_drop_deadletter_slug_unreplayed_index",
      "0046_site_health_security_lockfile_audit",
      "0047_sites_prismic_ack_drift",
      "0048_cockpit_version",
      "0049_fleet_daily",
      "0050_site_health_deps_behind_packages",
      "0051_site_health_deps_behind_packages_at",
      "0052_site_health_a11y_checked_at",
      "0053_site_health_a11y_routes_skipped",
      "0054_report_test_sends",
      "0055_site_health_deps_held_packages",
      "0056_sites_form_webhook",
      "0057_sites_form_webhook_types",
      "0058_reports_due_on",
      "0059_prospect_audits_approved_at",
      "0060_prospect_audits_approved_by",
      "0061_prospect_audits_withdrawn_at",
      "0062_prospect_audits_withdrawn_by",
      "0063_prospect_audits_superseded_by",
      "0064_sites_reddoor_contact",
      "0065_reports_leads_current",
      "0066_reports_leads_previous",
      "0067_sites_forms_from",
      "0068_reports_preview_header",
      "0070_sites_plan_name",
      "0071_sites_plan_addons",
      "0072_sites_plan_period",
      "0073_sites_billing_state",
      "0074_reports_work_done",
    ]);
    const tables = await client.execute(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    );
    const names = tables.rows.map((r) => String(r.name));
    expect(names).toContain("submissions");
    expect(names).toContain("spam_screenouts");
    expect(names).toContain("fleet_events");
    expect(names).toContain("_migrations");
  });

  it("is idempotent — a second run applies nothing", async () => {
    const client = createClient({ url: ":memory:" });
    await runMigrations(client);
    const ranAgain = await runMigrations(client);
    expect(ranAgain).toEqual([]);
    const applied = await client.execute("SELECT id FROM _migrations");
    expect(applied.rows.map((r) => String(r.id))).toEqual([
      "0001_init",
      "0002_fleet_events",
      "0003_add_spam_score",
      "0004_add_spam_reason",
      "0005_add_fanout_status",
      "0006_submission_deadletter",
      "0007_fleet_state",
      "0008_query_plan_indexes",
      "0009_prospect_audits",
      "0010_prospect_audits_created_index",
      "0011_digest_state",
      "0012_submissions_form_type_index",
      "0013_prospect_audits_site_key",
      "0014_prospect_audits_site_key_index",
      "0015_prospect_audits_overrides",
      "0016_prospect_audits_edited_at",
      "0017_prospect_audits_opened_at",
      "0018_submissions_bounce_type",
      "0019_submissions_bounce_subtype",
      "0020_submissions_bounce_message",
      "0021_submissions_bounce_ack_at",
      "0022_deadletter_abandoned_at",
      "0023_deadletter_abandoned_by",
      "0024_deadletter_abandoned_reason",
      "0025_prospect_audits_chosen_terms",
      "0026_prospect_audits_chosen_questions",
      "0027_reports_resend_message_index",
      "0028_deadletter_slug_unreplayed_index",
      "0029_prospect_audits_claimed_at",
      "0030_site_health_url_resolves",
      "0031_site_health_url_status",
      "0032_site_health_url_checked_at",
      "0033_site_health_a11y_routes_scanned",
      "0034_site_health_a11y_routes_total",
      "0035_site_health_search_console_outcome",
      "0036_site_health_search_console_resolved",
      "0037_site_health_search_console_checked_at",
      "0038_reports_withdrawn_at",
      "0039_reports_withdrawn_by",
      "0040_site_health_lighthouse_failing_audits",
      "0041_reports_unapproved_at",
      "0042_reports_unapproved_by",
      "0043_reports_send_started_at",
      "0044_deadletter_slug_received_index",
      "0045_drop_deadletter_slug_unreplayed_index",
      "0046_site_health_security_lockfile_audit",
      "0047_sites_prismic_ack_drift",
      "0048_cockpit_version",
      "0049_fleet_daily",
      "0050_site_health_deps_behind_packages",
      "0051_site_health_deps_behind_packages_at",
      "0052_site_health_a11y_checked_at",
      "0053_site_health_a11y_routes_skipped",
      "0054_report_test_sends",
      "0055_site_health_deps_held_packages",
      "0056_sites_form_webhook",
      "0057_sites_form_webhook_types",
      "0058_reports_due_on",
      "0059_prospect_audits_approved_at",
      "0060_prospect_audits_approved_by",
      "0061_prospect_audits_withdrawn_at",
      "0062_prospect_audits_withdrawn_by",
      "0063_prospect_audits_superseded_by",
      "0064_sites_reddoor_contact",
      "0065_reports_leads_current",
      "0066_reports_leads_previous",
      "0067_sites_forms_from",
      "0068_reports_preview_header",
      "0070_sites_plan_name",
      "0071_sites_plan_addons",
      "0072_sites_plan_period",
      "0073_sites_billing_state",
      "0074_reports_work_done",
    ]);
  });

  it("re-applies cleanly after a lost _migrations marker (every statement is independently idempotent)", async () => {
    // executeMultiple is NON-transactional, so a crash mid-migration can leave the
    // DDL applied but the marker absent — the next openDb would re-run the whole
    // migration. That re-run must NOT throw (every statement IF NOT EXISTS-guarded).
    // Simulate it by dropping the marker after a successful apply and re-running.
    const client = createClient({ url: ":memory:" });
    await runMigrations(client);
    await client.execute("DELETE FROM _migrations WHERE id = '0001_init'");

    const ran = await runMigrations(client); // must not throw
    expect(ran).toEqual(["0001_init"]); // re-applied (marker was gone); 0002 marker still present

    // Tables are intact and not duplicated; both markers are present.
    const tables = await client.execute(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('submissions','spam_screenouts','fleet_events')",
    );
    expect(tables.rows.length).toBe(3);
    const applied = await client.execute("SELECT id FROM _migrations");
    expect(applied.rows.map((r) => String(r.id))).toEqual([
      "0001_init",
      "0002_fleet_events",
      "0003_add_spam_score",
      "0004_add_spam_reason",
      "0005_add_fanout_status",
      "0006_submission_deadletter",
      "0007_fleet_state",
      "0008_query_plan_indexes",
      "0009_prospect_audits",
      "0010_prospect_audits_created_index",
      "0011_digest_state",
      "0012_submissions_form_type_index",
      "0013_prospect_audits_site_key",
      "0014_prospect_audits_site_key_index",
      "0015_prospect_audits_overrides",
      "0016_prospect_audits_edited_at",
      "0017_prospect_audits_opened_at",
      "0018_submissions_bounce_type",
      "0019_submissions_bounce_subtype",
      "0020_submissions_bounce_message",
      "0021_submissions_bounce_ack_at",
      "0022_deadletter_abandoned_at",
      "0023_deadletter_abandoned_by",
      "0024_deadletter_abandoned_reason",
      "0025_prospect_audits_chosen_terms",
      "0026_prospect_audits_chosen_questions",
      "0027_reports_resend_message_index",
      "0028_deadletter_slug_unreplayed_index",
      "0029_prospect_audits_claimed_at",
      "0030_site_health_url_resolves",
      "0031_site_health_url_status",
      "0032_site_health_url_checked_at",
      "0033_site_health_a11y_routes_scanned",
      "0034_site_health_a11y_routes_total",
      "0035_site_health_search_console_outcome",
      "0036_site_health_search_console_resolved",
      "0037_site_health_search_console_checked_at",
      "0038_reports_withdrawn_at",
      "0039_reports_withdrawn_by",
      "0040_site_health_lighthouse_failing_audits",
      "0041_reports_unapproved_at",
      "0042_reports_unapproved_by",
      "0043_reports_send_started_at",
      "0044_deadletter_slug_received_index",
      "0045_drop_deadletter_slug_unreplayed_index",
      "0046_site_health_security_lockfile_audit",
      "0047_sites_prismic_ack_drift",
      "0048_cockpit_version",
      "0049_fleet_daily",
      "0050_site_health_deps_behind_packages",
      "0051_site_health_deps_behind_packages_at",
      "0052_site_health_a11y_checked_at",
      "0053_site_health_a11y_routes_skipped",
      "0054_report_test_sends",
      "0055_site_health_deps_held_packages",
      "0056_sites_form_webhook",
      "0057_sites_form_webhook_types",
      "0058_reports_due_on",
      "0059_prospect_audits_approved_at",
      "0060_prospect_audits_approved_by",
      "0061_prospect_audits_withdrawn_at",
      "0062_prospect_audits_withdrawn_by",
      "0063_prospect_audits_superseded_by",
      "0064_sites_reddoor_contact",
      "0065_reports_leads_current",
      "0066_reports_leads_previous",
      "0067_sites_forms_from",
      "0068_reports_preview_header",
      "0070_sites_plan_name",
      "0071_sites_plan_addons",
      "0072_sites_plan_period",
      "0073_sites_billing_state",
      "0074_reports_work_done",
    ]);
  });

  it("re-applies cleanly after a lost marker for a non-idempotent ADD COLUMN migration", async () => {
    // SQLite `ADD COLUMN` has no `IF NOT EXISTS`, so re-running 0003/0004/0005 after
    // their markers vanish throws `duplicate column name`. runMigrations must recognize
    // that as already-applied, re-record the marker, and NOT throw — otherwise openDb()
    // boot-loops on every call once a marker is lost.
    const client = createClient({ url: ":memory:" });
    await runMigrations(client);
    await client.execute(
      "DELETE FROM _migrations WHERE id IN ('0003_add_spam_score','0004_add_spam_reason','0005_add_fanout_status')",
    );

    const ran = await runMigrations(client); // must not throw despite duplicate column
    expect(ran).toEqual(["0003_add_spam_score", "0004_add_spam_reason", "0005_add_fanout_status"]);

    // Columns are intact (single copy) and every marker is back.
    const cols = await client.execute("PRAGMA table_info(submissions)");
    const names = cols.rows.map((r) => String(r.name));
    expect(names.filter((n) => n === "spam_score")).toHaveLength(1);
    expect(names.filter((n) => n === "spam_reason")).toHaveLength(1);
    expect(names.filter((n) => n === "fanout_status")).toHaveLength(1);
    const applied = await client.execute("SELECT id FROM _migrations");
    expect(applied.rows.map((r) => String(r.id))).toEqual([
      "0001_init",
      "0002_fleet_events",
      "0003_add_spam_score",
      "0004_add_spam_reason",
      "0005_add_fanout_status",
      "0006_submission_deadletter",
      "0007_fleet_state",
      "0008_query_plan_indexes",
      "0009_prospect_audits",
      "0010_prospect_audits_created_index",
      "0011_digest_state",
      "0012_submissions_form_type_index",
      "0013_prospect_audits_site_key",
      "0014_prospect_audits_site_key_index",
      "0015_prospect_audits_overrides",
      "0016_prospect_audits_edited_at",
      "0017_prospect_audits_opened_at",
      "0018_submissions_bounce_type",
      "0019_submissions_bounce_subtype",
      "0020_submissions_bounce_message",
      "0021_submissions_bounce_ack_at",
      "0022_deadletter_abandoned_at",
      "0023_deadletter_abandoned_by",
      "0024_deadletter_abandoned_reason",
      "0025_prospect_audits_chosen_terms",
      "0026_prospect_audits_chosen_questions",
      "0027_reports_resend_message_index",
      "0028_deadletter_slug_unreplayed_index",
      "0029_prospect_audits_claimed_at",
      "0030_site_health_url_resolves",
      "0031_site_health_url_status",
      "0032_site_health_url_checked_at",
      "0033_site_health_a11y_routes_scanned",
      "0034_site_health_a11y_routes_total",
      "0035_site_health_search_console_outcome",
      "0036_site_health_search_console_resolved",
      "0037_site_health_search_console_checked_at",
      "0038_reports_withdrawn_at",
      "0039_reports_withdrawn_by",
      "0040_site_health_lighthouse_failing_audits",
      "0041_reports_unapproved_at",
      "0042_reports_unapproved_by",
      "0043_reports_send_started_at",
      "0044_deadletter_slug_received_index",
      "0045_drop_deadletter_slug_unreplayed_index",
      "0046_site_health_security_lockfile_audit",
      "0047_sites_prismic_ack_drift",
      "0048_cockpit_version",
      "0049_fleet_daily",
      "0050_site_health_deps_behind_packages",
      "0051_site_health_deps_behind_packages_at",
      "0052_site_health_a11y_checked_at",
      "0053_site_health_a11y_routes_skipped",
      "0054_report_test_sends",
      "0055_site_health_deps_held_packages",
      "0056_sites_form_webhook",
      "0057_sites_form_webhook_types",
      "0058_reports_due_on",
      "0059_prospect_audits_approved_at",
      "0060_prospect_audits_approved_by",
      "0061_prospect_audits_withdrawn_at",
      "0062_prospect_audits_withdrawn_by",
      "0063_prospect_audits_superseded_by",
      "0064_sites_reddoor_contact",
      "0065_reports_leads_current",
      "0066_reports_leads_previous",
      "0067_sites_forms_from",
      "0068_reports_preview_header",
      "0070_sites_plan_name",
      "0071_sites_plan_addons",
      "0072_sites_plan_period",
      "0073_sites_billing_state",
      "0074_reports_work_done",
    ]);
  });
});
