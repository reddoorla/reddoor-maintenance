import { describe, it, expect, afterEach, vi } from "vitest";
import type { Context } from "@netlify/functions";

// The handler opens its own connection per invocation. For ":memory:" that is a
// brand-new empty database each time — two @libsql/client(":memory:") clients
// share nothing — so a test that seeds a row and then invokes the handler needs
// both routed to the SAME instance. Mirrors prospect-audits-page-adapter.test.ts.
let sharedDb: Awaited<ReturnType<typeof import("../../src/db/client.js").openDb>> | null = null;
vi.mock("../../src/db/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db/client.js")>();
  return {
    ...actual,
    openDb: vi.fn(async (cfg: Parameters<typeof actual.openDb>[0]) => {
      sharedDb ??= await actual.openDb(cfg);
      return sharedDb;
    }),
  };
});

import { openDb, readDbConfig } from "../../src/db/client.js";
import {
  approveProspectAudit,
  createProspectAudit,
  supersedeProspectAudit,
  withdrawProspectAudit,
  getProspectAuditByToken,
  failProspectAudit,
  reserveProspectAudit,
  setProspectAuditOverrides,
} from "../../src/db/prospect-audits.js";
import auditReportJson, { config } from "../../netlify/functions/audit-report-json.mjs";
import { config as siteRateLimit } from "../../netlify/edge-functions/cockpit-rate-limit.js";

const ORIGINAL_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  sharedDb = null;
});

function ctxFor(token: string): Context {
  return { params: { token } } as unknown as Context;
}

const req = (method = "GET"): Request =>
  new Request("https://ops.reddoor.test/api/audit-report/x", { method });

/** W1: a finished run is a draft that 404s to the public, so every test that
 *  is about SERVING a report serves an approved one. The draft rules have their
 *  own describe block below. */
async function createApproved(
  db: Awaited<ReturnType<typeof openDb>>,
  audit: Parameters<typeof createProspectAudit>[1],
): Promise<{ id: string; token: string }> {
  const created = await createProspectAudit(db, audit);
  const res = await approveProspectAudit(db, created.token, "tester");
  if (res.status !== "approved") throw new Error(`positive control: ${res.status}`);
  return created;
}

/** Shape-valid but not present in the database. */
const ABSENT_TOKEN = "aB3-_xY9zQ1rS2tU4vW6xY";

describe("audit-report-json — serving a report", () => {
  it("returns the stored result_json for a valid token", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const { token } = await createApproved(db, {
      url: "https://acme.example/",
      business: "Acme Roofing",
      resultJson: JSON.stringify({
        url: "https://acme.example/",
        businessName: "Acme Roofing",
        scores: { findability: 91 },
      }),
      status: "complete",
    });

    const res = await auditReportJson(req(), ctxFor(token));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");

    const body = (await res.json()) as { report: { scores: { findability: number } } };
    expect(body.report.scores.findability).toBe(91);
  });

  // Still served through untouched, wrapper and all: the response is built by
  // concatenation precisely so the stored bytes are never parsed and
  // re-serialised, which would only add a failure mode between the database and
  // the consumer. Asserting the WHOLE body against the exact wrapper — not a
  // `toContain` — is half of what keeps that property under test.
  //
  // THE FIXTURE BELOW IS DELIBERATELY NON-CANONICAL JSON, and it is a hand-
  // written string literal rather than a `JSON.stringify(...)` call ON PURPOSE.
  // Do not "tidy" it back. This test used to build its fixture with
  // `JSON.stringify`, and review found that made the assertion VACUOUS: for
  // canonical input, a route written as
  // `JSON.stringify({ report: JSON.parse(row.result_json), ... })` emits a
  // byte-identical body, so the test passed against exactly the implementation
  // it exists to forbid. Two things here survive concatenation and do not
  // survive a parse/stringify round trip — the spaces after `:` and `,`, and
  // `1.50`, which comes back as `1.5`. That is what makes a failure possible,
  // and a test that cannot fail on its own subject is not evidence.
  it("passes the stored JSON through byte-for-byte", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const stored = '{"url": "https://acme.example/", "score": 1.50, "nested": {"deep": [1, 2, 3]}}';
    const { token } = await createApproved(db, {
      url: "https://acme.example/",
      business: "Acme Roofing",
      resultJson: stored,
      status: "complete",
    });

    const approvedAt = (await getProspectAuditByToken(db, token))!.approved_at;
    const res = await auditReportJson(req(), ctxFor(token));
    expect(await res.text()).toBe(
      `{"report":${stored},"overrides":null,"editedAt":null,` +
        `"approvedAt":${JSON.stringify(approvedAt)},"openedAt":null}`,
    );
  });
});

