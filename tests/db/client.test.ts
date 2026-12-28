import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { openDb } from "../../src/db/client.js";

describe("openDb", () => {
  it("waits for a lock on every local-file connection, one with a cached url too (#1822)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "open-db-"));
    try {
      for (const open of ["migrates", "cached"]) {
        const db = await openDb({ url: `file:${join(dir, "fleet.db")}` });
        const { rows } = await sql<{ timeout: number }>`PRAGMA busy_timeout`.execute(db);
        expect(rows[0]?.timeout, open).toBe(1000);
        await db.destroy();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a Kysely whose connection already has the migrations applied", async () => {
    const db = await openDb({ url: ":memory:" });
    // Insert through Kysely, read it back — proves the dialect uses the migrated client.
    await db
      .insertInto("submissions")
      .values({
        id: "sub_test",
        submission_id: 1,
        site_id: "recSITE",
        form_type: "contact",
        name: "Ada",
        email: "ada@example.com",
        phone: null,
        message: null,
        extra_fields: null,
        source_url: null,
        utm: null,
        submitted_at: "2026-06-22T00:00:00.000Z",
        status: "new",
        notify_status: "skipped",
        resend_message_id: null,
      })
      .execute();
    const row = await db
      .selectFrom("submissions")
      .selectAll()
      .where("id", "=", "sub_test")
      .executeTakeFirst();
    expect(row?.name).toBe("Ada");
    // _migrations exists too (proves runMigrations ran on the same connection).
    const m = await sql<{ id: string }>`SELECT id FROM _migrations`.execute(db);
    expect(m.rows.map((r) => r.id)).toEqual([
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
      "0074_site_health_registration_expires_at",
      "0075_site_health_registration_checked_at",
      "0076_site_health_registration_domain",
      "0077_reports_work_done",
      "0078_site_health_uptime_unreachable",
      "0079_nightly_starts",
    ]);
    await db.destroy();
  });
});
