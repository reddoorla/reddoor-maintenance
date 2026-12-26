import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { parse } from "node-html-parser";
import type { RequestEvent } from "@sveltejs/kit";
import MergesBoardView from "../../src/lib/merges/MergesBoard.svelte";
import Page from "../../src/routes/merges/+page.svelte";
import { buildMergesView, siteBadge } from "../../src/lib/merges/view.js";
import type { MergesBoard } from "../../../src/dashboard/merges.js";
import { mintSession, SESSION_COOKIE } from "../../../src/dashboard/auth/session.js";
import { renderPage } from "../_helpers/parity.js";
import { AHEAD, NOW, ROWS, board } from "./fixtures.js";

const render = (b: MergesBoard | null) =>
  parse(renderPage(MergesBoardView, { view: b === null ? null : buildMergesView(b, NOW) }));
const text = (e: { text: string } | null | undefined) => e?.text.replace(/\s+/g, " ").trim();

describe("the Merges board", () => {
  const doc = render(board());
  const row = (ref: string) => doc.querySelector(`[data-ref="${ref}"]`)!;

  it("lists ready, then still checking, then not ready, then staging ahead", () => {
    expect(doc.querySelectorAll("h2").map(text)).toEqual([
      "Ready to merge (2)",
      "Still checking (1)",
      "Not ready (6)",
      "Staging ahead, no promotion open (2)",
    ]);
  });

  it("gives a row its site, PR link, kind, title, preview and wait in Pacific time", () => {
    const r = row("acme-dental#140");
    expect(r.querySelectorAll("a").map((a) => a.getAttribute("href"))).toEqual([
      "/s/acme-dental",
      "https://github.com/reddoorla/acme-dental/pull/140",
      "https://deploy-preview-140--acme-dental.netlify.app",
    ]);
    expect(text(r)).toBe(
      "Ready Acme Dental acme-dental#140 Promotion Promote staging to main: the contact form " +
        "CI green on de383e4 Deploy preview Waiting 1 day, since Dec 24, 1:18pm PT",
    );
  });

  it.each([
    ["reddoor-maintenance#2422", "Ready", "CI green on de383e4"],
    ["beta-homes#9", "CI running", "CI running on de383e4: waiting for ci / ci, main-gate"],
    ["gamma#37", "CI red", "CI red on de383e4: ci / ci"],
    ["delta#157", "Behind", "1 commit behind main"],
    ["epsilon#3", "Conflicts", "Conflicts with main"],
    ["zeta#4", "Draft", "Still a draft"],
    ["eta#6", "No CI", "No CI on de383e4"],
    ["theta#8", "CI unread", "CI could not be read on de383e4: GitHub answered 403"],
  ])("draws %s as %s", (ref, pill, fact) => {
    expect(text(row(ref).querySelector(".pill"))).toBe(pill);
    expect(row(ref).querySelectorAll(".merges-facts > span").map(text)).toContain(fact);
  });

  it("says why a held PR is held", () => {
    expect(text(row("gamma#37").querySelector(".merges-held"))).toBe(
      "The PR says: Merging deploys gamma.example, so the merge is the operator's.",
    );
    expect(text(row("zeta#4").querySelector(".merges-held"))).toBe(
      "Open question: 2026-12-24-1700-ask.md",
    );
  });

  it("counts staging's commits, dates the oldest, and marks a sync that changes no file", () => {
    expect(text(row("iota").querySelector(".merges-facts"))).toBe(
      "2 commits not on main, the oldest from 4 days ago, Dec 22, 9:00am PT",
    );
    expect(text(row("kappa").querySelector(".merges-facts"))).toContain("No file changes");
  });

  it("says nothing is waiting only when every read worked", () => {
    const clear = render(board({ rows: [], ahead: [] }));
    expect(clear.querySelectorAll(".empty").map(text)).toEqual([
      "No pull request is waiting on you.",
      "Every site with commits waiting on staging has a promotion open.",
    ]);
    const partial = render(
      board({ rows: [], ahead: [], problems: [{ about: "any site", text: "beta: 403" }] }),
    );
    expect(text(partial.querySelector('[role="alert"]'))).toContain("beta: 403");
    expect(partial.text).not.toContain("No pull request is waiting");
    expect(text(partial.querySelector(".meta"))).toBe(
      "0 pull requests found, but not everything could be read. Read from GitHub 2 minutes ago.",
    );
    expect(partial.text).not.toContain("Every site with commits");
  });

  it("an unavailable board is an error, with no list and no claim that it is clear", () => {
    const doc = render({ kind: "unavailable", reason: "GitHub answered 500." });
    expect(text(doc.querySelector('[role="alert"]'))).toBe(
      "What is waiting on you is not known. GitHub answered 500.",
    );
    expect(doc.querySelectorAll("h2, .empty")).toHaveLength(0);
  });

  it("the page server-renders its frame while the read is in flight", () => {
    const doc = parse(renderPage(Page, { data: { source: "/api/merges" } }));
    expect(text(doc.querySelector("h1"))).toBe("Merges");
    expect(text(doc.querySelector(".meta"))).toBe("Reading GitHub…");
  });
});