describe("audit-report-json — refusals", () => {
  it("404s a shape-valid token that does not exist", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    await openDb(readDbConfig());
    const res = await auditReportJson(req(), ctxFor(ABSENT_TOKEN));
    expect(res.status).toBe(404);
  });

  it("#907: 404s a reserved-but-running audit — there is no report behind its token yet", async () => {
    // reddoor-website renders whatever `report` this route returns; a running
    // row's placeholder `{}` would render as a blank report rather than a 404.
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const r = await reserveProspectAudit(db, {
      url: "https://acme.example/",
      business: null,
      claimed: true,
    });
    if (r.kind !== "reserved") throw new Error("positive control");
    const res = await auditReportJson(req(), ctxFor(r.token));
    expect(res.status).toBe(404);
  });

  it("P1-16: 404s a failed audit — it paid, but there is no report behind its token", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const r = await reserveProspectAudit(db, {
      url: "https://acme.example/",
      business: null,
      claimed: true,
    });
    if (r.kind !== "reserved") throw new Error("positive control");
    if (!(await failProspectAudit(db, r.id))) throw new Error("positive control: marked failed");
    const res = await auditReportJson(req(), ctxFor(r.token));
    expect(res.status).toBe(404);
  });

  // A malformed token must not reach the database: a probe should cost us
  // nothing and learn nothing.
  it("404s a malformed token without opening a connection", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const openSpy = vi.mocked(openDb);
    openSpy.mockClear();
    const res = await auditReportJson(req(), ctxFor("../../etc/passwd"));
    expect(res.status).toBe(404);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("404s a missing token", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const res = await auditReportJson(req(), { params: {} } as unknown as Context);
    expect(res.status).toBe(404);
  });

  it("405s a non-GET", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const res = await auditReportJson(req("POST"), ctxFor(ABSENT_TOKEN));
    expect(res.status).toBe(405);
  });

  it("503s when Turso is unconfigured", async () => {
    delete process.env.TURSO_DATABASE_URL;
    const res = await auditReportJson(req(), ctxFor(ABSENT_TOKEN));
    expect(res.status).toBe(503);
  });

  // A 404 and a 503 must stay distinguishable to the website: one means the
  // report is genuinely gone, the other means we are broken. Neither may leak
  // whether the token exists.
  it("says nothing about token existence in any refusal body", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    await openDb(readDbConfig());
    const missing = await auditReportJson(req(), ctxFor(ABSENT_TOKEN));
    expect(await missing.text()).not.toContain(ABSENT_TOKEN);

    delete process.env.TURSO_DATABASE_URL;
    const broken = await auditReportJson(req(), ctxFor(ABSENT_TOKEN));
    expect(await broken.text()).not.toContain(ABSENT_TOKEN);
  });
});

describe("audit-report-json — routing", () => {
  it("claims the /api/audit-report path", () => {
    expect(config.path).toContain("/api/audit-report/:token");
  });

  it("is rate limited by the site-wide edge rule, at its old 120 a minute", () => {
    // The Pro plan honours 5 code-based rules per project (maintenance#1642), so
    // this route shares the dashboard's budget instead of declaring its own.
    expect((config as { rateLimit?: unknown }).rateLimit).toBeUndefined();
    expect(siteRateLimit.path).toBe("/*");
    expect(
      siteRateLimit.excludedPath.some((p) =>
        "/api/audit-report/x".startsWith(p.replace(/\*$/, "")),
      ),
    ).toBe(false);
    expect(siteRateLimit.rateLimit).toEqual({
      windowSize: 60,
      windowLimit: 120,
      aggregateBy: ["ip"],
    });
  });
});

