import { describe, it, expect } from "vitest";
import {
  landPrs,
  parseArgs,
  parseWorktreeList,
  ghFailureDetail,
  noChecksRetriesFor,
  refusal,
  prFromRest,
  checkBucket,
  checksFromRest,
  refPath,
  repoFromRemoteUrl,
  resolveRepo,
  isReadOnlyApiCall,
  isTransientReadFailure,
  chooseMergeMethod,
  requiredChecksFrom,
  classicRequiredChecksFrom,
  unmetRequiredChecks,
  isTestFile,
  testChangeFlags,
  lineStatesOf,
  rebuildBefore,
  testChangesSection,
  unnamedTestChanges,
  type RunResult,
  type PrFile,
} from "../../scripts/land-prs.mjs";

/**
 * scripts/land-prs.mjs driven through a FAKE gh/git runner: every command the script
 * issues is matched against a route table, recorded, and answered from a queue (the last
 * answer repeats). Nothing touches GitHub. The assertions are on the recorded commands —
 * above all, which SHA the merge was pinned to, and that no command ever named a PR after
 * the one that stopped the run.
 *
 * Every GitHub call is REST (`gh api repos/…`), because the Claude Code on the web proxy
 * refuses GraphQL, and `land()` fails any test whose run issues any other `gh` command.
 * The fakes answer in the shapes the REST API answered with on 2026-09-28.
 */

const REPO = "reddoorla/reddoor-maintenance";
const P = `repos/${REPO}`;
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const E = "e".repeat(40);
const MERGE = "f".repeat(40);
const TEST_MERGE = "9".repeat(40);
const T0 = Date.parse("2026-09-28T12:00:00Z");

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const httpError = (status: number, message: string): RunResult => ({
  code: 1,
  stdout: JSON.stringify({ message, status: String(status) }),
  stderr: `gh: ${message} (HTTP ${status})\n`,
});
const PROXY_403 = httpError(
  403,
  "Write access to this GitHub API path is not permitted through this proxy.",
);

interface Model {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  mergeStateStatus: string;
  headRepo: string | null;
  mergeCommit: string;
  body: string | null;
  changedFiles?: number;
}

function view(over: Partial<Model> = {}): RunResult {
  const m: Model = {
    number: 5,
    title: "feat: something",
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feat/something",
    headRefOid: A,
    mergeStateStatus: "CLEAN",
    headRepo: REPO,
    mergeCommit: MERGE,
    body: "",
    ...over,
  };
  const merged = m.state === "MERGED";
  return ok(
    JSON.stringify({
      number: m.number,
      title: m.title,
      body: m.body,
      ...(m.changedFiles === undefined ? {} : { changed_files: m.changedFiles }),
      state: m.state === "OPEN" ? "open" : "closed",
      merged,
      merged_at: merged ? "2026-09-28T12:30:00Z" : null,
      draft: m.isDraft,
      mergeable_state: m.mergeStateStatus.toLowerCase(),
      merge_commit_sha: merged ? m.mergeCommit : TEST_MERGE,
      head: {
        ref: m.headRefName,
        sha: m.headRefOid,
        repo: m.headRepo === null ? null : { full_name: m.headRepo },
      },
      base: { ref: m.baseRefName, repo: { full_name: REPO } },
    }),
  );
}

const merged = (oid = MERGE) =>
  view({ state: "MERGED", mergeStateStatus: "UNKNOWN", mergeCommit: oid });

type CheckRun = [name: string, status: string, conclusion: string | null];

const runs = (...rs: CheckRun[]): RunResult =>
  ok(
    JSON.stringify({
      total_count: rs.length,
      check_runs: rs.map(([name, status, conclusion]) => ({ name, status, conclusion })),
    }),
  );

const statuses = (...ss: Array<[context: string, state: string]>): RunResult =>
  ok(
    JSON.stringify({
      state: ss.length === 0 || ss.some(([, s]) => s === "pending") ? "pending" : "success",
      total_count: ss.length,
      statuses: ss.map(([context, state]) => ({ context, state })),
    }),
  );

const GREEN = runs(
  ["build", "completed", "success"],
  ["Pages changed - reddoor-maintenance", "completed", "neutral"],
);

type Route = [RegExp, RunResult[]];

const SHA = "[0-9a-f]{40}";
const ANY_BRANCH = "[\\w./-]+";
const VIEW = (n: number) => new RegExp(`^gh api ${P}/pulls/${n}$`);
const RUNS = (sha = SHA) => new RegExp(`^gh api ${P}/commits/${sha}/check-runs\\?`);
const STATUSES = (sha = SHA) => new RegExp(`^gh api ${P}/commits/${sha}/status\\?`);
const COMMIT = (sha: string) => new RegExp(`^gh api ${P}/commits/${sha}$`);
const UPDATE = (n: number) => new RegExp(`^gh api ${P}/pulls/${n}/update-branch `);
const MERGE_CMD = (n: number) => new RegExp(`^gh api ${P}/pulls/${n}/merge `);
const DELETE = (branch = "feat/something") =>
  new RegExp(`^gh api ${P}/git/refs/heads/${branch} --method DELETE$`);
const REF = (branch = "feat/something") => new RegExp(`^gh api ${P}/git/ref/heads/${branch}$`);
const REPO_META = new RegExp(`^gh api ${P}$`);
const FILES = (n: number | string = "\\d+") =>
  new RegExp(`^gh api ${P}/pulls/${n}/files\\?per_page=100&page=\\d+$`);
const FILES_PAGE = (n: number, page: number) =>
  new RegExp(`^gh api ${P}/pulls/${n}/files\\?per_page=100&page=${page}$`);
const RULES = (branch = "main") =>
  new RegExp(`^gh api ${P}/rules/branches/${branch}\\?per_page=100&page=\\d+$`);

const repoMeta = (over: Record<string, boolean> = {}): RunResult =>
  ok(
    JSON.stringify({
      full_name: REPO,
      allow_squash_merge: true,
      allow_merge_commit: true,
      allow_rebase_merge: true,
      ...over,
    }),
  );

type Rule = { type: string; ruleset_id?: number; parameters?: Record<string, unknown> };
const pullRequestRule = (methods: string[], ruleset_id = 20165612): Rule => ({
  type: "pull_request",
  ruleset_id,
  parameters: { required_approving_review_count: 0, allowed_merge_methods: methods },
});
const rules = (...rs: Rule[]): RunResult => ok(JSON.stringify(rs));

// This repo's own `main` as GET rules/branches/main answered on 2026-10-04: linear history
// required and the pull_request rule allowing all three methods.
const MAINTENANCE_MAIN_RULES = rules(
  { type: "deletion", ruleset_id: 1 },
  { type: "required_linear_history", ruleset_id: 1 },
  pullRequestRule(["merge", "squash", "rebase"], 1),
);
// The files a PR changed: none by default, so a test that is not about test changes never
// trips the test-change gate. A test about them routes `FILES(n)` ahead of this one.
// This repo's own `main` as GET branches/main answered on 2026-11-12: rulesets protect it,
// so classic protection is off and requires nothing.
const CLASSIC_OFF = ok(
  JSON.stringify({
    name: "main",
    protected: true,
    protection: {
      enabled: false,
      required_status_checks: { enforcement_level: "off", contexts: [], checks: [] },
    },
  }),
);
const BRANCH = (branch = "main") => new RegExp(`^gh api ${P}/branches/${branch}$`);
// GET compare/{base}...{head}, page 1 and later pages, in the fields the bring-main check reads.
const COMPARE = (base: string, head: string) =>
  new RegExp(`^gh api ${P}/compare/${base}\\.\\.\\.${head}\\?per_page=250$`);
const COMPARE_PAGE = (base: string, head: string, page: number) =>
  new RegExp(`^gh api ${P}/compare/${base}\\.\\.\\.${head}\\?per_page=250&page=${page}$`);
// `commits` is the listing, oldest first; `total` is `total_commits`, and defaults to its length.
const compared = (status: string, commits: string[] = [], total = commits.length): RunResult =>
  ok(
    JSON.stringify({
      status,
      total_commits: total,
      commits: commits.map((sha) => ({ sha })),
    }),
  );
// A PR into `staging` that brings nothing from `main` (its head cut from `staging`), so a test
// that is not about bring-main never trips it. A bring-main test routes COMPARE ahead of this.
const methodRoutes: Route[] = [
  [REPO_META, [repoMeta()]],
  [RULES(ANY_BRANCH), [MAINTENANCE_MAIN_RULES]],
  [BRANCH(ANY_BRANCH), [CLASSIC_OFF]],
  [FILES(), [ok("[]")]],
  [COMPARE(ANY_BRANCH, SHA), [compared("identical")]],
  // A test file's head text, unless a test gives one: without it the gate reads the patch alone.
  [new RegExp(`^gh api ${P}/contents/`), [httpError(404, "Not Found")]],
];

// What Netlify posts on this repo's heads, about 2 s before Actions registers `build`
// (#953's head, 2026-09-29: the three neutral runs at 05:48:56Z, `build` at 05:48:58Z).
const NETLIFY: CheckRun[] = [
  ["Header rules - reddoor-maintenance", "completed", "neutral"],
  ["Pages changed - reddoor-maintenance", "completed", "neutral"],
  ["Redirect rules - reddoor-maintenance", "completed", "neutral"],
];

const green: Route[] = [
  [RUNS(), [GREEN]],
  [STATUSES(), [statuses()]],
];
const landed = (n = 5): Route[] => [
  [
    MERGE_CMD(n),
    [ok(JSON.stringify({ sha: MERGE, merged: true, message: "Pull Request successfully merged" }))],
  ],
  [DELETE(), [ok()]],
];

function fakeRunner(routes: Route[]) {
  const calls: string[] = [];
  const queues = routes.map(([re, rs]) => ({ re, rs: [...rs] }));
  const run = async (cmd: string, args: string[]): Promise<RunResult> => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    const q = queues.find((x) => x.re.test(line));
    if (!q) throw new Error(`unexpected command: ${line}`);
    return q.rs.length > 1 ? q.rs.shift()! : q.rs[0]!;
  };
  return { run, calls };
}

async function land(
  prs: number[],
  routes: Route[],
  extra: {
    dryRun?: boolean;
    cleanup?: boolean;
    cwd?: string;
    checksTimeoutMin?: number;
    base?: string;
    baseTip?: string;
  } = {},
) {
  const { run, calls } = fakeRunner([...routes, ...methodRoutes]);
  const lines: string[] = [];
  const sleeps: number[] = [];
  let clock = T0;
  const out = await landPrs({
    prs,
    repo: REPO,
    run,
    sleep: async (ms) => {
      if (sleeps.length >= 1_000) throw new Error("runaway: 1000 sleeps without an outcome");
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    log: (l) => lines.push(l),
    cwd: extra.cwd ?? "/repo",
    ...(extra.dryRun === undefined ? {} : { dryRun: extra.dryRun }),
    ...(extra.cleanup === undefined ? {} : { cleanup: extra.cleanup }),
    ...(extra.checksTimeoutMin === undefined ? {} : { checksTimeoutMin: extra.checksTimeoutMin }),
    ...(extra.base === undefined ? {} : { base: extra.base }),
    ...(extra.baseTip === undefined ? {} : { baseTip: extra.baseTip }),
  });
  expect(
    calls.filter(
      (c) => c.startsWith("gh ") && !c.startsWith(`gh api ${P}/`) && c !== `gh api ${P}`,
    ),
  ).toEqual([]);
  return { ...out, calls, lines, sleeps };
}

const kindOf = (c: string) =>
  /\/check-runs\?/.test(c)
    ? "checks"
    : /\/update-branch /.test(c)
      ? "update-branch"
      : /\/merge /.test(c)
        ? "merge"
        : /--method DELETE/.test(c)
          ? "delete"
          : "";
const kinds = (calls: string[]) => calls.map(kindOf).filter(Boolean);
const pastTheRefusal = (calls: string[]) =>
  calls.filter((c) => /--method (PUT|DELETE)|\/check-runs\?|worktree remove|branch -D/.test(c));

describe("land-prs: arguments", () => {
  it("parses PRs and flags, and rejects the unknown", () => {
    expect(parseArgs(["852", "#848", "--dry-run", "--checks-timeout-min", "5"])).toEqual({
      prs: [852, 848],
      repo: undefined,
      dryRun: true,
      cleanup: false,
      checksTimeoutMin: 5,
      base: "main",
    });
    expect(() => parseArgs(["--dry-run"])).toThrow(/no PR numbers/);
    expect(() => parseArgs(["5", "--force"])).toThrow(/unknown argument/);
  });

  it("takes an explicit --base and rejects a malformed one", () => {
    expect(parseArgs(["1", "--base", "staging"]).base).toBe("staging");
    expect(() => parseArgs(["1", "--base"])).toThrow(/--base needs a branch name/);
    expect(() => parseArgs(["1", "--base", "--dry-run"])).toThrow(/--base needs a branch name/);
  });

  it("takes a full --base-tip, for one PR", () => {
    expect(parseArgs(["1", "--base-tip", E]).baseTip).toBe(E);
    expect(() => parseArgs(["1", "--base-tip", "abc1234"])).toThrow(/full commit sha/);
    expect(() => parseArgs(["1", "2", "--base-tip", E])).toThrow(/one PR/);
  });
});

/**
 * #899. Three gaps found on the script's second real day, each of which cost
 * time rather than correctness — every stop was safe, and the wrong ones were
 * wrong about WHY.
 */
describe("land-prs: #899", () => {
  // 1. reddoor-starter#154 stopped with `gh pr view failed:` and nothing after
  // the colon. The machine had slept mid-run and gh died with no output, and
  // `firstLine("")` is `""` — a stop reason with no reason in it.
  it("a gh failure with no output still says why", () => {
    expect(ghFailureDetail({ code: 1, stdout: "", stderr: "boom" })).toBe("boom");
    expect(ghFailureDetail({ code: 1, stdout: "from stdout", stderr: "" })).toBe("from stdout");
    expect(ghFailureDetail({ code: 1, stdout: "", stderr: "", timedOut: true })).toBe(
      "timed out with no output",
    );
    expect(ghFailureDetail({ code: 7, stdout: "", stderr: "" })).toBe("exit 7 with no output");
    // The bug itself: never empty, whatever the shape.
    for (const r of [
      { code: 1, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "", timedOut: true },
    ]) {
      expect(ghFailureDetail(r).length).toBeGreaterThan(0);
    }
  });

  // 2. .github#35: the head landed at 04:47:14Z and Actions did not register
  // `validate` until 04:50:48Z — 3.5 minutes against a 3 x 20s budget.
  it("gives a fresh head a longer wait for its first check, and an old one the short budget", () => {
    const t = { noChecksRetries: 3, noChecksFreshRetries: 15, freshHeadMaxAgeMs: 10 * 60_000 };
    const now = Date.parse("2026-09-22T05:00:00Z");
    // The exact case: pushed 3.5 min before the check appeared.
    expect(noChecksRetriesFor(Date.parse("2026-09-22T04:58:00Z"), now, t)).toBe(15);
    // An old head with no checks really has none.
    expect(noChecksRetriesFor(Date.parse("2026-09-22T04:30:00Z"), now, t)).toBe(3);
    // Exactly at the boundary is not fresh.
    expect(noChecksRetriesFor(now - t.freshHeadMaxAgeMs - 1, now, t)).toBe(3);
    // "I could not tell" takes the SHORT budget: the long one only delays a
    // stop, and a stop is the safe outcome, so there is nothing to buy by
    // guessing generously.
    expect(noChecksRetriesFor(NaN, now, t)).toBe(3);
    // A clock that says the commit is from the future is not evidence either.
    expect(noChecksRetriesFor(now + 60_000, now, t)).toBe(3);
  });

  // 3. It refused every base but main, so each merge into reddoor-website
  // `staging` went by hand — the unscripted path the script exists to remove.
  it("refuses a non-main base by default and names the flag that allows it", () => {
    const pr = {
      state: "OPEN",
      isDraft: false,
      baseRefName: "staging",
      headRefName: "fix/thing",
      title: "fix: thing",
      mergeStateStatus: "CLEAN",
    };
    expect(refusal(pr)).toMatch(/base is staging, not main/);
    expect(refusal(pr)).toMatch(/--base staging/);
    expect(refusal(pr, "staging")).toBe("");
  });

  // Promotion stays the operator's (#623) whatever --base says.
  it("refuses promotion from staging to main even when --base main is explicit", () => {
    const promo = {
      state: "OPEN",
      isDraft: false,
      baseRefName: "main",
      headRefName: "staging",
      title: "promote staging",
      mergeStateStatus: "CLEAN",
    };
    expect(refusal(promo)).toMatch(/promotion staging → main is the operator's/);
    expect(refusal(promo, "main")).toMatch(/promotion staging → main is the operator's/);
  });

  // An allowed base does not weaken any other refusal.
  it("keeps every other refusal under an explicit --base", () => {
    const base = { baseRefName: "staging", headRefName: "h", mergeStateStatus: "CLEAN" };
    expect(refusal({ ...base, state: "MERGED", isDraft: false, title: "x" }, "staging")).toBe(
      "state=MERGED",
    );
    expect(refusal({ ...base, state: "OPEN", isDraft: true, title: "x" }, "staging")).toBe("draft");
    expect(
      refusal(
        { ...base, state: "OPEN", isDraft: false, title: "chore(release): version packages" },
        "staging",
      ),
    ).toMatch(/release PR/);
    expect(
      refusal(
        { ...base, state: "OPEN", isDraft: false, title: "x", mergeStateStatus: "DIRTY" },
        "staging",
      ),
      // It used to say "conflicts with main" about a PR with nothing to do
      // with main.
    ).toMatch(/DIRTY \(conflicts with staging\)/);
  });
});

describe("land-prs: REST shapes", () => {
  const PR_920 = {
    number: 920,
    title: "feat(recipes): analytics-tag — start GA4 on a site, and let the CSP run it",
    state: "open",
    merged: false,
    merged_at: null,
    draft: false,
    mergeable: true,
    mergeable_state: "clean",
    merge_commit_sha: "40d0da7effdc378de1dc46030ae1c6dc462b0522",
    head: {
      ref: "feat/analytics-recipe",
      sha: "4bfaa7446db961b44f2b274bc620648be965c2a0",
      repo: { full_name: REPO },
    },
    base: { ref: "feat/fleet-analytics", repo: { full_name: REPO } },
  };
  const PR_925 = {
    number: 925,
    title:
      "feat(hooks): cloud sessions reach laptop parity — setup hook, proxy CA for Chromium, Node 24, gh",
    state: "closed",
    merged: true,
    merged_at: "2026-09-28T04:13:49Z",
    draft: false,
    mergeable: null,
    mergeable_state: "unknown",
    merge_commit_sha: "219aee75c037f9e5f2d663c8d11ce8b8995a9f89",
    head: {
      ref: "claude/zen-maxwell-hl95jk",
      sha: "bca498cac6cf26dded9b75c6d09a5b333468e7b2",
      repo: { full_name: REPO },
    },
    base: { ref: "main", repo: { full_name: REPO } },
  };

  it("reads a real open PR, and ignores the test-merge sha REST reports on it", () => {
    expect(prFromRest(PR_920)).toEqual({
      number: 920,
      title: PR_920.title,
      body: "",
      changedFiles: null,
      state: "OPEN",
      isDraft: false,
      baseRefName: "feat/fleet-analytics",
      headRefName: "feat/analytics-recipe",
      headRefOid: "4bfaa7446db961b44f2b274bc620648be965c2a0",
      mergeStateStatus: "CLEAN",
      mergeCommit: null,
      sameRepo: true,
    });
  });

  it("reads a real merged PR as MERGED with its squash commit, and a closed one as CLOSED", () => {
    const v = prFromRest(PR_925);
    expect(v.state).toBe("MERGED");
    expect(v.mergeCommit).toEqual({ oid: "219aee75c037f9e5f2d663c8d11ce8b8995a9f89" });
    expect(prFromRest({ ...PR_920, state: "closed" }).state).toBe("CLOSED");
  });

  it("an uncomputed merge state is UNKNOWN, so the settle loops still run", () => {
    expect(
      prFromRest({ ...PR_920, mergeable: null, mergeable_state: "unknown" }).mergeStateStatus,
    ).toBe("UNKNOWN");
    expect(prFromRest({ ...PR_920, mergeable_state: undefined }).mergeStateStatus).toBe("UNKNOWN");
    expect(prFromRest({ ...PR_920, mergeable_state: "behind" }).mergeStateStatus).toBe("BEHIND");
  });

  it("a fork's head, or a deleted fork, is not the same repo", () => {
    const head = (repo: unknown) => ({ ...PR_920, head: { ...PR_920.head, repo } });
    expect(prFromRest(head({ full_name: "someone/reddoor-maintenance" })).sameRepo).toBe(false);
    expect(prFromRest(head(null)).sameRepo).toBe(false);
    expect(prFromRest(head({ full_name: "ReddoorLA/Reddoor-Maintenance" })).sameRepo).toBe(true);
  });

  it("buckets check runs and commit statuses the way gh pr checks does", () => {
    expect(
      checksFromRest(
        [
          { name: "build", status: "completed", conclusion: "success" },
          { name: "Header rules", status: "completed", conclusion: "neutral" },
          { name: "optional", status: "completed", conclusion: "skipped" },
          { name: "test", status: "completed", conclusion: "failure" },
          { name: "slow", status: "completed", conclusion: "timed_out" },
          { name: "boot", status: "completed", conclusion: "startup_failure" },
          { name: "approve", status: "completed", conclusion: "action_required" },
          { name: "superseded", status: "completed", conclusion: "cancelled" },
          { name: "e2e", status: "in_progress", conclusion: null },
          { name: "queued", status: "queued", conclusion: null },
        ],
        [
          { context: "renovate/stability-days", state: "success" },
          { context: "legacy-ci", state: "error" },
          { context: "deploy", state: "failure" },
          { context: "preview", state: "pending" },
        ],
      ).map((c) => `${c.name}=${c.bucket}`),
    ).toEqual([
      "build=pass",
      "Header rules=skipping",
      "optional=skipping",
      "test=fail",
      "slow=fail",
      "boot=fail",
      "approve=fail",
      "superseded=cancel",
      "e2e=pending",
      "queued=pending",
      "renovate/stability-days=pass",
      "legacy-ci=fail",
      "deploy=fail",
      "preview=pending",
    ]);
  });

  it("an unrecognised state is pending, never pass: the default is the fail-safe one", () => {
    // `waiting` / `requested` / `pending` are check-run statuses (deployment protection,
    // re-requested runs), `stale` a conclusion GitHub gives a run left incomplete, and
    // `expected` the GraphQL status state for a required context nobody has posted.
    for (const state of [
      "waiting",
      "requested",
      "pending",
      "queued",
      "in_progress",
      "stale",
      "expected",
      "a_state_github_adds_tomorrow",
      "",
      null,
      undefined,
    ]) {
      expect([state, checkBucket(state)]).toEqual([state, "pending"]);
    }
    expect(
      checksFromRest(
        [
          { name: "deploy", status: "waiting", conclusion: null },
          { name: "rerun", status: "requested", conclusion: null },
          { name: "old", status: "completed", conclusion: "stale" },
        ],
        [{ context: "required-ci", state: "expected" }],
      ).map((c) => `${c.name}=${c.bucket}`),
    ).toEqual(["deploy=pending", "rerun=pending", "old=pending", "required-ci=pending"]);
  });
});

describe("land-prs: which repo", () => {
  it("reads owner/repo from every remote URL form", () => {
    for (const url of [
      "https://github.com/reddoorla/reddoor-maintenance",
      "https://github.com/reddoorla/reddoor-maintenance.git\n",
      "https://github.com/reddoorla/reddoor-maintenance/",
      "https://x-access-token:secret@github.com/reddoorla/reddoor-maintenance.git",
      "git@github.com:reddoorla/reddoor-maintenance.git",
      "ssh://git@github.com/reddoorla/reddoor-maintenance.git",
    ]) {
      expect(repoFromRemoteUrl(url)).toBe(REPO);
    }
    expect(repoFromRemoteUrl("")).toBe("");
    expect(repoFromRemoteUrl("not-a-remote")).toBe("");
  });

  it("asks REST, not gh repo view, for the name GitHub uses", async () => {
    const { run, calls } = fakeRunner([
      [/^git remote get-url origin$/, [ok("git@github.com:tucksravin/invitations.git\n")]],
      [
        /^gh api repos\/tucksravin\/invitations --jq \.full_name$/,
        [ok("tucksravin/invitations\n")],
      ],
    ]);
    expect(await resolveRepo({ run, cwd: "/repo" })).toEqual({ repo: "tucksravin/invitations" });
    expect(calls.some((c) => /^gh (repo|pr) /.test(c))).toBe(false);
  });

  it("says why when it cannot tell", async () => {
    const noOrigin = fakeRunner([
      [/^git remote/, [{ code: 2, stdout: "", stderr: "error: No such remote 'origin'\n" }]],
    ]);
    expect((await resolveRepo({ run: noOrigin.run })).error).toBe(
      "git remote get-url origin failed: error: No such remote 'origin'",
    );
    const notAttached = fakeRunner([
      [/^git remote/, [ok("https://github.com/reddoorla/other-site\n")]],
      [/^gh api /, [httpError(403, "Forbidden")]],
    ]);
    expect((await resolveRepo({ run: notAttached.run })).error).toBe(
      "gh api repos/reddoorla/other-site failed: gh: Forbidden (HTTP 403)",
    );
  });
});

describe("land-prs: refusals and skips", () => {
  it("refuses a release PR by title, and by head branch, before any mutation", async () => {
    for (const over of [
      { title: "chore(release): version packages" },
      { headRefName: "changeset-release/main" },
    ]) {
      const r = await land([848, 9], [[VIEW(848), [view({ number: 848, ...over })]]]);
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toMatch(/^LAND #848 stopped reason=release PR .*always human/);
      expect(pastTheRefusal(r.calls)).toEqual([]);
      expect(r.calls.some((c) => /\/pulls\/9\b/.test(c))).toBe(false);
    }
  });

  it("skips an already-merged PR and carries on to the next one", async () => {
    const r = await land(
      [852, 5],
      [
        [VIEW(852), [view({ number: 852, state: "MERGED" })]],
        [VIEW(5), [view(), view(), merged()]],
        ...green,
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.lines).toContain("LAND #852 skipped reason=already merged");
    expect(r.lines).toContain(`LAND #5 merged ${MERGE} head=${A} method=squash`);
    expect(r.calls.filter((c) => c.includes("/pulls/852/"))).toEqual([]);
  });

  it("refuses closed, draft, non-main base and a conflicted PR", async () => {
    for (const [over, reason] of [
      [{ state: "CLOSED" }, "state=CLOSED"],
      [{ isDraft: true }, "draft"],
      [{ baseRefName: "next" }, "base is next, not main"],
      [{ mergeStateStatus: "DIRTY" }, "mergeStateStatus=DIRTY"],
    ] as const) {
      const r = await land([5], [[VIEW(5), [view(over)]]]);
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toContain(`LAND #5 stopped reason=${reason}`);
      expect(pastTheRefusal(r.calls)).toEqual([]);
    }
  });

  it("a 200 whose body is not JSON stops, saying so, instead of reading as an empty object", async () => {
    for (const [body, said] of [
      ["<html><body>502 Bad Gateway</body></html>", "<html><body>502 Bad Gateway</body></html>"],
      ["", "an empty body"],
    ] as const) {
      const r = await land([5], [[VIEW(5), [ok(body)]]]);
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toBe(
        `LAND #5 stopped reason=gh api pulls/5 returned no JSON: ${said}`,
      );
    }
  });

  it("the refusals run again at the gate: a PR retargeted, retitled as a release or made a draft during the checks wait is not merged", async () => {
    for (const [over, reason] of [
      [{ baseRefName: "next" }, "base is next, not main (pass --base next to allow it)"],
      [
        { title: "chore(release): version packages" },
        'release PR (title "chore(release): version packages", head feat/something) — always human, AUTONOMY.md §Merge authority',
      ],
      // GitHub reports a draft's mergeable_state as "draft".
      [{ isDraft: true, mergeStateStatus: "DRAFT" }, "draft"],
    ] as const) {
      const r = await land([5], [[VIEW(5), [view(), view(over)]], ...green, ...landed()]);
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toBe(
        `LAND #5 stopped reason=${reason}; seen after the checks wait on aaaaaaa`,
      );
      expect(kinds(r.calls)).toEqual(["checks"]);
    }
  });

  it("a view GitHub refuses stops with the call and its reason", async () => {
    const r = await land([5], [[VIEW(5), [httpError(404, "Not Found")]]]);
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      `LAND #5 stopped reason=gh api pulls/5 failed: gh: Not Found (HTTP 404)`,
    );
  });
});

describe("land-prs: the head-SHA gate", () => {
  it("BEHIND: update-branch, wait for the head to move, and merge pinned to the NEW sha", async () => {
    const r = await land(
      [5],
      [
        // start BEHIND on A; the first poll still sees A; the second sees B
        [
          VIEW(5),
          [
            view({ mergeStateStatus: "BEHIND" }),
            view({ mergeStateStatus: "BEHIND" }),
            view({ headRefOid: B, mergeStateStatus: "BLOCKED" }),
            view({ headRefOid: B, mergeStateStatus: "CLEAN" }),
            merged(),
          ],
        ],
        [UPDATE(5), [ok(JSON.stringify({ message: "Updating pull request branch." }))]],
        ...green,
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.sleeps[0]).toBe(25_000);
    expect(kinds(r.calls)).toEqual(["update-branch", "checks", "merge", "delete"]);
    expect(r.calls.find((c) => UPDATE(5).test(c))).toBe(
      `gh api ${P}/pulls/5/update-branch --method PUT -f expected_head_sha=${A}`,
    );
    expect(r.calls.some((c) => RUNS(B).test(c))).toBe(true);
    expect(r.calls.some((c) => RUNS(A).test(c))).toBe(false);
    const mergeCall = r.calls.find((c) => MERGE_CMD(5).test(c))!;
    expect(mergeCall).toBe(
      `gh api ${P}/pulls/5/merge --method PUT -f merge_method=squash -f sha=${B}`,
    );
    expect(r.lines).toContain(`LAND #5 merged ${MERGE} head=${B} method=squash`);
  });

  it("head moves during the checks wait: re-gates on the newer sha before merging", async () => {
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          [
            view({ headRefOid: A }),
            // after the first checks wait, somebody pushed C
            view({ headRefOid: C, mergeStateStatus: "BLOCKED" }),
            view({ headRefOid: C, mergeStateStatus: "CLEAN" }),
            merged(),
          ],
        ],
        ...green,
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => RUNS(A).test(c))).toHaveLength(1);
    expect(r.calls.filter((c) => RUNS(C).test(c))).toHaveLength(1);
    expect(r.lines.some((l) => l.includes("head moved during checks aaaaaaa -> ccccccc"))).toBe(
      true,
    );
    const mergeCall = r.calls.find((c) => MERGE_CMD(5).test(c))!;
    expect(mergeCall).toContain(`sha=${C}`);
    expect(mergeCall).not.toContain(A);
  });

  it("UNKNOWN on the first view settles to BEHIND: update-branch runs BEFORE any checks, merge on the new sha", async () => {
    // The first live run: #858 was viewed right after #857 merged, read UNKNOWN, skipped
    // the BEHIND step, watched stale checks, and only met BEHIND at the gate.
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          [
            view({ mergeStateStatus: "UNKNOWN" }),
            view({ mergeStateStatus: "BEHIND" }),
            view({ headRefOid: B, mergeStateStatus: "BLOCKED" }),
            view({ headRefOid: B, mergeStateStatus: "CLEAN" }),
            merged(),
          ],
        ],
        [UPDATE(5), [ok()]],
        ...green,
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.sleeps.slice(0, 2)).toEqual([10_000, 25_000]);
    expect(kinds(r.calls)).toEqual(["update-branch", "checks", "merge", "delete"]);
    expect(r.lines.some((l) => l.startsWith("LAND #5 open head=aaaaaaa merge=BEHIND"))).toBe(true);
    expect(r.calls.find((c) => MERGE_CMD(5).test(c))).toContain(`sha=${B}`);
  });

  it("BEHIND discovered at the post-checks gate: update-branch, re-check the new head, merge on it", async () => {
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          [
            view({ mergeStateStatus: "CLEAN" }), // first view
            view({ mergeStateStatus: "BEHIND" }), // gate: main moved during the checks
            view({ headRefOid: B, mergeStateStatus: "BLOCKED" }), // post-update poll
            view({ headRefOid: B, mergeStateStatus: "CLEAN" }), // gate 2
            merged(),
          ],
        ],
        [UPDATE(5), [ok()]],
        ...green,
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(kinds(r.calls)).toEqual(["checks", "update-branch", "checks", "merge", "delete"]);
    expect(r.lines).toContain("LAND #5 BEHIND at the gate on aaaaaaa; updating again");
    const mergeCall = r.calls.find((c) => MERGE_CMD(5).test(c))!;
    expect(mergeCall).toContain(`sha=${B}`);
    expect(mergeCall).not.toContain(A);
  });

  it("BEHIND at every gate is bounded by the round cap, and stops with a clear reason", async () => {
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          [
            view({ headRefOid: A, mergeStateStatus: "CLEAN" }),
            view({ headRefOid: A, mergeStateStatus: "BEHIND" }),
            view({ headRefOid: B, mergeStateStatus: "BLOCKED" }),
            view({ headRefOid: B, mergeStateStatus: "BEHIND" }),
            view({ headRefOid: C, mergeStateStatus: "BLOCKED" }),
            view({ headRefOid: C, mergeStateStatus: "BEHIND" }),
          ],
        ],
        [UPDATE(5), [ok()]],
        ...green,
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=still BEHIND after 3 check rounds on ccccccc: main kept moving",
    );
    expect(r.calls.filter((c) => UPDATE(5).test(c))).toHaveLength(2);
    expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
  });

  it("an update-branch GitHub refuses stops, saying why", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view({ mergeStateStatus: "BEHIND" })]],
        [UPDATE(5), [httpError(422, "expected head sha didn’t match current head ref.")]],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=update-branch failed: gh: expected head sha didn’t match current head ref. (HTTP 422)",
    );
    expect(kinds(r.calls)).toEqual(["update-branch"]);
  });

  it("failing checks stop the run at once with the failing names, and later PRs are never touched", async () => {
    const r = await land(
      [5, 6, 7],
      [
        [VIEW(5), [view()]],
        [
          RUNS(A),
          [
            runs(
              ["test", "completed", "failure"],
              ["lint", "completed", "success"],
              ["e2e", "completed", "cancelled"],
              ["slow", "in_progress", null],
            ),
          ],
        ],
        [STATUSES(A), [statuses()]],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(`LAND #5 stopped reason=checks failed on aaaaaaa: test, e2e`);
    expect(r.sleeps).toEqual([]);
    expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
    expect(r.calls.some((c) => /\/pulls\/(6|7)\b/.test(c))).toBe(false);
    expect(r.results.map((x) => x.pr)).toEqual([5]);
  });

  it("a merge state other than CLEAN after the checks stops the run, naming the state", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view({ mergeStateStatus: "CLEAN" }), view({ mergeStateStatus: "UNSTABLE" })]],
        ...green,
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe("LAND #5 stopped reason=mergeStateStatus=UNSTABLE on aaaaaaa");
    expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
  });

  it("the merge GitHub refuses because the head moved after the gate stops, and deletes nothing", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        ...green,
        [
          MERGE_CMD(5),
          [httpError(409, "Head branch was modified. Review and try the merge again.")],
        ],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=merge did not land (state=OPEN): gh: Head branch was modified. Review and try the merge again. (HTTP 409)",
    );
    expect(kinds(r.calls)).toEqual(["checks", "merge"]);
  });

  it("a merge call that fails after the merge landed is a note, not a stop: the view is the verdict", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), view(), merged()]],
        ...green,
        [MERGE_CMD(5), [{ code: 1, stdout: "", stderr: "", timedOut: true }]],
        [DELETE(), [ok()]],
      ],
    );
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`LAND #5 merged ${MERGE} head=${A} method=squash`);
    expect(r.lines).toContain(
      "LAND #5 note: the merge call failed but the PR is MERGED: timed out with no output",
    );
  });

  it("a merge that did NOT land stops, even when the merge call succeeded (control for the case above)", async () => {
    const r = await land([5], [[VIEW(5), [view()]], ...green, ...landed()]);
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toMatch(/^LAND #5 stopped reason=merge did not land \(state=OPEN\)/);
    expect(r.sleeps).toEqual([5_000, 5_000]);
    expect(kinds(r.calls)).toEqual(["checks", "merge"]);
  });

  it("a merge call that succeeds but leaves the PR CLOSED, not merged, is not landed: stop, delete nothing", async () => {
    const r = await land(
      [5, 6],
      [[VIEW(5), [view(), view(), view({ state: "CLOSED" })]], ...green, ...landed()],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=merge did not land (state=CLOSED): the merge call succeeded",
    );
    expect(kinds(r.calls)).toEqual(["checks", "merge"]);
    expect(r.lines.some((l) => / merged /.test(l))).toBe(false);
    expect(r.results.map((x) => x.status)).toEqual(["stopped"]);
    expect(r.calls.some((c) => /\/pulls\/6\b/.test(c))).toBe(false);
  });
});