describe("a site page's badge", () => {
  it("counts the site's merges and says how many are ready", () => {
    expect(siteBadge(board(), "acme-dental")).toEqual({
      text: "1 merge waiting on you, ready",
      quiet: false,
    });
    expect(siteBadge(board(), "gamma")?.text).toBe("1 merge waiting on you, none ready");
    const two = [ROWS[0]!, { ...ROWS[0]!, number: 141, group: "blocked" as const }];
    expect(siteBadge(board({ rows: two }), "acme-dental")?.text).toBe(
      "2 merges waiting on you, 1 ready",
    );
  });
  it("names a staging that is ahead", () => {
    expect(siteBadge(board({ ahead: AHEAD }), "iota")?.text).toBe(
      "Staging is 2 commits ahead, no promotion open",
    );
  });
  it("is absent only when the site's answer is known to be nothing", () => {
    expect(siteBadge(board(), "quiet-site")).toBeNull();
    const troubled = (about: "maintenance" | "any site" | { slug: string }) =>
      siteBadge(board({ problems: [{ about, text: "x" }] }), "quiet-site");
    expect(troubled({ slug: "quiet-site" })?.quiet).toBe(true);
    expect(troubled("any site")?.quiet).toBe(true);
    expect(troubled({ slug: "other" })).toBeNull();
    expect(troubled("maintenance")).toBeNull();
    expect(siteBadge({ kind: "unavailable", reason: "Down." }, "quiet-site")).toEqual({
      text: "Merges not known. Down.",
      quiet: true,
    });
  });
});

describe("GET /api/merges", () => {
  const ORIGINAL_ENV = { ...process.env };
  const SECRET = "test-session-secret-0123456789abcdef";
  let fetchMock: ReturnType<typeof vi.fn>;
  let fallback: (e: RequestEvent) => Response | Promise<Response>;

  beforeEach(async () => {
    process.env = {
      ...ORIGINAL_ENV,
      DASHBOARD_SESSION_SECRET: SECRET,
      DASHBOARD_ALLOWED_EMAILS: "op@example.com",
      GOOGLE_OAUTH_CLIENT_ID: "id",
      GOOGLE_OAUTH_CLIENT_SECRET: "secret",
      CONTEXT: "production",
      GH_TOKEN: "the-operators-own",
    };
    delete process.env.DASHBOARD_READ_APP_ID;
    delete process.env.DASHBOARD_READ_APP_KEY;
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    // A fresh module: the endpoint keeps its last board in memory.
    vi.resetModules();
    ({ fallback } = await import("../../src/routes/api/merges/+server.js"));
  });
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.unstubAllGlobals();
  });

  async function get(email: string | null, method = "GET") {
    const headers: Record<string, string> = { accept: "application/json" };
    if (email) {
      headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(mintSession(email, SECRET, new Date()))}`;
    }
    const request = new Request("https://cockpit.example/api/merges", { method, headers });
    return fallback({ request, params: {} } as unknown as RequestEvent);
  }

  it("says the App is not configured, and never falls back to GH_TOKEN", async () => {
    const res = await get("op@example.com");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({
      kind: "unavailable",
      reason:
        "The dashboard's read-only GitHub App is not configured: DASHBOARD_READ_APP_ID and DASHBOARD_READ_APP_KEY not set in Netlify.",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a signed-out caller, and every method but GET", async () => {
    expect((await get(null)).status).toBe(401);
    expect((await get("op@example.com", "POST")).status).toBe(405);
  });
});
