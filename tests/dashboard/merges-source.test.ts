import { describe, it, expect, vi } from "vitest";
import {
  BOARD_TTL_MS,
  TROUBLED_TTL_MS,
  cachedBoard,
  loadMergesBoard,
  type MergesDeps,
} from "../../src/dashboard/merges-source.js";
import type { MergesBoard } from "../../src/dashboard/merges.js";

/** Shapes copied from GitHub's answers for alamo-anatomy#140 and maintenance#2422 on 2026-12-26. */
const NOW = new Date("2026-12-26T18:00:00Z");
const SITE = { name: "Acme", slug: "acme", gitRepo: "reddoorla/acme" };
const OTHER = { name: "Beta", slug: "beta", gitRepo: "reddoorla/beta" };
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

type Answer = unknown | Response | Error;
const prJson = (repo: string, over: Record<string, unknown> = {}) => ({
  number: 5,
  state: "open",
  title: "Promote staging to main",
  html_url: `https://github.com/${repo}/pull/5`,
  body: "",
  draft: false,
  user: { type: "User" },
  head: { ref: "staging", sha: HEAD, repo: { full_name: repo } },
  base: { ref: "main", sha: BASE, repo: { full_name: repo } },
  created_at: "2026-12-24T21:18:42Z",
  mergeable: true,
  mergeable_state: "clean",
  ...over,
});
const check = (name: string, conclusion: string | null) => ({
  name,
  app: { id: 15368 },
  status: conclusion === null ? "queued" : "completed",
  conclusion,
  started_at: "2026-12-26T15:30:14Z",
});
const checks = (...runs: unknown[]) => ({ total_count: runs.length, check_runs: runs });
const NO_STATUS = { state: "pending", statuses: [], total_count: 0 };
const rules = (...contexts: string[]) => [
  { type: "deletion" },
  {
    type: "required_status_checks",
    parameters: { required_status_checks: contexts.map((context) => ({ context })) },
  },
];
const status = (code: number, headers: Record<string, string> = {}) =>
  new Response("{}", { status: code, headers });

/** A GitHub that answers the given paths (query left out) and 404s the rest. */
function github(routes: Record<string, Answer | ((n: number) => Answer)>) {
  const calls: string[] = [];
  const headers: Array<Record<string, string>> = [];
  const signals: Array<AbortSignal | null | undefined> = [];
  const seen = new Map<string, number>();
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname.slice(1));
    calls.push(path + url.search);
    headers.push(init?.headers as Record<string, string>);
    signals.push(init?.signal);
    const n = seen.get(path) ?? 0;
    seen.set(path, n + 1);
    let answer = routes[path];
    if (typeof answer === "function") answer = (answer as (n: number) => Answer)(n);
    if (answer === undefined) return status(404);
    if (answer instanceof Error) throw answer;
    if (answer instanceof Response) return answer.clone();
    return typeof answer === "string" ? new Response(answer) : Response.json(answer);
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls, headers, signals };
}

const UNPROTECTED = { protection: { enabled: false, required_status_checks: { checks: [] } } };
const BASELINE = {
  "repos/reddoorla/reddoor-workspace/git/trees/main:decisions": { truncated: false, tree: [] },
  "repos/reddoorla/reddoor-maintenance/pulls": [],
  "repos/reddoorla/acme/pulls": [],
  [`repos/reddoorla/acme/commits/${HEAD}/status`]: NO_STATUS,
  "repos/reddoorla/acme/rules/branches/main": rules("ci / ci"),
  "repos/reddoorla/acme/branches/main": UNPROTECTED,
  [`repos/reddoorla/acme/compare/main...${HEAD}`]: { ahead_by: 2, behind_by: 0 },
};
const PROMOTION = {
  ...BASELINE,
  "repos/reddoorla/acme/pulls": [prJson("reddoorla/acme")],
  "repos/reddoorla/acme/pulls/5": prJson("reddoorla/acme"),
  [`repos/reddoorla/acme/commits/${HEAD}/check-runs`]: checks(check("ci / ci", "success")),
};