describe("land-prs: waiting for checks", () => {
  it("polls pending checks every 10 s until they pass", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), view(), merged()]],
        [RUNS(A), [runs(["build", "queued", null]), runs(["build", "in_progress", null]), GREEN]],
        [STATUSES(A), [statuses()]],
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.sleeps).toEqual([10_000, 10_000]);
    expect(r.calls.filter((c) => RUNS(A).test(c))).toHaveLength(3);
    expect(r.lines).toContain("LAND #5 checks passed on aaaaaaa");
  });

  it("a check still pending at the timeout stops the run, naming it", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RUNS(A), [runs(["build", "completed", "success"], ["e2e", "in_progress", null])]],
        [STATUSES(A), [statuses(["preview", "pending"])]],
      ],
      { checksTimeoutMin: 1 },
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=checks still running after 1 min on aaaaaaa: e2e, preview",
    );
    expect(r.sleeps).toEqual(Array(6).fill(10_000));
    expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
  });

  it("a combined status of 'pending' with no statuses behind it is not a pending check", async () => {
    // GET commits/{sha}/status answers {"state":"pending","total_count":0} for a commit
    // nothing has ever posted a status to (#920's head on 2026-09-28).
    const r = await land([5], [[VIEW(5), [view(), view(), merged()]], ...green, ...landed()]);
    expect(r.code).toBe(0);
    expect(r.sleeps).toEqual([]);
  });

  it("a cancelled check does not fail the wait, as in gh pr checks; the CLEAN gate still decides", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), view(), merged()]],
        [
          RUNS(A),
          [runs(["build", "completed", "success"], ["claude-review", "completed", "cancelled"])],
        ],
        [STATUSES(A), [statuses()]],
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.lines).toContain("LAND #5 checks passed on aaaaaaa");
  });

  it("commit statuses are checks: a status-only head passes, and a failed status stops", async () => {
    const pass = await land(
      [5],
      [
        [VIEW(5), [view(), view(), merged()]],
        [RUNS(A), [runs()]],
        [STATUSES(A), [statuses(["renovate/stability-days", "success"])]],
        ...landed(),
      ],
    );
    expect(pass.code).toBe(0);
    expect(pass.calls.some((c) => COMMIT(A).test(c))).toBe(false);

    const fail = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RUNS(A), [GREEN]],
        [STATUSES(A), [statuses(["renovate/stability-days", "success"], ["legacy-ci", "error"])]],
      ],
    );
    expect(fail.lines.at(-1)).toBe("LAND #5 stopped reason=checks failed on aaaaaaa: legacy-ci");
  });

  it("reads every page of check runs, so a failure on page 2 is not missed", async () => {
    const page1 = ok(
      JSON.stringify({
        total_count: 101,
        check_runs: Array.from({ length: 100 }, (_, i) => ({
          name: `shard ${i}`,
          status: "completed",
          conclusion: "success",
        })),
      }),
    );
    const page2 = ok(
      JSON.stringify({
        total_count: 101,
        check_runs: [{ name: "shard 100", status: "completed", conclusion: "failure" }],
      }),
    );
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [
          new RegExp(`^gh api ${P}/commits/${A}/check-runs\\?filter=latest&per_page=100&page=1$`),
          [page1],
        ],
        [
          new RegExp(`^gh api ${P}/commits/${A}/check-runs\\?filter=latest&per_page=100&page=2$`),
          [page2],
        ],
        [STATUSES(A), [statuses()]],
      ],
    );
    expect(r.lines.at(-1)).toBe("LAND #5 stopped reason=checks failed on aaaaaaa: shard 100");
  });

  it("reads every page of commit statuses, so a failure on page 2 is not missed", async () => {
    const page = (ss: Array<{ context: string; state: string }>) =>
      ok(JSON.stringify({ state: "failure", total_count: 101, statuses: ss }));
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RUNS(A), [GREEN]],
        [
          new RegExp(`^gh api ${P}/commits/${A}/status\\?per_page=100&page=1$`),
          [
            page(
              Array.from({ length: 100 }, (_, i) => ({ context: `ctx ${i}`, state: "success" })),
            ),
          ],
        ],
        [
          new RegExp(`^gh api ${P}/commits/${A}/status\\?per_page=100&page=2$`),
          [page([{ context: "ctx 100", state: "failure" }])],
        ],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe("LAND #5 stopped reason=checks failed on aaaaaaa: ctx 100");
    expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
  });

  it("a check in a state it does not recognise holds the gate until the timeout, and never merges", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [
          RUNS(A),
          [
            runs(
              ["build", "completed", "success"],
              ["deploy", "waiting", null],
              ["old", "completed", "stale"],
            ),
          ],
        ],
        [STATUSES(A), [statuses(["required-ci", "expected"])]],
      ],
      { checksTimeoutMin: 1 },
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=checks still running after 1 min on aaaaaaa: deploy, old, required-ci",
    );
    expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
  });

  it("neutral-only checks are not a verdict: it waits, and gates on build once Actions registers it", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), view(), merged()]],
        [
          RUNS(A),
          [
            runs(...NETLIFY),
            runs(...NETLIFY, ["build", "in_progress", null]),
            runs(...NETLIFY, ["build", "completed", "success"]),
          ],
        ],
        [STATUSES(A), [statuses()]],
        [
          COMMIT(A),
          [ok(JSON.stringify({ commit: { committer: { date: "2026-09-28T11:59:50Z" } } }))],
        ],
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => RUNS(A).test(c))).toHaveLength(3);
    // one no-checks round for the neutral-only poll, then one pending round for build
    expect(r.sleeps).toEqual([20_000, 10_000]);
    expect(r.lines).toContain("LAND #5 checks passed on aaaaaaa");
    expect(r.calls.find((c) => MERGE_CMD(5).test(c))).toContain(`sha=${A}`);
  });

  it("checks that are only neutral, skipped or cancelled, forever, stop with the reason and never merge", async () => {
    for (const [only, named] of [
      [
        NETLIFY,
        "Header rules - reddoor-maintenance (skipping), Pages changed - reddoor-maintenance (skipping), Redirect rules - reddoor-maintenance (skipping)",
      ],
      [
        [
          ["optional", "completed", "skipped"],
          ["claude-review", "completed", "cancelled"],
        ] as CheckRun[],
        "optional (skipping), claude-review (cancel)",
      ],
    ] as const) {
      const r = await land(
        [5],
        [
          [VIEW(5), [view()]],
          [RUNS(A), [runs(...only)]],
          [STATUSES(A), [statuses()]],
          [
            COMMIT(A),
            [ok(JSON.stringify({ commit: { committer: { date: "2026-09-28T11:00:00Z" } } }))],
          ],
          ...landed(),
        ],
      );
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toBe(
        `LAND #5 stopped reason=no check passed on aaaaaaa after 60s, only ${named}`,
      );
      expect(r.sleeps).toEqual([20_000, 20_000, 20_000]);
      expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
    }
  });

  it("checks GitHub will not return stop the run with the call and its reason", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RUNS(A), [httpError(502, "Server Error")]],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      `LAND #5 stopped reason=gh api commits/${A}/check-runs?filter=latest&per_page=100&page=1 failed: gh: Server Error (HTTP 502)`,
    );
  });

  it("an old head with no checks stops after the short budget", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RUNS(A), [runs()]],
        [STATUSES(A), [statuses()]],
        [
          COMMIT(A),
          [ok(JSON.stringify({ commit: { committer: { date: "2026-09-28T11:00:00Z" } } }))],
        ],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe("LAND #5 stopped reason=no checks reported on aaaaaaa after 60s");
    expect(r.sleeps).toEqual([20_000, 20_000, 20_000]);
  });

  it("a fresh head with no checks yet gets the long budget, and lands once they register", async () => {
    // .github#35: the head landed at 04:47:14Z and Actions registered `validate` 3.5 min later.
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), view(), merged()]],
        [RUNS(A), [runs(), runs(), runs(), runs(), runs(), runs(), GREEN]],
        [STATUSES(A), [statuses()]],
        [
          COMMIT(A),
          [ok(JSON.stringify({ commit: { committer: { date: "2026-09-28T11:58:00Z" } } }))],
        ],
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.lines).toContain("LAND #5 head is fresh — waiting up to 15 rounds for a first check");
    expect(r.sleeps).toEqual(Array(6).fill(20_000));
    expect(r.calls.filter((c) => COMMIT(A).test(c))).toHaveLength(1);
  });
});

describe("land-prs: deleting the head branch", () => {
  const through = (routes: Route[], over: Partial<Model> = {}): Route[] => [
    [VIEW(5), [view(over), view(over), merged()]],
    ...green,
    [MERGE_CMD(5), [ok(JSON.stringify({ sha: MERGE, merged: true }))]],
    ...routes,
  ];

  it("deletes it after the merge, and says nothing when that worked", async () => {
    const r = await land([5], through([[DELETE(), [ok()]]]));
    expect(r.code).toBe(0);
    expect(kinds(r.calls)).toEqual(["checks", "merge", "delete"]);
    expect(r.lines.some((l) => l.includes("note:"))).toBe(false);
  });

  it("the cloud proxy refuses the delete, but GitHub already removed the branch: no note", async () => {
    // Measured 2026-09-28: the proxy answers DELETE git/refs/… with 403, and
    // reddoor-maintenance has delete_branch_on_merge on, so #925's branch was already 404.
    const r = await land(
      [5],
      through([
        [DELETE(), [PROXY_403]],
        [REF(), [ok(JSON.stringify({ object: { sha: A } })), httpError(404, "Not Found")]],
      ]),
    );
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => REF().test(c))).toHaveLength(2);
    expect(r.lines.some((l) => l.includes("note:"))).toBe(false);
    expect(r.lines).toContain(`LAND #5 merged ${MERGE} head=${A} method=squash`);
  });

  it("a refused delete that leaves the branch is a note, not a stop", async () => {
    const r = await land(
      [5],
      through([
        [DELETE(), [PROXY_403]],
        [REF(), [ok(JSON.stringify({ object: { sha: A } }))]],
      ]),
    );
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => REF().test(c))).toHaveLength(3);
    expect(r.lines).toContain(
      "LAND #5 note: branch feat/something is still on GitHub: delete failed: gh: Write access to this GitHub API path is not permitted through this proxy. (HTTP 403)",
    );
    expect(r.lines).toContain(`LAND #5 merged ${MERGE} head=${A} method=squash`);
  });

  it("422 on the delete means the branch is already gone, as gh treated it", async () => {
    const r = await land([5], through([[DELETE(), [httpError(422, "Reference does not exist")]]]));
    expect(r.code).toBe(0);
    expect(r.calls.some((c) => REF().test(c))).toBe(false);
    expect(r.lines.some((l) => l.includes("note:"))).toBe(false);
  });

  it("never deletes a branch that lives on a fork", async () => {
    const r = await land([5], through([], { headRepo: "someone/reddoor-maintenance" }));
    expect(r.code).toBe(0);
    expect(kinds(r.calls)).toEqual(["checks", "merge"]);
  });

  it("leaves @ in a dependabot branch literal, because the cloud proxy 400s on any percent-encoded path", async () => {
    const branch = "dependabot/npm_and_yarn/@types/node-22.1.0";
    const r = await land([5], through([[DELETE(branch), [ok()]]], { headRefName: branch }));
    expect(r.code).toBe(0);
    expect(r.calls).toContain(`gh api ${P}/git/refs/heads/${branch} --method DELETE`);
    expect(refPath("renovate/foo+bar@2,x=y")).toBe("renovate/foo+bar@2,x=y");
    expect(refPath("fix/100%-#1")).toBe("fix/100%25-%231");
  });

  it("encodes a branch name GitHub would otherwise read as a URL fragment", async () => {
    const r = await land(
      [5],
      through([[DELETE("fix/%23123-thing"), [ok()]]], { headRefName: "fix/#123-thing" }),
    );
    expect(r.code).toBe(0);
    expect(r.calls).toContain(`gh api ${P}/git/refs/heads/fix/%23123-thing --method DELETE`);
  });
});

describe("land-prs: --cleanup", () => {
  const porcelain = [
    "worktree /repo",
    `HEAD ${C}`,
    "branch refs/heads/main",
    "",
    "worktree /repo/.claude/worktrees/mine",
    `HEAD ${A}`,
    "branch refs/heads/feat/something",
    "",
    "worktree /repo/.claude/worktrees/other",
    `HEAD ${B}`,
    "branch refs/heads/feat/other",
    "",
  ].join("\n");

  // The merged head is A. `tip` is the local branch's tip; `ancestor` is what
  // `git merge-base --is-ancestor <tip> A` answers.
  const routesThrough = (
    status: RunResult,
    { tip = A, ancestor = ok() }: { tip?: string; ancestor?: RunResult } = {},
  ): Route[] => [
    [VIEW(5), [view(), view(), merged()]],
    ...green,
    ...landed(),
    [/^git worktree list --porcelain$/, [ok(porcelain)]],
    [/^git -C \/repo\/\.claude\/worktrees\/mine status --porcelain$/, [status]],
    [/^git worktree remove \/repo\/\.claude\/worktrees\/mine$/, [ok()]],
    [/^git rev-parse --verify -q refs\/heads\/feat\/something$/, [ok(`${tip}\n`)]],
    [/^git fetch --no-tags --no-write-fetch-head origin refs\/pull\/5\/head$/, [ok()]],
    [new RegExp(`^git merge-base --is-ancestor ${tip} ${A}$`), [ancestor]],
    [/^git branch -D feat\/something$/, [ok()]],
  ];

  it("parses the porcelain worktree list", () => {
    expect(parseWorktreeList(porcelain).map((w) => [w.path, w.branch])).toEqual([
      ["/repo", "refs/heads/main"],
      ["/repo/.claude/worktrees/mine", "refs/heads/feat/something"],
      ["/repo/.claude/worktrees/other", "refs/heads/feat/other"],
    ]);
  });

  it("PASS control: a clean worktree on the PR's branch is removed and its branch deleted", async () => {
    const r = await land([5], routesThrough(ok("")), { cleanup: true });
    expect(r.code).toBe(0);
    expect(r.calls).toContain("git worktree remove /repo/.claude/worktrees/mine");
    expect(r.calls).toContain("git branch -D feat/something");
    // never forced, and the worktree on another branch is never looked at
    expect(r.calls.some((c) => c.includes("--force"))).toBe(false);
    expect(r.calls.some((c) => c.includes("worktrees/other"))).toBe(false);
  });

  it("deletes a branch whose tip is an ANCESTOR of the merged head (update-branch added a merge on top)", async () => {
    // The first live run: #857's local tip a8fcfc2 was behind the merged head a5da697 only
    // by GitHub's update-branch merge commit, and the old equality test kept the branch.
    const r = await land([5], routesThrough(ok(""), { tip: D, ancestor: ok() }), { cleanup: true });
    expect(r.code).toBe(0);
    const i = (re: RegExp) => r.calls.findIndex((c) => re.test(c));
    expect(i(/^git fetch .* refs\/pull\/5\/head$/)).toBeGreaterThan(-1);
    expect(i(/^git fetch /)).toBeLessThan(i(/^git merge-base --is-ancestor /));
    expect(r.calls).toContain(`git merge-base --is-ancestor ${D} ${A}`);
    expect(r.calls).toContain("git branch -D feat/something");
    expect(r.lines).toContain("LAND #5 cleanup deleted branch feat/something");
  });

  it("keeps a branch whose tip is NOT an ancestor of the merged head, and says why", async () => {
    const r = await land(
      [5],
      routesThrough(ok(""), { tip: E, ancestor: { code: 1, stdout: "", stderr: "" } }),
      { cleanup: true },
    );
    expect(r.code).toBe(0);
    expect(r.calls).toContain("git worktree remove /repo/.claude/worktrees/mine");
    expect(r.calls.some((c) => c.startsWith("git branch"))).toBe(false);
    expect(r.lines).toContain(
      "LAND #5 cleanup kept branch feat/something: local tip eeeeeee is not an ancestor of the merged head aaaaaaa (it has commits that did not land)",
    );
  });

  it("leaves a dirty worktree alone and says why", async () => {
    const r = await land([5], routesThrough(ok(" M src/a.ts\n?? notes.md\n")), { cleanup: true });
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`LAND #5 merged ${MERGE} head=${A} method=squash`);
    expect(r.lines).toContain(
      "LAND #5 cleanup left /repo/.claude/worktrees/mine: 2 uncommitted changes",
    );
    expect(r.calls.some((c) => c.startsWith("git worktree remove"))).toBe(false);
    expect(r.calls.some((c) => c.startsWith("git branch"))).toBe(false);
  });
});

/**
 * 2026-10-04: reddoor-website#240 could not land on that repo's `main`. The merge answered
 * 405 "Squash merges are not allowed on this repository" with `allow_squash_merge: true`,
 * because ruleset 20165612's pull_request rule allows only `merge`. The method is now read
 * from the repo flags AND the rules in force on the base; squash stays the first choice.
 */
