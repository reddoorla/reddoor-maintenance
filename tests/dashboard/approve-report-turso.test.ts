import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * #539 Phase 6 (#646): an approve is a TURSO write.
 *
 * Nothing is mocked: the handler opens a real libSQL database — a throwaway
 * `file:` database in a temp dir (not `:memory:`, because every openDb on
 * `:memory:` is a brand-new empty database and the handler opens its own).
 * TURSO_DATABASE_URL is overwritten and TURSO_AUTH_TOKEN deleted for every test,
 * so an operator shell with real Turso credentials exported can never point this
 * suite at production.
 *
 * The authorization gates this endpoint carries — CSRF, Basic auth, the
 * already-sent guard, the draft-ready gate and the send-blocker gate — are
 * asserted here too.
 */

import approveReportHandler from "../../cockpit/src/lib/server/endpoints/approve-report.js";
import { mintSession, SESSION_COOKIE } from "../../src/dashboard/auth/session.js";
import { openDb, type Db } from "../../src/db/client.js";
import { getReportById } from "../../src/db/fleet-state.js";
import { reportVersion } from "../../src/reports/report-version.js";
import { gatingFields } from "../../src/reports/checklist.js";
import { sql } from "kysely";

/** Auto-evidence that clears the health gate for a Maintenance report. Derived
 *  from the PRODUCTION gating list rather than a hand-copied set of field names,
 *  so a new gating field cannot silently turn every seed below into a
 *  `send-blocked` 409 that looks like a handler regression. */
const CLEAN_EVIDENCE = JSON.stringify(
  Object.fromEntries(
    gatingFields("Maintenance").map((f) => [
      f,
      { result: "pass", checkedAt: "2026-09-01T00:00:00.000Z", note: "seeded" },
    ]),
  ),
);

// "op:s3cret" base64 — username ignored, password is the gate.
const AUTH = "Basic " + Buffer.from("op:s3cret").toString("base64");

const DIR = mkdtempSync(join(tmpdir(), "approve-report-turso-"));
let dbSeq = 0;
let db: Db;

async function post(
  id: string,
  opts: {
    override?: boolean;
    reason?: string;
    headers?: Record<string, string>;
    /** The version the page showed; the row's current one unless given. */
    seen?: unknown;
    body?: string;
  } = {},
): Promise<Response> {
  const qs = opts.override ? "?override=1" : "";
  const now = await getReportById(db, id);
  const seen = "seen" in opts ? opts.seen : now ? reportVersion(now) : "";
  const req = new Request(`https://x/api/reports/${id}/approve${qs}`, {
    method: "POST",
    body:
      opts.body ??
      JSON.stringify({ seen, ...(opts.override ? { reason: opts.reason ?? "" } : {}) }),
    headers: {
      "content-type": "application/json",
      ...(opts.headers ?? { authorization: AUTH }),
    },
  });
  // @ts-expect-error — minimal Netlify Context (only params are read)
  return approveReportHandler(req, { params: { id } });
}

/** A site clear of every approve blocker: recipients, a decodable header image. */
async function seedSite(id: string, over: Record<string, unknown> = {}): Promise<void> {
  await db
    .insertInto("sites")
    .values({
      id,
      slug: `site-${id.toLowerCase()}`,
      name: `Site ${id}`,
      url: "https://example.com",
      status: "Maintained",
      report_recipients_to: "client@example.com",
      header_image_filename: "header.png",
      header_image_type: "image/png",
      ...over,
    } as never)
    .execute();
}

/** A report clear of every approve blocker: draft-ready, unsent, four scores. */
async function seedReport(
  id: string,
  siteId: string,
  over: Record<string, unknown> = {},
): Promise<void> {
  await db
    .insertInto("reports")
    .values({
      id,
      site_id: siteId,
      report_id: `${id}-2026-09`,
      report_type: "Maintenance",
      draft_ready: 1,
      approved_to_send: 0,
      sent_at: null,
      checklist_auto_evidence: CLEAN_EVIDENCE,
      lighthouse_performance: 98,
      lighthouse_accessibility: 100,
      lighthouse_best_practices: 96,
      lighthouse_seo: 100,
      ...over,
    } as never)
    .execute();
}

async function reportRow(id: string): Promise<Record<string, unknown> | undefined> {
  return (await db.selectFrom("reports").selectAll().where("id", "=", id).executeTakeFirst()) as
    Record<string, unknown> | undefined;
}

const ORIGINAL_ENV = { ...process.env };

beforeEach(async () => {
  process.env = { ...ORIGINAL_ENV };
  process.env.DASHBOARD_PASSWORD = "s3cret";
  delete process.env.TURSO_AUTH_TOKEN;
  const url = `file:${join(DIR, `db-${++dbSeq}.sqlite`)}`;
  process.env.TURSO_DATABASE_URL = url;
  db = await openDb({ url });
});

afterEach(async () => {
  await db.destroy();
  process.env = { ...ORIGINAL_ENV };
});

afterAll(() => {
  rmSync(DIR, { recursive: true, force: true });
});