describe("audit-report-json — overrides", () => {
  it("wraps the stored report and its overrides in one body", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const { token } = await createApproved(db, {
      url: "https://acme.example/",
      business: "Acme Roofing",
      resultJson: JSON.stringify({ url: "https://acme.example/", businessName: "Acme Roofing" }),
    });
    await setProspectAuditOverrides(db, token, {
      "composed:headlineFinding": { original: "a", text: "b" },
    });

    const res = await auditReportJson(req(), ctxFor(token));
    const body = (await res.json()) as {
      report: unknown;
      overrides: unknown;
      editedAt: string | null;
    };

    expect(res.status).toBe(200);
    expect(body.report).toEqual({ url: "https://acme.example/", businessName: "Acme Roofing" });
    expect(body.overrides).toEqual({ "composed:headlineFinding": { original: "a", text: "b" } });
    expect(body.editedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("serves overrides as null when the report has never been edited", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const { token } = await createApproved(db, {
      url: "https://acme.example/",
      business: null,
      resultJson: JSON.stringify({ url: "https://acme.example/" }),
    });

    const body = (await (await auditReportJson(req(), ctxFor(token))).json()) as {
      overrides: unknown;
      editedAt: string | null;
    };
    expect(body.overrides).toBeNull();
    expect(body.editedAt).toBeNull();
  });

  it("never caches: an edit must not wait out a max-age", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const { token } = await createApproved(db, {
      url: "https://acme.example/",
      business: null,
      resultJson: JSON.stringify({ url: "https://acme.example/" }),
    });

    const res = await auditReportJson(req(), ctxFor(token));
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("stamps opened_at on a plain fetch", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const { token } = await createApproved(db, {
      url: "https://acme.example/",
      business: null,
      resultJson: JSON.stringify({ url: "https://acme.example/" }),
    });

    await auditReportJson(req(), ctxFor(token));
    const row = await getProspectAuditByToken(db, token);
    expect(row!.opened_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("does NOT stamp opened_at when the caller declares an edit session", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const { token } = await createApproved(db, {
      url: "https://acme.example/",
      business: null,
      resultJson: JSON.stringify({ url: "https://acme.example/" }),
    });

    const editing = new Request("https://ops.reddoor.test/api/audit-report/x", {
      method: "GET",
      headers: { "x-reddoor-edit-session": "1" },
    });
    const res = await auditReportJson(editing, ctxFor(token));
    // A 404, a 503 or a 502 out of `handlerError` would ALSO leave opened_at
    // null. Without this the test stays green on a route that served nothing.
    expect(res.status).toBe(200);
    const row = await getProspectAuditByToken(db, token);
    expect(row!.opened_at).toBeNull();
  });

  // The one test that makes the body's `openedAt` OBSERVABLE. Every other test
  // here builds a row whose opened_at is still null when the body is built, so
  // they all assert `"openedAt":null` and a route that simply hardcoded that
  // would pass the entire file. Mutation-proven: hardcoding `"openedAt":null`
  // reds this test and only this one.
  //
  // It also pins an ordering fact nothing else records: the body is built from
  // the row BEFORE the stamp is written, so a plain fetch returns the PREVIOUS
  // open time, never its own. The operator's edit-session fetch — which does
  // not stamp at all — is therefore the one that shows the prospect's true last
  // open, which is exactly the reading the report editor wants.
  it("reports the open time a previous fetch wrote", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const { token } = await createApproved(db, {
      url: "https://acme.example/",
      business: null,
      resultJson: JSON.stringify({ url: "https://acme.example/" }),
    });

    // The prospect opens it. This stamps, and its own body still says null.
    const first = await auditReportJson(req(), ctxFor(token));
    const firstBody = (await first.json()) as { openedAt: string | null };
    expect(firstBody.openedAt).toBeNull();

    const stamped = (await getProspectAuditByToken(db, token))!.opened_at;
    expect(stamped).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // The operator opens the editor. No stamp, and the body carries the
    // prospect's open time — a real timestamp, not merely "defined".
    const editing = new Request("https://ops.reddoor.test/api/audit-report/x", {
      method: "GET",
      headers: { "x-reddoor-edit-session": "1" },
    });
    const second = await auditReportJson(editing, ctxFor(token));
    const body = (await second.json()) as { openedAt: string | null };

    expect(second.status).toBe(200);
    expect(body.openedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(body.openedAt).toBe(stamped);
  });
});

describe("audit-report-json — W1 drafts, withdrawn and superseded reports", () => {
  const EDIT_TOKEN = "s3cret-edit-token";
  const asEditor = (): Request =>
    new Request("https://ops.reddoor.test/api/audit-report/x", {
      method: "GET",
      headers: { authorization: `Bearer ${EDIT_TOKEN}`, "x-reddoor-edit-session": "1" },
    });
  const draft = (db: Awaited<ReturnType<typeof openDb>>, url = "https://acme.example/") =>
    createProspectAudit(db, { url, business: null, resultJson: JSON.stringify({ url }) });

  it("a draft token returns 404 without the edit session", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    process.env.PROSPECT_EDIT_TOKEN = EDIT_TOKEN;
    const db = await openDb(readDbConfig());
    const { token } = await draft(db);
    const res = await auditReportJson(req(), ctxFor(token));
    expect(res.status).toBe(404);
    // The same body as a missing token: a draft link says nothing.
    expect(await res.json()).toEqual({ error: "not-found" });
    // And a draft is never "opened".
    expect((await getProspectAuditByToken(db, token))!.opened_at).toBeNull();
  });

  it("the edit-session header alone does not open a draft: it is spoofable", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    process.env.PROSPECT_EDIT_TOKEN = EDIT_TOKEN;
    const db = await openDb(readDbConfig());
    const { token } = await draft(db);
    const spoof = new Request("https://ops.reddoor.test/api/audit-report/x", {
      headers: { "x-reddoor-edit-session": "1" },
    });
    expect((await auditReportJson(spoof, ctxFor(token))).status).toBe(404);
    const wrong = new Request("https://ops.reddoor.test/api/audit-report/x", {
      headers: { "x-reddoor-edit-session": "1", authorization: "Bearer wrong" },
    });
    expect((await auditReportJson(wrong, ctxFor(token))).status).toBe(404);
  });

  it("serves a draft to the editor, marked not approved", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    process.env.PROSPECT_EDIT_TOKEN = EDIT_TOKEN;
    const db = await openDb(readDbConfig());
    const { token } = await draft(db);
    const res = await auditReportJson(asEditor(), ctxFor(token));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { approvedAt: unknown }).approvedAt).toBeNull();
  });

  it("refuses the editor too when PROSPECT_EDIT_TOKEN is unset: fails closed", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    delete process.env.PROSPECT_EDIT_TOKEN;
    const db = await openDb(readDbConfig());
    const { token } = await draft(db);
    expect((await auditReportJson(asEditor(), ctxFor(token))).status).toBe(404);
  });

  it("an approved token is served to anyone, with when it was approved", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const { token } = await draft(db);
    await approveProspectAudit(db, token, "tester");
    const res = await auditReportJson(req(), ctxFor(token));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { approvedAt: unknown }).approvedAt).toMatch(/^\d{4}-/);
  });

  it("a withdrawn token returns 404, to the editor as well", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    process.env.PROSPECT_EDIT_TOKEN = EDIT_TOKEN;
    const db = await openDb(readDbConfig());
    const { token } = await draft(db);
    await approveProspectAudit(db, token, "tester");
    // Positive control: live before it is withdrawn.
    expect((await auditReportJson(req(), ctxFor(token))).status).toBe(200);
    await withdrawProspectAudit(db, token, "tester");
    expect((await auditReportJson(req(), ctxFor(token))).status).toBe(404);
    expect((await auditReportJson(asEditor(), ctxFor(token))).status).toBe(404);
  });

  it("a superseded token answers 410 with the newer token while that one is live, else 404", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const old = await draft(db);
    await approveProspectAudit(db, old.token, "tester");
    const next = await draft(db, "https://www.acme.example");
    await approveProspectAudit(db, next.token, "tester");
    expect((await supersedeProspectAudit(db, old.token, next.token, "tester")).status).toBe(
      "superseded",
    );

    const res = await auditReportJson(req(), ctxFor(old.token));
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "superseded", supersededBy: next.token });

    // Once the newer one is taken down too, the old link points nowhere.
    await withdrawProspectAudit(db, next.token, "tester");
    expect((await auditReportJson(req(), ctxFor(old.token))).status).toBe(404);
  });

  it("never stamps opened_at on a draft, even for an editor request without the edit-session header", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    process.env.PROSPECT_EDIT_TOKEN = EDIT_TOKEN;
    const db = await openDb(readDbConfig());
    const { token } = await draft(db);
    const bearerOnly = new Request("https://ops.reddoor.test/api/audit-report/x", {
      headers: { authorization: `Bearer ${EDIT_TOKEN}` },
    });
    expect((await auditReportJson(bearerOnly, ctxFor(token))).status).toBe(200);
    expect((await getProspectAuditByToken(db, token))!.opened_at).toBeNull();
  });

  it("#2263: the edit bearer alone, without the header, does not stamp opened_at", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    process.env.PROSPECT_EDIT_TOKEN = EDIT_TOKEN;
    const db = await openDb(readDbConfig());
    const { token } = await draft(db);
    await approveProspectAudit(db, token, "tester");
    const bearerOnly = new Request("https://ops.reddoor.test/api/audit-report/x", {
      headers: { authorization: `Bearer ${EDIT_TOKEN}` },
    });
    expect((await auditReportJson(bearerOnly, ctxFor(token))).status).toBe(200);
    expect((await getProspectAuditByToken(db, token))!.opened_at).toBeNull();
  });

  it("#2283: a reader's copy has no run record and no unread answers; the editor's and the row do", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    process.env.PROSPECT_EDIT_TOKEN = EDIT_TOKEN;
    const db = await openDb(readDbConfig());
    const answer = (kind: string) => ({ kind, snippet: "s", fullAnswer: `${kind} whole` });
    const stored = JSON.stringify({
      url: "https://acme.example/",
      probes: { ok: true, data: { answers: ["branded", "category", "competitor"].map(answer) } },
      run: { stages: {}, totalCostUsd: 0.42 },
    });
    const { token } = await createApproved(db, {
      url: "https://acme.example/",
      business: null,
      resultJson: stored,
    });
    const reportFor = async (r: Request) =>
      ((await (await auditReportJson(r, ctxFor(token))).json()) as { report: unknown }).report;

    expect(await reportFor(req())).toEqual({
      url: "https://acme.example/",
      probes: {
        ok: true,
        data: {
          answers: [
            answer("branded"),
            { kind: "category", snippet: "s" },
            { kind: "competitor", snippet: "s" },
          ],
        },
      },
    });
    expect(await reportFor(asEditor())).toEqual(JSON.parse(stored));
    // The header is not a credential: the website sends it for any edit cookie.
    const headerOnly = new Request("https://ops.reddoor.test/api/audit-report/x", {
      headers: { "x-reddoor-edit-session": "1" },
    });
    expect(await reportFor(headerOnly)).toEqual(await reportFor(req()));
    expect((await getProspectAuditByToken(db, token))!.result_json).toBe(stored);
  });

  it("follows a chain of supersedes to the newest live report", async () => {
    process.env.TURSO_DATABASE_URL = ":memory:";
    const db = await openDb(readDbConfig());
    const a = await draft(db);
    const b = await draft(db, "https://www.acme.example");
    const c = await draft(db, "https://acme.example");
    for (const t of [a, b, c]) await approveProspectAudit(db, t.token, "tester");
    expect((await supersedeProspectAudit(db, a.token, b.token, "tester")).status).toBe(
      "superseded",
    );
    expect((await supersedeProspectAudit(db, b.token, c.token, "tester")).status).toBe(
      "superseded",
    );
    const res = await auditReportJson(req(), ctxFor(a.token));
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "superseded", supersededBy: c.token });
  });
});