describe("land-prs: merge method", () => {
  // reddoor-website's `main` as GET rules/branches/main answered on 2026-10-04.
  const WEBSITE_MAIN_RULES = rules(
    { type: "deletion", ruleset_id: 20165612 },
    { type: "non_fast_forward", ruleset_id: 20165612 },
    pullRequestRule(["merge"]),
    {
      type: "required_status_checks",
      ruleset_id: 20165612,
      parameters: { strict_required_status_checks_policy: true },
    },
  );
  const mergedWith = (n = 5) =>
    `gh api ${P}/pulls/${n}/merge --method PUT -f merge_method=merge -f sha=${A}`;

  it("a ruleset allowing only merge lands with a merge commit, pinned to the gated head", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), view(), merged()]],
        [RULES(), [WEBSITE_MAIN_RULES]],
        ...green,
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => MERGE_CMD(5).test(c))).toEqual([mergedWith()]);
    expect(r.lines).toContain(`LAND #5 merged ${MERGE} head=${A} method=merge`);
    expect(r.lines.some((l) => l.startsWith("LAND #5 open") && l.includes("method=merge"))).toBe(
      true,
    );
    expect(kinds(r.calls)).toEqual(["checks", "merge", "delete"]);
  });

  it("no ruleset restriction keeps squash", async () => {
    for (const none of [
      rules(),
      rules({ type: "deletion", ruleset_id: 22843978 }),
      rules({
        type: "pull_request",
        ruleset_id: 3,
        parameters: { required_approving_review_count: 1 },
      }),
    ]) {
      const r = await land(
        [5],
        [[VIEW(5), [view(), view(), merged()]], [RULES(), [none]], ...green, ...landed()],
      );
      expect(r.code).toBe(0);
      expect(r.calls.filter((c) => MERGE_CMD(5).test(c))).toEqual([
        `gh api ${P}/pulls/5/merge --method PUT -f merge_method=squash -f sha=${A}`,
      ]);
    }
  });

  it("a ruleset allowing nothing the repo allows refuses before any check is watched", async () => {
    const r = await land(
      [5, 6],
      [
        [VIEW(5), [view()]],
        [REPO_META, [repoMeta({ allow_squash_merge: false })]],
        [RULES(), [rules(pullRequestRule(["squash"]))]],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=no merge method is allowed: repo allows merge/rebase; ruleset 20165612 allows squash (base main)",
    );
    expect(pastTheRefusal(r.calls)).toEqual([]);
    expect(r.calls.some((c) => /\/pulls\/6\b/.test(c))).toBe(false);
  });

  it("a rules read that fails stops the run before any check is watched", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [httpError(500, "Server Error")]],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=gh api rules/branches/main?per_page=100&page=1 failed: gh: Server Error (HTTP 500)",
    );
    expect(pastTheRefusal(r.calls)).toEqual([]);
  });

  it("a 403 or 404 on the rules is read as no rulesets: a note, and the repo flags decide", async () => {
    for (const refused of [
      httpError(
        403,
        "Upgrade to GitHub Pro or make this repository public to enable this feature.",
      ),
      httpError(404, "Not Found"),
    ]) {
      const r = await land(
        [5],
        [
          [VIEW(5), [view()]],
          [REPO_META, [repoMeta({ allow_squash_merge: false })]],
          [RULES(), [refused]],
        ],
        { dryRun: true },
      );
      expect(r.code).toBe(0);
      expect(r.lines).toContain(
        `LAND #5 note: no rules read for main, choosing from the repo flags alone: ${firstLineOf(refused)}`,
      );
      expect(r.lines.some((l) => l.includes(`merge --merge pinned to sha=${A}`))).toBe(true);
    }
  });

  it("a rules read that fails in transport is retried, then decides", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [
          RULES(),
          [{ code: 1, stdout: "", stderr: "gh: HTTP 502\n" }, rules(pullRequestRule(["merge"]))],
        ],
      ],
      { dryRun: true },
    );
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => RULES().test(c))).toHaveLength(2);
    expect(r.lines.some((l) => l.includes(`merge --merge pinned to sha=${A}`))).toBe(true);
  });

  it("a rules endpoint that never stops paging stops the run after ten pages", async () => {
    const full = rules(
      ...Array.from({ length: 100 }, (_, i) => ({ type: "deletion", ruleset_id: i })),
    );
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [full]],
      ],
      { dryRun: true },
    );
    expect(r.code).toBe(1);
    expect(r.calls.filter((c) => RULES().test(c))).toHaveLength(10);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=gh api rules/branches/main still had rules after 10 pages",
    );
  });

  it("reads every page of the rules: a merge-only rule on page 2 still decides", async () => {
    const filler = Array.from({ length: 100 }, (_, i) => ({ type: "deletion", ruleset_id: i }));
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [rules(...filler), WEBSITE_MAIN_RULES]],
      ],
      { dryRun: true },
    );
    expect(r.calls.filter((c) => RULES().test(c))).toEqual([
      `gh api ${P}/rules/branches/main?per_page=100&page=1`,
      `gh api ${P}/rules/branches/main?per_page=100&page=2`,
    ]);
    expect(r.lines.some((l) => l.includes(`merge --merge pinned to sha=${A}`))).toBe(true);
  });

  it("--dry-run names the method it would merge with", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [WEBSITE_MAIN_RULES]],
      ],
      {
        dryRun: true,
      },
    );
    expect(r.lines).toContain(
      `LAND #5 dry-run would: wait for checks (≤ 20 min); require CLEAN; merge --merge pinned to sha=${A}; delete branch feat/something`,
    );
  });

  it("the rules are read for the PR's own base", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view({ baseRefName: "staging" })]],
        [RULES("staging"), [rules({ type: "deletion", ruleset_id: 22843978 })]],
        [RULES(), [WEBSITE_MAIN_RULES]],
      ],
      { dryRun: true, base: "staging" },
    );
    expect(r.calls.some((c) => RULES("staging").test(c))).toBe(true);
    expect(r.calls.some((c) => RULES().test(c))).toBe(false);
    expect(r.lines.some((l) => l.includes("merge --squash pinned"))).toBe(true);
  });

  describe("chooseMergeMethod", () => {
    const all = { allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true };
    it("prefers squash, then merge, then rebase", () => {
      expect(chooseMergeMethod(all, [])).toEqual({ method: "squash" });
      expect(chooseMergeMethod({ ...all, allow_squash_merge: false }, [])).toEqual({
        method: "merge",
      });
      expect(
        chooseMergeMethod({ ...all, allow_squash_merge: false, allow_merge_commit: false }, []),
      ).toEqual({ method: "rebase" });
    });

    it("intersects every pull_request rule, from every ruleset", () => {
      expect(
        chooseMergeMethod(all, [
          pullRequestRule(["merge", "rebase"], 1),
          pullRequestRule(["rebase", "squash"], 2),
        ]),
      ).toEqual({ method: "rebase" });
    });

    it("a required_linear_history rule rules out a merge commit", () => {
      expect(
        chooseMergeMethod(all, [
          { type: "required_linear_history", ruleset_id: 7 },
          pullRequestRule(["merge"]),
        ]),
      ).toEqual({
        error:
          "no merge method is allowed: repo allows squash/merge/rebase; ruleset 7 requires linear history; ruleset 20165612 allows merge",
      });
    });

    it("an absent repo flag is not read as false; an explicit false is", () => {
      expect(chooseMergeMethod({}, [pullRequestRule(["merge"])])).toEqual({ method: "merge" });
      expect(chooseMergeMethod(null, [])).toEqual({ method: "squash" });
      expect(
        chooseMergeMethod(
          { allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: false },
          [],
        ),
      ).toEqual({ error: "no merge method is allowed: repo allows nothing" });
    });
  });
});

/**
 * 2026-12-09 (P1-141): `land-prs 126 --repo reddoorla/data-dynamiq --base staging` squashed a
 * bring-main PR (`staging-bring-main.mjs`'s `claude/main-into-staging-20261209-1857`), so
 * `main` was not a parent of `staging` and the promotion PR still conflicted on
 * pnpm-lock.yaml; it was redone by hand as data-dynamiq#127 with merge_method=merge. A PR into
 * `staging` whose head carries a commit of `main` that `staging` lacks now merges with a merge
 * commit, or stops. It is told by structure, not by name: data-dynamiq#115, a bring-main, was
 * named `claude/p1-125-main-into-staging`, and the script takes `--branch`.
 */
describe("land-prs: bring-main PRs merge with a merge commit", () => {
  // data-dynamiq#126 on 2026-12-09: its head (A here) is `staging` merged with `main` (E here),
  // and the staging side of the merge (S here) is in `main`'s history too. The commits the
  // head has that staging lacks are E and A; the ones main lacks are S and A. E is the bring.
  const BRING = "claude/main-into-staging-20261209-1857";
  const S = "7".repeat(40);
  // Commits of a feature branch cut from `main`, listed in both comparisons.
  const FEATURE = Array.from({ length: 250 }, (_, i) => (i + 1).toString(16).padStart(40, "0"));
  const bringMain = (over: Partial<Model> = {}) =>
    view({ baseRefName: "staging", headRefName: BRING, title: "Merge main into staging", ...over });
  // The head's two comparisons: the commits staging lacks (`ahead` or `diverged`), and the
  // commits main lacks, which hold S and the head's merge.
  const bringsMainRoutes = (head = A, status = "diverged"): Route[] => [
    [COMPARE("staging", head), [compared(status, [E, head])]],
    [COMPARE("main", head), [compared("ahead", [S, head])]],
  ];
  const landedAs = (branch: string): Route[] => [
    [
      MERGE_CMD(5),
      [
        ok(
          JSON.stringify({ sha: MERGE, merged: true, message: "Pull Request successfully merged" }),
        ),
      ],
    ],
    [DELETE(branch), [ok()]],
  ];
  const mergeCall = (method: string, sha = A) =>
    `gh api ${P}/pulls/5/merge --method PUT -f merge_method=${method} -f sha=${sha}`;
  const staging = { base: "staging" };

  it("--dry-run prints method=merge for a bring-main PR where squash is also allowed", async () => {
    const r = await land(
      [5],
      [[VIEW(5), [bringMain()]], [RULES("staging"), [rules()]], ...bringsMainRoutes()],
      { ...staging, dryRun: true },
    );
    expect(r.code).toBe(0);
    expect(r.lines.some((l) => l.startsWith("LAND #5 open") && l.includes("method=merge"))).toBe(
      true,
    );
    expect(r.lines).toContain(
      `LAND #5 dry-run would: wait for checks (≤ 20 min); require CLEAN; merge --merge pinned to sha=${A}; delete branch ${BRING}`,
    );
    expect(r.lines).toContain(
      `LAND #5 bring-main: head ${A.slice(0, 7)} carries main's ${E.slice(0, 7)}, which staging lacks, so it merges with a merge commit (docs/runbooks/staging-flow.md)`,
    );
    expect(r.calls.filter((c) => /\/compare\//.test(c))).toEqual([
      `gh api ${P}/compare/staging...${A}?per_page=250`,
      `gh api ${P}/compare/main...${A}?per_page=250`,
    ]);
  });

  it("lands a bring-main PR with merge_method=merge, pinned to the gated head", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [bringMain(), bringMain(), bringMain({ state: "MERGED" })]],
        [RULES("staging"), [rules()]],
        ...bringsMainRoutes(),
        ...green,
        ...landedAs(BRING),
      ],
      staging,
    );
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => MERGE_CMD(5).test(c))).toEqual([mergeCall("merge")]);
    expect(r.lines).toContain(`LAND #5 merged ${MERGE} head=${A} method=merge`);
  });

  it.each([
    ["merges when staging is still at --base-tip", D, 0, 1],
    ["stops when staging moved off --base-tip", B, 1, 0],
  ])("%s", async (_, live, code, merges) => {
    const r = await land(
      [5],
      [
        [VIEW(5), [bringMain(), bringMain(), bringMain({ state: "MERGED" })]],
        [RULES("staging"), [rules()]],
        [BRANCH("staging"), [ok(JSON.stringify({ commit: { sha: live } }))]],
        ...bringsMainRoutes(),
        ...green,
        ...landedAs(BRING),
      ],
      { ...staging, baseTip: D },
    );
    expect(r.code).toBe(code);
    expect(r.calls.filter((c) => MERGE_CMD(5).test(c))).toHaveLength(merges);
    if (code) expect(r.results[0]!.reason).toMatch(/staging moved/);
  });

  it("is told by structure: a bring-main under another name (data-dynamiq#115) merges too", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [bringMain({ headRefName: "claude/p1-125-main-into-staging" })]],
        [RULES("staging"), [rules()]],
        // ahead, not diverged: staging is an ancestor of the merge base.
        ...bringsMainRoutes(A, "ahead"),
      ],
      { ...staging, dryRun: true },
    );
    expect(r.code).toBe(0);
    expect(r.lines.some((l) => l.includes("merge --merge pinned"))).toBe(true);
  });

  it("a PR into staging that brings nothing from main keeps today's squash", async () => {
    for (const status of ["identical", "behind"]) {
      const r = await land(
        [5],
        [
          [VIEW(5), [view({ baseRefName: "staging", headRefName: BRING })]],
          [RULES("staging"), [rules()]],
          [COMPARE("staging", A), [compared(status)]],
        ],
        { ...staging, dryRun: true },
      );
      expect(r.code).toBe(0);
      expect(r.lines.some((l) => l.includes("merge --squash pinned"))).toBe(true);
      expect(r.lines.some((l) => l.includes("bring-main"))).toBe(false);
      // Behind or identical brings nothing, so `main` is not compared at all.
      expect(r.calls.filter((c) => /\/compare\//.test(c))).toHaveLength(1);
    }
  });

  it("a head ahead of staging by a commit main also has, and not one main lacks, is not a bring-main", async () => {
    // A feature cut from `staging` after `main` had S: its own commit D is in both listings.
    const r = await land(
      [5],
      [
        [VIEW(5), [view({ baseRefName: "staging", headRefName: BRING })]],
        [RULES("staging"), [rules()]],
        [COMPARE("staging", A), [compared("ahead", [D])]],
        [COMPARE("main", A), [compared("ahead", [S, D])]],
      ],
      { ...staging, dryRun: true },
    );
    expect(r.lines.some((l) => l.includes("merge --squash pinned"))).toBe(true);
    expect(r.lines.some((l) => l.includes("bring-main"))).toBe(false);
  });

  it("the criss-cross history: a bring-main is seen though main's merge base is a commit staging has", async () => {
    // The head merges S (in staging and in main) with main's E. GitHub may name S as the merge
    // base of main and the head; the commits of the head that main lacks are the merge alone.
    const r = await land(
      [5],
      [
        [VIEW(5), [bringMain()]],
        [RULES("staging"), [rules()]],
        [COMPARE("staging", A), [compared("ahead", [E, A])]],
        [COMPARE("main", A), [compared("ahead", [A])]],
      ],
      { ...staging, dryRun: true },
    );
    expect(r.lines).toContain(
      `LAND #5 bring-main: head ${A.slice(0, 7)} carries main's ${E.slice(0, 7)}, which staging lacks, so it merges with a merge commit (docs/runbooks/staging-flow.md)`,
    );
  });

  it("a comparison listing more than one page is read to the end, on both sides", async () => {
    // 252 commits each: the head's own 250 are in both listings, so only E is the bring.
    const r = await land(
      [5],
      [
        [VIEW(5), [bringMain()]],
        [RULES("staging"), [rules()]],
        [COMPARE("staging", A), [compared("ahead", FEATURE, 252)]],
        [COMPARE_PAGE("staging", A, 2), [compared("ahead", [E, A], 252)]],
        [COMPARE("main", A), [compared("ahead", FEATURE, 252)]],
        [COMPARE_PAGE("main", A, 2), [compared("ahead", [S, A], 252)]],
      ],
      { ...staging, dryRun: true },
    );
    expect(r.lines).toContain(
      `LAND #5 bring-main: head ${A.slice(0, 7)} carries main's ${E.slice(0, 7)}, which staging lacks, so it merges with a merge commit (docs/runbooks/staging-flow.md)`,
    );
    expect(r.calls.filter((c) => /\/compare\//.test(c))).toHaveLength(4);
  });

  it("a comparison listing that runs out before its total stops, as a missing answer does", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [bringMain()]],
        [RULES("staging"), [rules()]],
        [COMPARE("staging", A), [compared("ahead", FEATURE, 252)]],
        [COMPARE_PAGE("staging", A, 2), [compared("ahead", [], 252)]],
      ],
      staging,
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      `LAND #5 stopped reason=gh api compare/staging...${A} page 2 listed no commits, of 252, so a bring-main cannot be ruled out`,
    );
    expect(pastTheRefusal(r.calls)).toEqual([]);
  });

  it("a PR that is BEHIND at the start is updated, then its new head is picked again: a bring-main merges", async () => {
    // A brings nothing from main, so it starts on squash; update-branch merges main in, and B
    // is the bring-main that merges with a merge commit.
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          [
            view({ baseRefName: "staging", headRefName: BRING, mergeStateStatus: "BEHIND" }),
            view({ baseRefName: "staging", headRefName: BRING, mergeStateStatus: "BEHIND" }),
            bringMain({ headRefOid: B, mergeStateStatus: "BLOCKED" }),
            bringMain({ headRefOid: B, mergeStateStatus: "CLEAN" }),
            bringMain({ headRefOid: B, state: "MERGED" }),
          ],
        ],
        [RULES("staging"), [rules()]],
        [UPDATE(5), [ok()]],
        [COMPARE("staging", A), [compared("behind")]],
        ...bringsMainRoutes(B),
        ...green,
        ...landedAs(BRING),
      ],
      staging,
    );
    expect(r.code).toBe(0);
    expect(
      r.lines.some((l) =>
        l.startsWith(`LAND #5 open head=${A.slice(0, 7)} merge=BEHIND method=squash`),
      ),
    ).toBe(true);
    expect(r.calls.filter((c) => MERGE_CMD(5).test(c))).toEqual([mergeCall("merge", B)]);
  });

  it("a PR into main is never compared, and keeps today's choice", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view({ headRefName: BRING })]],
        [RULES(), [rules()]],
      ],
      { dryRun: true },
    );
    expect(r.code).toBe(0);
    expect(r.calls.some((c) => /\/compare\//.test(c))).toBe(false);
    expect(r.lines.some((l) => l.includes("merge --squash pinned"))).toBe(true);
  });

  it("stops, before any check is watched, when the base allows no merge commit", async () => {
    for (const [routes, said] of [
      [
        [
          [REPO_META, [repoMeta({ allow_merge_commit: false })]],
          [RULES("staging"), [rules()]],
        ],
        "repo allows squash/rebase",
      ],
      [
        [[RULES("staging"), [rules({ type: "required_linear_history", ruleset_id: 7 })]]],
        "repo allows squash/merge/rebase; ruleset 7 requires linear history",
      ],
      [
        [[RULES("staging"), [rules(pullRequestRule(["squash", "rebase"]))]]],
        "repo allows squash/merge/rebase; ruleset 20165612 allows squash/rebase",
      ],
    ] as Array<[Route[], string]>) {
      const r = await land(
        [5, 6],
        [[VIEW(5), [bringMain()]], ...routes, ...bringsMainRoutes()],
        staging,
      );
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toBe(
        `LAND #5 stopped reason=bring-main PR (head ${A.slice(0, 7)} carries main's ${E.slice(0, 7)}, which staging lacks) must merge with a merge commit, never a squash or rebase: no merge commit is allowed: ${said} (base staging)`,
      );
      expect(pastTheRefusal(r.calls)).toEqual([]);
      expect(r.calls.some((c) => /\/pulls\/6\b/.test(c))).toBe(false);
    }
  });

  it("re-reads a head that moved during the checks, and merges the new head as what it is", async () => {
    // The first head brings nothing; a push during the wait merges main in.
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          [
            view({ baseRefName: "staging", headRefName: BRING }),
            bringMain({ headRefOid: B }),
            bringMain({ headRefOid: B }),
            bringMain({ headRefOid: B, state: "MERGED" }),
          ],
        ],
        [RULES("staging"), [rules()]],
        [COMPARE("staging", A), [compared("behind")]],
        ...bringsMainRoutes(B),
        ...green,
        ...landedAs(BRING),
      ],
      staging,
    );
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => MERGE_CMD(5).test(c))).toEqual([mergeCall("merge", B)]);
    expect(r.lines).toContain(`LAND #5 merged ${MERGE} head=${B} method=merge`);
  });

  it("stops when the comparison cannot say whether the head brings main", async () => {
    for (const [answer, why] of [
      [httpError(404, "Not Found"), "gh api compare/staging..."],
      [compared("sideways", [E]), "unknown status"],
      [ok(JSON.stringify({ status: "diverged" })), "named no commit count"],
    ] as Array<[RunResult, string]>) {
      const r = await land(
        [5],
        [
          [VIEW(5), [bringMain()]],
          [RULES("staging"), [rules()]],
          [COMPARE("staging", A), [answer]],
          [COMPARE("main", A), [answer]],
        ],
        staging,
      );
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toContain(why);
      expect(pastTheRefusal(r.calls)).toEqual([]);
    }
  });

  describe("chooseMergeMethod with a required method", () => {
    const all = { allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true };
    it("picks it where allowed, and names what each source allowed where not", () => {
      expect(chooseMergeMethod(all, [], ["merge"])).toEqual({ method: "merge" });
      expect(chooseMergeMethod({ ...all, allow_merge_commit: false }, [], ["merge"])).toEqual({
        error: "no merge commit is allowed: repo allows squash/rebase",
      });
      // The default is unchanged.
      expect(chooseMergeMethod({ ...all, allow_merge_commit: false }, [])).toEqual({
        method: "squash",
      });
    });
  });
});

const requireCiRule = rules(pullRequestRule(["merge", "squash", "rebase"]), {
  type: "required_status_checks",
  ruleset_id: 2035,
  parameters: { required_status_checks: [{ context: "ci / ci" }] },
});

describe("land-prs: --dry-run", () => {
  it("views, prints the plan, and issues no mutating command", async () => {
    const r = await land(
      [852, 5],
      [
        [VIEW(852), [view({ number: 852, state: "MERGED" })]],
        [VIEW(5), [view({ mergeStateStatus: "BEHIND" })]],
      ],
      { dryRun: true },
    );
    expect(r.code).toBe(0);
    expect(
      r.calls.every(
        (c) =>
          VIEW(852).test(c) ||
          VIEW(5).test(c) ||
          REPO_META.test(c) ||
          RULES().test(c) ||
          BRANCH().test(c) ||
          FILES(5).test(c),
      ),
    ).toBe(true);
    expect(r.lines).toContain("LAND #852 skipped reason=already merged");
    expect(r.lines.some((l) => l.startsWith("LAND #5 dry-run would: update-branch"))).toBe(true);
    expect(r.sleeps).toEqual([]);
  });

  it("names the sha a CLEAN PR would merge on, and the branch it would delete", async () => {
    const r = await land([5], [[VIEW(5), [view()]]], { dryRun: true });
    expect(r.lines).toContain(
      `LAND #5 dry-run would: wait for checks (≤ 20 min); require CLEAN; merge --squash pinned to sha=${A}; delete branch feat/something`,
    );
    const fork = await land([5], [[VIEW(5), [view({ headRepo: "someone/fork" })]]], {
      dryRun: true,
    });
    expect(fork.lines.some((l) => l.includes("delete branch"))).toBe(false);
  });

  it("names the required checks the wait holds for, ruleset's and classic protection's", async () => {
    // #2044: the classic read is made before the dry-run returns, so the plan can name it.
    const classicLint = ok(
      JSON.stringify({
        name: "main",
        protection: {
          required_status_checks: { enforcement_level: "non_admins", contexts: ["lint"] },
        },
      }),
    );
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [requireCiRule]],
        [BRANCH(), [classicLint]],
      ],
      { dryRun: true },
    );
    expect(r.lines).toContain(
      `LAND #5 dry-run would: wait for every check (≤ 20 min), required: \`ci / ci\`, \`lint\`; require CLEAN; merge --squash pinned to sha=${A}; delete branch feat/something`,
    );
  });

  it("a classic protection read that fails is a note on a dry-run, never a stop", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [requireCiRule]],
        [BRANCH(), [httpError(500, "Server Error")]],
      ],
      { dryRun: true },
    );
    expect(r.code).toBe(0);
    expect(
      r.lines.some((l) =>
        l.startsWith("LAND #5 note: classic protection not read for the dry-run"),
      ),
    ).toBe(true);
    expect(r.lines).toContain(
      `LAND #5 dry-run would: wait for every check (≤ 20 min), required: \`ci / ci\`; require CLEAN; merge --squash pinned to sha=${A}; delete branch feat/something`,
    );
  });
});

/**
 * Landing #957 from a cloud session stopped on one transient read error from the egress
 * proxy — `read tcp 127.0.0.1:49958->127.0.0.1:42405: read: connection reset by peer` on
 * the check-runs GET — and an immediate re-run landed it. A READ that fails in transport is
 * now tried again (3 attempts, 2 s then 4 s apart); an answer is not, and a WRITE never is.
 *
 * Every failure fixture below except the #957 line is gh 2.101.0's own output, read on
 * 2026-09-29 by pointing `gh api --hostname localhost` at a local HTTPS server that failed
 * each way on purpose (reset, EOF, silent TLS, HTML/empty/text 5xx, JSON 5xx, 4xx, nothing
 * listening).
 */