async function board(routes: Parameters<typeof github>[0], over: Partial<MergesDeps> = {}) {
  const gh = github(routes);
  const b = await loadMergesBoard({
    token: "tok",
    sites: [SITE],
    now: NOW,
    fetch: gh.fetch,
    sleep: async () => {},
    ...over,
  });
  return { b, ...gh };
}
function ok(b: MergesBoard) {
  if (b.kind !== "ok") throw new Error(`unavailable: ${b.reason}`);
  return b;
}

describe("loadMergesBoard: a promotion PR", () => {
  it("is ready when its head commit is green", async () => {
    const { b, headers, signals } = await board(PROMOTION);
    expect(ok(b).problems).toEqual([]);
    // Every read shares the deadline.
    expect(new Set(signals).size).toBe(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(ok(b).rows).toEqual([
      {
        site: { name: "Acme", slug: "acme" },
        repo: "reddoorla/acme",
        number: 5,
        url: "https://github.com/reddoorla/acme/pull/5",
        title: "Promote staging to main",
        kind: "promotion",
        held: null,
        draft: false,
        headSha: HEAD,
        base: "main",
        ci: { state: "green" },
        behindBy: 0,
        conflicts: false,
        ruleBlocks: false,
        previewUrl: null,
        openedAt: "2026-12-24T21:18:42Z",
        group: "ready",
      },
    ]);
    expect(headers.every((h) => h.authorization === "Bearer tok")).toBe(true);
  });

  it("reads CI on the head commit the PR has now, not the base and not the listed one", async () => {
    const NEW = "c".repeat(40);
    const { b, calls } = await board({
      ...PROMOTION,
      "repos/reddoorla/acme/pulls/5": prJson("reddoorla/acme", {
        head: { ref: "staging", sha: NEW, repo: { full_name: "reddoorla/acme" } },
        mergeable_state: "unstable",
      }),
      [`repos/reddoorla/acme/commits/${NEW}/check-runs`]: checks(check("ci / ci", "failure")),
      [`repos/reddoorla/acme/commits/${NEW}/status`]: NO_STATUS,
      [`repos/reddoorla/acme/commits/${BASE}/check-runs`]: checks(check("ci / ci", "success")),
      [`repos/reddoorla/acme/commits/${BASE}/status`]: NO_STATUS,
      [`repos/reddoorla/acme/compare/main...${NEW}`]: { behind_by: 0 },
    });
    expect(ok(b).rows[0]).toMatchObject({
      headSha: NEW,
      ci: { state: "red", failing: ["ci / ci"] },
      group: "blocked",
    });
    expect(calls.some((c) => c.includes(BASE))).toBe(false);
  });

  it("is still checking while a check is pending, or a required one has not reported", async () => {
    const pending = await board({
      ...PROMOTION,
      [`repos/reddoorla/acme/commits/${HEAD}/check-runs`]: checks(
        check("ci / ci", "success"),
        check("smoke", null),
      ),
    });
    expect(ok(pending.b).rows[0]).toMatchObject({
      ci: { state: "running", waiting: ["smoke"] },
      group: "running",
    });
    const missing = await board({
      ...PROMOTION,
      "repos/reddoorla/acme/rules/branches/main": rules("ci / ci", "main-gate"),
    });
    expect(ok(missing.b).rows[0]?.ci).toEqual({ state: "running", waiting: ["main-gate"] });
  });

  it("waits for a check only classic branch protection requires, by its own app", async () => {
    // alamo-anatomy's main: `ci / ci` in a ruleset, Netlify's check in classic protection.
    const protectedMain = {
      protection: {
        required_status_checks: {
          checks: [{ context: "Header rules - acme", app_id: 13473 }],
        },
      },
    };
    const routes = { ...PROMOTION, "repos/reddoorla/acme/branches/main": protectedMain };
    expect(ok((await board(routes)).b).rows[0]?.ci).toEqual({
      state: "running",
      waiting: ["Header rules - acme"],
    });
    const wrongApp = await board({
      ...routes,
      [`repos/reddoorla/acme/commits/${HEAD}/check-runs`]: checks(
        check("ci / ci", "success"),
        check("Header rules - acme", "success"),
      ),
    });
    expect(ok(wrongApp.b).rows[0]?.group).toBe("running");
    const right = await board({
      ...routes,
      [`repos/reddoorla/acme/commits/${HEAD}/check-runs`]: checks(check("ci / ci", "success"), {
        ...check("Header rules - acme", "success"),
        app: { id: 13473 },
      }),
    });
    expect(ok(right.b).rows[0]).toMatchObject({
      group: "ready",
      previewUrl: "https://deploy-preview-5--acme.netlify.app",
    });
  });

  it("is never ready when GitHub itself blocks it, or when a read left a doubt", async () => {
    const detail = "repos/reddoorla/acme/pulls/5";
    const blocked = await board({
      ...PROMOTION,
      [detail]: prJson("reddoorla/acme", { mergeable_state: "blocked" }),
    });
    expect(ok(blocked.b).rows[0]).toMatchObject({ ruleBlocks: true, group: "blocked" });
    const draft = await board({
      ...PROMOTION,
      [detail]: prJson("reddoorla/acme", { draft: true }),
    });
    expect(ok(draft.b).rows[0]).toMatchObject({ draft: true, group: "blocked" });
    const unsettled = await board({
      ...PROMOTION,
      [detail]: prJson("reddoorla/acme", { mergeable: null }),
    });
    expect(ok(unsettled.b).rows[0]).toMatchObject({ conflicts: null, group: "running" });
    const noCompare = await board({
      ...PROMOTION,
      [`repos/reddoorla/acme/compare/main...${HEAD}`]: status(500),
    });
    expect(ok(noCompare.b).rows[0]).toMatchObject({ behindBy: null, group: "blocked" });
  });

  it("takes a gate's newer pass over its old failure when GitHub calls the PR clean", async () => {
    const old = { ...check("ci / ci", "failure"), started_at: "2026-12-26T15:00:00Z" };
    const runs = checks(old, check("ci / ci", "success"));
    const routes = {
      ...PROMOTION,
      [`repos/reddoorla/acme/commits/${HEAD}/check-runs`]: runs,
    };
    expect(ok((await board(routes)).b).rows[0]?.group).toBe("ready");
    const unstable = prJson("reddoorla/acme", { mergeable_state: "unstable" });
    const b = await board({ ...routes, "repos/reddoorla/acme/pulls/5": unstable });
    expect(ok(b.b).rows[0]?.ci.state).toBe("red");
  });

  it("reads every page of a commit's checks", async () => {
    const many = Array.from({ length: 100 }, (_, i) => check(`c${i}`, "success"));
    const { b } = await board({
      ...PROMOTION,
      [`repos/reddoorla/acme/commits/${HEAD}/check-runs`]: (n: number) =>
        n === 0 ? checks(...many) : checks(check("ci / ci", "failure")),
    });
    expect(ok(b).rows[0]?.ci).toEqual({ state: "red", failing: ["ci / ci"] });
  });

  it("is found in a repo renamed since the store recorded it", async () => {
    const { b } = await board({
      ...PROMOTION,
      "repos/reddoorla/acme/pulls": [prJson("reddoorla/acme-new")],
      "repos/reddoorla/acme/pulls/5": prJson("reddoorla/acme-new"),
    });
    expect(ok(b).rows).toHaveLength(1);
    expect(ok(b).ahead).toEqual([]);
  });

  it("is blocked when it is behind its base or conflicts", async () => {
    const behind = await board({
      ...PROMOTION,
      [`repos/reddoorla/acme/compare/main...${HEAD}`]: { behind_by: 3 },
    });
    expect(ok(behind.b).rows[0]).toMatchObject({ behindBy: 3, group: "blocked" });
    const conflict = await board({
      ...PROMOTION,
      "repos/reddoorla/acme/pulls/5": prJson("reddoorla/acme", { mergeable: false }),
    });
    expect(ok(conflict.b).rows[0]).toMatchObject({ conflicts: true, group: "blocked" });
  });

  it("asks once more when GitHub has not worked out conflicts", async () => {
    const { b } = await board({
      ...PROMOTION,
      "repos/reddoorla/acme/pulls/5": (n: number) =>
        prJson("reddoorla/acme", { mergeable: n === 0 ? null : true }),
    });
    expect(ok(b).rows[0]).toMatchObject({ conflicts: false, group: "ready" });
  });

  it("says CI could not be read, never green, when a CI read fails", async () => {
    for (const path of [
      `repos/reddoorla/acme/commits/${HEAD}/check-runs`,
      `repos/reddoorla/acme/commits/${HEAD}/status`,
      "repos/reddoorla/acme/rules/branches/main",
      "repos/reddoorla/acme/branches/main",
    ]) {
      const { b } = await board({ ...PROMOTION, [path]: status(403) });
      expect([path, ok(b).rows[0]?.ci.state, ok(b).rows[0]?.group]).toEqual([
        path,
        "unread",
        "blocked",
      ]);
    }
  });

  it("drops out when it was merged since the list was read", async () => {
    const { b } = await board({
      ...PROMOTION,
      "repos/reddoorla/acme/pulls/5": prJson("reddoorla/acme", { state: "closed" }),
    });
    expect(ok(b).rows).toEqual([]);
  });
});

describe("loadMergesBoard: held and release PRs", () => {
  it("lists maintenance's release PR with no site", async () => {
    const repo = "reddoorla/reddoor-maintenance";
    const release = prJson(repo, {
      user: { type: "Bot" },
      head: { ref: "changeset-release/main", sha: HEAD, repo: { full_name: repo } },
    });
    const { b } = await board({
      ...BASELINE,
      [`repos/${repo}/pulls`]: [release],
      [`repos/${repo}/pulls/5`]: release,
      [`repos/${repo}/commits/${HEAD}/check-runs`]: checks(check("build", "success")),
      [`repos/${repo}/commits/${HEAD}/status`]: NO_STATUS,
      [`repos/${repo}/rules/branches/main`]: rules("build"),
      [`repos/${repo}/branches/main`]: UNPROTECTED,
      [`repos/${repo}/compare/main...${HEAD}`]: { behind_by: 0 },
    });
    expect(ok(b).rows).toMatchObject([{ kind: "release", site: null, group: "ready" }]);
  });

  it("lists a PR an open, recent decision file names, reading each file once", async () => {
    const feature = prJson("reddoorla/acme", {
      head: { ref: "claude/x", sha: HEAD, repo: { full_name: "reddoorla/acme" } },
    });
    const routes = {
      ...PROMOTION,
      "repos/reddoorla/acme/pulls": [feature],
      "repos/reddoorla/acme/pulls/5": feature,
      "repos/reddoorla/reddoor-workspace/git/trees/main:decisions": {
        truncated: false,
        tree: [
          { path: "2026-12-24-1700-ask.md", sha: "d1" },
          { path: "2026-10-01-0000-old.md", sha: "d2" },
          { path: "_template.md", sha: "d3" },
        ],
      },
      "repos/reddoorla/reddoor-workspace/git/blobs/d1":
        "---\nstatus: open\nrefs: [reddoorla/acme#5]\n---\nWhich?",
    };
    const memo = new Map<string, string[]>();
    const first = await board(routes, { memo });
    expect(ok(first.b).rows).toMatchObject([
      { kind: "held", held: { by: "decision", file: "2026-12-24-1700-ask.md" } },
    ]);
    expect(first.calls.filter((c) => c.includes("/blobs/"))).toEqual([
      "repos/reddoorla/reddoor-workspace/git/blobs/d1",
    ]);
    const second = await board(routes, { memo });
    expect(ok(second.b).rows).toHaveLength(1);
    expect(second.calls.filter((c) => c.includes("/blobs/"))).toEqual([]);
  });

  it("says so when the decision files, or one of them, could not be read", async () => {
    const tree = "repos/reddoorla/reddoor-workspace/git/trees/main:decisions";
    const none = await board({ ...PROMOTION, [tree]: status(403) });
    expect(ok(none.b).rows).toHaveLength(1);
    expect(ok(none.b).problems).toMatchObject([{ about: "any site" }]);
    const one = await board({
      ...PROMOTION,
      [tree]: { tree: [{ path: "2026-12-24-1700-ask.md", sha: "gone" }] },
    });
    expect(ok(one.b).problems[0]?.text).toContain("1 decision file could not be read");
  });
});

describe("loadMergesBoard: staging ahead", () => {
  const AHEAD = {
    ...BASELINE,
    "repos/reddoorla/acme/compare/main...staging": {
      ahead_by: 2,
      behind_by: 0,
      commits: [
        { commit: { committer: { date: "2026-12-22T09:00:00Z" } } },
        { commit: { committer: { date: "2026-12-25T09:00:00Z" } } },
      ],
      files: [{}],
    },
  };
  it("lists a site whose staging has commits main lacks and no promotion open", async () => {
    const { b } = await board(AHEAD);
    expect(ok(b).ahead).toEqual([
      {
        site: { name: "Acme", slug: "acme" },
        repo: "reddoorla/acme",
        commits: 2,
        oldestAt: "2026-12-22T09:00:00Z",
        changesFiles: true,
        compareUrl: "https://github.com/reddoorla/acme/compare/main...staging",
      },
    ]);
  });

  it("does not list a site whose promotion is open", async () => {
    const { b } = await board({ ...AHEAD, ...PROMOTION });
    expect(ok(b).rows).toHaveLength(1);
    expect(ok(b).ahead).toEqual([]);
  });

  it("lists nothing, and no problem, for a repo with no staging or nothing ahead", async () => {
    const none = await board(BASELINE);
    expect(ok(none.b)).toMatchObject({ ahead: [], problems: [] });
    const level = await board({
      ...BASELINE,
      "repos/reddoorla/acme/compare/main...staging": { ahead_by: 0, behind_by: 4, commits: [] },
    });
    expect(ok(level.b)).toMatchObject({ ahead: [], problems: [] });
  });

  it("still lists it when the open staging PR is a fork's", async () => {
    const fork = prJson("reddoorla/acme", {
      head: { ref: "staging", sha: HEAD, repo: { full_name: "someone/acme" } },
    });
    const { b } = await board({ ...AHEAD, "repos/reddoorla/acme/pulls": [fork] });
    expect(ok(b).rows).toEqual([]);
    expect(ok(b).ahead).toHaveLength(1);
  });

  it("names a site whose staging exists and cannot be compared", async () => {
    const { b } = await board({ ...BASELINE, "repos/reddoorla/acme/branches/staging": {} });
    expect(ok(b).problems[0]?.text).toBe(
      "reddoorla/acme: GitHub could not compare staging with main, so staging's lead is not known.",
    );
  });

  it("names the site when the comparison fails", async () => {
    const { b } = await board({
      ...BASELINE,
      "repos/reddoorla/acme/compare/main...staging": status(500),
    });
    expect(ok(b).problems).toEqual([
      {
        about: { slug: "acme" },
        text: "reddoorla/acme: GitHub answered 500, so staging's lead is not known.",
      },
    ]);
  });
});

describe("loadMergesBoard: failures", () => {
  it("names a repo it could not read and keeps the others", async () => {
    const { b } = await board(
      { ...PROMOTION, "repos/reddoorla/beta/pulls": status(403, { "x-ratelimit-remaining": "0" }) },
      { sites: [SITE, OTHER] },
    );
    expect(ok(b).rows).toHaveLength(1);
    expect(ok(b).problems).toEqual([
      {
        about: { slug: "beta" },
        text: "reddoorla/beta: GitHub's rate limit is spent, so its pull requests are not known.",
      },
    ]);
  });

  it("lists the sites with no repo recorded, which it never reads", async () => {
    const { b } = await board(PROMOTION, {
      sites: [SITE, { name: "Gamma", slug: "gamma", gitRepo: null }],
    });
    expect(ok(b).noRepo).toEqual(["Gamma"]);
    expect(ok(b).problems).toEqual([]);
  });

  it("names a list cut short, of pull requests or of decision files", async () => {
    const page = Array.from({ length: 100 }, () => prJson("reddoorla/acme", { body: "" }));
    const prs = await board({ ...BASELINE, "repos/reddoorla/acme/pulls": () => page });
    expect(ok(prs.b).problems[0]?.text).toContain("more than 500 rows");
    const files = await board({
      ...BASELINE,
      "repos/reddoorla/reddoor-workspace/git/trees/main:decisions": { truncated: true, tree: [] },
    });
    expect(ok(files.b).problems[0]?.text).toContain("cut short");
  });

  it("names a waiting PR it could not read", async () => {
    const { b } = await board({ ...PROMOTION, "repos/reddoorla/acme/pulls/5": status(502) });
    expect(ok(b).rows).toEqual([]);
    expect(ok(b).problems[0]?.text).toBe(
      "reddoorla/acme#5 waits on you, but GitHub answered 502 reading it.",
    );
  });

  it("is unavailable, never empty, when no repo could be read", async () => {
    const down = new TypeError("fetch failed");
    const { b } = await board({
      "repos/reddoorla/acme/pulls": down,
      "repos/reddoorla/reddoor-maintenance/pulls": down,
    });
    expect(b).toEqual({
      kind: "unavailable",
      reason: "No repository could be read: GitHub did not answer.",
    });
  });

  it("follows a second page of pull requests", async () => {
    const filler = Array.from({ length: 100 }, (_, i) =>
      prJson("reddoorla/acme", {
        number: 100 + i,
        user: { type: "Bot" },
        head: { ref: `renovate/${i}`, sha: HEAD, repo: { full_name: "reddoorla/acme" } },
      }),
    );
    const { b } = await board({
      ...PROMOTION,
      "repos/reddoorla/acme/pulls": (n: number) => (n === 0 ? filler : [prJson("reddoorla/acme")]),
    });
    expect(ok(b).rows.map((r) => r.number)).toEqual([5]);
  });
});

describe("cachedBoard", () => {
  const good = { kind: "ok" as const, readAt: "x", rows: [], ahead: [], noRepo: [], problems: [] };
  const troubled: MergesBoard = { ...good, problems: [{ about: "any site", text: "x" }] };
  it.each([
    ["a clean board", good, BOARD_TTL_MS],
    ["a board with a problem", troubled, TROUBLED_TTL_MS],
    ["no board", { kind: "unavailable", reason: "x" } as MergesBoard, TROUBLED_TTL_MS],
  ])("keeps %s for its own time", async (_name, answer, ttl) => {
    let now = 0;
    const load = vi.fn(async () => answer);
    const get = cachedBoard(load, () => now);
    await Promise.all([get(), get()]);
    now = ttl - 1;
    await get();
    expect(load).toHaveBeenCalledTimes(1);
    now = ttl;
    await get();
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("keeps a clean board for minutes and a failure for seconds", () => {
    expect(BOARD_TTL_MS).toBeLessThanOrEqual(5 * 60_000);
    expect(TROUBLED_TTL_MS).toBeLessThanOrEqual(30_000);
  });
});
