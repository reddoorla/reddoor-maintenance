import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import { openDb } from "../../../src/db/client.js";
import type { MergesBoard } from "../../../src/dashboard/merges.js";
import { mintSession, SESSION_COOKIE } from "../../../src/dashboard/auth/session.js";
import { load as mergesLoad } from "../../src/routes/merges/+page.js";
import { load as siteLoad } from "../../src/routes/s/[slug]/+page.js";
import { runPage } from "../_helpers/snapshot-load.js";

/** `GET /api/merges` with a real store file and a stubbed GitHub, and the two pages that ask for it. */
const ORIGINAL_ENV = { ...process.env };
const SECRET = "test-session-secret-0123456789abcdef";
const OWN = "the-operators-own";
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  type: "pkcs1",
  format: "pem",
}) as string;

let dir: string;
let fallback: (e: RequestEvent) => Response | Promise<Response>;
let requests: Array<{ path: string; auth: string }>;
let mints: number;
let refuse: string | null;
let tokenLife: number;

const PR = {
  number: 5,
  state: "open",
  title: "Promote",
  html_url: "https://github.com/reddoorla/acme/pull/5",
  body: "",
  user: { type: "User" },
  head: { ref: "staging", sha: "a".repeat(40), repo: { full_name: "reddoorla/acme" } },
  base: { ref: "main", repo: { full_name: "reddoorla/acme" } },
  created_at: "2026-12-24T21:18:42Z",
  mergeable: true,
  mergeable_state: "clean",
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "merges-endpoint-"));
  const url = `file:${join(dir, "db.sqlite")}`;
  const db = await openDb({ url });
  for (const [id, name, git_repo] of [
    // Renamed since it was added, so its slug is no longer its name's.
    ["acme", "Acme Dental", " reddoorla/acme "],
    ["beta", "Beta", null],
  ] as const) {
    await db
      .insertInto("sites")
      .values({ id, slug: id, name, url: `https://${id}.example`, git_repo } as never)
      .execute();
  }
  await db.destroy();
  process.env = {
    ...ORIGINAL_ENV,
    TURSO_DATABASE_URL: url,
    DASHBOARD_SESSION_SECRET: SECRET,
    DASHBOARD_ALLOWED_EMAILS: "op@example.com",
    GOOGLE_OAUTH_CLIENT_ID: "id",
    GOOGLE_OAUTH_CLIENT_SECRET: "secret",
    CONTEXT: "production",
    GH_TOKEN: OWN,
    DASHBOARD_READ_APP_ID: "123",
    DASHBOARD_READ_APP_KEY: KEY,
  };
  delete process.env.TURSO_AUTH_TOKEN;

  requests = [];
  mints = 0;
  refuse = null;
  tokenLife = 3_600_000;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = decodeURIComponent(new URL(String(input)).pathname.slice(1));
      requests.push({ path, auth: new Headers(init?.headers).get("authorization") ?? "" });
      if (refuse !== null && path.startsWith(refuse)) return new Response("{}", { status: 401 });
      if (path === "orgs/reddoorla/installation") return Response.json({ id: 9 });
      if (path === "app/installations/9/access_tokens") {
        mints++;
        const expires_at = new Date(Date.now() + tokenLife).toISOString();
        return Response.json({ token: `minted-${mints}`, expires_at });
      }
      if (path.endsWith("/git/trees/main:decisions")) return Response.json({ tree: [] });
      if (path === "repos/reddoorla/acme/pulls") return Response.json([PR]);
      if (path === "repos/reddoorla/acme/pulls/5") return Response.json(PR);
      if (path.endsWith("/pulls") || path.includes("/rules/")) return Response.json([]);
      if (path.endsWith("/check-runs")) {
        const run = { name: "ci / ci", status: "completed", conclusion: "success" };
        return Response.json({ check_runs: [run] });
      }
      return Response.json({ behind_by: 0, statuses: [] });
    }),
  );
  // The endpoint takes the clock when it loads.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
  // A fresh module: the endpoint keeps its last board and token in memory.
  vi.resetModules();
  ({ fallback } = await import("../../src/routes/api/merges/+server.js"));
});
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