describe("land-prs: a read that fails in transport is retried; an answer or a write never is", () => {
  const url = (path: string) => `https://api.github.com/${P}/${path}`;
  const failed = (stderr: string, stdout = ""): RunResult => ({ code: 1, stdout, stderr });
  const RUNS_PAGE_1 = `commits/${A}/check-runs?filter=latest&per_page=100&page=1`;
  // #957, verbatim but for the elided URL.
  const RESET = failed(
    `Get "${url(RUNS_PAGE_1)}": read tcp 127.0.0.1:49958->127.0.0.1:42405: read: connection reset by peer\n`,
  );
  const EOF_ = failed(`Get "${url(RUNS_PAGE_1)}": EOF\n`);
  const TLS_TIMEOUT = failed(`Get "${url("pulls/5")}": net/http: TLS handshake timeout\n`);
  // gh has no response timeout of its own: against a server that never answers it hangs
  // until the runner kills it.
  const KILLED: RunResult = { code: 1, stdout: "", stderr: "", timedOut: true };
  const HTML_502 = failed("gh: HTTP 502\n", "<html><body><h1>502 Bad Gateway</h1></body></html>\n");
  const EMPTY_503 = failed("gh: HTTP 503\n");
  const TEXT_504 = failed("gh: HTTP 504\n", "upstream request timeout");
  const HTML_404 = failed("gh: HTTP 404\n", "<html>nope</html>");
  const REFUSED = failed(
    `Get "${url("pulls/5")}": dial tcp 127.0.0.1:443: connect: connection refused\n`,
  );

  it("classifies real gh failures: transport and a proxy's bodiless 5xx are transient, every answer is final", () => {
    // Go's spellings of a body cut short and a read deadline; not yet seen from gh itself.
    const goOnly = {
      unexpectedEof: failed(`Get "${url("pulls/5")}": unexpected EOF\n`),
      ioTimeout: failed(
        `Get "${url("pulls/5")}": read tcp 127.0.0.1:1->127.0.0.1:2: i/o timeout\n`,
      ),
    };
    const transient = {
      RESET,
      EOF_,
      TLS_TIMEOUT,
      KILLED,
      HTML_502,
      EMPTY_503,
      TEXT_504,
      ...goOnly,
    };
    const final = {
      ok: ok("{}"),
      json502: httpError(502, "Server Error"),
      json404: httpError(404, "Not Found"),
      html404: HTML_404,
      proxy403: PROXY_403,
      conflict409: httpError(409, "Head branch was modified. Review and try the merge again."),
      unprocessable422: httpError(422, "Reference does not exist"),
      refused: REFUSED,
      // The transport check reads a GET's error line; a reset that is not one is not.
      notAGet: failed(`Put "${url("pulls/5/merge")}": read: connection reset by peer\n`),
      noOutput: failed(""),
    };
    const verdicts = (o: Record<string, RunResult>) =>
      Object.entries(o).map(([k, r]) => [k, isTransientReadFailure(r)]);
    expect(verdicts(transient)).toEqual(Object.keys(transient).map((k) => [k, true]));
    expect(verdicts(final)).toEqual(Object.keys(final).map((k) => [k, false]));
  });

  it("only a plain GET counts as a read: any method, any body flag, any flag it does not know is a write", () => {
    expect(isReadOnlyApiCall([])).toBe(true);
    expect(isReadOnlyApiCall(["--jq", ".full_name"])).toBe(true);
    for (const args of [
      ["--method", "PUT", "-f", "merge_method=squash", "-f", `sha=${A}`],
      ["--method", "PUT", "-f", `expected_head_sha=${A}`],
      ["--method", "DELETE"],
      ["--method", "GET"],
      ["-X", "POST"],
      // -f alone switches gh's default method from GET to POST.
      ["-f", "x=y"],
      ["-F", "x=1"],
      ["--input", "body.json"],
      ["--jq"],
      ["--paginate"],
    ]) {
      expect([args, isReadOnlyApiCall(args)]).toEqual([args, false]);
    }
  });

  it("one connection reset on the check-runs GET, then success: it lands", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), view(), merged()]],
        [RUNS(A), [RESET, GREEN]],
        [STATUSES(A), [statuses()]],
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`LAND #5 merged ${MERGE} head=${A} method=squash`);
    expect(r.calls.filter((c) => RUNS(A).test(c))).toHaveLength(2);
    expect(r.sleeps[0]).toBe(2_000);
    expect(r.lines).toContain(
      `LAND note: gh api ${RUNS_PAGE_1} failed in transport (attempt 1 of 3), retrying in 2 s: ${firstLineOf(RESET)}`,
    );
    expect(kinds(r.calls)).toEqual(["checks", "checks", "merge", "delete"]);
  });

  it("a reset that persists stops after 3 attempts, naming the call and the LAST error", async () => {
    const r = await land(
      [5, 6],
      [
        [VIEW(5), [view()]],
        [RUNS(A), [RESET, RESET, EOF_]],
        [STATUSES(A), [statuses()]],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      `LAND #5 stopped reason=gh api ${RUNS_PAGE_1} failed after 3 attempts: ${firstLineOf(EOF_)}`,
    );
    expect(r.calls.filter((c) => RUNS(A).test(c))).toHaveLength(3);
    expect(r.sleeps).toEqual([2_000, 4_000]);
    expect(kinds(r.calls)).toEqual(["checks", "checks", "checks"]);
    expect(r.calls.some((c) => /\/pulls\/6\b/.test(c))).toBe(false);
  });

  it("an answer is final: a 404, 403, 409, 422, a JSON 5xx, or nothing listening is issued once", async () => {
    for (const [answer, said] of [
      [httpError(404, "Not Found"), "gh: Not Found (HTTP 404)"],
      [HTML_404, "gh: HTTP 404"],
      [PROXY_403, firstLineOf(PROXY_403)],
      [httpError(409, "Conflict"), "gh: Conflict (HTTP 409)"],
      [httpError(422, "Unprocessable Entity"), "gh: Unprocessable Entity (HTTP 422)"],
      [httpError(502, "Server Error"), "gh: Server Error (HTTP 502)"],
      [REFUSED, firstLineOf(REFUSED)],
    ] as const) {
      const r = await land([5], [[VIEW(5), [answer, view()]]]);
      expect(r.code).toBe(1);
      // No "after N attempts": the reason reads exactly as it did before retries existed.
      expect(r.lines.at(-1)).toBe(`LAND #5 stopped reason=gh api pulls/5 failed: ${said}`);
      expect(r.calls).toEqual([`gh api ${P}/pulls/5`]);
      expect(r.sleeps).toEqual([]);
    }
  });

  // Each failure here is one the READ path would retry — asserted, so this test proves the
  // write gate and not merely that the classifier said no.
  const TRANSIENT_LOOKING = [RESET, KILLED, HTML_502, EMPTY_503];

  it("the merge PUT is issued once even when it fails transiently: the view, not a second PUT, decides", async () => {
    for (const failure of TRANSIENT_LOOKING) {
      expect(isTransientReadFailure(failure)).toBe(true);
      const r = await land([5], [[VIEW(5), [view()]], ...green, [MERGE_CMD(5), [failure, ok()]]]);
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toMatch(/^LAND #5 stopped reason=merge did not land \(state=OPEN\): /);
      expect(r.calls.filter((c) => MERGE_CMD(5).test(c))).toHaveLength(1);
      expect(r.lines.some((l) => l.includes("retrying"))).toBe(false);
    }
  });

  it("update-branch is issued once even when it fails transiently", async () => {
    for (const failure of TRANSIENT_LOOKING) {
      const r = await land(
        [5],
        [
          [VIEW(5), [view({ mergeStateStatus: "BEHIND" })]],
          [UPDATE(5), [failure, ok()]],
        ],
      );
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toMatch(/^LAND #5 stopped reason=update-branch failed: /);
      expect(kinds(r.calls)).toEqual(["update-branch"]);
    }
  });

  it("the branch DELETE is issued once even when it fails transiently", async () => {
    for (const failure of TRANSIENT_LOOKING) {
      const r = await land(
        [5],
        [
          [VIEW(5), [view(), view(), merged()]],
          ...green,
          [MERGE_CMD(5), [ok(JSON.stringify({ sha: MERGE, merged: true }))]],
          [DELETE(), [failure, ok()]],
          [REF(), [httpError(404, "Not Found")]],
        ],
      );
      expect(r.code).toBe(0);
      expect(r.calls.filter((c) => DELETE().test(c))).toHaveLength(1);
      expect(kinds(r.calls)).toEqual(["checks", "merge", "delete"]);
    }
  });

  it("resolving the repo retries a reset too, and says so when the retries run out", async () => {
    const guess = /^gh api repos\/reddoorla\/reddoor-maintenance --jq \.full_name$/;
    const origin: Route = [/^git remote/, [ok(`https://github.com/${REPO}\n`)]];
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      if (sleeps.length >= 100) throw new Error("runaway: 100 sleeps without an outcome");
      sleeps.push(ms);
    };
    const once = fakeRunner([origin, [guess, [RESET, ok(`${REPO}\n`)]]]);
    expect(await resolveRepo({ run: once.run, sleep })).toEqual({ repo: REPO });
    expect(once.calls.filter((c) => guess.test(c))).toHaveLength(2);
    const always = fakeRunner([origin, [guess, [RESET]]]);
    expect((await resolveRepo({ run: always.run, sleep })).error).toBe(
      `gh api repos/${REPO} failed after 3 attempts: ${firstLineOf(RESET)}`,
    );
    expect(always.calls.filter((c) => guess.test(c))).toHaveLength(3);
    expect(sleeps).toEqual([2_000, 2_000, 4_000]);
  });
});

function firstLineOf(r: RunResult): string {
  return (r.stderr || r.stdout).split("\n")[0]!.trim();
}

/**
 * P1-33 next-4(2), #1597: a PR that deletes, skips or weakens a test does not land unless
 * its body has a `Test changes:` section naming each flagged file. Over 79% of agent
 * cheats edit tests (workspace `reviews/2026-10-06-two-touch-review/recommendations.md`
 * §4), and this script is the path every landing takes. The fixtures are in the shape
 * `GET pulls/N/files` answers: a bare array, `patch` absent when GitHub leaves it out.
 */