describe("approve-report writes to Turso", () => {
  it("approves — 200, and the flag lands in Turso", async () => {
    await seedSite("recSiteA");
    await seedReport("recREP1", "recSiteA");
    const res = await post("recREP1");
    expect(await res.json()).toEqual({ status: "approved", reportId: "recREP1" });
    expect(res.status).toBe(200);
    // The approval actually LANDS in the store the send batch reads.
    const row = await reportRow("recREP1");
    expect(row?.approved_to_send).toBe(1);
    expect(row?.approved_by).toBe("dashboard");
    expect(typeof row?.approved_at).toBe("string");
  });

  it("the logged override still stamps its full audit trail in Turso", async () => {
    await seedSite("recSiteB");
    await seedReport("recREP2", "recSiteB");
    const res = await post("recREP2", { override: true, reason: "client asked for it today" });
    expect(await res.json()).toEqual({
      status: "overridden",
      reportId: "recREP2",
      reason: "client asked for it today",
    });
    expect(res.status).toBe(200);
    const row = await reportRow("recREP2");
    expect(row?.send_override).toBe(1);
    expect(row?.override_reason).toBe("client asked for it today");
    expect(row?.override_by).toBe("dashboard");
    expect(typeof row?.override_at).toBe("string");
    // An override flips Approved to send with the SAME stamp.
    expect(row?.approved_to_send).toBe(1);
    expect(row?.approved_at).toBe(row?.override_at);
    expect(row?.approved_by).toBe("dashboard");
  });

  it("a signed-in approval records the operator's email, approve and override alike (#672 step 4)", async () => {
    const secret = "test-session-secret-0123456789abcdef";
    process.env.DASHBOARD_SESSION_SECRET = secret;
    process.env.DASHBOARD_ALLOWED_EMAILS = "op@example.com";
    process.env.GOOGLE_OAUTH_CLIENT_ID = "id";
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = "secret";
    const cookie = `${SESSION_COOKIE}=${encodeURIComponent(mintSession("op@example.com", secret, new Date()))}`;
    await seedSite("recSiteE");
    await seedReport("recREPE1", "recSiteE");
    await seedReport("recREPE2", "recSiteE");
    expect((await post("recREPE1", { headers: { cookie } })).status).toBe(200);
    expect((await reportRow("recREPE1"))?.approved_by).toBe("op@example.com");
    const res = await post("recREPE2", {
      override: true,
      reason: "client asked",
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const row = await reportRow("recREPE2");
    expect(row?.approved_by).toBe("op@example.com");
    expect(row?.override_by).toBe("op@example.com");
  });

  it("a minted report_<ULID> id is served too", async () => {
    await seedSite("site_01K5F0RZ2N9Q7M3V8T4H6XW1AB");
    await seedReport("report_01K5F0RZ2N9Q7M3V8T4H6XW1AB", "site_01K5F0RZ2N9Q7M3V8T4H6XW1AB");
    const res = await post("report_01K5F0RZ2N9Q7M3V8T4H6XW1AB");
    expect(res.status).toBe(200);
    expect((await reportRow("report_01K5F0RZ2N9Q7M3V8T4H6XW1AB"))?.approved_to_send).toBe(1);
  });
});

describe("approve-report: the authorization gates", () => {
  it("an unauthenticated POST is refused before anything is written", async () => {
    await seedSite("recSiteD");
    await seedReport("recREP4", "recSiteD");
    const res = await post("recREP4", { headers: {} });
    expect(res.status).toBe(401);
    expect((await reportRow("recREP4"))?.approved_to_send).toBe(0);
  });

  it("a cross-site POST is refused with 403 before auth", async () => {
    await seedSite("recSiteE");
    await seedReport("recREP5", "recSiteE");
    const res = await post("recREP5", {
      headers: { authorization: AUTH, "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(403);
    expect((await reportRow("recREP5"))?.approved_to_send).toBe(0);
  });

  it("an already-SENT report is still a no-op, and Turso is untouched", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await seedSite("recSiteF");
    await seedReport("recREP6", "recSiteF", { sent_at: "2026-09-01T12:00:00.000Z" });
    const res = await post("recREP6");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "noop",
      reportId: "recREP6",
      reason: "already-sent",
    });
    expect((await reportRow("recREP6"))?.approved_to_send).toBe(0);
    warn.mockRestore();
  });

  it("a not-yet-draft-ready report is still a no-op", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await seedSite("recSiteG");
    await seedReport("recREP7", "recSiteG", { draft_ready: 0 });
    const res = await post("recREP7");
    expect(await res.json()).toEqual({
      status: "noop",
      reportId: "recREP7",
      reason: "not-draft-ready",
    });
    expect((await reportRow("recREP7"))?.approved_to_send).toBe(0);
    warn.mockRestore();
  });

  it("the send-blocker gate still refuses with 409 and writes nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // No recipients and no header image → two `fail` blockers.
    await seedSite("recSiteH", {
      report_recipients_to: null,
      point_of_contact: null,
      header_image_filename: null,
      header_image_type: null,
    });
    await seedReport("recREP8", "recSiteH");
    const res = await post("recREP8");
    expect(res.status).toBe(409);
    const body = (await res.json()) as { status: string; reason: string; blockers: string[] };
    expect(body.status).toBe("blocked");
    expect(body.reason).toBe("send-blocked");
    expect(body.blockers.join("\n")).toContain("recipients-missing");
    expect(body.blockers.join("\n")).toContain("header-image-missing");
    expect((await reportRow("recREP8"))?.approved_to_send).toBe(0);
    warn.mockRestore();
  });

  it("an override with an EMPTY reason is still refused — no bypass", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await seedSite("recSiteI");
    await seedReport("recREP9", "recSiteI");
    const res = await post("recREP9", { override: true, reason: "   " });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      status: "blocked",
      reportId: "recREP9",
      reason: "override-reason-required",
    });
    const row = await reportRow("recREP9");
    expect(row?.send_override).toBe(0);
    expect(row?.approved_to_send).toBe(0);
    warn.mockRestore();
  });

  it("an override does NOT bypass the infra blockers either", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await seedSite("recSiteJ", { report_recipients_to: null, point_of_contact: null });
    await seedReport("recREP10", "recSiteJ");
    const res = await post("recREP10", { override: true, reason: "send it anyway" });
    expect(res.status).toBe(409);
    expect((await reportRow("recREP10"))?.send_override).toBe(0);
    warn.mockRestore();
  });

  it("a missing report id is still a 404", async () => {
    const res = await post("recNOSUCHROW");
    expect(res.status).toBe(404);
  });

  it("the TURSO_DATABASE_URL gate is untouched — still a 500", async () => {
    delete process.env.TURSO_DATABASE_URL;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post("recREP1");
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Turso env missing");
    err.mockRestore();
  });
});