async function get(email: string | null = "op@example.com", method = "GET") {
  const headers: Record<string, string> = { accept: "application/json" };
  if (email) {
    headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(mintSession(email, SECRET, new Date()))}`;
  }
  const request = new Request("https://cockpit.example/api/merges", { method, headers });
  return fallback({ request, params: {} } as unknown as RequestEvent);
}
const read = async () => (await (await get()).json()) as MergesBoard;
const reads = () => requests.filter((r) => r.path.startsWith("repos/"));

describe("GET /api/merges", () => {
  it("reads the store's sites with the App's token, and never GH_TOKEN", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toMatchObject({
      kind: "ok",
      rows: [{ site: { name: "Acme Dental", slug: "acme" }, number: 5, group: "ready" }],
      noRepo: ["Beta"],
      problems: [],
    });
    expect(new Set(reads().map((r) => r.auth))).toEqual(new Set(["Bearer minted-1"]));
    expect(requests.some((r) => r.auth.includes(OWN))).toBe(false);
  });

  it("answers the next request from memory, and mints again only near the token's end", async () => {
    await read();
    const first = requests.length;
    await read();
    expect(requests.length).toBe(first);
    vi.setSystemTime(Date.now() + 4 * 60_000);
    await read();
    expect(requests.length).toBeGreaterThan(first);
    expect(mints).toBe(1);
    vi.setSystemTime(Date.now() + 54 * 60_000);
    await read();
    expect(mints).toBe(2);
    expect(reads().at(-1)?.auth).toBe("Bearer minted-2");
  });

  it("is unavailable, and reads nothing with GH_TOKEN, when GitHub refuses the App", async () => {
    refuse = "orgs/";
    expect(await read()).toEqual({
      kind: "unavailable",
      reason: "GitHub refused the read-only App (401): its ID and key do not match.",
    });
    expect(reads()).toEqual([]);
  });

  it("drops a token GitHub stopped taking", async () => {
    refuse = "repos/";
    expect((await read()).kind).toBe("unavailable");
    refuse = null;
    vi.setSystemTime(Date.now() + 60_000);
    expect((await read()).kind).toBe("ok");
    expect(mints).toBe(2);
  });

  it("is unavailable, never an empty board, when the store cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.TURSO_DATABASE_URL = `file:${join(dir, "missing", "db.sqlite")}`;
    expect(await read()).toEqual({
      kind: "unavailable",
      reason: "The list of sites could not be read from the store.",
    });
  });

  it("is unavailable, never an empty board, when anything else goes wrong", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(fetch).mockRejectedValue(new TypeError("fetch failed"));
    expect(await read()).toEqual({ kind: "unavailable", reason: "Reading GitHub failed." });
  });

  it("says the App is not configured, and asks GitHub nothing", async () => {
    delete process.env.DASHBOARD_READ_APP_ID;
    delete process.env.DASHBOARD_READ_APP_KEY;
    expect(await read()).toEqual({
      kind: "unavailable",
      reason:
        "The dashboard's read-only GitHub App is not configured: DASHBOARD_READ_APP_ID and DASHBOARD_READ_APP_KEY not set in Netlify.",
    });
    expect(requests).toEqual([]);
  });

  it("refuses a signed-out caller, and every method but GET", async () => {
    expect((await get(null)).status).toBe(401);
    expect((await get("op@example.com", "POST")).status).toBe(405);
    expect(requests).toEqual([]);
  });
});

describe("the pages that ask for it", () => {
  it("both ask /api/merges, the site page for its own slug", async () => {
    expect((mergesLoad as unknown as () => unknown)()).toEqual({ source: "/api/merges" });
    const data = await runPage<{ merges: unknown }>(siteLoad, "/s/acme", {
      slug: "acme",
    });
    expect(data.merges).toEqual({ source: "/api/merges", slug: "acme" });
  });
});