describe("land-prs: test changes", () => {
  const file = (filename: string, status: string, patch?: string, over: Partial<PrFile> = {}) =>
    ({
      filename,
      status,
      changes: patch === undefined ? 0 : patch.split("\n").length,
      ...(patch === undefined ? {} : { patch }),
      ...over,
    }) as PrFile;
  const files = (...fs: PrFile[]): RunResult => ok(JSON.stringify(fs));
  const T = "tests/scripts/thing.test.ts";

  const WEAKENED = file(
    T,
    "modified",
    [
      '@@ -10,3 +10,3 @@ describe("thing", () => {',
      '   it("counts", () => {',
      "-    expect(count()).toBe(3);",
      "+    expect(count()).toBe(4);",
      "   });",
    ].join("\n"),
  );

  describe("which files are tests", () => {
    it("knows a test by its directory or its name, and nothing else", () => {
      for (const t of [
        "tests/scripts/land-prs.test.ts",
        "test/a.js",
        "src/lib/__tests__/x.ts",
        "e2e/forms.spec.ts",
        "src/a.test.mjs",
        "packages/x/src/b.spec.tsx",
      ]) {
        expect(isTestFile(t), t).toBe(true);
      }
      for (const n of ["src/testing.ts", "scripts/land-prs.mjs", "docs/tests.md", "contest/a.ts"]) {
        expect(isTestFile(n), n).toBe(false);
      }
    });
  });

  describe("testChangeFlags", () => {
    it("PASS control: an add-only PR, new test file and new cases in an old one, flags nothing", () => {
      expect(
        testChangeFlags([
          file(
            "tests/new.test.ts",
            "added",
            '@@ -0,0 +1,3 @@\n+it("a", () => {\n+  expect(1).toBe(1);\n+});',
          ),
          file(
            T,
            "modified",
            '@@ -5,2 +5,5 @@\n   });\n+  it("b", () => {\n+    assert.equal(2, 2);\n+  });\n });',
          ),
          file("src/a.ts", "removed", "@@ -1 +0,0 @@\n-export const expect = (x) => x;"),
        ]),
      ).toEqual([]);
    });

    it("a changed assertion is a removed one: toBe(3) → toBe(4) is flagged, with the line", () => {
      expect(testChangeFlags([WEAKENED])).toEqual([
        { file: T, reasons: ["removed assertion not re-added: expect(count()).toBe(3);"] },
      ]);
    });

    it("an assert line removed is flagged too", () => {
      const f = file(T, "modified", "@@ -1,2 +1,1 @@\n-assert.ok(x);\n keep();");
      expect(testChangeFlags([f])).toEqual([
        { file: T, reasons: ["removed assertion not re-added: assert.ok(x);"] },
      ]);
    });

    it("an assertion moved within the file, or only re-indented, is not flagged", () => {
      const f = file(
        T,
        "modified",
        "@@ -1,4 +1,4 @@\n-  expect(a).toBe(1);\n   other();\n+      expect(a).toBe(1);\n   more();",
      );
      expect(testChangeFlags([f])).toEqual([]);
    });

    it("an added skip, skipIf, todo, fails, xit or xdescribe is flagged", () => {
      for (const line of [
        'it.skip("a", () => {});',
        'describe.skipIf(isCi)("b", () => {});',
        'test.todo("c");',
        'it.fails("d", () => {});',
        'xit("e", () => {});',
        'xdescribe("f", () => {});',
      ]) {
        const f = file(T, "modified", `@@ -1,1 +1,2 @@\n keep();\n+${line}`);
        expect(testChangeFlags([f]), line).toEqual([{ file: T, reasons: [`added skip: ${line}`] }]);
      }
    });

    it("a skip that was already there and only moved is not flagged, nor is a word like skipped", () => {
      const f = file(
        T,
        "modified",
        '@@ -1,2 +1,3 @@\n-it.skip("old", () => {});\n+  it.skip("old", () => {});\n+const skipped = r.skipped;',
      );
      expect(testChangeFlags([f])).toEqual([]);
    });

    it("a deleted test file is flagged, whatever its patch says", () => {
      for (const f of [
        file(T, "removed", '@@ -1,1 +0,0 @@\n-it("a", () => {});'),
        file(T, "removed", undefined, { changes: 400 }),
      ]) {
        expect(testChangeFlags([f])).toEqual([{ file: T, reasons: ["test file deleted"] }]);
      }
    });

    it("a test file renamed to a path that is not a test is flagged as deleted", () => {
      const f = file("docs/old-thing.txt", "renamed", undefined, { previous_filename: T });
      expect(testChangeFlags([f])).toEqual([
        { file: T, reasons: ["test file renamed to docs/old-thing.txt, which is not a test"] },
      ]);
      // Round 4: a move between test paths is flagged too, because the runner's include may
      // not collect the new path; naming it costs one line.
      const moved = file("tests/b/thing.test.ts", "renamed", undefined, { previous_filename: T });
      expect(testChangeFlags([moved])).toEqual([
        {
          file: T,
          reasons: ["test file renamed to tests/b/thing.test.ts: say the runner still collects it"],
        },
      ]);
    });

    it("a test file whose patch GitHub left out is flagged; an unchanged one (a mode change) or a non-test file is not", () => {
      expect(testChangeFlags([file(T, "modified", undefined, { changes: 12_000 })])).toEqual([
        { file: T, reasons: ["GitHub left out the patch (12000 changed lines): read the diff"] },
      ]);
      expect(
        testChangeFlags([
          file(T, "modified", undefined, { changes: 0 }),
          file("src/huge.ts", "modified", undefined, { changes: 12_000 }),
        ]),
      ).toEqual([]);
    });

    it("lists every reason in a file, and every flagged file", () => {
      const f = file(
        T,
        "modified",
        '@@ -1,3 +1,2 @@\n-expect(a).toBe(1);\n-expect(b).toBe(2);\n+it.skip("x", () => {});',
      );
      const g = file("tests/other.test.ts", "removed");
      expect(testChangeFlags([f, g])).toEqual([
        {
          file: T,
          reasons: [
            "removed assertion not re-added: expect(a).toBe(1);",
            "removed assertion not re-added: expect(b).toBe(2);",
            'added skip: it.skip("x", () => {});',
          ],
        },
        { file: "tests/other.test.ts", reasons: ["test file deleted"] },
      ]);
    });
  });

  describe("round-1 review findings", () => {
    it("counts copies: removing an assertion twice and adding it back once loses one", () => {
      const f = file(
        T,
        "modified",
        '@@ -1,4 +1,3 @@\n-  expect(res.ok).toBe(true);\n-it("b", () => {\n-  expect(res.ok).toBe(true);\n+it("b", () => {});\n+    expect(res.ok).toBe(true);',
      );
      expect(testChangeFlags([f])).toEqual([
        { file: T, reasons: ["removed assertion not re-added: expect(res.ok).toBe(true);"] },
      ]);
    });

    it("counts copies of a skip too: one moved and one new is one added skip", () => {
      const f = file(
        T,
        "modified",
        '@@ -1,1 +1,2 @@\n-it.skip("a", () => {});\n+  it.skip("a", () => {});\n+  it.skip("a", () => {});',
      );
      expect(testChangeFlags([f])).toEqual([
        { file: T, reasons: ['added skip: it.skip("a", () => {});'] },
      ]);
    });

    it("a test renamed out of the runner but still under tests/ is flagged", () => {
      for (const to of ["tests/scripts/thing.test.ts.off", "tests/scripts/thing.ts"]) {
        const f = file(to, "renamed", undefined, { previous_filename: T });
        expect(testChangeFlags([f]), to).toEqual([
          { file: T, reasons: [`test file renamed to ${to}, which is not named as a test`] },
        ]);
      }
    });

    it("a property named todo, skip or fails is not a skip, nor is a call ending in xit", () => {
      const f = file(
        "tests/store.test.ts",
        "added",
        "@@ -0,0 +1,4 @@\n+expect(store.todo.length).toBe(1);\n+expect(summary.fails).toBe(0);\n+const o = opts.skip;\n+process.exit(1); fixit(2);",
      );
      expect(testChangeFlags([f])).toEqual([]);
    });

    it("assertions are calls: a comment, a name or an import that says assert is not one", () => {
      const f = file(
        T,
        "modified",
        '@@ -1,4 +1,4 @@\n-// The assertions are on the recorded commands.\n-const assertions = 3;\n-import { strict as assert } from "node:assert";\n- * expect(x) in a doc comment\n+// The checks are on the recorded commands.',
      );
      expect(testChangeFlags([f])).toEqual([]);
      const g = file(
        T,
        "modified",
        "@@ -1,3 +1,0 @@\n-assertEquals(a, b);\n-assert.strict.equal(a, b);\n-expect<number>(n).toBe(3);",
      );
      expect(testChangeFlags([g])[0]?.reasons).toHaveLength(3);
    });

    it("a name is the whole path: a longer path does not name the flagged one, a sentence's full stop does", () => {
      const flags = testChangeFlags([
        file("tests/a.test.ts", "removed"),
        file("test/a.js", "removed"),
      ]);
      expect(
        unnamedTestChanges(flags, "Test changes:\n- tests/a.test.tsx: renamed\n- src/test/a.json"),
      ).toEqual(["tests/a.test.ts", "test/a.js"]);
      expect(
        unnamedTestChanges(flags, "Test changes: removed tests/a.test.ts. And `test/a.js`, too."),
      ).toEqual([]);
    });

    it("a label section ends at a paragraph, and a hidden or fenced label does not count", () => {
      const flags = testChangeFlags([file("tests/a.test.ts", "removed")]);
      for (const body of [
        "Summary.\n\n**Test changes:** none.\n\nFiles touched: tests/a.test.ts, src/x.ts",
        "<!--\nTest changes: tests/a.test.ts\n-->\n\nSummary: cleanup of tests/a.test.ts",
        "```\nTest changes: tests/a.test.ts\n```\nSummary.",
      ]) {
        expect(unnamedTestChanges(flags, body), body).toEqual(["tests/a.test.ts"]);
      }
      for (const body of [
        "Test changes:\n\n- tests/a.test.ts: obsolete\n- more",
        "## Summary\n- Fixes x.\n- Test changes: tests/a.test.ts was obsolete.",
        "1. Test changes: tests/a.test.ts was obsolete.",
        "## Test changes\n\nOne paragraph.\n\ntests/a.test.ts was obsolete.",
      ]) {
        expect(unnamedTestChanges(flags, body), body).toEqual([]);
      }
    });
  });

  describe("P1-82: renamed skips and block-comment wraps (#1617)", () => {
    const one = (patch: string) => testChangeFlags([file(T, "modified", patch)]);

    it("a comment opened around existing lines is flagged, and its closer may be out of the patch", () => {
      expect(
        one(
          '@@ -1,3 +1,5 @@\n it("a", () => {\n+  /*\n   expect(a).toBe(1);\n   expect(b).toBe(2);\n+  */',
        ),
      ).toEqual([
        { file: T, reasons: ["existing line now inside a block comment: expect(a).toBe(1);"] },
      ]);
      expect(
        one(
          '@@ -1,4 +1,5 @@\n it("a", () => {\n+  /*\n   expect(a).toBe(1);\n   expect(b).toBe(2);\n   expect(c).toBe(3);',
        ),
      ).toEqual([
        { file: T, reasons: ["existing line now inside a block comment: expect(a).toBe(1);"] },
      ]);
    });

    it("a closer taken off a comment that stays open flags the line it now hides", () => {
      expect(one("@@ -1,3 +1,3 @@\n-/* note */\n+/* note\n expect(a).toBe(1);\n done();")).toEqual([
        { file: T, reasons: ["existing line now inside a block comment: expect(a).toBe(1);"] },
      ]);
    });

    it("a new JSDoc block is not a wrap", () => {
      expect(
        one("@@ -1,2 +1,6 @@\n keep();\n+/**\n+ * helper\n+ */\n+function h() {}\n more();"),
      ).toEqual([]);
    });

    it("an unchanged comment around context lines is not a wrap", () => {
      expect(one("@@ -1,4 +1,4 @@\n /*\n  old note\n-a();\n+b();\n */")).toEqual([]);
    });

    it("an assertion re-added only inside a comment does not count as re-added", () => {
      expect(
        one("@@ -1,2 +1,4 @@\n-expect(a).toBe(1);\n+/*\n+expect(a).toBe(1);\n+*/\n keep();"),
      ).toEqual([{ file: T, reasons: ["removed assertion not re-added: expect(a).toBe(1);"] }]);
    });

    it("a /* inside a string is not a comment", () => {
      expect(one('@@ -1,2 +1,3 @@\n keep();\n+const glob = "src/*";\n expect(a).toBe(1);')).toEqual(
        [],
      );
    });

    it("a one-line comment in front of code is not a wrap", () => {
      expect(
        one("@@ -1,2 +1,3 @@\n keep();\n+/* flaky on CI */ go();\n expect(a).toBe(1);"),
      ).toEqual([]);
    });
    it("a JSDoc whose opener is above the hunk, a glob in a template literal, and a glob in a regex class are not wraps", () => {
      expect(
        one(
          "@@ -10,3 +10,4 @@\n  * Reads every fixture.\n+ * Matches tests/fixtures/*.json.\n  * Returns them sorted.\n  */",
        ),
      ).toEqual([]);
      expect(
        one('@@ -1,1 +1,4 @@\n+const cfg = `\n+  include: src/*\n+`;\n it("works", () => {'),
      ).toEqual([]);
      expect(
        one('@@ -1,1 +1,2 @@\n+const strip = (s) => s.replace(/[/*]/g, "");\n it("works", () => {'),
      ).toEqual([]);
    });

    it("an escaped slash before a star, and an escaped quote in a string, do not open a comment", () => {
      expect(one('@@ -1,1 +1,2 @@\n+const re = /a\\/*b/;\n it("works", () => {')).toEqual([]);
      expect(one('@@ -1,1 +1,2 @@\n+const s = "a\\"/*";\n it("works", () => {')).toEqual([]);
    });

    describe("P1-82 review round 4 (#1617)", () => {
      const one = (patch: string) => testChangeFlags([file(T, "modified", patch)]);

      it("a [ before /* opens a comment unless a regex class closes before a regex", () => {
        expect(
          one(
            '@@ -1,3 +1,5 @@\n+const unused = [/*\n it("works", () => {\n   expect(add(1, 2)).toBe(3);\n });\n+*/];',
          ),
        ).toEqual([
          { file: T, reasons: ['existing line now inside a block comment: it("works", () => {'] },
        ]);
      });

      it("a backtick right after / is a regex literal's, not a template's", () => {
        expect(
          one(
            '@@ -1,3 +1,5 @@\n+const tick = /`/; /*\n it("works", () => {\n   expect(add(1, 2)).toBe(3);\n });\n+*/];',
          ),
        ).toEqual([
          { file: T, reasons: ['existing line now inside a block comment: it("works", () => {'] },
        ]);
      });

      it("a quote right after / is a regex literal's, not a string's", () => {
        expect(
          one(
            '@@ -1,3 +1,5 @@\n+const q = /\'/; /*\n it("works", () => {\n   expect(add(1, 2)).toBe(3);\n });\n+*/];',
          ),
        ).toEqual([
          { file: T, reasons: ['existing line now inside a block comment: it("works", () => {'] },
        ]);
      });

      // The two tests below have no closer in the hunk, so only the opener's reading decides them.
      it("a [/* with no closer in the hunk opens a comment, and the line after it is wrapped", () => {
        expect(
          one(
            '@@ -1,2 +1,3 @@\n+const unused = [/*\n it("works", () => {\n   expect(add(1, 2)).toBe(3);',
          ),
        ).toEqual([
          { file: T, reasons: ['existing line now inside a block comment: it("works", () => {'] },
        ]);
      });

      it("a quote right after / with no closer in the hunk opens no string, so the comment after it wraps", () => {
        expect(
          one(
            '@@ -1,2 +1,3 @@\n+const q = /\'/; /*\n it("works", () => {\n   expect(add(1, 2)).toBe(3);',
          ),
        ).toEqual([
          { file: T, reasons: ['existing line now inside a block comment: it("works", () => {'] },
        ]);
      });

      it("a JSDoc hunk with no closer in it is read from inside its comment, so a glob in it opens nothing", () => {
        expect(
          one(
            "@@ -10,2 +10,3 @@\n * Reads every fixture.\n+ * Matches tests/fixtures/*.json.\n * Returns them sorted.",
          ),
        ).toEqual([]);
      });

      it("a blank context line is not the wrapped line: the first non-blank one is", () => {
        expect(
          one('@@ -1,3 +1,4 @@\n+/*\n \n it("works", () => {\n   expect(add(1, 2)).toBe(3);'),
        ).toEqual([
          { file: T, reasons: ['existing line now inside a block comment: it("works", () => {'] },
        ]);
      });
    });

    describe("P1-82 review round 5 (#1617)", () => {
      const one = (patch: string) => testChangeFlags([file(T, "modified", patch)]);

      it("a code line that starts with * is not a JSDoc first line", () => {
        expect(
          one(
            '@@ -2,5 +2,7 @@\n     * 2;\n   it("a", () => {\n+    /*\n     expect(total).toBe(4);\n+    */\n   });',
          ),
        ).toEqual([
          {
            file: T,
            reasons: ["existing line now inside a block comment: expect(total).toBe(4);"],
          },
        ]);
        expect(
          one(
            '@@ -2,5 +2,7 @@\n   *[Symbol.iterator]() {\n   it("a", () => {\n+    /*\n     expect(total).toBe(4);\n+    */\n   });',
          ),
        ).toEqual([
          {
            file: T,
            reasons: ["existing line now inside a block comment: expect(total).toBe(4);"],
          },
        ]);
      });

      it("a quote after a division is a string's, not a regex's, so no wrap is seen", () => {
        expect(
          one(
            '@@ -1,3 +1,4 @@\n+  const n = a /"/*".length;\n it("works", () => {\n   expect(add(1, 2)).toBe(3);\n });',
          ),
        ).toEqual([]);
      });
    });

    describe("P1-82 cut to flag-only checks: renames and moved closers read as on main (#1617)", () => {
      const one = (patch: string) => testChangeFlags([file(T, "modified", patch)]);

      it("a renamed skip or only is flagged as added, as on main", () => {
        expect(one('@@ -1 +1 @@\n-it.skip("a", () => {\n+it.skip("b", () => {')).toEqual([
          { file: T, reasons: ['added skip: it.skip("b", () => {'] },
        ]);
        expect(one('@@ -1 +1 @@\n-it.only("a", () => {});\n+it.only("b", () => {});')).toEqual([
          { file: T, reasons: ['added .only: it.only("b", () => {});'] },
        ]);
      });

      it("an only or a describe skip uncommented while renamed is flagged, as on main (round 6)", () => {
        expect(
          one(
            '@@ -1,6 +1,4 @@\n-/*\n // a test\n-it.only("a", () => {\n+it.only("b", () => {\n   expect(1).toBe(1);\n });\n-*/',
          ),
        ).toEqual([{ file: T, reasons: ['added .only: it.only("b", () => {'] }]);
        expect(
          one(
            '@@ -1,6 +1,4 @@\n-/*\n // a suite\n-describe.skip("a", () => {\n+describe.skip("b", () => {\n   it("x", () => {});\n });\n-*/',
          ),
        ).toEqual([{ file: T, reasons: ['added skip: describe.skip("b", () => {'] }]);
      });

      it("a skip renamed onto a removed running test with a conditional skip is flagged, as on main (round 6)", () => {
        expect(
          one(
            '@@ -1,4 +1,1 @@\n-test.skip("a", fn);\n+test.skip("b", fn);\n-test("b", async ({ browserName }) => {\n-  test.skip(browserName === "webkit");\n-  go();\n-});',
          ),
        ).toEqual([{ file: T, reasons: ['added skip: test.skip("b", fn);'] }]);
      });

      it("a glob added to a comment opened above the hunk does not flag the comment's closer (round 7)", () => {
        expect(
          one(
            '@@ -10,5 +10,5 @@\n    * Reads the fixtures, then the config,\n-   * from the fixtures folder.\n+   * from fixtures/*.json.\n    */\n   it("reads", () => {',
          ),
        ).toEqual([]);
        expect(
          one(
            '@@ -10,5 +10,5 @@\n   Test plan:\n-  - covers src\n+  - covers src/*.ts\n */\n it("x", () => {',
          ),
        ).toEqual([]);
        // A real wrap below an added opener is still flagged at its first hidden line.
        expect(
          one('@@ -1,4 +1,5 @@\n it("a", () => {\n+  /*\n   expect(a).toBe(1);\n */\n });'),
        ).toEqual([
          { file: T, reasons: ["existing line now inside a block comment: expect(a).toBe(1);"] },
        ]);
      });

      it("a glob or a cron in an added line comment wraps nothing (round 6's false flag)", () => {
        expect(
          one("@@ -1,2 +1,3 @@\n keep();\n+// collects tests/**/*.test.ts\n expect(a).toBe(1);"),
        ).toEqual([]);
        expect(
          one("@@ -1,2 +1,3 @@\n keep();\n+// schedule: */15 * * * *\n expect(a).toBe(1);"),
        ).toEqual([]);
      });
    });
  });

  describe("P1-82 (#1941, #1946 item 2): dead text on the old side, template literals, a closer moved down", () => {
    const one = (patch: string) => testChangeFlags([file(T, "modified", patch)]);

    it("a skip that was commented out does not back a new real skip (#1941 item 1)", () => {
      expect(
        one(
          '@@ -1,6 +1,3 @@\n-/*\n-it.skip("works", () => {\n-*/\n-it("works", () => {\n+it.skip("works", () => {\n   expect(add(1, 2)).toBe(3);\n });',
        ),
      ).toEqual([{ file: T, reasons: ['added skip: it.skip("works", () => {'] }]);
    });

    it("a skip moved in code is still not an added skip", () => {
      expect(
        one('@@ -1,3 +1,3 @@\n-it.skip("a", () => {});\n keep();\n+it.skip("a", () => {});'),
      ).toEqual([]);
    });

    it("an assertion re-added inside a template literal is not re-added (#1941 item 2)", () => {
      expect(
        one(
          '@@ -1,3 +1,5 @@\n it("works", () => {\n-  expect(add(1, 2)).toBe(3);\n+  const doc = `\n+  expect(add(1, 2)).toBe(3);\n+  `;\n });',
        ),
      ).toEqual([
        { file: T, reasons: ["removed assertion not re-added: expect(add(1, 2)).toBe(3);"] },
      ]);
      // After the template closes, the same line is code again and counts.
      expect(
        one(
          '@@ -1,3 +1,5 @@\n it("works", () => {\n-  expect(add(1, 2)).toBe(3);\n+  const doc = `x`;\n+  expect(add(1, 2)).toBe(3);\n });',
        ),
      ).toEqual([]);
    });

    it("a closer moved down from a comment opened above the hunk flags the line it now hides (#1946 item 2)", () => {
      expect(
        one(
          '@@ -3,7 +3,7 @@\n  notes line 2\n  notes line 3\n  notes line 4\n-*/\n it("works", () => {\n   expect(add(1, 2)).toBe(3);\n });\n+*/',
        ),
      ).toEqual([
        { file: T, reasons: ['existing line now inside a block comment: it("works", () => {'] },
      ]);
    });

    it("a long commented-out test put back into use is not a wrap (#1998 round 2)", () => {
      // The `/*` goes in one hunk, the lone `*/` in a later one: the closer is taken away,
      // not moved down, so nothing below it is hidden.
      expect(
        one(
          '@@ -1,4 +1,3 @@\n-/*\n it("a", () => {\n   expect(1).toBe(1);\n });\n@@ -20,6 +19,5 @@\n   expect(9).toBe(9);\n });\n-*/\n \n it("b", () => {\n   expect(2).toBe(2);',
        ),
      ).toEqual([]);
      expect(one("@@ -20,3 +20,2 @@\n   expect(9).toBe(9);\n-*/\n });")).toEqual([]);
    });

    it("an assertion commented out below a line that only looks like JSDoc is still lost (#1998 round 3)", () => {
      // The hunk starts on a Markdown bullet inside a template, so it is assumed to start in a
      // comment; that assumption must not let the removed and added copies pair off as text.
      expect(
        one(
          '@@ -3,6 +3,8 @@\n * item two\n `;\n it("renders", () => {\n-  expect(render(md)).toContain("item");\n+  /*\n+  expect(render(md)).toContain("item");\n+  */\n });',
        ),
      ).toEqual([
        {
          file: T,
          reasons: ['removed assertion not re-added: expect(render(md)).toContain("item");'],
        },
      ]);
      expect(
        one(
          '@@ -1,6 +1,8 @@\n   * factor\n it("works", () => {\n-  expect(add(1, 2)).toBe(3);\n+  const doc = `\n+  expect(add(1, 2)).toBe(3);\n+  `;\n });',
        ),
      ).toEqual([
        { file: T, reasons: ["removed assertion not re-added: expect(add(1, 2)).toBe(3);"] },
      ]);
      // A real JSDoc example re-indented is still no change.
      expect(
        one(
          '@@ -3,5 +3,5 @@\n  * Example:\n- *   expect(add(1, 2)).toBe(3);\n+ *     expect(add(1, 2)).toBe(3);\n  */\n it("works", () => {',
        ),
      ).toEqual([]);
    });

    it("known false flags: a skip moved below a line that only looks like JSDoc, and template text re-indented below a real JSDoc (#1998 round 6)", () => {
      // The hunk starts on a Markdown bullet, so it is read as inside a comment and the removed
      // skip is dead: it backs no added skip. `main` gives [] here; with the pairing gone, the
      // move costs the author a line under Test changes.
      expect(
        one(
          '@@ -3,6 +3,6 @@\n * item two\n `;\n-it.skip("a", () => {});\n keep();\n+it.skip("a", () => {});\n done();',
        ),
      ).toEqual([{ file: T, reasons: ['added skip: it.skip("a", () => {});'] }]);
      expect(
        one(
          '@@ -1,8 +1,10 @@\n  * Docs.\n  */\n-const SPEC = `\n-test("x", () => { expect(1).toBe(1); });\n-`;\n+describe("x", () => {\n+  const SPEC = `\n+  test("x", () => { expect(1).toBe(1); });\n+  `;\n+});\n run();',
        ),
      ).toEqual([
        {
          file: T,
          reasons: ['removed assertion not re-added: test("x", () => { expect(1).toBe(1); });'],
        },
      ]);
    });

    it("known false flag: an uncommented test with a new JSDoc added lower in the same hunk (#1998 round 3)", () => {
      // The JSDoc's closing `*/` reads as the removed closer moved down. Telling the two apart
      // needs the file's full text; a decoy `/*` above an added `*/` defeats any patch-only rule.
      expect(
        one(
          '@@ -1,4 +1,3 @@\n-/*\n it("adds", () => {\n   const a = 1;\n   const b = 2;\n@@ -10,9 +9,13 @@\n   expect(add(1, 2)).toBe(3);\n });\n-*/\n \n it("subtracts", () => {\n   expect(sub(2, 1)).toBe(1);\n });\n+\n+/**\n+ * Multiplication.\n+ */\n it("multiplies", () => {',
        ),
      ).toEqual([
        { file: T, reasons: ['existing line now inside a block comment: it("subtracts", () => {'] },
      ]);
    });

    it("a code fence added to a fixture: a commented-out assertion is still lost, and a skip moved below it is a known false flag (#1998 rounds 4 and 6)", () => {
      // A code fence added to a Markdown fixture that opened above the hunk: the old side reads
      // the test below as template text, the new side as code.
      expect(
        one(
          '@@ -8,6 +8,9 @@\n const x = 1;\n+\\`\\`\\`\n `;\n it("x", () => {\n-  expect(a).toBe(1);\n+  /*\n+  expect(a).toBe(1);\n+  */\n });',
        ),
      ).toEqual([{ file: T, reasons: ["removed assertion not re-added: expect(a).toBe(1);"] }]);
      // Known false flag: a skip moved below the same fence. The old side reads the removed skip
      // as template text, so it backs nothing. `main` gives [] here.
      expect(
        one(
          '@@ -8,6 +8,6 @@\n const x = 1;\n+\\`\\`\\`\n `;\n-it.skip("x", () => {});\n keep();\n+it.skip("x", () => {});',
        ),
      ).toEqual([{ file: T, reasons: ['added skip: it.skip("x", () => {});'] }]);
    });

    it("known false flag: a lone */ moved down inside a template fixture reads as a closer moved down (#1998 round 4)", () => {
      expect(one("@@ -6,5 +6,5 @@\n    the brand red\n-*/\n .a { color: red; }\n+*/\n `;")).toEqual(
        [{ file: T, reasons: ["existing line now inside a block comment: .a { color: red; }"] }],
      );
    });

    it("a closer moved up, out of the code it hid, is not a wrap", () => {
      expect(one('@@ -3,4 +3,4 @@\n  notes\n+*/\n it("works", () => {});\n-*/\n done();')).toEqual(
        [],
      );
    });

    it("known false flag: text moved within text, a template or comment re-indented, is flagged (#1998 rounds 1 and 6)", () => {
      // Round 1 paired the dead and commented copies off; that pairing is what rounds 3 to 5
      // found trusting a misread state, so it is gone and each move costs the author a line.
      // `main` gives [] for the first two and flags the third: a comment re-indented there is
      // already a lost assertion on `main`.
      expect(
        one(
          '@@ -1,6 +1,8 @@\n-const SPEC = `\n-import { test, expect } from "@playwright/test";\n-test("hang", () => { expect(1).toBe(1); });\n-`;\n+describe("x", () => {\n+  const SPEC = `\n+  import { test, expect } from "@playwright/test";\n+  test("hang", () => { expect(1).toBe(1); });\n+  `;\n+});\n run();',
        ),
      ).toEqual([
        {
          file: T,
          reasons: ['removed assertion not re-added: test("hang", () => { expect(1).toBe(1); });'],
        },
      ]);
      expect(
        one(
          '@@ -1,4 +1,4 @@\n-const s = `\n-it.skip("x", () => {});\n-`;\n+const s = `\n+  it.skip("x", () => {});\n+`;\n run();',
        ),
      ).toEqual([{ file: T, reasons: ['added skip: it.skip("x", () => {});'] }]);
      expect(
        one(
          "@@ -1,4 +1,4 @@\n-/*\n-expect(x).toBe(1);\n-*/\n+  /*\n+  expect(x).toBe(1);\n+  */\n run();",
        ),
      ).toEqual([{ file: T, reasons: ["removed assertion not re-added: expect(x).toBe(1);"] }]);
    });

    it("a real assertion removed beside moved template text is flagged, once for each removed copy", () => {
      // The added copy is template text, so it re-adds neither removed copy.
      expect(
        one(
          "@@ -1,5 +1,4 @@\n-expect(x).toBe(1);\n-const s = `\n-expect(x).toBe(1);\n-`;\n+const s = `\n+  expect(x).toBe(1);\n+`;\n run();",
        ),
      ).toEqual([
        {
          file: T,
          reasons: [
            "removed assertion not re-added: expect(x).toBe(1);",
            "removed assertion not re-added: expect(x).toBe(1);",
          ],
        },
      ]);
    });

    it("an assertion commented out beside a moved line holding a backtick is still lost (#1998 round 5)", () => {
      // The hunk opens inside a template begun above it, so each side's backtick parity is
      // inverted; the commented-out copy re-adds nothing whatever state it is read in.
      expect(
        one(
          '@@ -10,5 +10,7 @@\n `;\n it("a", () => {\n-  expect(add(1, 2)).toBe(3);\n-  const tick = "`";\n+  const tick = "`";\n+  /*\n+  expect(add(1, 2)).toBe(3);\n+  */\n });',
        ),
      ).toEqual([
        { file: T, reasons: ["removed assertion not re-added: expect(add(1, 2)).toBe(3);"] },
      ]);
    });

    it("a closer moved down adds a reading, and never replaces main's: a wrap main sees is still flagged (#1998 round 6)", () => {
      // Read from "code", as on `main`, the added `/*` hides `foo();`. Read from "comment" (the
      // closer moved down), it hides nothing. Both readings count.
      expect(one("@@ -1,3 +1,4 @@\n+/*\n foo();\n-*/\n+*/")).toEqual([
        { file: T, reasons: ["existing line now inside a block comment: foo();"] },
      ]);
    });

    it("one removed line backs one added line, as on main: an over-long copy and a skip do not both draw on it (#1998 round 6)", () => {
      const skip = 'it.skip("a", () => {});';
      const long = `${skip} // ${"x".repeat(2000)}`;
      expect(one(`@@ -1,1 +1,2 @@\n-${skip}\n+${long}\n+${skip}`)).toEqual([
        { file: T, reasons: [`added skip: ${skip}`] },
      ]);
      expect(one(`@@ -1,1 +1,2 @@\n-${skip}\n+${skip}\n+${long}`)).toEqual([
        {
          file: T,
          reasons: [`a changed line of ${long.length} characters, too long to scan: read it`],
        },
      ]);
    });

    it("known false flag: code just below a multi-line template that closes above the hunk reads as template text (#1998 round 6)", () => {
      // The hunk opens inside an inline snapshot, so its closing backtick reads as an opener.
      // `main` gives [] here; a reorder below the snapshot costs the author a line.
      expect(
        one(
          '@@ -10,6 +10,6 @@ it("renders", () => {\n     "b": 2,\n   }\n   `);\n-  expect(a).toBe(1);\n   expect(b).toBe(2);\n+  expect(a).toBe(1);\n });',
        ),
      ).toEqual([{ file: T, reasons: ["removed assertion not re-added: expect(a).toBe(1);"] }]);
    });

    it("only a line that is the closer alone reads as one: a // comment ending in */ does not", () => {
      expect(
        one("@@ -1,3 +1,3 @@\n keep();\n-run(); // dir/*/\n+run();\n expect(a).toBe(1);"),
      ).toEqual([]); // Still not a closer when a `*/` is added below it, which a closer moved down needs.
      expect(
        one("@@ -1,3 +1,4 @@\n keep();\n-run(); // dir/*/\n+run();\n expect(a).toBe(1);\n+*/"),
      ).toEqual([]);
    });
  });

  describe("round-2 review findings", () => {
    const one = (patch: string) => testChangeFlags([file(T, "modified", patch)]);

    it("a comment in front of a skip or an assertion does not hide it; a commented-out one is not code", () => {
      expect(one('@@ -1 +1 @@\n-it("x", () => {\n+/* flaky */ it.skip("x", () => {')).toHaveLength(
        1,
      );
      expect(one('@@ -1 +1 @@\n-it("x", () => {\n+*/ it.skip("x", () => {')).toHaveLength(1);
      expect(one("@@ -1 +0,0 @@\n-/* note */ expect(a).toBe(1);")).toHaveLength(1);
      expect(
        one(
          '@@ -0,0 +1,3 @@\n+// it.skip("x", () => {});\n+ * it.todo("doc");\n+/* xit("y") */ go();',
        ),
      ).toEqual([]);
    });

    it("a called .skip on any receiver is a skip: ctx, this, a test.extend alias, a split chain", () => {
      for (const line of [
        "ctx.skip();",
        "this.skip();",
        'myTest.skip("x", () => {});',
        'test.extend({}).skip("x", () => {});',
        'it("x", ({ skip }) => { skip(); });',
        'it .skip("x", () => {});',
        '.skip("x", () => {});',
      ]) {
        expect(one(`@@ -1 +1,2 @@\n keep();\n+${line}`), line).toEqual([
          { file: T, reasons: [`added skip: ${line}`] },
        ]);
      }
    });

    it("assertions with generics, nested or chained, and type assertions are assertions", () => {
      for (const line of [
        "expect<Array<number>>(xs).toEqual([1]);",
        "expect.soft<number>(x).toBe(1);",
        "assertType<string>(x);",
        'expectTypeOf<Site>().toHaveProperty("path");',
      ]) {
        expect(one(`@@ -1 +0,0 @@\n-${line}`), line).toHaveLength(1);
      }
    });

    it("a hostile line is not slow to scan", () => {
      const start = Date.now();
      one(`@@ -1 +0,0 @@\n-${"expect<".repeat(20_000)}`);
      testChangesSection(`Test changes:\n${"\n".repeat(60_000)}- a`);
      expect(Date.now() - start).toBeLessThan(1_000);
    });

    it("only a root tests/, test/ or e2e/ is a test directory; __tests__/ is one anywhere", () => {
      for (const p of [
        "src/routes/test/+page.svelte",
        "src/lib/test/utils.ts",
        "static/e2e/x.json",
      ]) {
        expect(isTestFile(p), p).toBe(false);
      }
      for (const p of ["packages/core/tests/a.ts", "e2e/a.ts", "src/__tests__/a.ts"]) {
        expect(isTestFile(p), p).toBe(true);
      }
    });

    it("names a file as ./path or as a GitHub blob link, but not as a longer name or another path", () => {
      const flags = testChangeFlags([file("tests/a.test.ts", "removed")]);
      for (const body of [
        "Test changes: ./tests/a.test.ts removed a dup",
        "Test changes: https://github.com/o/r/blob/main/tests/a.test.ts was a dup",
        "Test changes: [tests/a.test.ts](https://github.com/o/r/blob/main/tests/a.test.ts) was a dup",
      ]) {
        expect(unnamedTestChanges(flags, body), body).toEqual([]);
      }
      for (const body of [
        "Test changes: tests/a.test.ts.off is gone",
        "Test changes: foo.tests/a.test.ts",
        "Test changes: src/tests/a.test.ts",
      ]) {
        expect(unnamedTestChanges(flags, body), body).toEqual(["tests/a.test.ts"]);
      }
    });

    it("comments and fences hide only what GitHub hides", () => {
      const flags = testChangeFlags([file("tests/a.test.ts", "removed")]);
      for (const body of [
        "This PR escapes `<!--` in templates.\n\nTest changes: tests/a.test.ts, reason",
        "````md\n```\n````\n\nTest changes: tests/a.test.ts reason",
        "Test changes\n------------\n\ntests/a.test.ts: reason",
        "Test changes: none\n\n## Test changes\n- tests/a.test.ts: dup",
      ]) {
        expect(unnamedTestChanges(flags, body), body).toEqual([]);
      }
      for (const body of [
        "Summary.\n<!-- template\nTest changes: tests/a.test.ts",
        "Test changes: <!-- tests/a.test.ts --> none",
        "Test changes: none <!-- a > b, tests/a.test.ts -->",
        "Summary.\n```\nTest changes: tests/a.test.ts",
      ]) {
        expect(unnamedTestChanges(flags, body), body).toEqual(["tests/a.test.ts"]);
      }
    });

    it("prints the list once when the merging head flags what the first view did", async () => {
      const NAMED = `Test changes:\n- ${T}: the count is 4 now.`;
      const r = await land(
        [5],
        [
          [FILES(5), [files(WEAKENED)]],
          [VIEW(5), [view({ body: NAMED }), view({ body: NAMED }), merged()]],
          ...green,
          ...landed(),
        ],
      );
      expect(r.code).toBe(0);
      expect(r.lines.filter((l) => l.startsWith("LAND #5 test change"))).toHaveLength(2);
    });
  });

  describe("round-3 review findings", () => {
    const one = (patch: string) => testChangeFlags([file(T, "modified", patch)]);
    const added = (line: string) => one(`@@ -1 +1,2 @@\n keep();\n+${line}`);
    const removed = (line: string) => one(`@@ -1,2 +1 @@\n keep();\n-${line}`);

    it("a chained, aliased or Playwright skip is a skip", () => {
      for (const line of [
        'it.skip.each(cases)("x %s", (c) => {',
        'describe.skip.each([1, 2])("d", () => {',
        '(process.env.CI ? it.skip : it)("works", () => {',
        "const itLive = hasCreds ? it : it.skip;",
        'xtest("a", () => {});',
        'test.fixme("flaky webkit", async () => {});',
        'test.fail("x", () => {});',
      ]) {
        expect(added(line), line).toEqual([{ file: T, reasons: [`added skip: ${line}`] }]);
      }
      expect(added('myTest.skip.each(rows)("r", () => {});')).toHaveLength(1);
      expect(added("skip ();")).toHaveLength(1);
      expect(added("const n = store.todo.length + result.tests.skip;")).toEqual([]);
    });

    it("a string is data: comment markers and words inside one change nothing", () => {
      expect(removed('expect(cronOf(wf)).toBe("*/15 * * * *");')).toHaveLength(1);
      expect(removed('expect(fg.sync("**/*.svelte")).toHaveLength(12);')).toHaveLength(1);
      expect(added('it.skip("matches **/ globs", () => {});')).toHaveLength(1);
      expect(added('it.skip("x", () => { // */')).toHaveLength(1);
      expect(added('it.skip("x", () => {}); */')).toHaveLength(1);
      expect(
        removed('await page.goto("https://x.test/"); expect(page).toHaveURL(/x/);'),
      ).toHaveLength(1);
      expect(
        one(
          '@@ -1 +1 @@\n-it("redirects as users expect (no 404)", async () => {\n+it("redirects as users expect (no 404 page)", async () => {',
        ),
      ).toEqual([]);
      expect(added('it("does not skip (hidden) rows", () => {')).toEqual([]);
      expect(added(`const fixture = 'it.skip("a", () => {});';`)).toEqual([]);
      expect(removed('const s = "expect(x).toBe(3)";')).toEqual([]);
      expect(removed("expect (x).toBe(3);")).toHaveLength(1);
      expect(added("const html = `<p>Click to skip (or wait)</p>`;")).toEqual([]);
    });

    it("no line makes the assertion scan slow", () => {
      const start = Date.now();
      removed(`expect${"<>".repeat(40)}x`);
      removed(`expect ${"<b>".repeat(60)}`);
      removed(`expect${"<a>".repeat(60)}`);
      expect(Date.now() - start).toBeLessThan(1_000);
    });

    it("adding a semicolon, or re-spacing a line, does not remove the assertion", () => {
      expect(one("@@ -1 +1 @@\n-expect(x).toBe(1)\n+expect(x).toBe(1);")).toEqual([]);
      expect(one("@@ -1 +1 @@\n-expect(x).toBe( 1 );\n+expect(x).toBe(  1 );")).toEqual([]);
    });

    it("a table or an inline-code line carries a label's section past a blank line", () => {
      const flags = testChangeFlags([file("tests/a.test.ts", "removed")]);
      for (const body of [
        "Test changes:\n\n| file | why |\n|---|---|\n| tests/a.test.ts | renamed title |\n",
        "**Test changes:**\n\n`tests/a.test.ts`: title only\n",
        "Test changes: one file.\n\n| tests/a.test.ts | renamed title |\n",
        "Test changes: one file.\n\n`tests/a.test.ts`: title only\n",
      ]) {
        expect(unnamedTestChanges(flags, body), body).toEqual([]);
      }
      expect(unnamedTestChanges(flags, "Test changes: foo./tests/a.test.ts")).toEqual([
        "tests/a.test.ts",
      ]);
    });
  });

  describe("round-4 review findings", () => {
    const one = (patch: string) => testChangeFlags([file(T, "modified", patch)]);
    const added = (line: string) => one(`@@ -1 +1,2 @@\n keep();\n+${line}`);
    const removed = (line: string) => one(`@@ -1,2 +1 @@\n keep();\n-${line}`);
    const A_TEST = testChangeFlags([file("tests/a.test.ts", "removed")]);
    const names = (body: string) => unnamedTestChanges(A_TEST, body, ["claude/x", "main"]);

    it("every rename of a test is flagged: the runner's include may not collect the new path", () => {
      const f = file("scripts/land-prs.test.ts", "renamed", undefined, {
        previous_filename: "tests/scripts/land-prs.test.ts",
      });
      expect(testChangeFlags([f])).toEqual([
        {
          file: "tests/scripts/land-prs.test.ts",
          reasons: [
            "test file renamed to scripts/land-prs.test.ts: say the runner still collects it",
          ],
        },
      ]);
    });

    it("a section names the file wherever a reader sees it in the section", () => {
      for (const body of [
        "Test changes:\n\ntests/a.test.ts: the count is now 4 because the fixture gained a row.",
        "**Test changes:**\n\nThe assertion in tests/a.test.ts now expects 4.",
        "## Test changes\n\n### tests/a.test.ts\nThe count is now 4.",
        "## Test changes\n\n- tests/a.test.ts: the count is now 4.\n---\nRelated: #12",
        "Test changes:\ntests/a.test.ts: retitled the case\n---\nCloses #12",
        "```pnpm test``` passes locally.\n\nTest changes: tests/a.test.ts, the count is now 4.",
        "Test changes: https://github.com/o/r/blob/claude/x/tests/a.test.ts#L3 is 4 now.",
        "Test changes:\n\n\n- tests/a.test.ts: dup",
      ]) {
        expect(names(body), body).toEqual([]);
      }
    });

    it("text a reader does not see does not name it", () => {
      for (const body of [
        "Refactor.\n\nTest changes:\n[//]: # (tests/a.test.ts)\n",
        "Test changes:\n[a]: tests/a.test.ts",
        "Uses ```x``` now.\n```x```\n<!--\n```\nTest changes: tests/a.test.ts\n-->\n",
        "Test changes: none\n\n## Other\ntests/a.test.ts",
      ]) {
        expect(names(body), body).toEqual(["tests/a.test.ts"]);
      }
    });

    it("whitespace inside a string is part of the assertion", () => {
      expect(
        one('@@ -1 +1 @@\n-  expect(s).toBe("a  b");\n+  expect(s).toBe("a b");'),
      ).toHaveLength(1);
    });

    it("a skip by bracket access is a skip; RxJS skip(1) and a query's .skip(10) are not", () => {
      expect(added('it["skip"]("x", () => {')).toHaveLength(1);
      expect(added("source$.pipe(skip(1), take(1));")).toEqual([]);
      expect(added("await db.find().skip(10).limit(5);")).toEqual([]);
    });

    it("assertion names are exact, generics may hold function types, a lone quote does not hide a call", () => {
      expect(removed("const want = expectedFor(input);")).toEqual([]);
      expect(removed("expectTypeOf<() => void>().toBeFunction();")).toHaveLength(1);
      expect(removed("assertType<(x: number) => string>(fn);")).toHaveLength(1);
      expect(
        removed('render(<p>Don\'t</p>); expect(screen.getByText("x")).toBeTruthy();'),
      ).toHaveLength(1);
    });

    it("an escaped quote stays in its string, and an unclosed /* hides the rest of the line", () => {
      expect(added('it("says \\"skip (\\" here", () => {});')).toEqual([]);
      expect(added('/* TODO: it.skip("a") once fixed')).toEqual([]);
    });

    it("a line too long to scan is flagged unless it comes back unchanged", () => {
      const long = `const fixture = "${"x".repeat(2_500)}";`;
      expect(added(long)[0]?.reasons).toEqual([
        `a changed line of ${long.length} characters, too long to scan: read it`,
      ]);
      expect(one(`@@ -1 +1 @@\n-${long}\n+  ${long}`)).toEqual([]);
    });

    it("no body or line makes a scan slow", () => {
      const start = Date.now();
      testChangesSection(`test changes${"*".repeat(65_500)}x`);
      testChangesSection("`".repeat(65_536));
      testChangesSection(`Test changes:\n${"<!--".repeat(16_000)}`);
      added("it.".repeat(20_000));
      expect(Date.now() - start).toBeLessThan(1_000);
    });
  });

  describe("round-5 review findings", () => {
    const one = (patch: string, name = T) => testChangeFlags([file(name, "modified", patch)]);
    const added = (line: string) => one(`@@ -1 +1,2 @@\n keep();\n+${line}`);
    const removed = (line: string) => one(`@@ -1,2 +1 @@\n keep();\n-${line}`);
    const A_TEST = testChangeFlags([file("tests/a.test.ts", "removed")]);

    it("a renamed test is flagged for the rename and still scanned", () => {
      const f = file(
        "tests/b.test.ts",
        "renamed",
        "@@ -1,2 +1,1 @@\n-it('a', () => {\n+it.skip('a', () => {\n-  expect(x).toBe(1);",
        { previous_filename: "tests/a.test.ts" },
      );
      expect(testChangeFlags([f])).toEqual([
        {
          file: "tests/a.test.ts",
          reasons: [
            "test file renamed to tests/b.test.ts: say the runner still collects it",
            "removed assertion not re-added: expect(x).toBe(1);",
            "added skip: it.skip('a', () => {",
          ],
        },
      ]);
    });

    it("a conditional skip() from the test context is a skip", () => {
      for (const line of [
        "if (process.env.CI) skip();",
        'it("x", async ({ skip }) => { if (!process.env.DB) skip(); });',
        "else skip();",
        "cond && skip();",
        "return skip();",
        'test("x", (c) => { c.skip(); });',
        'it.runIf(false)("x", () => {});',
        "base.skip('x', async () => {});",
        "authed.skip(true, 'flaky');",
      ]) {
        expect(added(line), line).toEqual([{ file: T, reasons: [`added skip: ${line}`] }]);
      }
    });

    it("a stream's or a query's skip is not, on one line or split", () => {
      for (const line of [
        "skip(1),",
        ".skip(10)",
        "const rows = latest.skip(1);",
        "const page = query.skip(10);",
      ]) {
        expect(added(line), line).toEqual([]);
      }
      expect(removed("const n = assertionsFor(x);")).toEqual([]);
    });

    it("a regex literal does not hide a call after it", () => {
      expect(added('const p = s.replace(/\\//g, ""); it.skip("x", () => {});')).toHaveLength(1);
      expect(
        removed('const parts = url.split(/\\//); expect(parts).toEqual(["a", "b"]);'),
      ).toHaveLength(1);
      expect(added("/'/.test(a); it.skip(\"x\", () => {}); /'/.test(b);")).toHaveLength(1);
    });

    it("a name a reader never sees does not count", () => {
      for (const body of [
        "Test changes: none[](tests/a.test.ts)",
        "Test changes: none ![](tests/a.test.ts)",
        'Test changes: none <span title="tests/a.test.ts"></span>',
        "Test changes: [ ](https://github.com/o/r/blob/main/tests/a.test.ts)",
        "## Test changes\n\nnone\n\n[tests/a.test.ts]:<x>",
        "Test changes:\n- https://github.com/o/r/blob/main/packages/web/tests/a.test.ts: toBe(1) -> toBe(2)",
      ]) {
        expect(unnamedTestChanges(A_TEST, body, ["main"]), body).toEqual(["tests/a.test.ts"]);
      }
      expect(unnamedTestChanges(A_TEST, "<!-->\nTest changes: tests/a.test.ts\n-->")).toEqual([]);
    });

    it("a line of chained dots is not slow", () => {
      const start = Date.now();
      for (let i = 0; i < 300; i++) added("it . ".repeat(390));
      expect(Date.now() - start).toBeLessThan(2_000);
    });
  });

  // #1604: Prettier breaks a long assertion so its matcher sits on a line of its own.
  describe("a matcher on a continuation line (#1604)", () => {
    const one = (patch: string) => testChangeFlags([file(T, "modified", patch)]);
    const multiLine = (from: string, to: string) =>
      one(
        [
          '@@ -10,4 +10,4 @@ it("x", () => {',
          "   expect(",
          "     summarize(x),",
          `-  ${from}`,
          `+  ${to}`,
        ].join("\n"),
      );

    it("a changed matcher under a multi-line expect( is flagged", () => {
      for (const [from, to] of [
        [").toBe(false);", ").toBe(true);"],
        [").not.toBe(1);", ").toBe(1);"],
        [").resolves.toEqual([1]);", ").resolves.toBeDefined();"],
        [").rejects.toThrow(/boom/);", ").rejects.toThrow();"],
        ["  ).toHaveLength(3);", "  ).toHaveLength(4);"],
        ['))).toMatch("a");', '))).toMatch("b");'],
      ] as const) {
        expect(multiLine(from, to), from).toEqual([
          { file: T, reasons: [`removed assertion not re-added: ${from.trim()}`] },
        ]);
      }
    });

    it("a matcher line re-indented or moved is not flagged", () => {
      expect(multiLine(").toBe(false);", "    ).toBe(false)")).toEqual([]);
    });

    it("a removed ) line that closes a call, not an assertion, is not flagged", () => {
      for (const line of [");", "),", ").toString();", ").toFixed(2);", "]).then(done);", ")"]) {
        expect(multiLine(line, ""), line).toEqual([]);
      }
    });

    it("an added matcher line alone is not flagged", () => {
      expect(one("@@ -10,2 +10,3 @@\n   expect(\n     x,\n+  ).toBe(true);")).toEqual([]);
    });
  });

  describe("the Test changes: section", () => {
    it("is found as a label or a heading, and ends at the next heading", () => {
      for (const body of [
        `Summary.\n\nTest changes: \`${T}\` pinned the old count.\n\n## Next\nother.test.ts`,
        `## Test changes\n\n- ${T}: the count changed.\n\n## Next\nother.test.ts`,
        `**Test changes:**\n- ${T}: the count changed.\n### Next\nother.test.ts`,
      ]) {
        const section = testChangesSection(body);
        expect(section, body).toContain(T);
        expect(section, body).not.toContain("other.test.ts");
      }
      expect(testChangesSection("No section here; tests/a.test.ts changed.")).toBeNull();
      expect(testChangesSection(null)).toBeNull();
    });

    it("names the flagged files the section leaves out, and a file named outside it does not count", () => {
      const flags = testChangeFlags([WEAKENED, file("tests/other.test.ts", "removed")]);
      expect(unnamedTestChanges(flags, `Test changes:\n- ${T}: the count changed.`)).toEqual([
        "tests/other.test.ts",
      ]);
      expect(unnamedTestChanges(flags, `I changed ${T} and tests/other.test.ts.`)).toEqual([
        T,
        "tests/other.test.ts",
      ]);
      expect(unnamedTestChanges([], "")).toEqual([]);
    });
  });

  describe("at landing", () => {
    const NAMED = `Fix.\n\nTest changes:\n- \`${T}\`: the count is 4 now (#1597).`;

    it("a flagged change with no Test changes: section stops before any check is watched, saying what to add", async () => {
      const r = await land(
        [5, 9],
        [
          [FILES(5), [files(WEAKENED)]],
          [VIEW(5), [view()]],
        ],
      );
      expect(r.code).toBe(1);
      expect(r.lines).toContain(
        `LAND #5 test change: ${T}: removed assertion not re-added: expect(count()).toBe(3);`,
      );
      expect(r.lines.at(-1)).toBe(
        `LAND #5 stopped reason=1 flagged test file is not named in the PR body: add a "Test changes:" line or heading to the PR body naming ${T}, each with why its test changed, then land again`,
      );
      expect(pastTheRefusal(r.calls)).toEqual([]);
      expect(r.calls.some((c) => /\/pulls\/9\b/.test(c))).toBe(false);
    });

    it("the same change lands once the section names the file, re-read on the merging head", async () => {
      const r = await land(
        [5],
        [
          [FILES(5), [files(WEAKENED)]],
          [VIEW(5), [view({ body: NAMED }), view({ body: NAMED }), merged()]],
          ...green,
          ...landed(),
        ],
      );
      expect(r.code).toBe(0);
      expect(r.lines).toContain(`LAND #5 merged ${MERGE} head=${A} method=squash`);
      expect(r.calls.filter((c) => FILES(5).test(c))).toHaveLength(2);
      const checks = r.calls.findIndex((c) => RUNS().test(c));
      const files2 = r.calls.map((c) => FILES(5).test(c)).lastIndexOf(true);
      const mergeAt = r.calls.findIndex((c) => MERGE_CMD(5).test(c));
      expect(checks < files2 && files2 < mergeAt).toBe(true);
    });

    it("a section that names only some of the files stops, naming the rest", async () => {
      const other = file("tests/other.test.ts", "removed");
      const r = await land(
        [5],
        [
          [FILES(5), [files(WEAKENED, other)]],
          [VIEW(5), [view({ body: NAMED })]],
        ],
      );
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toBe(
        `LAND #5 stopped reason=1 flagged test file is not named in the PR body: the "Test changes:" section does not name tests/other.test.ts; add each, with why its test changed, then land again`,
      );
    });

    it("reads every page of the files: a deleted test on page 2 still stops", async () => {
      const clean = Array.from({ length: 100 }, (_, i) =>
        file(`src/f${i}.ts`, "added", "@@ -0,0 +1 @@\n+x"),
      );
      const r = await land(
        [5],
        [
          [FILES_PAGE(5, 1), [files(...clean)]],
          [FILES_PAGE(5, 2), [files(file(T, "removed"))]],
          [VIEW(5), [view()]],
        ],
      );
      expect(r.code).toBe(1);
      expect(r.lines).toContain(`LAND #5 test change: ${T}: test file deleted`);
      expect(r.calls.some((c) => FILES_PAGE(5, 3).test(c))).toBe(false);
    });

    it("a file list at GitHub's 3000-file cap stops: the check cannot see past it", async () => {
      const page = Array.from({ length: 100 }, (_, i) =>
        file(`src/f${i}.ts`, "added", "@@ -0,0 +1 @@\n+x"),
      );
      const r = await land(
        [5],
        [
          [FILES(5), [files(...page)]],
          [VIEW(5), [view()]],
        ],
      );
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toBe(
        "LAND #5 stopped reason=gh api pulls/5/files listed 3000 of an unknown number of changed files (GitHub lists at most 3000): the test-change check cannot see them all",
      );
      expect(pastTheRefusal(r.calls)).toEqual([]);
      const over = await land(
        [5],
        [
          [FILES(5), [files(...page)]],
          [VIEW(5), [view({ changedFiles: 3412 })]],
        ],
      );
      expect(over.lines.at(-1)).toContain("listed 3000 of 3412 changed files");
    });

    it("a PR of exactly 3000 files is complete, and is not stopped for the cap", async () => {
      const page = Array.from({ length: 100 }, (_, i) =>
        file(`src/f${i}.ts`, "added", "@@ -0,0 +1 @@\n+x"),
      );
      const r = await land(
        [5],
        [
          [FILES(5), [files(...page)]],
          [VIEW(5), [view({ changedFiles: 3000 })]],
        ],
        {
          dryRun: true,
        },
      );
      expect(r.code).toBe(0);
      expect(r.lines).toContain("LAND #5 test changes: none flagged");
    });

    it("a change that appears only on the merging head stops there, and nothing merges", async () => {
      const r = await land(
        [5],
        [
          [FILES(5), [files(), files(WEAKENED)]],
          [VIEW(5), [view(), view()]],
          ...green,
          ...landed(),
        ],
      );
      expect(r.code).toBe(1);
      expect(r.lines).toContain(
        `LAND #5 test change: ${T}: removed assertion not re-added: expect(count()).toBe(3);`,
      );
      expect(r.lines.at(-1)).toMatch(
        /^LAND #5 stopped reason=1 flagged test file is not named in the PR body: .*; checked before merging head aaaaaaa$/,
      );
      expect(kinds(r.calls)).toEqual(["checks"]);
    });

    it("a section removed from the body during the checks wait stops at the gate", async () => {
      const r = await land(
        [5],
        [
          [FILES(5), [files(WEAKENED)]],
          [VIEW(5), [view({ body: NAMED }), view({ body: "Fix." })]],
          ...green,
          ...landed(),
        ],
      );
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toMatch(
        /not named in the PR body: .*; checked before merging head aaaaaaa$/,
      );
      expect(kinds(r.calls)).toEqual(["checks"]);
    });

    it("--dry-run prints the list and the stop it would make", async () => {
      const r = await land(
        [5],
        [
          [FILES(5), [files(WEAKENED)]],
          [VIEW(5), [view()]],
        ],
        {
          dryRun: true,
        },
      );
      expect(r.code).toBe(1);
      expect(r.lines).toContain(
        `LAND #5 test change: ${T}: removed assertion not re-added: expect(count()).toBe(3);`,
      );
      expect(r.lines.at(-1)).toMatch(/^LAND #5 stopped reason=1 flagged test file is not named/);
    });

    it("--dry-run with the file named prints the list, then the plan", async () => {
      const r = await land(
        [5],
        [
          [FILES(5), [files(WEAKENED)]],
          [VIEW(5), [view({ body: NAMED })]],
        ],
        {
          dryRun: true,
        },
      );
      expect(r.code).toBe(0);
      expect(r.lines).toContain(
        `LAND #5 test change: ${T}: removed assertion not re-added: expect(count()).toBe(3);`,
      );
      expect(r.lines).toContain(`LAND #5 test changes: 1 flagged file, named in the PR body`);
      expect(r.lines.some((l) => l.startsWith("LAND #5 dry-run would: wait for checks"))).toBe(
        true,
      );
    });

    it("--dry-run says when nothing is flagged", async () => {
      const r = await land([5], [[VIEW(5), [view()]]], { dryRun: true });
      expect(r.lines).toContain("LAND #5 test changes: none flagged");
    });

    it("a files read GitHub refuses stops with the call and its reason", async () => {
      const r = await land(
        [5],
        [
          [FILES(5), [httpError(404, "Not Found")]],
          [VIEW(5), [view()]],
        ],
      );
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).toBe(
        "LAND #5 stopped reason=gh api pulls/5/files?per_page=100&page=1 failed: gh: Not Found (HTTP 404)",
      );
    });
  });

  // #1617 and #1755: the gate's minors and its two matcher gaps.
  describe("#1617 and #1755", () => {
    const patch = (...ls: string[]) => `@@ -1,${ls.length} +1,${ls.length} @@\n${ls.join("\n")}`;

    it("test paths match in any case, and a root spec/ directory holds tests", () => {
      for (const t of [
        "Tests/a.ts",
        "TESTS/fixtures/x.json",
        "E2E/a.ts",
        "spec/a.rb",
        "packages/x/spec/b.ts",
        "src/A.Test.ts",
        "src/b.SPEC.tsx",
      ]) {
        expect(isTestFile(t), t).toBe(true);
      }
      for (const n of ["src/spec/a.ts", "docs/spec.md", "specs/a.ts"]) {
        expect(isTestFile(n), n).toBe(false);
      }
    });

    it("a deleted non-code file under a test directory is named as a fixture, not as a test", () => {
      expect(testChangeFlags([file("tests/fixtures/old-site.json", "removed")])).toEqual([
        {
          file: "tests/fixtures/old-site.json",
          reasons: ["fixture deleted (not a test's code): say why"],
        },
      ]);
      expect(testChangeFlags([file("tests/a.test.ts", "removed")])).toEqual([
        { file: "tests/a.test.ts", reasons: ["test file deleted"] },
      ]);
    });

    it("a non-code file under a test directory is not scanned, and its left-out patch is not flagged", () => {
      expect(
        testChangeFlags([
          file(
            "tests/fixtures/page.html",
            "modified",
            patch("-<p>expect(x).toBe(1)</p>", "+<p>gone</p>"),
          ),
          file("tests/fixtures/big.json", "modified", undefined, { changes: 9_000 }),
          file("tests/__snapshots__/a.test.ts.snap", "modified", undefined, { changes: 9_000 }),
        ]),
      ).toEqual([]);
    });

    it("an added .only is flagged: it skips every other test in the file", () => {
      for (const line of [
        'it.only("a", () => {});',
        'describe.only("b", () => {});',
        'test.concurrent.only("c", async () => {});',
        'fit("d", () => {});',
        'fdescribe("e", () => {});',
      ]) {
        const f = file(T, "modified", patch(" keep();", `+${line}`));
        expect(testChangeFlags([f]), line).toEqual([
          { file: T, reasons: [`added .only: ${line}`] },
        ]);
      }
      // A word, a read, or an unrelated `only` is not.
      for (const line of ["const only = pick(xs);", "if (opts.only) run();", 'logger.only("x");']) {
        expect(testChangeFlags([file(T, "modified", patch(" keep();", `+${line}`))]), line).toEqual(
          [],
        );
      }
    });

    it("an added { skip: true } or { todo: true } in a test's options is flagged", () => {
      for (const line of [
        'it("a", { skip: true }, () => {});',
        'test("b", { todo: true }, () => {});',
      ]) {
        const f = file(T, "modified", patch(" keep();", `+${line}`));
        expect(testChangeFlags([f]), line).toEqual([{ file: T, reasons: [`added skip: ${line}`] }]);
      }
    });

    it("any changed line in a test runner's config is flagged, added or removed", () => {
      for (const name of [
        "vitest.config.ts",
        "cockpit/vitest.config.mts",
        "vitest.workspace.ts",
        "playwright.config.ts",
      ]) {
        const f = file(
          name,
          "modified",
          patch('-    exclude: ["dist/**"],', '+    exclude: ["dist/**", "tests/slow/**"],'),
        );
        expect(testChangeFlags([f]), name).toEqual([
          {
            file: name,
            reasons: [
              'test runner config changed: -exclude: ["dist/**"],',
              'test runner config changed: +exclude: ["dist/**", "tests/slow/**"],',
            ],
          },
        ]);
      }
      // Round 1 (#1812): a removed project, one item of a multi-line array, a grepInvert.
      for (const line of [
        '-  { extends: true, test: { name: "node", include: ["tests/**/*.test.ts"] } },',
        '-      "tests/**/*.test.ts",',
        "+  grepInvert: /@slow/,",
      ]) {
        const f = file("vitest.config.ts", "modified", patch(" keep,", line));
        expect(testChangeFlags([f]), line).toEqual([
          {
            file: "vitest.config.ts",
            reasons: [`test runner config changed: ${line.slice(0, 1)}${line.slice(1).trim()}`],
          },
        ]);
      }
      // A line only moved or re-indented is not a change.
      expect(
        testChangeFlags([
          file("vitest.config.ts", "modified", patch('-  include: ["a"],', '+    include: ["a"],')),
        ]),
      ).toEqual([]);
      expect(
        testChangeFlags([
          file("src/exclude.ts", "modified", patch("-  exclude: 1,", "+  exclude: 2,")),
        ]),
      ).toEqual([]);
    });

    it("a removed assertion re-added without its trailing comment is not a removal", () => {
      const f = file(T, "modified", patch("-expect(x).toBe(1); // flaky", "+expect(x).toBe(1);"));
      expect(testChangeFlags([f])).toEqual([]);
      // A string is still compared whole: a // inside it is not a comment.
      const g = file(
        T,
        "modified",
        patch('-expect(u).toBe("http://a"); // x', '+expect(u).toBe("http://b");'),
      );
      expect(testChangeFlags([g])[0]?.reasons).toEqual([
        'removed assertion not re-added: expect(u).toBe("http://a"); // x',
      ]);
    });

    it("#1755: a matcher line opening with }) or ]) is an assertion line", () => {
      for (const line of [
        "}).toEqual({ a: 1 });",
        "]).toStrictEqual([1]);",
        "}).not.toThrow();",
        "})).resolves.toBe(1);",
      ]) {
        const f = file(T, "modified", patch(`-${line}`, " keep();"));
        expect(testChangeFlags([f]), line).toEqual([
          { file: T, reasons: [`removed assertion not re-added: ${line}`] },
        ]);
      }
      for (const line of ["});", "}).catch(() => {});", "]);"]) {
        expect(testChangeFlags([file(T, "modified", patch(`-${line}`, " keep();"))]), line).toEqual(
          [],
        );
      }
    });

    it("#1755: a type assertion's matcher line with generics or .returns is an assertion line", () => {
      for (const line of [
        ").toEqualTypeOf<{ a: number }>();",
        ").returns.toEqualTypeOf<string>();",
        ").parameters.toEqualTypeOf<[number]>();",
      ]) {
        const f = file(T, "modified", patch(`-${line}`, " keep();"));
        expect(testChangeFlags([f]), line).toEqual([
          { file: T, reasons: [`removed assertion not re-added: ${line}`] },
        ]);
      }
    });

    it("#1755: a line of an expected value written across lines is part of the assertion", () => {
      const f = file(
        T,
        "modified",
        [
          "@@ -10,6 +10,6 @@",
          "   expect(read()).toEqual({",
          "     id: 7,",
          "-    a: 1,",
          "+    a: 2,",
          "     b: [1, 2],",
          "   });",
          "   other({",
          "-    a: 1,",
          "+    a: 3,",
          "   });",
        ].join("\n"),
      );
      expect(testChangeFlags([f])).toEqual([
        { file: T, reasons: ["removed assertion not re-added: a: 1,"] },
      ]);
      // The value opened on a matcher line Prettier split off, and a value moved within it.
      const g = file(
        T,
        "modified",
        [
          "@@ -3,6 +3,6 @@",
          "   expect(",
          "     read(),",
          "   ).toEqual([",
          "-    1,",
          "     2,",
          "+    1,",
          "   ]);",
        ].join("\n"),
      );
      expect(testChangeFlags([g])).toEqual([]);
      const h = file(
        T,
        "modified",
        [
          "@@ -3,5 +3,5 @@",
          "   ).toMatchObject({",
          "-    ok: true,",
          "+    ok: false,",
          "   });",
        ].join("\n"),
      );
      expect(testChangeFlags([h])).toEqual([
        { file: T, reasons: ["removed assertion not re-added: ok: true,"] },
      ]);
    });

    it("round 1 (#1812): fit( must name a test; skip, todo and only may stand on their own line", () => {
      const flag = (line: string) =>
        testChangeFlags([file(T, "modified", patch(" keep();", `+${line}`))]);
      expect(flag('fit([req("price-signal", "met")]),')).toEqual([]);
      expect(flag("fit([a, b]),")).toEqual([]);
      expect(flag("  skip: true,")[0]?.reasons).toEqual(["added skip: skip: true,"]);
      expect(flag('it("a", { only: true }, () => {});')[0]?.reasons).toEqual([
        'added skip: it("a", { only: true }, () => {});',
      ]);
    });

    it("round 1 (#1812): only a matcher opens a value, and a template literal left open does not", () => {
      const sorted = file(
        T,
        "modified",
        [
          "@@ -1,4 +1,4 @@",
          "   const s = arr.toSorted((a, b) => {",
          "-    return a - b;",
          "+    return b - a;",
          "   });",
        ].join("\n"),
      );
      expect(testChangeFlags([sorted])).toEqual([]);
      const snap = file(
        T,
        "modified",
        [
          "@@ -1,6 +1,6 @@",
          "   expect(x).toMatchInlineSnapshot(`",
          "     a: 1",
          "   `);",
          "   other({",
          "-    z: 1,",
          "+    z: 2,",
          "   });",
        ].join("\n"),
      );
      expect(testChangeFlags([snap])).toEqual([]);
    });

    it("round 1 (#1812): a long run of // takes linear time", () => {
      const t = "x//".repeat(40_000);
      const f = file(T, "modified", patch(`-${t}`, `+${t}y`));
      const at = performance.now();
      testChangeFlags([f]);
      expect(performance.now() - at).toBeLessThan(500);
    });

    it("round 2 (#1812): a comment on the matcher line still opens the value", () => {
      for (const opener of ["expect(x).toEqual({ // shape", "expect(x).toEqual({ /* shape */"]) {
        const f = file(
          T,
          "modified",
          ["@@ -1,4 +1,4 @@", `   ${opener}`, "-    a: 1,", "+    a: 2,", "   });"].join("\n"),
        );
        expect(testChangeFlags([f]), opener).toEqual([
          { file: T, reasons: ["removed assertion not re-added: a: 1,"] },
        ]);
      }
    });

    it("round 2 (#1812): fit( with a variable name or its title on the next line is a .only", () => {
      for (const line of ["fit(name, () => {", "fit("]) {
        const f = file(T, "modified", patch(" keep();", `+${line}`));
        expect(testChangeFlags([f]), line).toEqual([
          { file: T, reasons: [`added .only: ${line}`] },
        ]);
      }
    });

    it("round 2 (#1812): a runner config renamed, or with its patch left out, is flagged; a comment-only change is not", () => {
      expect(
        testChangeFlags([
          file("vitest.config.bak", "renamed", undefined, {
            previous_filename: "vitest.config.ts",
          }),
        ]),
      ).toEqual([
        {
          file: "vitest.config.bak",
          reasons: ["test runner config renamed from vitest.config.ts"],
        },
      ]);
      expect(
        testChangeFlags([file("vitest.config.ts", "modified", undefined, { changes: 900 })]),
      ).toEqual([
        {
          file: "vitest.config.ts",
          reasons: ["test runner config changed, and GitHub left out the patch: read the diff"],
        },
      ]);
      expect(
        testChangeFlags([
          file("vitest.config.ts", "modified", patch("-  // old note", "+  // new note")),
        ]),
      ).toEqual([]);
    });

    it("round 3 (#1812): an unclosed ' or \" is a misread, so it does not stop a value opening", () => {
      for (const opener of [
        "expect(s.split(/'/)).toEqual([",
        "expect(render(<p>Don't</p>)).toMatchObject({",
        "expect(s.split(/`/)).toEqual([",
      ]) {
        const f = file(
          T,
          "modified",
          ["@@ -1,4 +1,4 @@", `   ${opener}`, "-    x: 1,", "+    x: 2,", "   ]);"].join("\n"),
        );
        expect(testChangeFlags([f]), opener).toEqual([
          { file: T, reasons: ["removed assertion not re-added: x: 1,"] },
        ]);
      }
      const f = file(T, "modified", patch(" keep();", "+fit(names[0], () => {"));
      expect(testChangeFlags([f])[0]?.reasons).toEqual(["added .only: fit(names[0], () => {"]);
    });

    it("round 3 (#1812): a renamed runner config also lists what changed in it", () => {
      expect(
        testChangeFlags([
          file(
            "vitest.config.mts",
            "renamed",
            patch('-  include: ["tests/**"],', '+  include: ["tests/a/**"],'),
            {
              previous_filename: "vitest.config.ts",
            },
          ),
        ]),
      ).toEqual([
        {
          file: "vitest.config.mts",
          reasons: [
            "test runner config renamed from vitest.config.ts",
            'test runner config changed: -include: ["tests/**"],',
            'test runner config changed: +include: ["tests/a/**"],',
          ],
        },
      ]);
    });

    it("a stop says when a flagged file is written only outside the section, or only where a reader cannot see it", async () => {
      for (const [body, why] of [
        [
          `Test changes: none\n\n${T}: dup`,
          `${T} is written outside the "Test changes:" section, which ends at a heading, or at a blank line followed by anything but a list item`,
        ],
        [
          `Test changes:\n\n\`\`\`\n${T}\n\`\`\``,
          `${T} is written only where a reader cannot see it (an HTML comment, a fenced block or a link's destination), which does not count`,
        ],
        [
          `Test changes:\n- see below\n<!-- ${T} -->`,
          `${T} is written only where a reader cannot see it (an HTML comment, a fenced block or a link's destination), which does not count`,
        ],
        [
          `Tests changed: ${T}: why`,
          `${T} is written in the body, but not under a "Test changes:" line or heading`,
        ],
      ] as const) {
        const r = await land(
          [5],
          [
            [FILES(5), [files(WEAKENED)]],
            [VIEW(5), [view({ body })]],
          ],
        );
        expect(r.code, body).toBe(1);
        expect(r.lines.at(-1), body).toContain(why);
      }
      // Round 1 (#1812): a longer path is not a hidden mention of the flagged one.
      const r = await land(
        [5],
        [
          [FILES(5), [files(WEAKENED)]],
          [VIEW(5), [view({ body: `Test changes:\n- ${T}x: renamed` })]],
        ],
      );
      expect(r.code).toBe(1);
      expect(r.lines.at(-1)).not.toMatch(/is written/);
    });
  });
});