describe("an approval of a report that changed since the page loaded (#1725, #2225)", () => {
  async function seen(id: string): Promise<string> {
    return reportVersion((await getReportById(db, id))!);
  }

  it.each([
    ["re-dated", { due_on: "2026-10-01" }],
    ["given new visits", { ga_users_current: 412 }],
    ["given new scores", { lighthouse_seo: 71 }],
    ["given new leads", { leads_current: 9 }],
    [
      "given new work done",
      {
        work_done: JSON.stringify({
          from: "2026-09-01",
          to: "2026-09-30",
          updates: 3,
          securityUpdates: 1,
        }),
      },
    ],
  ])("a row %s is refused with 409 and stays unapproved, either way", async (_how, change) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await seedSite("recSiteV");
    await seedReport("recREPV", "recSiteV", { due_on: "2026-09-01", work_done: "[]" });
    const loaded = await seen("recREPV");
    await db.updateTable("reports").set(change).where("id", "=", "recREPV").execute();
    for (const override of [false, true]) {
      const res = await post("recREPV", { seen: loaded, override, reason: "client asked" });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        status: "blocked",
        reportId: "recREPV",
        reason: "changed",
      });
    }
    const row = await reportRow("recREPV");
    expect([row?.approved_to_send, row?.send_override]).toEqual([0, 0]);
    warn.mockRestore();
  });

  it.each([
    ["no body", ""],
    ["null", "null"],
    ["no version", "{}"],
    ["a version that is not text", '{"seen":1}'],
  ])("a request with %s is refused the same way", async (_what, body) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await seedSite("recSiteW");
    await seedReport("recREPW", "recSiteW");
    const res = await post("recREPW", { body });
    expect(res.status).toBe(409);
    expect((await res.json()) as object).toMatchObject({ reason: "changed" });
    expect((await reportRow("recREPW"))?.approved_to_send).toBe(0);
    warn.mockRestore();
  });

  it("his own note and subject, saved on the same page, do not refuse it", async () => {
    await seedSite("recSiteX");
    await seedReport("recREPX", "recSiteX");
    const loaded = await seen("recREPX");
    await db
      .updateTable("reports")
      .set({ commentary: "Hello", subject_override: "September" })
      .where("id", "=", "recREPX")
      .execute();
    expect((await post("recREPX", { seen: loaded })).status).toBe(200);
  });
});

describe("a refused Turso write fails the request", () => {
  async function refuseReportUpdates(): Promise<void> {
    await sql`CREATE TRIGGER refuse_report_update BEFORE UPDATE ON reports BEGIN SELECT RAISE(ABORT, 'turso write refused'); END`.execute(
      db,
    );
  }

  it("an approve whose write is refused is a 502, and nothing is approved", async () => {
    await seedSite("recSiteF");
    await seedReport("recREPF", "recSiteF");
    await refuseReportUpdates();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post("recREPF");
    expect(res.status).toBe(502);
    expect((await reportRow("recREPF"))?.approved_to_send).toBe(0);
    err.mockRestore();
  });

  it("an override whose write is refused is a 502, and nothing is overridden", async () => {
    await seedSite("recSiteG");
    await seedReport("recREPG", "recSiteG");
    await refuseReportUpdates();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post("recREPG", { override: true, reason: "client asked for it today" });
    expect(res.status).toBe(502);
    const row = await reportRow("recREPG");
    expect(row?.send_override).toBe(0);
    expect(row?.approved_to_send).toBe(0);
    err.mockRestore();
  });
});