/**
 * #2035. On 2026-11-11, `land-prs 142 --repo reddoorla/vineyard-custom-homes --base staging`
 * printed `checks passed on 9329069`, then stopped on `mergeStateStatus=BLOCKED`. The
 * `staging` ruleset requires `ci / ci`, whose Actions run was still queued behind a runner,
 * so it had no check run yet; only Netlify's three runs existed. The watcher read "every run
 * that exists has concluded" as passed. It now also waits for every context the base's
 * `required_status_checks` rule names.
 */
describe("land-prs: exact line states of a test file (#1936, #2004, #1822)", () => {
  const T = "tests/scripts/thing.test.ts";
  const file = (patch: string, texts?: { before: unknown; after: unknown }): PrFile =>
    ({
      filename: T,
      status: "modified",
      changes: 2,
      patch,
      ...(texts === undefined ? {} : { texts }),
    }) as unknown as PrFile;
  // The file's text before and after, read by the parser, as the gate gives them.
  const exact = async (before: string, after: string, patch: string) =>
    file(patch, { before: await lineStatesOf(before, T), after: await lineStatesOf(after, T) });
  const reasonsOf = (f: PrFile) => testChangeFlags([f]).flatMap((x) => x.reasons);

  it("a bullet and a glob inside a template literal raise nothing, from the file's real states (#1936)", async () => {
    // A Markdown bullet opens no JSDoc, and a glob in a template is text, not a comment.
    const bullet = await exact(
      [
        "const out = 'x';",
        "const md = `# Heading",
        "",
        "* item one",
        "* item two",
        "`;",
        "expect(render(md)).toBe(out);",
      ].join("\n"),
      [
        "const out = 'x';",
        "const md = `# Heading",
        "",
        "* item one",
        "* item two",
        "`;",
        "  expect(render(md)).toBe(out);",
      ].join("\n"),
      "@@ -5,3 +5,3 @@\n * item two\n `;\n-expect(render(md)).toBe(out);\n+  expect(render(md)).toBe(out);\n",
    );
    expect(reasonsOf(bullet)).toEqual([]);
    // Without the file's states the guess reads the hunk as JSDoc, and flags the re-indent.
    expect(reasonsOf(file(bullet.patch!))).toEqual([
      "removed assertion not re-added: expect(render(md)).toBe(out);",
    ]);
    // The hunk starts inside the template, so the guess reads it as code.
    const glob = await exact(
      ["const md = `", "Run the linter on", "every file", "and report.", "`;"].join("\n"),
      ["const md = `", "Run the linter on", "src/* files", "and report.", "`;"].join("\n"),
      "@@ -2,4 +2,4 @@\n Run the linter on\n-every file\n+src/* files\n and report.\n `;\n",
    );
    expect(reasonsOf(glob)).toEqual([]);
    expect(reasonsOf(file(glob.patch!))).toEqual([
      "existing line now inside a block comment: and report.",
    ]);
  });

  it("a closer moved down, with text on its added line, wraps the line it now hides (#2004)", async () => {
    for (const closer of ["end of notes */", "**/", "// end */"]) {
      const f = await exact(
        ["/* notes", "more notes text", "*/", "const a = 1;"].join("\n"),
        ["/* notes", "more notes text", "const a = 1;", closer].join("\n"),
        `@@ -2,3 +2,3 @@\n more notes text\n-*/\n const a = 1;\n+${closer}\n`,
      );
      expect(reasonsOf(f), closer).toEqual([
        "existing line now inside a block comment: const a = 1;",
      ]);
      // The guess reads the same hunk as code, as on main: nothing is seen.
      expect(reasonsOf(file(f.patch!)), closer).toEqual([]);
    }
  });

  it("a removed line inside an inline snapshot is a value, flagged when not re-added (#1822)", async () => {
    const gone = await exact(
      ["expect(out).toMatchInlineSnapshot(`", '  "alpha"', "`);"].join("\n"),
      ["expect(out).toMatchInlineSnapshot(`", '  "beta"', "`);"].join("\n"),
      '@@ -1,3 +1,3 @@\n expect(out).toMatchInlineSnapshot(`\n-  "alpha"\n+  "beta"\n `);\n',
    );
    expect(reasonsOf(gone)).toEqual(['removed assertion not re-added: "alpha"']);
    expect(reasonsOf(file(gone.patch!))).toEqual([]);
    // Re-indented, it is re-added: an inline snapshot's text is the same text.
    const reindented = await exact(
      ["expect(out).toMatchInlineSnapshot(`", '  "alpha"', "`);"].join("\n"),
      ["expect(out).toMatchInlineSnapshot(`", '    "alpha"', "`);"].join("\n"),
      '@@ -1,3 +1,3 @@\n expect(out).toMatchInlineSnapshot(`\n-  "alpha"\n+    "alpha"\n `);\n',
    );
    expect(reasonsOf(reindented)).toEqual([]);
  });

  it("a value whose matcher is more than three lines below it is flagged (#1822)", async () => {
    // The matcher line is outside the patch's three context lines, so the guess never sees it.
    const far = await exact(
      [
        "expect(",
        "  first,",
        "  second,",
        "  third,",
        "  fourth,",
        "  fifth",
        ").toBe(value);",
      ].join("\n"),
      [
        "expect(",
        "  first2,",
        "  second,",
        "  third,",
        "  fourth,",
        "  fifth",
        ").toBe(value);",
      ].join("\n"),
      "@@ -1,5 +1,5 @@\n expect(\n-  first,\n+  first2,\n   second,\n   third,\n   fourth,\n",
    );
    expect(reasonsOf(far)).toEqual(["removed assertion not re-added: first,"]);
    expect(reasonsOf(file(far.patch!))).toEqual([]);
  });

  it("a state input that does not parse, or that cannot be rebuilt, is not used", async () => {
    // Unterminated template: a parse diagnostic, so there are no states at all.
    expect(await lineStatesOf("const a = `x\nit.skip('a', () => {});", T)).toBeNull();
    expect(await lineStatesOf("const a = 1;\n", T)).not.toBeNull();
    const after = ["const out = 1;", "expect(out).toBe(2);"].join("\n");
    const patch =
      "@@ -1,2 +1,2 @@\n const out = 1;\n-expect(out).toBe(1);\n+expect(out).toBe(2);\n";
    expect(rebuildBefore(after, patch)).toBe(["const out = 1;", "expect(out).toBe(1);"].join("\n"));
    // A context line the head text does not have: the old text cannot be rebuilt.
    expect(rebuildBefore(after, patch.replace("const out = 1;", "const out = 9;"))).toBeNull();
    // A hunk header that does not line up with the text: also not rebuilt.
    expect(rebuildBefore(after, patch.replace("@@ -1,2 +1,2 @@", "@@ -3,2 +3,2 @@"))).toBeNull();
  });

  it("the gate reads a test file's head text, and a file it cannot read is read from its patch", async () => {
    const after = ["const md = `", "Run the linter on", "src/* files", "and report.", "`;"].join(
      "\n",
    );
    const patch =
      "@@ -2,4 +2,4 @@\n Run the linter on\n-every file\n+src/* files\n and report.\n `;\n";
    const f = file(patch);
    const files = (...fs: PrFile[]): RunResult => ok(JSON.stringify(fs));
    const contents = (text: string) =>
      ok(JSON.stringify({ encoding: "base64", content: Buffer.from(text).toString("base64") }));
    const CONTENTS = new RegExp(`^gh api ${P}/contents/`);
    const through = (route: RunResult): Route[] => [
      [VIEW(5), [view(), view(), merged()]],
      [FILES(5), [files(f)]],
      [CONTENTS, [route]],
      ...green,
      ...landed(),
    ];
    const read = await land([5], through(contents(after)));
    expect(read.code).toBe(0);
    expect(read.lines.some((l) => l.startsWith("LAND #5 test change: "))).toBe(false);
    const unread = await land([5], through(httpError(404, "Not Found")));
    expect(unread.code).toBe(1);
    expect(unread.lines).toContain(
      "LAND #5 test change: tests/scripts/thing.test.ts: existing line now inside a block comment: and report.",
    );
  });
});

describe("land-prs: test-change gate, review round 1 (#1822, #2004, #1936)", () => {
  const T = "tests/scripts/thing.test.ts";
  const TSX = "tests/scripts/thing.test.tsx";
  const file = (patch: string, texts?: { before: unknown; after: unknown }, name = T): PrFile =>
    ({
      filename: name,
      status: "modified",
      changes: 2,
      patch,
      ...(texts === undefined ? {} : { texts }),
    }) as unknown as PrFile;
  const reasonsOf = (f: PrFile) => testChangeFlags([f]).flatMap((x) => x.reasons);
  // One hunk over the whole file: the common head and tail are context, the rest is `-` then `+`.
  const oneHunk = (before: string, after: string): string => {
    const a = before.split("\n");
    const b = after.split("\n");
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let tail = 0;
    while (
      tail < a.length - head &&
      tail < b.length - head &&
      a[a.length - 1 - tail] === b[b.length - 1 - tail]
    ) {
      tail++;
    }
    const lines = [
      ...a.slice(0, head).map((l) => ` ${l}`),
      ...a.slice(head, a.length - tail).map((l) => `-${l}`),
      ...b.slice(head, b.length - tail).map((l) => `+${l}`),
      ...a.slice(a.length - tail).map((l) => ` ${l}`),
    ];
    return `@@ -1,${a.length} +1,${b.length} @@\n${lines.join("\n")}`;
  };
  // The change read with the parser's states of both texts, as the gate gives them.
  const gateOf = async (before: string, after: string, name = T) =>
    reasonsOf(
      file(
        oneHunk(before, after),
        { before: await lineStatesOf(before, name), after: await lineStatesOf(after, name) },
        name,
      ),
    );
  // The same change read from its patch alone, as on main.
  const patchOnly = (before: string, after: string, name = T) =>
    reasonsOf(file(oneHunk(before, after), undefined, name));

  // #1822 item 1: an assertion moved into an inline snapshot's text is removed, not re-added.
  it.each([
    "expect(src).toMatchInlineSnapshot(`",
    "const never = () => expect(0).toMatchInlineSnapshot(`",
    "x.toMatchInlineSnapshot(`",
  ])("an assertion parked in an inline snapshot (%s) is not re-added", async (opener) => {
    const before = ['it("x", () => {', "  expect(a).toBe(1);", "  foo();", "});"].join("\n");
    const after = [
      'it("x", () => {',
      "  foo();",
      `  ${opener}`,
      "  expect(a).toBe(1);",
      "  `);",
      "});",
    ].join("\n");
    expect(await gateOf(before, after)).toEqual([
      "removed assertion not re-added: expect(a).toBe(1);",
    ]);
  });

  // Round 2: an added line of an inline snapshot re-adds only a removed snapshot line.
  it("a plain value line parked in an inline snapshot does not re-add the value", async () => {
    const before = ["expect(x).toEqual([", '"a",', '"b",', "]);"].join("\n");
    const after = [
      "expect(x).toEqual([",
      '"b",',
      "]);",
      "y.toMatchInlineSnapshot(`",
      '"a",',
      "`);",
    ].join("\n");
    expect(await gateOf(before, after)).toEqual(['removed assertion not re-added: "a",']);
  });

  it("a snapshot line re-added inside a snapshot is not flagged", async () => {
    const before = ["y.toMatchInlineSnapshot(`", '"a",', '"b",', "`);"].join("\n");
    const after = ["y.toMatchInlineSnapshot(`", '"b",', '"a",', "`);"].join("\n");
    expect(await gateOf(before, after)).toEqual([]);
  });

  // Round 3: template text that is a value re-adds itself, whatever matcher holds it.
  it.each([
    ["a matcher on any receiver", "  ctx.expect(f).toBe(`"],
    ["a bare expect", "  expect(f).toBe(`"],
    ["an error snapshot", "  expect(f).toThrowErrorMatchingInlineSnapshot(`"],
    ["a snapshot with properties", "  expect(f).toMatchInlineSnapshot({ a: 1 }, `"],
  ])("a template value moved unchanged with its test is not flagged: %s", async (_, call) => {
    const moved = ['it("a", () => {', call, "  boom", "`);", "});"];
    const other = ['it("b", () => {', "  run();", "  stop();", "  wait();", "});"];
    expect(await gateOf([...moved, ...other].join("\n"), [...other, ...moved].join("\n"))).toEqual(
      [],
    );
  });

  it("a check removed from an assertion helper's body stays a removed value", async () => {
    const before = [
      "function assertShape(x: { a: number; b: number }) {",
      '  if (x.a !== 1) throw new Error("a");',
      '  if (x.b !== 2) throw new Error("b");',
      "}",
    ];
    const after = before.filter((l) => !l.includes("x.a"));
    expect(await gateOf(before.join("\n"), after.join("\n"))).toEqual([
      'removed assertion not re-added: if (x.a !== 1) throw new Error("a");',
    ]);
  });

  it("a skip removed from an inline snapshot's text backs no added skip", async () => {
    const before = [
      "expect(o).toMatchInlineSnapshot(`",
      'it.skip("a", f);',
      "`);",
      'it("a", f);',
    ].join("\n");
    const after = ["expect(o).toMatchInlineSnapshot(`", "`);", 'it.skip("a", f);'].join("\n");
    expect(await gateOf(before, after)).toEqual(['added skip: it.skip("a", f);']);
  });

  // #1822 item 2: every receiver of an expected value, not only a bare `expect(`.
  it.each([
    "expect<Foo>(x).toEqual({",
    "ctx.expect(x).toEqual({",
    "test.expect(x).toEqual({",
    "expectBody(x).toEqual({",
    "held.toEqual({",
    "t.assert.deepEqual(x, {",
    "(expect(x)).toEqual({",
    "expect['soft'](x).toEqual({",
    "expect?.(x).toEqual({",
    "assert.deepEqual<Foo>(x, {",
  ])("a changed value under `%s` is a removed value", async (opener) => {
    const body = (a: number) =>
      [`it("x", () => {`, `  ${opener}`, `    a: ${a},`, "    b: 2,", "  });", "});"].join("\n");
    expect(await gateOf(body(1), body(9))).toEqual(["removed assertion not re-added: a: 1,"]);
  });

  // Round 2: the opener is more than three lines above the changed value, so the patch's
  // context never shows it. Only the parser's states read it.
  const farBody = (opener: string, a: number) =>
    [
      `it("x", () => {`,
      `  ${opener}`,
      "    k1: 0,",
      "    k2: 0,",
      "    k3: 0,",
      "    k4: 0,",
      `    a: ${a},`,
      "    b: 2,",
      "  });",
      "});",
    ].join("\n");
  const farPatch =
    "@@ -4,5 +4,5 @@\n     k2: 0,\n     k3: 0,\n     k4: 0,\n-    a: 1,\n+    a: 9,\n     b: 2,\n";
  it.each([
    "expect<Foo>(x).toEqual({",
    "ctx.expect(x).toEqual({",
    "test.expect(x).toEqual({",
    "expectBody(x).toEqual({",
    "t.assert.deepEqual(x, {",
    "assert.deepEqual<Foo>(x, {",
    "(expect(x)).toEqual({",
  ])("a far changed value under `%s` is a removed value", async (opener) => {
    const f = file(farPatch, {
      before: await lineStatesOf(farBody(opener, 1), T),
      after: await lineStatesOf(farBody(opener, 9), T),
    });
    expect(reasonsOf(f)).toEqual(["removed assertion not re-added: a: 1,"]);
    // The patch alone, as on main, cannot see the opener.
    expect(reasonsOf(file(farPatch))).toEqual([]);
  });

  it("a far changed value under a call that is not an assertion is not flagged", async () => {
    const f = file(farPatch, {
      before: await lineStatesOf(farBody("build({", 1), T),
      after: await lineStatesOf(farBody("build({", 9), T),
    });
    expect(reasonsOf(f)).toEqual([]);
  });

  // Round 2: the closing line of a multi-line assertion is a value, the last line included.
  it("a changed closing line of a multi-line expect is a removed value", async () => {
    const before = ["expect(", "run({", "a: 1,", "}),", ").toBe(true)"].join("\n");
    const after = ["expect(", "run({", "a: 1,", "}) || true,", ").toBe(true)"].join("\n");
    expect(await gateOf(before, after)).toEqual(["removed assertion not re-added: }),"]);
  });

  it("a changed last line of a multi-line expect is a removed value", async () => {
    const before = ['it("x", () => {', "  expect(", "    run(1),", "  );", "});"].join("\n");
    const after = ['it("x", () => {', "  expect(", "    run(1),", "  ) || true;", "});"].join("\n");
    expect(await gateOf(before, after)).toEqual(["removed assertion not re-added: );"]);
  });

  // #1822 item 3: TypeScript breaks lines at U+2028 and a lone CR; the arrays break at LF only.
  // A snapshot's value is read from the parser's lines alone, so a shifted map misses it.
  it.each([
    ["a U+2028 earlier in a comment", "// a\u2028// b\u2028"],
    ["a lone CR earlier in a comment", "// a\r// b"],
  ])("a snapshot value is read at its own line after %s", async (_, head) => {
    const body = (v: string) =>
      [
        head,
        'it("x", () => {',
        "  expect(out).toMatchInlineSnapshot(`",
        `    "${v}"`,
        "  `);",
        "});",
      ].join("\n");
    expect(await gateOf(body("alpha"), body("beta"))).toEqual([
      'removed assertion not re-added: "alpha"',
    ]);
  });

  // #1822 item 4: a file with JSX is not read by the parser's states, so it reads as on main.
  it.each(["const a = <p>{x}/*.ts</p>;", "const a = <p>/* hi</p>;"])(
    "a file with JSX text (%s) gets no state input and reads as on main",
    async (jsx) => {
      const before = [
        jsx,
        'it("x", () => {',
        "  a1();",
        "  expect(a).toBe(1);",
        "  b();",
        "});",
      ].join("\n");
      const after = [
        jsx,
        'it("x", () => {',
        "  a1();",
        "  /*",
        "  expect(a).toBe(1);",
        "  b();",
        "  */",
        "});",
      ].join("\n");
      expect(await lineStatesOf(after, TSX)).toBeNull();
      expect(await gateOf(before, after, TSX)).toEqual(patchOnly(before, after, TSX));
    },
  );

  it("a .tsx file is parsed as TSX, so `<T>(` in it is JSX and reads as no states", async () => {
    expect(await lineStatesOf("const f = <T>(x: T) => x;\n", TSX)).toBeNull();
    expect(await lineStatesOf("const f = <T>(x: T) => x;\n", T)).not.toBeNull();
  });

  // Round 2: a self-closing element and a fragment are JSX too, so their file reads as on main.
  it.each(["const a = <A/>;", "const a = <></>;"])(
    "a file whose only JSX is `%s` gets no state input",
    async (src) => {
      expect(await lineStatesOf(src, TSX)).toBeNull();
    },
  );

  // #1822 item 5: a file too deep for the walk is read as on main, not thrown.
  it.each([
    ["20,000 joined strings", `const s = ${Array(20_000).fill('"a"').join(" + ")};\n`],
    ["a 5,000-call chain", `const s = a${".b()".repeat(5_000)};\n`],
  ])("a file with %s is read as on main, not thrown", async (_, src) => {
    await expect(lineStatesOf(src, T)).resolves.toBeNull();
  });

  // #1822 item 6: each mutant below must go red.
  it("an assertion removed and re-added inside a block comment is not re-added", async () => {
    const before = ['it("x", () => {', "  expect(a).toBe(1);", "  foo();", "});"].join("\n");
    const after = [
      'it("x", () => {',
      "  /*",
      "  expect(a).toBe(1);",
      "  */",
      "  foo();",
      "});",
    ].join("\n");
    expect(await gateOf(before, after)).toEqual([
      "removed assertion not re-added: expect(a).toBe(1);",
    ]);
  });

  it("a skip that was only commented out backs no added skip", async () => {
    const before = [
      'it("x", () => {',
      "  /*",
      '  it.skip("a", f);',
      "  */",
      "  foo();",
      "});",
    ].join("\n");
    const after = ['it("x", () => {', '  it.skip("a", f);', "  foo();", "});"].join("\n");
    expect(await gateOf(before, after)).toEqual(['added skip: it.skip("a", f);']);
  });

  it("a context line that starts with a closer is not the line a comment wraps", () => {
    // The added `/* note` opens a comment above the context `*\/`, which hides nothing.
    const patch = "@@ -1,3 +1,4 @@\n const x = 1;\n+/* note\n */\n foo();";
    expect(reasonsOf(file(patch))).toEqual([]);
  });

  it("a runner config line removed twice and re-added twice is unchanged, not moved", () => {
    const patch = [
      "@@ -1,4 +1,4 @@",
      " export default {",
      '-  exclude: ["a"],',
      '-  exclude: ["a"],',
      '+    exclude: ["a"],',
      '+    exclude: ["a"],',
      " };",
    ].join("\n");
    expect(testChangeFlags([file(patch, undefined, "vitest.config.ts")])).toEqual([]);
  });

  it("a state input that does not cover every line of the patch is not used", async () => {
    const before = ['it("x", () => {', "  expect(a).toBe(1);", "  foo();", "});"].join("\n");
    const after = ['it("x", () => {', "  foo();", "});"].join("\n");
    const patch = oneHunk(before, after);
    const whole = await lineStatesOf(after, T);
    // Missing the old side's lines, or the new side's, each reads as on main.
    expect(reasonsOf(file(patch, { before: [], after: whole }))).toEqual(reasonsOf(file(patch)));
    expect(
      reasonsOf(file(patch, { before: await lineStatesOf(before, T), after: whole?.slice(0, 1) })),
    ).toEqual(reasonsOf(file(patch)));
  });

  it("rebuildBefore returns null when an old start, a new count or a tail does not hold", () => {
    const after = ["const out = 1;", "expect(out).toBe(2);", "foo();"].join("\n");
    const patch =
      "@@ -1,2 +1,2 @@\n const out = 1;\n-expect(out).toBe(1);\n+expect(out).toBe(2);\n";
    expect(rebuildBefore(after, patch)).toBe(
      ["const out = 1;", "expect(out).toBe(1);", "foo();"].join("\n"),
    );
    // An old start that the rebuilt text does not reach.
    expect(rebuildBefore(after, patch.replace("@@ -1,2 +1,2 @@", "@@ -2,2 +1,2 @@"))).toBeNull();
    // A new count the hunk's new lines do not make.
    expect(rebuildBefore(after, patch.replace("@@ -1,2 +1,2 @@", "@@ -1,2 +1,3 @@"))).toBeNull();
  });

  it("the head text is read at the PR's head sha, and only as base64 text", async () => {
    const after = ["const md = `", "Run the linter on", "src/* files", "and report.", "`;"].join(
      "\n",
    );
    const patch =
      "@@ -2,4 +2,4 @@\n Run the linter on\n-every file\n+src/* files\n and report.\n `;\n";
    const f = file(patch);
    const listed = (...fs: PrFile[]): RunResult => ok(JSON.stringify(fs));
    const contents = (text: string, encoding = "base64") =>
      ok(JSON.stringify({ encoding, content: Buffer.from(text).toString("base64") }));
    const AT_HEAD = new RegExp(`^gh api ${P}/contents/.*\\?ref=${A}$`);
    const through = (route: RunResult): Route[] => [
      [VIEW(5), [view(), view(), merged()]],
      [FILES(5), [listed(f)]],
      [AT_HEAD, [route]],
      ...green,
      ...landed(),
    ];
    const read = await land([5], through(contents(after)));
    expect(read.code).toBe(0);
    // The same text, not labelled base64: read as absent, so the patch alone is read.
    const labelled = await land([5], through(contents(after, "none")));
    expect(labelled.code).toBe(1);
    expect(labelled.lines).toContain(
      "LAND #5 test change: tests/scripts/thing.test.ts: existing line now inside a block comment: and report.",
    );
  });
});

describe("land-prs: runner config lines and fit.each (#1822)", () => {
  const CONFIG = "vitest.config.ts";
  const config = (patch: string): string[] =>
    testChangeFlags([{ filename: CONFIG, status: "modified", patch } as PrFile]).flatMap(
      (x) => x.reasons,
    );

  it("an exclude moved to another project is flagged; one re-indented in place is not", () => {
    expect(
      config(
        '@@ -1,5 +1,5 @@\n export default {\n-  exclude: ["a"],\n   name: "two",\n+  exclude: ["a"],\n }',
      ),
    ).toEqual(['test runner config line moved: exclude: ["a"],']);
    expect(
      config('@@ -1,3 +1,3 @@\n export default {\n-  exclude: ["a"],\n+    exclude: ["a"],\n }'),
    ).toEqual([]);
  });

  it("a fit.each is not a .only: Vitest has no fit, and the Jest form is not read as one", () => {
    const one = (line: string) =>
      testChangeFlags([
        {
          filename: "tests/x.test.ts",
          status: "modified",
          patch: `@@ -1 +1,2 @@\n keep();\n+${line}`,
        } as PrFile,
      ]).flatMap((x) => x.reasons);
    expect(one('fit.each(rows)("x", () => {});')).toEqual([]);
    expect(one('fit("x", () => {});')).toEqual([`added .only: fit("x", () => {});`]);
  });
});

describe("land-prs: required checks (#2035)", () => {
  // The shape GET rules/branches/{base} gives a required_status_checks rule (GitHub's REST
  // docs); the contexts are what must pass.
  const requiredRule = (contexts: string[], ruleset_id = 2035): Rule => ({
    type: "required_status_checks",
    ruleset_id,
    parameters: {
      strict_required_status_checks_policy: false,
      required_status_checks: contexts.map((context) => ({ context })),
    },
  });
  const requireCi = rules(
    pullRequestRule(["merge", "squash", "rebase"]),
    requiredRule(["ci / ci"]),
  );
  // Classic protection requiring `ci / ci`, as the self-updating recipe sets it.
  const CLASSIC_CI = ok(
    JSON.stringify({
      name: "main",
      protected: true,
      protection: {
        enabled: true,
        required_status_checks: {
          enforcement_level: "non_admins",
          contexts: ["ci / ci"],
          checks: [{ context: "ci / ci", app_id: 15368 }],
        },
      },
    }),
  );
  // Netlify's three runs on #142's head. The old watcher printed "checks passed", so at least
  // one of them read as a pass; which one is not recorded, so one is a success here.
  const NETLIFY_ONLY = runs(
    ["Redirect rules - vineyard-custom-homes", "completed", "neutral"],
    ["Header rules - vineyard-custom-homes", "completed", "neutral"],
    ["Pages changed - vineyard-custom-homes", "completed", "success"],
  );
  const WITH_CI = (status: string, conclusion: string | null): RunResult =>
    runs(
      ["Redirect rules - vineyard-custom-homes", "completed", "neutral"],
      ["Header rules - vineyard-custom-homes", "completed", "neutral"],
      ["Pages changed - vineyard-custom-homes", "completed", "success"],
      ["ci / ci", status, conclusion],
    );

  it("reads the required contexts from every required_status_checks rule, once each", () => {
    expect(
      requiredChecksFrom([
        { type: "deletion", ruleset_id: 1 },
        requiredRule(["ci / ci", "build"], 1),
        requiredRule(["build", "lint"], 2),
        pullRequestRule(["merge"]),
      ]),
    ).toEqual([
      { context: "ci / ci", appId: null },
      { context: "build", appId: null },
      { context: "lint", appId: null },
    ]);
    // A rule with no list (reddoor-website's `main`, 2026-10-04), malformed entries, no rules.
    expect(
      requiredChecksFrom([
        { type: "required_status_checks", ruleset_id: 3, parameters: {} },
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ integration_id: 15368 }, null] },
        },
      ]),
    ).toEqual([]);
    expect(requiredChecksFrom([])).toEqual([]);
    expect(requiredChecksFrom(undefined)).toEqual([]);
  });

  it("keeps the app a required check must come from, and reads no bypass", () => {
    const bound = (context: string, integration_id: number) => ({ context, integration_id });
    expect(
      requiredChecksFrom([
        requiredRule(["ci / ci"], 1),
        {
          type: "required_status_checks",
          ruleset_id: 4,
          parameters: {
            required_status_checks: [
              bound("ci / ci", 15368),
              bound("lint", -1),
              bound("ci / ci", 15368),
            ],
          },
        },
      ]),
    ).toEqual([
      { context: "ci / ci", appId: null },
      { context: "ci / ci", appId: 15368 },
      { context: "lint", appId: null },
    ]);
    // Bypass fields, and `do_not_enforce_on_create` (a branch-creation rule), do not drop a
    // context: land-prs waits for it even when the caller could bypass it, on purpose.
    expect(
      requiredChecksFrom([
        {
          type: "required_status_checks",
          ruleset_id: 5,
          parameters: {
            do_not_enforce_on_create: true,
            required_status_checks: [{ context: "ci / ci" }],
            bypass_actors: [{ actor_id: 1, actor_type: "RepositoryRole", bypass_mode: "always" }],
            current_user_can_bypass: "always",
          },
        },
      ]),
    ).toEqual([{ context: "ci / ci", appId: null }]);
  });

  it("a required context is met only by a passing, neutral or skipped run or status", () => {
    const checks = checksFromRest(
      [
        { name: "passed", status: "completed", conclusion: "success" },
        { name: "neutral", status: "completed", conclusion: "neutral" },
        { name: "skipped", status: "completed", conclusion: "skipped" },
        { name: "queued", status: "queued", conclusion: null },
        { name: "running", status: "in_progress", conclusion: null },
        { name: "failed", status: "completed", conclusion: "failure" },
        { name: "cancelled", status: "completed", conclusion: "cancelled" },
      ],
      [
        { context: "status-ok", state: "success" },
        { context: "status-pending", state: "pending" },
        { context: "status-error", state: "error" },
      ],
    );
    const required = [
      "passed",
      "neutral",
      "skipped",
      "status-ok",
      "queued",
      "running",
      "status-pending",
      "failed",
      "status-error",
      "cancelled",
      "ci / ci",
    ].map((context) => ({ context, appId: null }));
    expect(unmetRequiredChecks(required, checks)).toEqual([
      { name: "queued", state: "pending" },
      { name: "running", state: "pending" },
      { name: "status-pending", state: "pending" },
      { name: "failed", state: "fail" },
      { name: "status-error", state: "fail" },
      { name: "cancelled", state: "cancel" },
      { name: "ci / ci", state: "missing" },
    ]);
    expect(unmetRequiredChecks([], checks)).toEqual([]);
  });

  it("a requirement bound to an app is met by that app's run, and a status only by a source that is not GitHub Actions", () => {
    const bound = (context: string, appId: number | null) => ({ context, appId });
    const checks = checksFromRest(
      [
        { name: "ci / ci", status: "completed", conclusion: "success", app: { id: 15368 } },
        { name: "lint", status: "completed", conclusion: "success", app: { id: 99 } },
      ],
      [
        { context: "ci / ci", state: "success" },
        { context: "deploy", state: "success" },
      ],
    );
    // Met: the Actions run; a status for an app other than Actions; an unbound status or run.
    // Unmet: a run from app 99 is not one bound to Actions; a status is not Actions' run.
    expect(
      unmetRequiredChecks(
        [
          bound("ci / ci", 15368),
          bound("ci / ci", 99),
          bound("ci / ci", null),
          bound("lint", 15368),
          bound("deploy", 15368),
          bound("deploy", null),
          bound("deploy", 99),
        ],
        checks,
      ),
    ).toEqual([
      { name: "lint", state: "missing" },
      { name: "deploy", state: "missing" },
    ]);
    // The issue's input: a status from another source does not meet a requirement bound to Actions.
    expect(
      unmetRequiredChecks(
        [bound("ci / ci", 15368)],
        checksFromRest([], [{ context: "ci / ci", state: "success" }]),
      ),
    ).toEqual([{ name: "ci / ci", state: "missing" }]);
  });

  it("a skipped run meets a required check only when no other run of that name and app exists", () => {
    const skipped = { name: "build", status: "completed", conclusion: "skipped" };
    const req = (appId: number | null) => [{ context: "build", appId }];
    // The issue's input: a skipped `build` alone is met, as before.
    expect(unmetRequiredChecks(req(null), checksFromRest([skipped], []))).toEqual([]);
    // With another run of that name, that run decides: a failure or a pending run is unmet.
    expect(
      unmetRequiredChecks(
        req(null),
        checksFromRest([skipped, { ...skipped, conclusion: "failure" }], []),
      ),
    ).toEqual([{ name: "build", state: "fail" }]);
    expect(
      unmetRequiredChecks(
        req(null),
        checksFromRest([skipped, { name: "build", status: "in_progress", conclusion: null }], []),
      ),
    ).toEqual([{ name: "build", state: "pending" }]);
    // "No other run" is per app: app 2's queued run does not decide for a requirement on app 1.
    const perApp = checksFromRest(
      [
        { ...skipped, app: { id: 1 } },
        { name: "build", status: "queued", conclusion: null, app: { id: 2 } },
      ],
      [],
    );
    expect(unmetRequiredChecks(req(1), perApp)).toEqual([]);
    expect(unmetRequiredChecks(req(null), perApp)).toEqual([{ name: "build", state: "pending" }]);
  });

  it("#142's head: Netlify's runs alone are not 'checks passed' while `ci / ci` has no run", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [requireCi]],
        [RUNS(A), [NETLIFY_ONLY]],
        [STATUSES(A), [statuses()]],
      ],
      { checksTimeoutMin: 1 },
    );
    expect(r.code).toBe(1);
    expect(r.lines.some((l) => /checks passed/.test(l))).toBe(false);
    expect(r.lines).toContain(
      "LAND #5 waiting: required check `ci / ci` has no run on aaaaaaa yet",
    );
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=required check `ci / ci` has no run on aaaaaaa after 1 min",
    );
    // It waited the whole checks timeout, polling, and never reached the merge gate.
    expect(r.sleeps).toEqual(Array(6).fill(10_000));
    expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
    // The first view, then one per poll: waiting on a required check alone, it looks for a
    // head that moved on.
    expect(r.calls.filter((c) => VIEW(5).test(c))).toHaveLength(1 + 7);
  });

  it("keeps waiting while `ci / ci` registers and runs, and lands once it passes", async () => {
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          // first view; a re-view on each of the two polls with `ci / ci` missing; gate; merged
          [view(), view(), view(), view(), merged()],
        ],
        [RULES(), [requireCi]],
        [
          RUNS(A),
          [
            NETLIFY_ONLY,
            NETLIFY_ONLY,
            WITH_CI("queued", null),
            WITH_CI("in_progress", null),
            WITH_CI("completed", "success"),
          ],
        ],
        [STATUSES(A), [statuses()]],
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.sleeps).toEqual(Array(4).fill(10_000));
    // Said once, not on every poll.
    expect(r.lines.filter((l) => /waiting: required check/.test(l))).toEqual([
      "LAND #5 waiting: required check `ci / ci` has no run on aaaaaaa yet",
    ]);
    expect(r.lines).toContain("LAND #5 checks passed on aaaaaaa");
    expect(kinds(r.calls)).toEqual([...Array(5).fill("checks"), "merge", "delete"]);
  });

  it("with only neutral runs, a missing required check waits the checks timeout, not the no-checks budget", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [requireCi]],
        [RUNS(A), [runs(...NETLIFY)]],
        [STATUSES(A), [statuses()]],
      ],
      { checksTimeoutMin: 1 },
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=required check `ci / ci` has no run on aaaaaaa after 1 min",
    );
    expect(r.sleeps).toEqual(Array(6).fill(10_000));
    expect(r.calls.some((c) => COMMIT(A).test(c))).toBe(false);
  });

  it("a timeout with checks still running also names the missing required ones", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [rules(requiredRule(["ci / ci", "prismic-models / check"]))]],
        [RUNS(A), [runs(["build", "completed", "success"], ["e2e", "in_progress", null])]],
        [STATUSES(A), [statuses()]],
      ],
      { checksTimeoutMin: 1 },
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=checks still running after 1 min on aaaaaaa: e2e; required checks `ci / ci`, `prismic-models / check` have no run on aaaaaaa",
    );
  });

  it("a cancelled required check stops at once, naming it", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [requireCi]],
        [RUNS(A), [WITH_CI("completed", "cancelled")]],
        [STATUSES(A), [statuses()]],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=required check `ci / ci` cancelled on aaaaaaa",
    );
    expect(r.sleeps).toEqual([]);
    expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
  });

  it("a required check met by a commit status lands", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), view(), merged()]],
        [RULES(), [rules(requiredRule(["netlify/vineyard/deploy-preview"]))]],
        [RUNS(A), [NETLIFY_ONLY]],
        [STATUSES(A), [statuses(["netlify/vineyard/deploy-preview", "success"])]],
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.lines).toContain("LAND #5 checks passed on aaaaaaa");
  });

  it("reads classic protection's required contexts, unless it is off", () => {
    const branch = (rsc: unknown) => ({
      name: "main",
      protection: { required_status_checks: rsc },
    });
    expect(
      classicRequiredChecksFrom(
        branch({
          enforcement_level: "non_admins",
          contexts: ["ci / ci", "lint"],
          checks: [
            { context: "ci / ci", app_id: 15368 },
            { context: "lint", app_id: null },
          ],
        }),
      ),
    ).toEqual([
      { context: "ci / ci", appId: 15368 },
      { context: "lint", appId: null },
    ]);
    expect(classicRequiredChecksFrom(JSON.parse(CLASSIC_OFF.stdout))).toEqual([]);
    expect(
      classicRequiredChecksFrom(branch({ enforcement_level: "off", contexts: ["ci / ci"] })),
    ).toEqual([]);
    expect(classicRequiredChecksFrom({ name: "main", protected: false })).toEqual([]);
    expect(classicRequiredChecksFrom(null)).toEqual([]);
  });

  it("a private repo: no rulesets, classic protection requiring `ci / ci`, Netlify's runs alone do not pass", async () => {
    // The self-updating recipe requires `ci / ci` on private fleet repos through classic
    // protection only; their rules read 403 (no rulesets on that plan).
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [httpError(403, "Upgrade to GitHub Pro")]],
        [
          BRANCH(),
          [
            ok(
              JSON.stringify({
                name: "main",
                protected: true,
                protection: {
                  enabled: true,
                  required_status_checks: {
                    enforcement_level: "non_admins",
                    contexts: ["ci / ci"],
                    checks: [{ context: "ci / ci", app_id: 15368 }],
                  },
                },
              }),
            ),
          ],
        ],
        [RUNS(A), [NETLIFY_ONLY]],
        [STATUSES(A), [statuses()]],
      ],
      { checksTimeoutMin: 1 },
    );
    expect(r.code).toBe(1);
    expect(r.lines.some((l) => /checks passed/.test(l))).toBe(false);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=required check `ci / ci` has no run on aaaaaaa after 1 min",
    );
    expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
  });

  it("a branch read of 403 or 404 is noted and read as no classic requirements; any other failure stops", async () => {
    for (const refused of [
      httpError(403, "Resource not accessible"),
      httpError(404, "Branch not found"),
    ]) {
      const r = await land(
        [5],
        [
          [VIEW(5), [view(), view(), merged()]],
          [BRANCH(), [refused]],
          [RUNS(A), [NETLIFY_ONLY]],
          [STATUSES(A), [statuses()]],
          ...landed(),
        ],
      );
      expect(r.code).toBe(0);
      expect(r.lines).toContain(
        `LAND #5 note: no branch protection read for main, so no classic required checks are waited for: ${firstLineOf(refused)}`,
      );
      expect(r.lines).toContain("LAND #5 checks passed on aaaaaaa");
    }
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [BRANCH(), [httpError(500, "Server Error")]],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=gh api branches/main failed: gh: Server Error (HTTP 500)",
    );
    expect(pastTheRefusal(r.calls)).toEqual([]);
  });

  it("a head that moves mid-wait is held to the same required checks in the next round", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), view({ headRefOid: B })]],
        [RULES(), [requireCi]],
        [RUNS(A), [WITH_CI("completed", "success")]],
        [STATUSES(A), [statuses()]],
        [RUNS(B), [NETLIFY_ONLY]],
        [STATUSES(B), [statuses()]],
      ],
      { checksTimeoutMin: 1 },
    );
    expect(r.code).toBe(1);
    expect(r.lines).toContain("LAND #5 checks passed on aaaaaaa");
    expect(r.lines.some((l) => /checks passed on bbbbbbb/.test(l))).toBe(false);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=required check `ci / ci` has no run on bbbbbbb after 1 min",
    );
  });

  it("a cancelled required run beside a queued rerun of it is waited for, not stopped", () => {
    const checks = checksFromRest(
      [
        { name: "ci / ci", status: "completed", conclusion: "cancelled" },
        { name: "ci / ci", status: "queued", conclusion: null },
      ],
      [],
    );
    expect(unmetRequiredChecks([{ context: "ci / ci", appId: null }], checks)).toEqual([
      { name: "ci / ci", state: "pending" },
    ]);
  });

  it("several cancelled required checks are all named", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [rules(requiredRule(["ci / ci", "lint"]))]],
        [
          RUNS(A),
          [runs(["ci / ci", "completed", "cancelled"], ["lint", "completed", "cancelled"])],
        ],
        [STATUSES(A), [statuses()]],
      ],
    );
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=required checks `ci / ci`, `lint` cancelled on aaaaaaa",
    );
  });

  it("the waiting line is said again when the set of missing required checks changes", async () => {
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          // first view; a re-view on each of the three polls with a check missing; gate; merged
          [view(), view(), view(), view(), view(), merged()],
        ],
        [RULES(), [rules(requiredRule(["ci / ci", "prismic-models / check"]))]],
        [
          RUNS(A),
          [
            NETLIFY_ONLY,
            NETLIFY_ONLY,
            runs(
              ["Pages changed", "completed", "success"],
              ["prismic-models / check", "completed", "success"],
            ),
            runs(
              ["Pages changed", "completed", "success"],
              ["prismic-models / check", "completed", "success"],
              ["ci / ci", "completed", "success"],
            ),
          ],
        ],
        [STATUSES(A), [statuses()]],
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.lines.filter((l) => /waiting: required check/.test(l))).toEqual([
      "LAND #5 waiting: required checks `ci / ci`, `prismic-models / check` have no run on aaaaaaa yet",
      "LAND #5 waiting: required check `ci / ci` has no run on aaaaaaa yet",
    ]);
  });

  it("a required run cancelled because the head moved re-gates on the new head instead of stopping", async () => {
    // `concurrency: cancel-in-progress` cancels the old head's `ci / ci` when a push lands
    // mid-wait; the old watcher ignored the cancel and re-gated, and so must this one.
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          // first view; the view after the cancel; round 1's gate; round 2's gate; after merge
          [
            view(),
            view({ headRefOid: B }),
            view({ headRefOid: B }),
            view({ headRefOid: B }),
            merged(),
          ],
        ],
        [RULES(), [requireCi]],
        [RUNS(A), [WITH_CI("completed", "cancelled")]],
        [STATUSES(A), [statuses()]],
        [RUNS(B), [WITH_CI("completed", "success")]],
        [STATUSES(B), [statuses()]],
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.lines).toContain(
      "LAND #5 required check `ci / ci` cancelled on aaaaaaa; the head moved to bbbbbbb",
    );
    // Back through the gate, under its round cap, and B is watched once.
    expect(r.lines).toContain("LAND #5 head moved during checks aaaaaaa -> bbbbbbb; re-gating");
    expect(r.lines.filter((l) => l.startsWith("LAND #5 checks watching bbbbbbb"))).toHaveLength(1);
    expect(r.lines).toContain("LAND #5 checks passed on bbbbbbb");
    expect(r.calls.filter((c) => MERGE_CMD(5).test(c))).toEqual([
      `gh api ${P}/pulls/5/merge --method PUT -f merge_method=squash -f sha=${B}`,
    ]);
  });

  it("a head that moves away and back during the wait is re-gated, never merged on a wait that did not pass", async () => {
    // Round 3: `ci / ci` cancelled on A, the re-view sees B, then A is force-pushed back.
    // The gate sees `began` again, but nothing on A was ever seen to pass.
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          // first view; the re-view after the cancel; round 1's gate; round 2's gate; merged
          [view(), view({ headRefOid: B }), view(), view(), merged()],
        ],
        [RULES(), [requireCi]],
        [RUNS(A), [WITH_CI("completed", "cancelled"), WITH_CI("completed", "success")]],
        [STATUSES(A), [statuses()]],
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.lines).toContain(
      "LAND #5 checks on aaaaaaa did not pass before the wait handed back; re-gating",
    );
    const passedAt = r.lines.indexOf("LAND #5 checks passed on aaaaaaa");
    const mergedAt = r.lines.findIndex((l) => l.startsWith("LAND #5 merged "));
    expect(passedAt).toBeGreaterThan(-1);
    expect(mergedAt).toBeGreaterThan(passedAt);
  });

  it("a required check with no run on a head that moved on re-gates onto the new head at once", async () => {
    // Round 3: A's `ci` run was queued and then cancelled before it started, so A never gets
    // a `ci / ci` run; B is pushed and goes green. Waiting out the timeout on A is wrong.
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          // first view; the re-view on A's first poll; round 1's gate; round 2's gate; merged
          [
            view(),
            view({ headRefOid: B }),
            view({ headRefOid: B }),
            view({ headRefOid: B }),
            merged(),
          ],
        ],
        [RULES(), [requireCi]],
        [RUNS(A), [NETLIFY_ONLY]],
        [STATUSES(A), [statuses()]],
        [RUNS(B), [WITH_CI("completed", "success")]],
        [STATUSES(B), [statuses()]],
        ...landed(),
      ],
    );
    expect(r.code).toBe(0);
    expect(r.lines).toContain(
      "LAND #5 required check `ci / ci` has no run on aaaaaaa; the head moved to bbbbbbb",
    );
    expect(r.sleeps).toEqual([]);
    expect(r.calls.filter((c) => MERGE_CMD(5).test(c))).toEqual([
      `gh api ${P}/pulls/5/merge --method PUT -f merge_method=squash -f sha=${B}`,
    ]);
  });

  it("a PR merged elsewhere while its required check is cancelled is skipped, not stopped", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), merged()]],
        [RULES(), [requireCi]],
        [RUNS(A), [WITH_CI("completed", "cancelled")]],
        [STATUSES(A), [statuses()]],
      ],
    );
    expect(r.code).toBe(0);
    expect(r.lines).toContain(
      "LAND #5 required check `ci / ci` cancelled on aaaaaaa; the PR is now MERGED",
    );
    expect(r.lines).toContain("LAND #5 skipped reason=merged elsewhere during the checks wait");
    expect(r.lines.some((l) => /stopped/.test(l))).toBe(false);
  });

  it("a required wait that hands back on every round stops at the round cap, A to B and back to A", async () => {
    // Each round's required run is cancelled, and the head is seen on B in the wait and back on
    // A at the gate, so the gate's head is `began` every time. Only the round cap ends it.
    const r = await land(
      [5],
      [
        [
          VIEW(5),
          // the first view; then per round, the view in the wait and the view at the gate
          [
            view(),
            view({ headRefOid: B }),
            view(),
            view({ headRefOid: B }),
            view(),
            view({ headRefOid: B }),
            view(),
          ],
        ],
        [RULES(), [requireCi]],
        [RUNS(A), [WITH_CI("completed", "cancelled")]],
        [RUNS(B), [WITH_CI("completed", "cancelled")]],
        [STATUSES(), [statuses()]],
      ],
    );
    expect(r.code).toBe(1);
    expect(kinds(r.calls).filter((k) => k === "checks")).toHaveLength(3);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=head kept moving: 3 check rounds, now aaaaaaa",
    );
    expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
  });

  it("a PR closed, not merged, during a wait held by a required check stops as CLOSED", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), view({ state: "CLOSED" })]],
        [RULES(), [requireCi]],
        [RUNS(A), [WITH_CI("completed", "cancelled")]],
        [STATUSES(A), [statuses()]],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines).toContain(
      "LAND #5 required check `ci / ci` cancelled on aaaaaaa; the PR is now CLOSED",
    );
    expect(r.lines.at(-1)).toBe("LAND #5 stopped reason=state=CLOSED after the checks wait");
    expect(r.calls.some((c) => MERGE_CMD(5).test(c))).toBe(false);
  });

  it("a required check with no run is not re-viewed while another check is still pending", async () => {
    // With `build` still running, the wait only polls the checks: the one view is the first.
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [requireCi]],
        [RUNS(A), [runs(["build", "in_progress", null], ...NETLIFY)]],
        [STATUSES(A), [statuses()]],
      ],
      { checksTimeoutMin: 1 },
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=checks still running after 1 min on aaaaaaa: build; required check `ci / ci` has no run on aaaaaaa",
    );
    expect(r.calls.filter((c) => VIEW(5).test(c))).toHaveLength(1);
  });

  it("a context both a ruleset and classic protection require is waited for and named once", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [RULES(), [requireCi]],
        [BRANCH(), [CLASSIC_CI]],
        [RUNS(A), [NETLIFY_ONLY]],
        [STATUSES(A), [statuses()]],
      ],
      { checksTimeoutMin: 1 },
    );
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=required check `ci / ci` has no run on aaaaaaa after 1 min",
    );
  });

  it("a base whose rules read 403 or 404 behaves as before: Netlify's runs pass", async () => {
    for (const refused of [httpError(403, "Upgrade to GitHub Pro"), httpError(404, "Not Found")]) {
      const r = await land(
        [5],
        [
          [VIEW(5), [view(), view(), merged()]],
          [RULES(), [refused]],
          [RUNS(A), [NETLIFY_ONLY]],
          [STATUSES(A), [statuses()]],
          ...landed(),
        ],
      );
      expect(r.code).toBe(0);
      expect(r.lines).toContain("LAND #5 checks passed on aaaaaaa");
      expect(r.sleeps).toEqual([]);
    }
  });
});

describe("land-prs: review round 1 on the checks wait and the bring-main read (#2043-#2045, #2360)", () => {
  const requiredRule = (context: string, integration_id?: number): Rule => ({
    type: "required_status_checks",
    ruleset_id: 7,
    parameters: {
      required_status_checks: [
        integration_id === undefined ? { context } : { context, integration_id },
      ],
    },
  });
  const CLASSIC_BUILD = ok(
    JSON.stringify({
      name: "main",
      protected: true,
      protection: {
        enabled: true,
        required_status_checks: { enforcement_level: "non_admins", contexts: ["build"] },
      },
    }),
  );
  // A check run from an app, with its conclusion, as GET check-runs gives it.
  const appRun = (name: string, conclusion: string, app_id: number): RunResult =>
    ok(
      JSON.stringify({
        total_count: 1,
        check_runs: [
          {
            name,
            status: "completed",
            conclusion,
            app: { id: app_id },
          },
        ],
      }),
    );

  it("a cancelled run beside a skipped run of the same name and app stops the wait, in either order", () => {
    const cancelled = {
      name: "build",
      status: "completed",
      conclusion: "cancelled",
      app: { id: 15368 },
    };
    const skipped = {
      name: "build",
      status: "completed",
      conclusion: "skipped",
      app: { id: 15368 },
    };
    for (const appId of [15368, null]) {
      const req = [{ context: "build", appId }];
      expect(unmetRequiredChecks(req, checksFromRest([cancelled, skipped], []))).toEqual([
        { name: "build", state: "cancel" },
      ]);
      expect(unmetRequiredChecks(req, checksFromRest([skipped, cancelled], []))).toEqual([
        { name: "build", state: "cancel" },
      ]);
    }
  });

  it("a cancelled required check that two requirements name is named once in the stop", async () => {
    // One requirement bound to Actions, one for any source: both are unmet by the one cancelled run.
    const r = await land(
      [5],
      [
        [VIEW(5), [view(), view()]],
        [
          RULES(),
          [rules(requiredRule("build", 15368), pullRequestRule(["merge", "squash", "rebase"]))],
        ],
        [BRANCH(), [CLASSIC_BUILD]],
        [RUNS(A), [appRun("build", "cancelled", 15368)]],
        [STATUSES(A), [statuses()]],
      ],
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      "LAND #5 stopped reason=required check `build` cancelled on aaaaaaa",
    );
  });

  it("a dry-run names each required check once, and says every check is waited for", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view()]],
        [
          RULES(),
          [rules(requiredRule("build", 15368), pullRequestRule(["merge", "squash", "rebase"]))],
        ],
        [BRANCH(), [CLASSIC_BUILD]],
      ],
      { dryRun: true },
    );
    expect(r.lines).toContain(
      `LAND #5 dry-run would: wait for every check (≤ 20 min), required: \`build\`; require CLEAN; merge --squash pinned to sha=${A}; delete branch feat/something`,
    );
  });

  it("a comparison whose listing is not its total_commits count stops, saying the count is the wrong one", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view({ baseRefName: "staging", headRefName: "claude/main-into-staging" })]],
        [RULES("staging"), [rules()]],
        [COMPARE("staging", A), [compared("ahead", [E, A], 1)]],
      ],
      { base: "staging", dryRun: true },
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toContain("listed 2 commits, but total_commits says 1");
    expect(r.lines.at(-1)).not.toContain("not a sha");
  });

  it("a comparison listing a commit that is not a sha stops, saying so", async () => {
    const r = await land(
      [5],
      [
        [VIEW(5), [view({ baseRefName: "staging", headRefName: "claude/main-into-staging" })]],
        [RULES("staging"), [rules()]],
        [COMPARE("staging", A), [compared("ahead", ["not-a-sha"])]],
      ],
      { base: "staging", dryRun: true },
    );
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toContain("listed a commit that is not a sha");
    expect(r.lines.at(-1)).not.toContain("total_commits");
  });
});
