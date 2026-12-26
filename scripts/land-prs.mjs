#!/usr/bin/env node
// Land PRs one at a time, each merge pinned to the head SHA its checks passed on.
//
//   node scripts/land-prs.mjs <pr> [<pr> …] [--repo owner/repo] [--base branch] [--dry-run]
//                             [--cleanup] [--checks-timeout-min N] [--base-tip <sha>]
//
// `main` is strict and platform auto-merge is off, so landing a PR is a manual loop: if
// it is BEHIND, update the branch, wait for the checks on the NEW head, then merge pinned
// to that head so nothing that arrived after the checks can ride in. In the
// week of 2026-09-14 that loop was run by hand about eight times. This script is that
// loop, run strictly serially — landing one PR makes the next one BEHIND, so running
// them in parallel only multiplies the update-branch rounds.
//
// Every GitHub call is REST, through `gh api repos/<owner>/<repo>/…`. The script used to
// drive `gh pr view|checks|update-branch|merge` and `gh repo view`, which are all GraphQL,
// and the GitHub proxy in Claude Code on the web refuses GraphQL outright (HTTP 403), so
// it could not run there at all. REST works in both places.
//
// Per PR, in order:
//   1. view (`GET pulls/N`). MERGED → skip and continue. UNKNOWN → re-view (≤ 3 × 10 s)
//      before deciding: the first view of a PR taken right after the previous one merged
//      is UNKNOWN while GitHub recomputes, and acting on it skipped the BEHIND step in the
//      first live run. CLOSED, draft, base ≠ main (or --base), or a release PR (title
//      `chore(release)…` or head `changeset-release/*`, which AUTONOMY.md §"Merge
//      authority" keeps human) → stop. DIRTY → stop (a conflict gets no CI). Then pick
//      the merge method (see `chooseMergeMethod`); none allowed → stop.
//   1b. test changes (see `testChangeFlags`): read `GET pulls/N/files`, list every test
//      file the PR deletes, skips or weakens, and stop unless the PR body's `Test changes:`
//      section names each one. --dry-run prints the list too.
//   2. BEHIND → `PUT pulls/N/update-branch` with expected_head_sha set to the head just
//      viewed, sleep 25 s, poll until head.sha moves (≤ 3 min).
//   3. poll the head's check runs and commit statuses every 10 s (≤ --checks-timeout-min),
//      bucketed the way `gh pr checks` buckets them. The first failure stops the run,
//      naming the failing checks. It passes only when nothing is pending or failed, at
//      least one check passed, AND every check the base requires has a passing, neutral or
//      skipped run or status (#2035): its rulesets' `required_status_checks` rules, read in
//      step 1, and its classic branch protection, read by the dry-run too. A
//      required check with no run yet is logged when the missing set changes ("waiting:
//      required check `ci / ci` has no run on …") and waited for under the checks timeout,
//      which then names it; a cancelled one stops the run. While the wait is held by
//      required checks alone, each poll re-views the PR: one whose head moved on (a push
//      cancels the old head's run under cancel-in-progress) or that closed goes back to
//      step 4, which re-gates even if the head came back, since nothing passed. No checks
//      at all, or only neutral/skipped/cancelled ones with nothing required missing, is
//      "not reported yet" and waits under the no-checks budget. Netlify posts its neutral
//      runs about 2 s before Actions registers `build` (#953's head: 05:48:56Z vs
//      05:48:58Z), and a poll in that window used to pass a head nothing had built.
//   4. re-view. The head moved during the wait → back to 3. BEHIND (main moved during the
//      wait) → back to 2. Both count against the same 3 rounds. The step-1 refusals run
//      again on this view, so a PR retargeted, retitled as a release or made a draft while
//      the checks ran is refused, not merged. Otherwise the merge state
//      must be CLEAN (UNKNOWN/BLOCKED get a short settle first, because GitHub recomputes
//      it lazily after the last check completes); any other state stops. Then the test
//      changes are read and checked again, on this head and this body, which is what merges.
//   4b. --base-tip <sha>: read the base's live tip (`GET branches/<base>`) and stop unless it
//      is still that sha. `staging` does not require an up-to-date branch, so a bring-main PR
//      made against an older `staging` would merge its lockfile as text. The merge call cannot
//      pin the base, so a window of about a second remains.
//   5. `PUT pulls/N/merge` with merge_method=<the picked method> and sha=<the gated head>,
//      then verify
//      MERGED from a fresh view: the view is the verdict, not the exit code. Then delete
//      the head branch (`DELETE git/refs/heads/…`) unless it lives on a fork. The cloud
//      proxy refuses that DELETE, and a repo with "automatically delete head branches"
//      has usually removed it already, so a refused delete is only a note, and none at
//      all once the branch is gone.
//   6. --cleanup: a local worktree on the PR's head branch with a clean `git status` is
//      removed (never forced), and its branch deleted if its tip is an ancestor of the
//      merged head (fetched first: update-branch puts a merge commit on top on GitHub).
//
// The merge method is squash wherever the base branch allows it, which is everywhere this
// script ran before 2026-10-04. That day reddoor-website#240 could not land on that repo's
// `main`: the merge answered 405 "Squash merges are not allowed on this repository" while
// the repo's `allow_squash_merge` was true, because the `main: reviewed changes only`
// ruleset's pull_request rule sets `allowed_merge_methods: ["merge"]`. A ruleset narrows
// the methods per branch, and the repo flags cannot show it, so step 1 reads both
// `GET repos/…` (the `allow_*_merge` flags) and `GET repos/…/rules/branches/<base>` (every
// rule in force on the base, from every ruleset) and keeps squash, then merge, then rebase,
// whichever is allowed by all of them. A `required_linear_history` rule rules out a merge
// commit. Classic branch protection's merge settings are not read (its endpoint needs
// admin); there the 405 still stops the run, with GitHub's reason. Its required checks
// are read, from `GET branches/<base>`, for step 3 (#2035).
//
// One kind of PR never squashes or rebases: a bring-main PR, a PR into `staging` whose
// head carries a commit of `main` that `staging` lacks (`staging-bring-main.mjs` makes them).
// It merges with a merge commit, or the run stops: before any check is watched, or before
// the merge if the head only became one while the checks ran. A feature branch into
// `staging` cut from `main` counts too, and is merged the same way, harmlessly. A squash
// keeps its tree but drops `main` as a parent, and the promotion PR then conflicts on
// pnpm-lock.yaml: data-dynamiq#126 squashed on 2026-12-09 and was redone by hand as #127.
// `bringsMain` says how it is told, and the method is picked again if the head moves.
//
// The first stop ends the run (`LAND #N stopped reason=…`, exit 1); later PRs are not
// touched. --dry-run only views, and prints what it would do.
//
// A READ that fails in transport — the connection reset, EOF, a timeout, or a 502/503/504
// with no JSON body — is tried again, up to `readAttempts` times in all, 2 s then 4 s
// apart (see `isTransientReadFailure`). Landing #957 from a cloud session stopped on one
// `read: connection reset by peer` from the egress proxy on a check-runs GET, and an
// immediate re-run landed it cleanly. Any answer GitHub actually gave (a 4xx, or a JSON
// body) is final, and a WRITE — merge, update-branch, branch delete — is never repeated
// automatically, whatever it failed with: only a call `isReadOnlyApiCall` recognises
// as a plain GET is ever re-issued.
//
// The gh/git runner, the sleep and the clock are injected (see `landPrs`), which is how
// tests/scripts/land-prs.test.ts drives every branch of this without a network.
import { spawn } from "node:child_process";
import { isAbsolute, relative } from "node:path";
import { isMain, realOrSelf, sleep as realSleep } from "./lib/cli.mjs";

export const DEFAULT_TIMING = {
  afterUpdateSleepMs: 25_000,
  headPollIntervalMs: 10_000,
  headPollMaxMs: 180_000,
  maxCheckRounds: 3,
  checksPollIntervalMs: 10_000,
  noChecksRetries: 3,
  noChecksIntervalMs: 20_000,
  // A head pushed moments ago has not had time to register a check run. On
  // .github#35 the commit landed at 04:47:14Z and Actions did not register
  // `validate` until 04:50:48Z — a 3.5 minute lag against a 3 × 20s budget, so
  // the script concluded there were no checks and stopped. Stopping is the
  // safe answer and the wrong one: the checks were coming.
  //
  // The longer budget is spent ONLY on a head that is actually recent. An old
  // head with no checks really has none, and waiting five minutes to say so
  // helps nobody.
  freshHeadMaxAgeMs: 10 * 60_000,
  noChecksFreshRetries: 15,
  settleRetries: 3,
  settleIntervalMs: 10_000,
  mergeVerifyRetries: 3,
  mergeVerifyIntervalMs: 5_000,
  branchGoneRetries: 3,
  branchGoneIntervalMs: 5_000,
  // A read that failed in transport is issued at most this many times in all, the n-th
  // retry after readRetryMs × 2^(n-1): 2 s, then 4 s.
  readAttempts: 3,
  readRetryMs: 2_000,
};

const GH_TIMEOUT_MS = 60_000;
const GIT_TIMEOUT_MS = 15_000;
const GIT_FETCH_TIMEOUT_MS = 60_000;
// States GitHub reports while it is still recomputing mergeability after checks finish.
const SETTLING = new Set(["UNKNOWN", "BLOCKED"]);

const USAGE =
  "usage: node scripts/land-prs.mjs <pr> [<pr> …] [--repo owner/repo] [--base branch] [--dry-run] [--cleanup] [--checks-timeout-min N] [--base-tip <sha>]";

class Stop extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

// ── arguments ────────────────────────────────────────────────────────────────────────

export function parseArgs(argv) {
  const o = {
    prs: [],
    repo: undefined,
    dryRun: false,
    cleanup: false,
    checksTimeoutMin: 20,
    base: "main",
    baseTip: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") o.dryRun = true;
    else if (a === "--cleanup") o.cleanup = true;
    else if (a === "--repo") {
      const v = argv[++i];
      if (!v || !/^[\w.-]+\/[\w.-]+$/.test(v)) throw new Error(`--repo needs owner/repo`);
      o.repo = v;
    } else if (a === "--base") {
      const v = argv[++i];
      if (!v || !/^[\w][\w./-]*$/.test(v)) throw new Error(`--base needs a branch name`);
      o.base = v;
    } else if (a === "--base-tip") {
      const v = argv[++i];
      if (!v || !/^[0-9a-f]{40}$/.test(v)) throw new Error(`--base-tip needs a full commit sha`);
      o.baseTip = v;
    } else if (a === "--checks-timeout-min") {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v <= 0) throw new Error(`--checks-timeout-min needs a number > 0`);
      o.checksTimeoutMin = v;
    } else if (/^#?\d+$/.test(a)) {
      o.prs.push(Number(a.replace("#", "")));
    } else throw new Error(`unknown argument: ${a}`);
  }
  if (o.prs.length === 0) throw new Error("no PR numbers given");
  if (o.baseTip && o.prs.length > 1) {
    throw new Error("--base-tip takes one PR: landing the first one moves the base");
  }
  return o;
}

// ── the real runner ──────────────────────────────────────────────────────────────────

/** Run a command, capture its output. Never throws for a non-zero exit; a spawn failure
 *  (command not found) resolves with code 127. */
export function realRunner(cmd, args, { cwd, timeoutMs } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
          }, timeoutMs);
    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + e.message, timedOut });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

export { realSleep };

// ── helpers ──────────────────────────────────────────────────────────────────────────

export const MERGE_METHODS = ["squash", "merge", "rebase"];
const REPO_FLAG = {
  squash: "allow_squash_merge",
  merge: "allow_merge_commit",
  rebase: "allow_rebase_merge",
};

/** The method to merge with, given `GET repos/{o}/{r}` and the rules in force on the base
 *  (`GET repos/{o}/{r}/rules/branches/{base}`). `{ method }`, or `{ error }` naming what
 *  each source allowed. A repo flag that is absent from the answer is not read as false:
 *  GitHub's default is true, and a wrong guess only gets the merge call's own 405. */
export function chooseMergeMethod(repo, rules, only = MERGE_METHODS) {
  const repoAllows = MERGE_METHODS.filter((m) => repo?.[REPO_FLAG[m]] !== false);
  let allowed = repoAllows;
  const said = [`repo allows ${repoAllows.join("/") || "nothing"}`];
  for (const rule of Array.isArray(rules) ? rules : []) {
    const from = rule.ruleset_id === undefined ? "a ruleset" : `ruleset ${rule.ruleset_id}`;
    if (rule.type === "pull_request" && Array.isArray(rule.parameters?.allowed_merge_methods)) {
      const methods = rule.parameters.allowed_merge_methods;
      allowed = allowed.filter((m) => methods.includes(m));
      said.push(`${from} allows ${methods.join("/") || "nothing"}`);
    } else if (rule.type === "required_linear_history") {
      allowed = allowed.filter((m) => m !== "merge");
      said.push(`${from} requires linear history`);
    }
  }
  const usable = allowed.filter((m) => only.includes(m));
  if (usable.length > 0) return { method: usable[0] };
  const none = only === MERGE_METHODS ? "no merge method" : `no ${METHOD_NAME[only[0]]}`;
  return { error: `${none} is allowed: ${said.join("; ")}` };
}

const METHOD_NAME = { squash: "squash", merge: "merge commit", rebase: "rebase" };

/** The base a bring-main PR targets, and the branch it brings (docs/runbooks/staging-flow.md,
 *  "Promotion, each time"). */
const BRING_MAIN_BASE = "staging";
const BRING_MAIN_FROM = "main";

/** Whether `GET compare/{staging}...{mb}` says `mb` has commits `staging` lacks. Any status
 *  GitHub documents is answered; anything else is `undefined`, which the caller stops on. */
export function bringsCommits(status) {
  if (status === "ahead" || status === "diverged") return true;
  if (status === "behind" || status === "identical") return false;
  return undefined;
}

/** `GET compare/{base}...{head}` read to the end: its status, and every commit it lists as a
 *  sha, oldest first. GitHub pages the list (`total_commits` says how many), so each page is
 *  read. A listing that cannot be completed stops the run, as a missing answer does. */
const COMPARE_PAGE_SIZE = 250;
async function comparedCommits(ctx, base, head) {
  const path = `compare/${refPath(base)}...${head}`;
  const first = await apiJson(ctx, `${path}?per_page=${COMPARE_PAGE_SIZE}`);
  const total = first?.total_commits;
  if (!Number.isInteger(total) || total < 0) {
    throw new Stop(`gh api ${path} named no commit count, so a bring-main cannot be ruled out`);
  }
  const shas = (Array.isArray(first.commits) ? first.commits : []).map((c) => c?.sha);
  for (let page = 2; shas.length < total; page++) {
    const more = await apiJson(ctx, `${path}?per_page=${COMPARE_PAGE_SIZE}&page=${page}`);
    const got = (Array.isArray(more?.commits) ? more.commits : []).map((c) => c?.sha);
    if (got.length === 0) {
      throw new Stop(
        `gh api ${path} page ${page} listed no commits, of ${total}, so a bring-main cannot be ruled out`,
      );
    }
    shas.push(...got);
  }
  if (shas.length !== total) {
    throw new Stop(
      `gh api ${path} listed ${shas.length} commits, but total_commits says ${total}, so a bring-main cannot be ruled out`,
    );
  }
  if (shas.some((sha) => !/^[0-9a-f]{40}$/.test(String(sha)))) {
    throw new Stop(
      `gh api ${path} listed a commit that is not a sha, so a bring-main cannot be ruled out`,
    );
  }
  return { status: first.status, shas };
}

/** For a PR into `staging`: the commit of `main` its head carries that `staging` lacks, or
 *  null when it brings nothing from `main`. Null, with no call made, for any other base.
 *
 *  Told by structure, not by the head's name: `staging-bring-main.mjs` takes `--branch`, the
 *  runbook's by-hand path names its own branch, and data-dynamiq#115, a bring-main, was
 *  `claude/p1-125-main-into-staging`. The commits the head has that `staging` lacks
 *  (`compare/staging...head`), minus the commits the head has that `main` lacks
 *  (`compare/main...head`): what is left is a commit of `main` that `staging` lacks. It does
 *  not turn on one merge base, which GitHub names one of several of (a criss-cross history
 *  can name a commit `staging` already has, and hide the bring-main). `main` can move on
 *  after the script ran (a fast-track lands) and the head still carries what it brought.
 *  Squashing such a head drops `main` as a parent of `staging`, and the promotion PR then
 *  conflicts on pnpm-lock.yaml (data-dynamiq#126, 2026-12-09; caltex-landing#88,
 *  2026-10-19). */
async function bringsMain(ctx, pr) {
  if (pr.baseRefName !== BRING_MAIN_BASE) return null;
  const head = pr.headRefOid;
  const toBase = await comparedCommits(ctx, BRING_MAIN_BASE, head);
  const brings = bringsCommits(toBase.status);
  if (brings === undefined) {
    throw new Stop(
      `gh api compare/${refPath(BRING_MAIN_BASE)}...${head} gave an unknown status "${toBase.status}", so a bring-main cannot be ruled out`,
    );
  }
  if (!brings) return null;
  const toMain = await comparedCommits(ctx, BRING_MAIN_FROM, head);
  const mainOnly = new Set(toMain.shas);
  return toBase.shas.find((sha) => !mainOnly.has(sha)) ?? null;
}

/** The method `pr` merges with: today's choice, or for a bring-main PR a merge commit or a
 *  stop. Never a squash or a rebase of a bring-main. */
async function methodFor(ctx, n, pr, base) {
  const mb = await bringsMain(ctx, pr);
  if (mb === null) {
    const picked = chooseMergeMethod(base.repo, base.rules);
    if (picked.error) throw new Stop(`${picked.error} (base ${pr.baseRefName})`);
    return picked.method;
  }
  const what = `head ${short(pr.headRefOid)} carries ${BRING_MAIN_FROM}'s ${short(mb)}, which ${pr.baseRefName} lacks`;
  const picked = chooseMergeMethod(base.repo, base.rules, ["merge"]);
  if (picked.error) {
    throw new Stop(
      `bring-main PR (${what}) must merge with a merge commit, never a squash or rebase: ${picked.error} (base ${pr.baseRefName})`,
    );
  }
  ctx.log(
    `LAND #${n} bring-main: ${what}, so it merges with a merge commit (docs/runbooks/staging-flow.md)`,
  );
  return picked.method;
}

/** GitHub Actions' app id. Its check runs are the only ones it makes; it never posts a
 *  commit status. */
const ACTIONS_APP_ID = 15368;

/** A requirement's app: the number in `integration_id` / `app_id`, or null for any source
 *  (GitHub writes -1 or nothing for any). */
const boundAppId = (v) => (Number.isInteger(v) && v > 0 ? v : null);

const addRequired = (out, r) => {
  if (!out.some((o) => o.context === r.context && o.appId === r.appId)) out.push(r);
};

/** The required checks the rules in force on the base name, as `{ context, appId }` in
 *  order, once per context and app: every `required_status_checks` rule's
 *  `parameters.required_status_checks[]`. `appId` is the app its check run must come from
 *  (`integration_id`), or null for any source. #2035: GitHub holds a merge BLOCKED until
 *  each has passed on the head, and a required check with no run yet is not in the
 *  check-runs list at all.
 *
 *  Bypass is not read, on purpose. A rule's `bypass_actors`, `current_user_can_bypass` and
 *  `do_not_enforce_on_create` (which is about creating a branch, not merging a PR) do not
 *  drop a context: land-prs waits for a required check even when the caller could bypass it,
 *  because it never lands on a bypass. The CLEAN gate holds the merge either way. */
export function requiredChecksFrom(rules) {
  const out = [];
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (rule?.type !== "required_status_checks") continue;
    const list = rule.parameters?.required_status_checks;
    for (const c of Array.isArray(list) ? list : []) {
      if (typeof c?.context === "string") {
        addRequired(out, { context: c.context, appId: boundAppId(c.integration_id) });
      }
    }
  }
  return out;
}

/** Whether a check or status can satisfy a requirement bound to `appId` (null: any). A
 *  check run must come from that app. A commit status has no app id: it satisfies an
 *  unbound requirement, or one bound to an app other than GitHub Actions. */
function bindsTo(check, appId) {
  if (appId === null) return true;
  if (check.source === "status") return appId !== ACTIONS_APP_ID;
  return check.appId === appId;
}

/** Each required check the head's checks do not yet satisfy, as `{ name, state }`, where
 *  `name` is the context: `missing` (no check run or status it can be satisfied by), `fail`,
 *  `pending` or `cancel`. A required check is satisfied by a `pass` run or status, as GitHub
 *  counts success and neutral as passing a required check. A `skipping` run satisfies it
 *  only when no other run of that name and app exists: with one, that run decides. */
export function unmetRequiredChecks(required, checks) {
  const unmet = [];
  for (const { context, appId } of required) {
    const found = checks.filter((c) => c.name === context && bindsTo(c, appId));
    const decisive = found.filter((c) => c.bucket !== "skipping");
    const satisfied =
      decisive.length > 0 ? decisive.some((c) => c.bucket === "pass") : found.length > 0;
    if (satisfied) continue;
    const buckets = found.map((c) => c.bucket);
    const state =
      buckets.length === 0
        ? "missing"
        : (["fail", "pending", "cancel"].find((b) => buckets.includes(b)) ?? "pending");
    unmet.push({ name: context, state });
  }
  return unmet;
}

/** The checks classic branch protection requires on a branch, as `{ context, appId }`, from
 *  `GET branches/{b}` (whose `protection` the App can read; `branches/{b}/protection` answers
 *  403). `checks[]` carries each context's app (`app_id`); `contexts[]` names only the rest.
 *  `enforcement_level: "non_admins"` counts like "everyone": on the App's token it binds, and
 *  bypass is not read, for the reason given at `requiredChecksFrom`. Private fleet repos have
 *  no rulesets, so `ci / ci` is required there only this way (the self-updating recipe).
 *  Protection that is off, or absent, requires nothing. */
export function classicRequiredChecksFrom(branch) {
  const rsc = branch?.protection?.required_status_checks;
  if (!rsc || typeof rsc !== "object" || rsc.enforcement_level === "off") return [];
  const out = [];
  for (const c of Array.isArray(rsc.checks) ? rsc.checks : []) {
    if (typeof c?.context === "string") {
      addRequired(out, { context: c.context, appId: boundAppId(c.app_id) });
    }
  }
  for (const c of Array.isArray(rsc.contexts) ? rsc.contexts : []) {
    if (typeof c === "string" && !out.some((o) => o.context === c)) {
      addRequired(out, { context: c, appId: null });
    }
  }
  return out;
}

/** "required check `ci / ci` has no run", for one name or several. */
function noRunWhat(names) {
  const list = names.map((m) => `\`${m}\``).join(", ");
  return names.length === 1
    ? `required check ${list} has no run`
    : `required checks ${list} have no run`;
}

/** "required check `ci / ci` has no run on 9329069". */
const noRunText = (names, sha) => `${noRunWhat(names)} on ${short(sha)}`;

const short = (sha) => (typeof sha === "string" ? sha.slice(0, 7) : String(sha));
const firstLine = (s) =>
  String(s ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? "";

export function isReleasePr(pr) {
  return (
    /^chore\(release\)/.test(pr.title ?? "") ||
    (pr.headRefName ?? "").startsWith("changeset-release/")
  );
}

/** `git worktree list --porcelain` → [{ path, head, branch, detached, bare }]. The first
 *  entry is always the main worktree. */
export function parseWorktreeList(porcelain) {
  const out = [];
  let cur;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), head: "", branch: "", detached: false, bare: false };
      out.push(cur);
    } else if (!cur) continue;
    else if (line.startsWith("HEAD ")) cur.head = line.slice(5);
    else if (line.startsWith("branch ")) cur.branch = line.slice(7);
    else if (line === "detached") cur.detached = true;
    else if (line === "bare") cur.bare = true;
  }
  return out;
}

function isWithin(parent, child) {
  const rel = relative(realOrSelf(parent), realOrSelf(child));
  return !rel.startsWith("..") && !isAbsolute(rel);
}

// ── GitHub, over REST ────────────────────────────────────────────────────────────────

/** Whether the flags after a `gh api` path leave it a plain GET — the only kind of call that
 *  is ever re-issued. An allowlist, not a denylist: nothing but `--jq <expr>` is accepted,
 *  so `--method` of any kind, and `-f`/`-F`/`--input` (which switch gh's default method
 *  from GET to POST), all make it a write — as does any flag nobody has thought about yet. */
export function isReadOnlyApiCall(args) {
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] !== "--jq" || i + 1 >= args.length) return false;
  }
  return true;
}

const TRANSIENT_HTTP = new Set([502, 503, 504]);
// Go's net/http transport errors, as gh prints them: `Get "<url>": <cause>`. The reset is
// the line the proxy gave on #957 (`read tcp …: read: connection reset by peer`); it, `EOF`
// and `net/http: TLS handshake timeout` were also read from gh 2.101.0 itself, pointed at a
// local server made to fail each way. `unexpected EOF` and `i/o timeout` are Go's spellings
// of a body cut short and a read deadline, not yet seen from gh. gh sets no client timeout,
// so a server that never answers hangs it until the runner's kill (`timedOut`, below).
const TRANSPORT_CAUSE =
  /connection reset by peer|(?:^|: )(?:unexpected )?EOF$|TLS handshake timeout|i\/o timeout/;

/** Whether a failed `gh api` GET was a failure to hear GitHub, not an answer from it.
 *
 *  Transient, and so worth another attempt:
 *  - the runner killed gh at its timeout (gh has no response timeout of its own, so a
 *    silent server just hangs it);
 *  - stderr is a transport error, `Get "<url>": …`, ending in a reset, EOF, or a timeout;
 *  - HTTP 502, 503 or 504 whose body is not a JSON object (gh prints `gh: HTTP 502` for
 *    those): the API answers in JSON, so an HTML, text or empty body is almost certainly
 *    something between us and it — the egress proxy or a load balancer.
 *  Everything else is final. Any 4xx is GitHub's decision about the request, and asking
 *  again gets the same one. A 5xx WITH a JSON body (`gh: Server Error (HTTP 502)`) came from
 *  GitHub's API itself, which is not the flake this is for. `connection refused` means
 *  nothing is listening at all, and a few seconds do not usually change that. */
export function isTransientReadFailure(r) {
  if (r.code === 0) return false;
  if (r.timedOut) return true;
  const stderr = String(r.stderr ?? "");
  const status = /\bHTTP (\d{3})\b/.exec(stderr);
  if (status) {
    const body = parseJson(r.stdout ?? "");
    return TRANSIENT_HTTP.has(Number(status[1])) && (body === null || typeof body !== "object");
  }
  return stderr
    .split("\n")
    .some((l) => /^Get "[^"]*": /.test(l.trim()) && TRANSPORT_CAUSE.test(l.trim()));
}

/** Run `call` again while it fails transiently, up to `t.readAttempts` times in all. The
 *  result carries `attempts` so a stop can say how many it took. `call` must be a read. */
export async function withReadRetries(call, sleep, t, onRetry = () => {}) {
  for (let attempt = 1; ; attempt++) {
    const r = await call();
    // `!(a < b)`, not `a >= b`: a budget that is not a number ends the loop, never extends it.
    if (!(attempt < t.readAttempts) || !isTransientReadFailure(r)) {
      return { ...r, attempts: attempt };
    }
    const wait = t.readRetryMs * 2 ** (attempt - 1);
    onRetry(r, attempt, wait);
    await sleep(wait);
  }
}

/** " after N attempts" when a read was retried, so a stop says the retries were spent. */
const afterAttempts = (r) => (r.attempts > 1 ? ` after ${r.attempts} attempts` : "");

function api(ctx, path, args = [], timeoutMs = GH_TIMEOUT_MS) {
  const call = () =>
    ctx.run("gh", ["api", path ? `repos/${ctx.repo}/${path}` : `repos/${ctx.repo}`, ...args], {
      cwd: ctx.cwd,
      timeoutMs,
    });
  // A write is issued exactly once, whatever it failed with: a merge PUT whose response
  // was lost may well have merged, and the view afterwards — not a second PUT — says so.
  if (!isReadOnlyApiCall(args)) return call();
  return withReadRetries(call, ctx.sleep, ctx.t, (r, attempt, wait) =>
    ctx.log(
      `LAND note: gh api ${path || `repos/${ctx.repo}`} failed in transport (attempt ${attempt} of ${ctx.t.readAttempts}), retrying in ${wait / 1000} s: ${ghFailureDetail(r)}`,
    ),
  );
}

/** Why a `gh` call failed, in a form that is never empty.
 *
 *  A run on reddoor-starter#154 stopped with `gh pr view failed:` and nothing
 *  after the colon: the machine had slept about an hour mid-run, gh died with
 *  no output at all, and `firstLine("")` is `""`. A stop reason with no reason
 *  in it costs exactly the time it takes to reproduce a transient. */
export function ghFailureDetail(r) {
  const said = firstLine(r.stderr || r.stdout);
  if (said) return said;
  if (r.timedOut) return "timed out with no output";
  return `exit ${r.code} with no output`;
}

const httpStatus = (r) => Number(/\(HTTP (\d{3})\)/.exec(r.stderr ?? "")?.[1] ?? NaN);

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function apiJson(ctx, path) {
  return jsonOf(ctx, path, await api(ctx, path));
}

function jsonOf(ctx, path, r) {
  const named = path || `repos/${ctx.repo}`;
  if (r.code !== 0) {
    throw new Stop(`gh api ${named} failed${afterAttempts(r)}: ${ghFailureDetail(r)}`);
  }
  const body = parseJson(r.stdout);
  if (body === null || typeof body !== "object") {
    throw new Stop(`gh api ${named} returned no JSON: ${firstLine(r.stdout) || "an empty body"}`);
  }
  return body;
}

async function allPages(ctx, path, key) {
  const items = [];
  for (let page = 1; ; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const body = await apiJson(ctx, `${path}${sep}per_page=100&page=${page}`);
    const got = Array.isArray(body[key]) ? body[key] : [];
    items.push(...got);
    if (got.length === 0 || items.length >= Number(body.total_count ?? 0)) return items;
  }
}

/** `GET pulls/N` → the fields the gates read, in the GraphQL spelling they were written
 *  against (`state` MERGED/OPEN/CLOSED, `mergeStateStatus` upper-case). */
export function prFromRest(p) {
  const merged = p.merged === true || Boolean(p.merged_at);
  const headRepo = p.head?.repo?.full_name;
  const baseRepo = p.base?.repo?.full_name;
  return {
    number: p.number,
    title: p.title,
    body: typeof p.body === "string" ? p.body : "",
    changedFiles: Number.isFinite(p.changed_files) ? p.changed_files : null,
    state: merged ? "MERGED" : String(p.state ?? "").toUpperCase(),
    isDraft: p.draft === true,
    baseRefName: p.base?.ref,
    headRefName: p.head?.ref,
    headRefOid: p.head?.sha,
    mergeStateStatus: String(p.mergeable_state ?? "unknown").toUpperCase(),
    mergeCommit: merged && p.merge_commit_sha ? { oid: p.merge_commit_sha } : null,
    sameRepo:
      typeof headRepo === "string" &&
      typeof baseRepo === "string" &&
      headRepo.toLowerCase() === baseRepo.toLowerCase(),
  };
}

/** The bucket `gh pr checks` puts a check in. Cancelled is its own bucket and, as in gh,
 *  does not fail the wait. Anything unrecognised — `waiting`, `requested`, `stale`,
 *  `expected`, a value GitHub adds tomorrow — is pending, never pass: the default is the
 *  fail-safe one, because an unknown state that passed would open the gate. */
export function checkBucket(state) {
  switch (String(state ?? "").toUpperCase()) {
    case "SUCCESS":
      return "pass";
    case "SKIPPED":
    case "NEUTRAL":
      return "skipping";
    case "ERROR":
    case "FAILURE":
    case "TIMED_OUT":
    case "ACTION_REQUIRED":
    case "STARTUP_FAILURE":
      return "fail";
    case "CANCELLED":
      return "cancel";
    default:
      return "pending";
  }
}

/** The check runs and commit statuses of a head as `{ name, bucket, source, appId }`: a run
 *  carries the app that made it (`app.id`, null when GitHub gives none), a status none. */
export function checksFromRest(checkRuns, statuses) {
  return [
    ...checkRuns.map((c) => ({
      name: c.name,
      bucket: checkBucket(c.status === "completed" ? c.conclusion : c.status),
      source: "run",
      appId: Number.isInteger(c.app?.id) ? c.app.id : null,
    })),
    ...statuses.map((s) => ({
      name: s.context,
      bucket: checkBucket(s.state),
      source: "status",
      appId: null,
    })),
  ];
}

async function readChecks(ctx, sha) {
  const runs = await allPages(ctx, `commits/${sha}/check-runs?filter=latest`, "check_runs");
  const statuses = await allPages(ctx, `commits/${sha}/status`, "statuses");
  return checksFromRest(runs, statuses);
}

const MAX_RULES_PAGES = 10;

/** Every rule in force on `branch`. A 403 or 404 on the first page is read as "no
 *  rulesets here" (a plan without rulesets on a private repo may refuse the endpoint
 *  outright), noted, and left to the merge call's own 405 to contradict. */
async function rulesFor(ctx, n, branch) {
  const rules = [];
  for (let page = 1; page <= MAX_RULES_PAGES; page++) {
    const path = `rules/branches/${refPath(branch)}?per_page=100&page=${page}`;
    const r = await api(ctx, path);
    if (page === 1 && r.code !== 0 && [403, 404].includes(httpStatus(r))) {
      ctx.log(
        `LAND #${n} note: no rules read for ${branch}, choosing from the repo flags alone: ${ghFailureDetail(r)}`,
      );
      return [];
    }
    const body = jsonOf(ctx, path, r);
    const got = Array.isArray(body) ? body : [];
    rules.push(...got);
    if (got.length < 100) return rules;
  }
  throw new Stop(`gh api rules/branches/${branch} still had rules after ${MAX_RULES_PAGES} pages`);
}

/** Classic protection's required contexts on `branch`. A 403 or 404 is noted and read
 *  as none, like the rules read: the CLEAN gate still holds the merge. */
async function classicRequiredFor(ctx, n, branch) {
  const path = `branches/${refPath(branch)}`;
  const r = await api(ctx, path);
  if (r.code !== 0 && [403, 404].includes(httpStatus(r))) {
    ctx.log(
      `LAND #${n} note: no branch protection read for ${branch}, so no classic required checks are waited for: ${ghFailureDetail(r)}`,
    );
    return [];
  }
  return classicRequiredChecksFrom(jsonOf(ctx, path, r));
}

/** The repo's flags and the rules in force on the base, which `methodFor` picks from, and
 *  the checks the base's rulesets require, from one read of its rules. Classic protection's
 *  are added by `withClassicRequired`, which the dry-run calls too. */
async function baseRulesFor(ctx, n, branch) {
  const repo = await apiJson(ctx, "");
  const rules = await rulesFor(ctx, n, branch);
  return { repo, rules, required: requiredChecksFrom(rules) };
}

/** `required` with classic protection's required contexts on `branch` added, once each. */
async function withClassicRequired(ctx, n, branch, required) {
  const all = [...required];
  for (const c of await classicRequiredFor(ctx, n, branch)) addRequired(all, c);
  return all;
}

async function viewPr(ctx, n) {
  return prFromRest(await apiJson(ctx, `pulls/${n}`));
}

export function refusal(pr, allowedBase = "main") {
  if (pr.state !== "OPEN") return `state=${pr.state}`;
  if (pr.isDraft) return "draft";
  // Promotion is the operator's under #623 and is refused whatever --base
  // says. Checked BEFORE the base comparison so `--base main` cannot reach it.
  if (pr.baseRefName === "main" && pr.headRefName === "staging") {
    return "promotion staging → main is the operator's (#623)";
  }
  if (pr.baseRefName !== allowedBase) {
    return allowedBase === "main"
      ? `base is ${pr.baseRefName}, not main (pass --base ${pr.baseRefName} to allow it)`
      : `base is ${pr.baseRefName}, not ${allowedBase}`;
  }
  if (isReleasePr(pr)) {
    return `release PR (title "${pr.title}", head ${pr.headRefName}) — always human, AUTONOMY.md §Merge authority`;
  }
  // Name the actual base. With --base in play this used to say "conflicts with
  // main" about a PR that has nothing to do with main.
  if (pr.mergeStateStatus === "DIRTY") {
    return `mergeStateStatus=DIRTY (conflicts with ${pr.baseRefName})`;
  }
  return "";
}

async function updateBranch(ctx, n, pr) {
  ctx.log(`LAND #${n} BEHIND — update-branch from ${short(pr.headRefOid)}`);
  const r = await api(ctx, `pulls/${n}/update-branch`, [
    "--method",
    "PUT",
    "-f",
    `expected_head_sha=${pr.headRefOid}`,
  ]);
  if (r.code !== 0) throw new Stop(`update-branch failed: ${ghFailureDetail(r)}`);
  let waited = 0;
  let wait = ctx.t.afterUpdateSleepMs;
  for (;;) {
    await ctx.sleep(wait);
    waited += wait;
    const now = await viewPr(ctx, n);
    if (now.headRefOid !== pr.headRefOid) {
      ctx.log(`LAND #${n} head moved ${short(pr.headRefOid)} -> ${short(now.headRefOid)}`);
      return now;
    }
    if (waited >= ctx.t.headPollMaxMs) {
      throw new Stop(
        `update-branch did not move the head off ${short(pr.headRefOid)} within ${Math.round(waited / 1000)} s`,
      );
    }
    wait = ctx.t.headPollIntervalMs;
  }
}

/** How many "no checks reported" rounds to tolerate, from the head commit's age.
 *
 *  A head pushed in the last few minutes gets the long budget; anything older,
 *  or a head whose age cannot be read at all, gets the short one. "I could not
 *  tell" resolves to the SHORT budget deliberately: the long one only ever
 *  delays a stop, and a stop is the safe outcome, so there is nothing to buy
 *  by guessing generously. */
export function noChecksRetriesFor(committedAtMs, nowMs, t) {
  if (!Number.isFinite(committedAtMs)) return t.noChecksRetries;
  const age = nowMs - committedAtMs;
  if (age < 0 || age > t.freshHeadMaxAgeMs) return t.noChecksRetries;
  return t.noChecksFreshRetries;
}

async function noChecksBudget(ctx, n, sha) {
  const r = await api(ctx, `commits/${sha}`);
  const committedAt =
    r.code === 0 ? Date.parse(parseJson(r.stdout)?.commit?.committer?.date ?? "") : NaN;
  const budget = noChecksRetriesFor(committedAt, ctx.now(), ctx.t);
  if (budget > ctx.t.noChecksRetries) {
    ctx.log(`LAND #${n} head is fresh — waiting up to ${budget} rounds for a first check`);
  }
  return budget;
}

async function waitForChecks(ctx, n, sha, required = []) {
  const deadline = ctx.now() + ctx.checksTimeoutMin * 60_000;
  ctx.log(`LAND #${n} checks watching ${short(sha)} (timeout ${ctx.checksTimeoutMin} min)`);
  // Resolved lazily, and only if "no checks reported" actually happens — it
  // costs one extra call and most runs never reach that branch.
  let budget = null;
  let empty = 0;
  let saidMissing = "";
  for (;;) {
    const checks = await readChecks(ctx, sha);
    const named = (...buckets) =>
      checks.filter((c) => buckets.includes(c.bucket)).map((c) => c.name);
    if (named("fail").length > 0) {
      throw new Stop(`checks failed on ${short(sha)}: ${named("fail", "cancel").join(", ")}`);
    }
    const pending = named("pending");
    const unmet = unmetRequiredChecks(required, checks);
    // A context a ruleset and classic protection both require, with two apps, is named once.
    const cancelled = [
      ...new Set(unmet.filter((u) => u.state === "cancel").map((u) => `\`${u.name}\``)),
    ];
    const missing = [...new Set(unmet.filter((u) => u.state === "missing").map((u) => u.name))];
    // Waiting on a required check alone (cancelled, or with no run yet) is where the old head
    // can be left behind: a push mid-wait cancels its run under `cancel-in-progress`, or its
    // queued run never starts. Look at the PR, and hand a PR that moved on back to the gate,
    // which re-gates (and re-gates even if the head came back: nothing passed here).
    if (cancelled.length > 0 || (missing.length > 0 && pending.length === 0)) {
      const now = await viewPr(ctx, n);
      if (now.state !== "OPEN" || now.headRefOid !== sha) {
        const what =
          cancelled.length > 0
            ? `required check${cancelled.length > 1 ? "s" : ""} ${cancelled.join(", ")} cancelled`
            : noRunWhat(missing);
        ctx.log(
          now.state !== "OPEN"
            ? `LAND #${n} ${what} on ${short(sha)}; the PR is now ${now.state}`
            : `LAND #${n} ${what} on ${short(sha)}; the head moved to ${short(now.headRefOid)}`,
        );
        return false;
      }
    }
    if (cancelled.length > 0) {
      throw new Stop(
        `required check${cancelled.length > 1 ? "s" : ""} ${cancelled.join(", ")} cancelled on ${short(sha)}`,
      );
    }
    // Right after a push the new head can have no check runs registered yet — or only
    // Netlify's neutral ones, which arrive about 2 s before Actions registers `build`.
    // Neither is a verdict: nothing has passed, so keep waiting under the same budget.
    // A required check with no run is waited for under the checks timeout instead: the
    // base's rules say a run is coming.
    if (pending.length === 0 && named("pass").length === 0 && missing.length === 0) {
      if (budget === null) budget = await noChecksBudget(ctx, n, sha);
      if (empty < budget) {
        empty++;
        await ctx.sleep(ctx.t.noChecksIntervalMs);
        continue;
      }
      const waited = Math.round((budget * ctx.t.noChecksIntervalMs) / 1000);
      throw new Stop(
        checks.length === 0
          ? `no checks reported on ${short(sha)} after ${waited}s`
          : `no check passed on ${short(sha)} after ${waited}s, only ${checks.map((c) => `${c.name} (${c.bucket})`).join(", ")}`,
      );
    }
    // #2035: every run that exists has concluded, but a required check may have no run yet
    // (Actions queued behind a runner). That is not a pass: keep waiting for it.
    if (pending.length === 0 && unmet.length === 0) {
      ctx.log(`LAND #${n} checks passed on ${short(sha)}`);
      return true;
    }
    if (missing.length > 0 && missing.join("\n") !== saidMissing) {
      saidMissing = missing.join("\n");
      ctx.log(`LAND #${n} waiting: ${noRunText(missing, sha)} yet`);
    }
    if (ctx.now() >= deadline) {
      throw new Stop(
        pending.length > 0
          ? `checks still running after ${ctx.checksTimeoutMin} min on ${short(sha)}: ${pending.join(", ")}${missing.length > 0 ? `; ${noRunText(missing, sha)}` : ""}`
          : `${noRunText(missing, sha)} after ${ctx.checksTimeoutMin} min`,
      );
    }
    await ctx.sleep(ctx.t.checksPollIntervalMs);
  }
}

/** Re-view while the merge state is UNKNOWN, before the first decision on a PR. */
async function settledFirstView(ctx, n) {
  let pr = await viewPr(ctx, n);
  for (
    let i = 0;
    i < ctx.t.settleRetries && pr.state === "OPEN" && pr.mergeStateStatus === "UNKNOWN";
    i++
  ) {
    await ctx.sleep(ctx.t.settleIntervalMs);
    pr = await viewPr(ctx, n);
  }
  return pr;
}

async function gateView(ctx, n, began) {
  let pr = await viewPr(ctx, n);
  for (
    let i = 0;
    i < ctx.t.settleRetries &&
    pr.state === "OPEN" &&
    pr.headRefOid === began &&
    SETTLING.has(pr.mergeStateStatus);
    i++
  ) {
    await ctx.sleep(ctx.t.settleIntervalMs);
    pr = await viewPr(ctx, n);
  }
  return pr;
}

async function merge(ctx, n, pr, method) {
  const sha = pr.headRefOid;
  const r = await api(
    ctx,
    `pulls/${n}/merge`,
    ["--method", "PUT", "-f", `merge_method=${method}`, "-f", `sha=${sha}`],
    120_000,
  );
  const tries = r.code === 0 ? ctx.t.mergeVerifyRetries : 1;
  let v;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await ctx.sleep(ctx.t.mergeVerifyIntervalMs);
    v = await viewPr(ctx, n);
    if (v.state === "MERGED") break;
  }
  if (!v || v.state !== "MERGED") {
    // A merge call that exited 0 has only its JSON body to show, `"merged":true` included,
    // which reads as a contradiction in a "did not land" line; say what happened instead.
    const said = r.code === 0 ? "the merge call succeeded" : ghFailureDetail(r);
    throw new Stop(`merge did not land (state=${v?.state}): ${said}`);
  }
  if (r.code !== 0) {
    ctx.log(`LAND #${n} note: the merge call failed but the PR is MERGED: ${ghFailureDetail(r)}`);
  }
  if (pr.sameRepo) await deleteBranch(ctx, n, pr.headRefName);
  return v.mergeCommit?.oid ?? "(unknown merge commit)";
}

/** A branch name as a REST path. Only `%`, `#`, `?` and space are encoded: `#` would
 *  otherwise start a fragment and `%` an escape (`?` and space cannot be in a ref at all).
 *  Everything else stays literal, because the cloud proxy answers ANY percent-encoded path
 *  with 400 "could not be canonicalized" — and `encodeURIComponent` turned every
 *  dependabot `…/@types/…` branch into `%40types`. */
export function refPath(branch) {
  return branch.replace(/[%#? ]/g, (c) => encodeURIComponent(c));
}

async function deleteBranch(ctx, n, branch) {
  const path = refPath(branch);
  const del = await api(ctx, `git/refs/heads/${path}`, ["--method", "DELETE"]);
  if (del.code === 0 || httpStatus(del) === 422) return;
  let seen;
  for (let i = 0; i < ctx.t.branchGoneRetries; i++) {
    if (i > 0) await ctx.sleep(ctx.t.branchGoneIntervalMs);
    seen = await api(ctx, `git/ref/heads/${path}`);
    if (httpStatus(seen) === 404) return;
  }
  const why = `delete failed: ${ghFailureDetail(del)}`;
  ctx.log(
    seen?.code === 0
      ? `LAND #${n} note: branch ${branch} is still on GitHub: ${why}`
      : `LAND #${n} note: branch ${branch} may still be on GitHub: ${why}${seen ? `; checking for it failed: ${ghFailureDetail(seen)}` : ""}`,
  );
}

// ── test changes ─────────────────────────────────────────────────────────────────────
//
// Over 79% of agent cheats edit tests, and a reviewer reading a PR's summary does not see
// a weakened assertion (workspace `reviews/2026-10-06-two-touch-review/recommendations.md`
// §4, #1597). So before anything merges, the files the PR changed are read and every test
// file it deletes, skips or weakens is listed; the PR lands only when its body has a
// `Test changes:` section naming each listed file. A flag is cheap: it costs the author
// one line saying why. It is not a verdict that the change is wrong.

// tests/, test/, spec/ and e2e/ at the repo root (or a package's root); __tests__/ anywhere;
// in any case (#1617). A `test/` folder inside app code (a SvelteKit `src/routes/test/`) is
// not a test directory.
const TEST_DIR = /^(packages\/[^/]+\/)?(tests?|spec|e2e)\/|(^|\/)__tests__\//i;
const TEST_NAME = /\.(test|spec)\.[cm]?[jt]sx?$/i;
// A test directory also holds fixtures and baselines (#1617): code is what can hold an
// assertion or a skip, so only code is scanned, and a deleted fixture is named as one.
const CODE = /\.([cm]?[jt]sx?|svelte|vue|astro)$/i;
// A test runner's config, whose include and exclude decide which tests run at all.
const RUNNER_CONFIG = /(^|\/)(vitest|vite|playwright|jest)\.(config|workspace)\.[cm]?[jt]s$/i;
// A call, not a word, tested on a line's code (see `codeOf`) with its generics taken out
// (see `withoutGenerics`): `expect(`, `expect.soft(`, `expectTypeOf(`, `assert(`,
// `assert.equal(`, `assertEquals(`, `assertType(`, `expect (x)`. Strings are blanked first,
// so a test title "as users expect (no 404)" is not one; nor is `expectedFor(` or a bare
// "assertions".
const ASSERTION = /\b(expect|expectTypeOf|assert|assertType|assert[A-Z]\w*)(\s*\.\s*\w+){0,8}\s*\(/;
// The matcher of an assertion Prettier broke across lines (#1604): `expect(\n  x,\n)
// .toBe(false);` leaves `).toBe(false);` on a line with no `expect(`. A line whose code
// opens with `)` and goes on to a matcher, through `.not`, `.resolves` or `.rejects`, is an
// assertion line. A `)` that closes any other call (`);`, `).toString()`) is not.
// #1755: it may open with `})` or `])` (an object or array argument closed first), and an
// `expectTypeOf` chain goes through `.returns` or `.parameters` to a generic matcher.
const MATCHER_LINE =
  /^[)\]}](\s*[)\]}])*\s*(\.\s*(not|resolves|rejects|returns|parameters|instance)\s*){0,3}\.\s*to(Be|Equal|StrictEqual|Contain|Have|Match|Throw|Satisfy|Return|Pass|Extend)\w*\s*\(/;
// A skip, tested on a line's code:
// - a modifier on the test API, called or not: `it.skip(`, `describe.skip.each(…)`,
//   `cond ? it.skip : it`, `it.runIf(false)(`, Playwright's `test.fixme(` and `test.fail(`;
// - a modifier called or chained on the test context or a test alias: `ctx.skip()`,
//   `c.skip()`, `this.skip()`, `myTest.skip(`, `itLive.skip.each(`,
//   `test.extend({…}).skip(`;
// - a modifier on ANY receiver whose first argument is a string or a boolean, which is
//   how a test is skipped and not how a query or a stream skips rows: `base.skip("x", …)`,
//   `authed.skip(true, "flaky")`, and a chain split across lines (`.skip("x", …` opening a
//   line);
// - a `skip()` statement from the test context: `if (cond) skip();`, `cond && skip();`,
//   `return skip();`, `({ skip }) => { skip(); }`;
// - `xit`, `xtest`, `xdescribe`.
// A property that is only read (`store.todo`, `summary.fails`), RxJS's `skip(1)` in a pipe
// (on one line or split, `skip(1),`) and a query's `.skip(10)` or `latest.skip(1)` are not.
const SKIP_WORDS = "skipIf|skip|todo|fails|fixme|runIf";
const TEST_RECEIVER =
  "this|ctx|context|c|t|task|(?:[a-z]\\w*)?(?:Test|Describe)\\w*|test\\w*|describe\\w*|it[A-Z]\\w*|\\w*It";
const SKIP = new RegExp(
  [
    `\\b(it|test|describe|suite|bench)(\\s*\\.\\s*\\w+){0,8}\\s*\\.\\s*(${SKIP_WORDS}|fail)\\b`,
    `\\b(${TEST_RECEIVER})\\s*\\.\\s*(${SKIP_WORDS})\\s*(\\(|\\.\\s*(each|for|concurrent|sequential|only|skip|todo)\\b)`,
    `\\.\\s*extend\\s*\\([^)]*\\)\\s*\\.\\s*(${SKIP_WORDS})\\b`,
    `\\.\\s*(${SKIP_WORDS})\\s*\\(\\s*(true\\b|false\\b|["'\`]|$)`,
    `(^|[{;)?:]|=>|&&|\\|\\||\\b(?:else|return))\\s*(await\\s+)?skip(If)?\\s*\\([^()]*\\)\\s*(;|\\}|$)`,
    `(^|[^\\w.$])x(it|test|describe)\\s*[.(]`,
    // A test's options object (#1617): `it("a", { skip: true }, …)`.
    `(^|[{,])\\s*(skip|todo|only)\\s*:\\s*true\\b`,
  ].join("|"),
);
// An added `.only` (#1617): every other test in the file stops running. `fit` and
// `fdescribe` too.
const ONLY = new RegExp(
  [
    `\\b(it|test|describe|suite|bench)(\\s*\\.\\s*\\w+){0,8}\\s*\\.\\s*only\\b`,
    `(^|[^\\w.$])f(it|describe)\\s*\\(\\s*(["'\`]|\\w[\\w.]*(\\[[^\\]]*\\])?\\s*,|$)`,
  ].join("|"),
);
// The same modifiers by bracket access, `it["skip"](`, tested on the raw line because a
// line's code has its strings blanked.
const SKIP_BRACKET = new RegExp(
  `\\b(it|test|describe|suite|bench|this|ctx|context|t)\\s*\\[\\s*(["'\`])(${SKIP_WORDS}|fail)\\2\\s*\\]`,
);
// A changed line longer than this is not scanned (no regex here can then be made slow):
// unless it is added back unchanged, it is flagged for a reader instead.
const MAX_LINE = 2_000;
const MAX_FILES_PAGES = 30; // GitHub lists at most 3000 files on a pull request.

/** Whether `path` is a test: under a root tests/, test/ or e2e/ directory (or a package's),
 *  under any __tests__/, or named `*.test.*` / `*.spec.*` with a JS or TS extension. */
export function isTestFile(path) {
  const p = String(path ?? "");
  return TEST_DIR.test(p) || TEST_NAME.test(p);
}

/** A test file that is code, so it can hold an assertion or a skip; else a fixture. */
const isTestCode = (path) => isTestFile(path) && CODE.test(path);

/** The removed and added lines of a unified-diff `patch`, trimmed, without their marker. */
function patchLines(patch) {
  const removed = [];
  const added = [];
  for (const line of String(patch).split("\n")) {
    if (line.startsWith("-")) removed.push(line.slice(1).trim());
    else if (line.startsWith("+")) added.push(line.slice(1).trim());
  }
  return { removed, added };
}

/** The code on a trimmed line, as `{ code, open }`: string contents blanked (`"*\/15 * * *"`
 *  and `"https://…"` are data, not comment markers), `//` and `/* … *\/` comments dropped, so
 *  `/* flaky *\/ it.skip(…)` is code and `// it.skip(…)` is not. A JSDoc continuation
 *  (`* expect(x)…`) is a comment. A stray `*\/` outside a string is kept as code: guessing
 *  that the line began inside a comment would let `it.skip(…); *\/` pass. `retry` is true
 *  when the code may have lost a real call: a quote never closed (an apostrophe in JSX
 *  text), a quote opened right after a `/` (a regex literal `/'/`), or a comment began
 *  after code (a regex literal `/\//`). One pass, linear. */
function codeOf(line) {
  if (/^\*(?!\/)/.test(line)) return { code: "", retry: false, open: false };
  let out = "";
  let quote = "";
  let retry = false;
  let afterSlash = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) {
        quote = "";
        out += c;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      if (line[i - 1] === "/") retry = true;
      afterSlash = line[i - 1] === "/";
      quote = c;
      out += c;
    } else if (c === "/" && (line[i + 1] === "/" || line[i + 1] === "*")) {
      // A comment that starts after code may be a regex literal (`split(/\//)`) cut short.
      if (out.trim() !== "") retry = true;
      if (line[i + 1] === "/") break;
      const end = line.indexOf("*/", i + 2);
      if (end < 0) break;
      out += " ";
      i = end + 1;
    } else out += c;
  }
  // Only a template literal runs onto the next line; an unclosed ' or " is a misread
  // (a regex literal, a JSX apostrophe), not an open string.
  return {
    code: out.trim(),
    retry: retry || quote !== "",
    // A backtick right after `/` is a regex literal's, not a template literal.
    open: quote === "`" && !afterSlash,
  };
}

/** Whether `re` finds a call on the line: on its code, and also on the raw line when
 *  `codeOf` says the code may have lost a real call (a flag is cheap;
 *  a missed one is the failure this exists for). */
function hasCall(line, re, prepare = (s) => s) {
  const { code, retry } = codeOf(line);
  return re.test(prepare(code)) || (retry && re.test(prepare(line)));
}

/** `code` with type arguments taken out, innermost first, three levels deep: `expect<Array<
 *  number>>(` and `expectTypeOf<() => void>(` → `expect(`. Each pass is one linear scan. */
function withoutGenerics(code) {
  let s = code;
  for (let i = 0; i < 3; i++) s = s.replace(/<(?:=>|=(?!>)|[^<>()=]|\([^()]*\))*>/g, "");
  return s;
}

/** A line as re-add matching compares it: whitespace runs outside strings collapsed and a
 *  trailing `;` dropped, so adding a semicolon or re-indenting is not a removal, while
 *  `toBe("a  b")` → `toBe("a b")` still is. */
function lineKey(t) {
  let out = "";
  let quote = "";
  let space = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (quote) {
      out += c;
      if (c === "\\" && i + 1 < t.length) out += t[++i];
      else if (c === quote) quote = "";
      continue;
    }
    if (/\s/.test(c)) {
      space = true;
      continue;
    }
    if (space && out) out += " ";
    space = false;
    if (c === '"' || c === "'" || c === "`") quote = c;
    out += c;
  }
  return out.replace(/;$/, "");
}

/** `t` without a trailing `// …` comment, so `-expect(x).toBe(1); // flaky` →
 *  `+expect(x).toBe(1);` is not a removal (#1617). The `//` must follow whitespace after a
 *  `;`, `,` or closing bracket, outside a string: `"http://a"` and a regex's `\//` are
 *  not comments, and are compared whole. */
function withoutTrailingComment(t) {
  let quote = "";
  let last = ""; // the last character before any spaces just read; one pass, linear
  let spaced = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      last = c;
      spaced = false;
      continue;
    }
    if (c === "/" && t[i + 1] === "/" && spaced && ";,)]}".includes(last) && last !== "") {
      return t.slice(0, i).trimEnd();
    }
    if (/\s/.test(c)) {
      spaced = true;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    last = c;
    spaced = false;
  }
  return t;
}
const matchKey = (t) => lineKey(withoutTrailingComment(t));

/** The brackets a line's code opens, less those it closes. */
function netBrackets(code) {
  let n = 0;
  for (const c of code) {
    if (c === "(" || c === "[" || c === "{") n++;
    else if (c === ")" || c === "]" || c === "}") n--;
  }
  return n;
}

// A line that opens an expected value: a matcher (`.toEqual({`, `).toMatchObject([`) or an
// `assert` call. A bare `expect(` does not: its argument is the value under test.
const OPENS_VALUE =
  /\.\s*to(Be|Equal|StrictEqual|Contain|Have|Match|Throw|Satisfy|Return|Pass|Extend)\w*\s*\(|\bassert\w*(\s*\.\s*\w+){0,3}\s*\(/;

/** The removed lines of `patch` that sit inside an assertion's expected value written
 *  across lines (#1755): `expect(x).toEqual({` then `-  a: 1,`. Read on the old side
 *  (context and removed lines), hunk by hunk, by bracket depth from the line that opens
 *  the value (see `OPENS_VALUE`). A value whose opening line is outside the hunk's context is not seen. */
function valueLines(patch) {
  const out = [];
  let depth = 0;
  for (const raw of String(patch).split("\n")) {
    if (raw.startsWith("@@")) {
      depth = 0;
      continue;
    }
    if (raw.startsWith("+") || raw.startsWith("\\")) continue;
    const t = raw.slice(1).trim();
    if (t.length > MAX_LINE) continue;
    const { code, open } = codeOf(t);
    const net = netBrackets(code);
    if (depth > 0) {
      if (raw.startsWith("-")) out.push(t);
      depth = Math.max(0, depth + net);
    } else if (net > 0 && !open && hasCall(t, OPENS_VALUE, withoutGenerics)) {
      // Not when a quote is left open (a template literal running on): bracket depth
      // cannot follow its lines.
      depth = net;
    }
  }
  return out;
}

/** The index of the quote `q` that closes a string whose body starts at `from`, or -1
 *  (#1617, round 1). A `\` skips the next character. */
function closeQuote(line, from, q) {
  let j = from;
  while (j < line.length && line[j] !== q) j += line[j] === "\\" ? 2 : 1;
  return j < line.length ? j : -1;
}

/** The text after a `[` and a `/*` that closes a regex class and then ends a regex, as in
 *  `/[/*]/` (#1617, round 4): the rest of the line from the `/*`'s end, up to a `]`, then a `/`. */
const REGEX_CLASS_TAIL = /^[^\]]*\][^/]*\//;

/** Whether the `/*` at `i` is a regex class's `/*` after a `[` (`/[/*]/`), so not a comment
 *  (#1617, round 4). `[/*` otherwise opens a comment. */
const regexClassAt = (line, i) => line[i - 1] === "[" && REGEX_CLASS_TAIL.test(line.slice(i + 2));

/** The characters that, as the last non-space character before a `/`, make it start a regex
 *  literal rather than divide (#1617, round 5). */
const REGEX_AFTER_PUNCT = "(,=:[!&|?{};+-*%<>~^";
/** The words that, ending the code before a `/`, make it start a regex literal (round 5). */
const REGEX_AFTER_WORD = /\b(?:return|typeof|case|in|of|void|yield)$/;

/** Whether `line[i]` is a `/` in a position where a regex literal can start (#1617, round 5):
 *  nothing but spaces before it on the line, or the last non-space character before it is one
 *  of `REGEX_AFTER_PUNCT`, or the code before it ends in one of `REGEX_AFTER_WORD`. A `/` after
 *  an operand (`a /`, `) /`) divides. */
function regexStartAt(line, i) {
  if (line[i] !== "/") return false;
  const before = line.slice(0, i).trimEnd();
  if (before === "") return true;
  return REGEX_AFTER_PUNCT.includes(before.at(-1)) || REGEX_AFTER_WORD.test(before);
}

/** The state at the end of a line, given its state at the start (#1617, round 1; round 4). A
 *  state is `"code"`, `"comment"` (inside a block comment) or `"template"` (inside a template
 *  literal that runs on from an earlier line). In a comment, the first `*\/` ends it. In a
 *  template, the first unescaped backtick ends it. In code, a string (`"`, `'` or `` ` ``, with a
 *  `\` skipping the next character) is passed whole, except that a quote right after a `/` that
 *  satisfies `regexStartAt` is a regex literal's and is stepped over (round 4; round 5: after a
 *  division it opens a string); an unclosed backtick ends the line in `"template"`, an unclosed
 *  `"` or `'` ends it in `"code"`; `//` ends the line; a `/*` not preceded by `\` or a regex
 *  class's `[` (see `regexClassAt`) opens a comment. A `*\/` met in code closes nothing here;
 *  `closerMovedDown` reads a removed lone one as a comment opened above the hunk (#1946). */
function commentScan(line, state) {
  let st = state;
  let i = 0;
  while (i < line.length) {
    if (st === "comment") {
      const end = line.indexOf("*/", i);
      if (end < 0) return "comment";
      st = "code";
      i = end + 2;
    } else if (st === "template") {
      const end = closeQuote(line, i, "`");
      if (end < 0) return "template";
      st = "code";
      i = end + 1;
    } else {
      const c = line[i];
      if (/["'`]/.test(c) && line[i - 1] === "/" && regexStartAt(line, i - 1)) i++;
      else if (/["'`]/.test(c)) {
        const end = closeQuote(line, i + 1, c);
        if (end < 0) return c === "`" ? "template" : "code";
        i = end + 1;
      } else if (c === "/" && line[i + 1] === "/") {
        return "code";
      } else if (
        c === "/" &&
        line[i + 1] === "*" &&
        line[i - 1] !== "\\" &&
        !regexClassAt(line, i)
      ) {
        st = "comment";
        i += 2;
      } else if (c === "*" && line[i + 1] === "/") {
        i += 2;
      } else {
        i++;
      }
    }
  }
  return st;
}

/** Whether a hunk's first line, trimmed to `t`, is a JSDoc continuation (#1617, round 5): it
 *  matches `^\*(\s|@|$)`, does not start with `*\/`, and does not end in `;`, `{` or `,`, so a
 *  line of code such as `* 2;` or `*[Symbol.iterator]() {` is not JSDoc. */
function jsdocFirstLine(t) {
  return /^\*(\s|@|$)/.test(t) && !t.startsWith("*/") && !/[;{,]$/.test(t);
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The hunks of a patch, each `{ jsdoc, oldStart, oldCount, newStart, newCount, lines }`. `lines`
 *  are `{ kind, text, oldNo, newNo }` in order: `kind` is `" "`, `"-"` or `"+"`, `text` the line
 *  without it, and the numbers its line in the old and new file (absent on the side it is not
 *  on). `jsdoc` is whether the hunk's first line is a JSDoc continuation (see `jsdocFirstLine`,
 *  round 5). Blank lines, `\` lines and any line of another kind are dropped (round 4). */
function hunksOf(patch) {
  const hunks = [];
  let hunk = null;
  let header = null;
  let oldNo = 0;
  let newNo = 0;
  for (const raw of String(patch).split("\n")) {
    if (raw.startsWith("@@")) {
      hunk = null;
      header = HUNK_HEADER.exec(raw);
      oldNo = header ? Number(header[1]) : 0;
      newNo = header ? Number(header[3]) : 0;
      continue;
    }
    if (raw === "" || raw.startsWith("\\") || !" -+".includes(raw[0])) continue;
    const kind = raw[0];
    const text = raw.slice(1);
    if (hunk === null) {
      hunk = {
        jsdoc: jsdocFirstLine(text.trim()),
        oldStart: oldNo,
        oldCount: header?.[2] === undefined ? 1 : Number(header[2]),
        newStart: newNo,
        newCount: header?.[4] === undefined ? 1 : Number(header[4]),
        lines: [],
      };
      hunks.push(hunk);
    }
    const line = { kind, text };
    if (kind !== "+") line.oldNo = oldNo++;
    if (kind !== "-") line.newNo = newNo++;
    hunk.lines.push(line);
  }
  return hunks;
}

/** The state each line of one side of a hunk starts and ends in, from `start`: `{ before, after }`
 *  per line of that side, `null` for a line of the other side. The old side is the context and
 *  `-` lines, the new side the context and `+` lines. */
function sideStates(lines, side, start) {
  const states = [];
  let st = start;
  for (const { kind, text } of lines) {
    if (kind === (side === "old" ? "+" : "-")) {
      states.push(null);
      continue;
    }
    const after = commentScan(text, st);
    states.push({ before: st, after });
    st = after;
  }
  return states;
}

/** The block-comment shifts of one hunk, read from one starting state: `wrapped`, at most one, the
 *  index of the first non-blank context line the PR's change puts inside a block comment, a
 *  comment opened by an added line above it in the hunk (and not open on the old side);
 *  `commented`, the index of each added line wholly inside a block comment or a template literal;
 *  and `dead`, the index of each removed line wholly inside one on the old side (#1941). A context
 *  line that starts with `*\/` is never the wrapped line: it hides nothing, since the code after
 *  its closer runs, and it is what a glob added to a comment that opened above the hunk makes look
 *  wrapped (round 7). */
function shiftsFrom(lines, start) {
  const oldStates = sideStates(lines, "old", start);
  const newStates = sideStates(lines, "new", start);
  const wrapped = [];
  const commented = [];
  const dead = [];
  for (let k = 0; k < lines.length; k++) {
    const { kind, text } = lines[k];
    if (kind === " ") {
      const o = oldStates[k];
      const n = newStates[k];
      if (
        wrapped.length === 0 &&
        n.before === "comment" &&
        o.before !== "comment" &&
        text.trim() !== "" &&
        !text.trim().startsWith("*/")
      ) {
        wrapped.push(k);
      }
    } else if (kind === "+") {
      if (wholly(newStates[k])) commented.push(k);
    } else if (wholly(oldStates[k])) {
      dead.push(k);
    }
  }
  return { wrapped, commented, dead };
}

/** The block-comment shifts of one hunk, as text. A hunk starts in `"comment"` on both sides when
 *  its first line is a JSDoc continuation, so the JSDoc's opener above the hunk is not missed;
 *  otherwise each side starts in `"code"`, as on `main`. When `closerMovedDown` reads a comment
 *  opened above the hunk (#1946 item 2), the hunk is also read from `"comment"`, and each list is
 *  the union of the two readings. A union, not a replacement, so that every line `main`'s reading
 *  wraps or comments is still wrapped or commented: each list only ever adds flags (a wrap, an
 *  assertion not re-added, a skip not backed), so no reading can weaken the gate (#1998 round 6). */
function hunkShifts({ jsdoc, lines }) {
  const base = jsdoc ? "comment" : "code";
  const readings = [shiftsFrom(lines, base)];
  if (base === "code" && closerMovedDown(lines)) readings.push(shiftsFrom(lines, "comment"));
  const pick = (key) =>
    [...new Set(readings.flatMap((r) => r[key]))]
      .sort((x, y) => x - y)
      .map((k) => lines[k].text.trim());
  return { wrapped: pick("wrapped"), commented: pick("commented"), dead: pick("dead") };
}

/** A line that starts and ends inside one block comment or one template literal: text, not code
 *  (#1941). */
const wholly = (s) => s.before === s.after && (s.before === "comment" || s.before === "template");

/** Whether the old side of a hunk opens inside a block comment that began above it, read from a
 *  removed line that is exactly `*\/` and that the old side meets while it reads as code (#1946
 *  item 2): the closer of a comment opened above the hunk, moved down. It counts only when a line
 *  that is exactly `*\/` is added below it in the same hunk: a closer taken away with nothing
 *  re-added is how a long commented-out test is put back into use, its `/*` removed in an earlier
 *  hunk this scan cannot see (#1998 round 2), and a closer taken away while its opener stays
 *  leaves an unterminated comment, which does not compile. Only a line that is the closer alone
 *  counts. A closer with text before it (` * See (/docs/x.md). *\/`) is not
 *  read, because telling a regex from a path in a comment's tail is what sank this check in
 *  #1935 rounds 4 to 6; so that case stays unseen. */
function closerMovedDown(lines) {
  const states = sideStates(lines, "old", "code");
  const isCloser = (text) => text.trim() === "*/";
  return lines.some(
    ({ kind, text }, k) =>
      kind === "-" &&
      isCloser(text) &&
      states[k].before === "code" &&
      lines.slice(k + 1).some((l) => l.kind === "+" && isCloser(l.text)),
  );
}

/** The block-comment shifts of a patch (#1617, round 1; round 4 scans each hunk as a unit, see
 *  `hunkShifts`): `wrapped`, the wrapped lines of each hunk (one per reading, so a hunk read two
 *  ways can give two), `commented` and `dead`. */
function blockCommentShifts(patch) {
  const wrapped = [];
  const commented = [];
  const dead = [];
  for (const hunk of hunksOf(patch)) {
    const shift = hunkShifts(hunk);
    wrapped.push(...shift.wrapped);
    commented.push(...shift.commented);
    dead.push(...shift.dead);
  }
  return { wrapped, commented, dead };
}

/** How many times each line occurs: a removed line is matched by one added copy, so
 *  removing an assertion twice and adding it back once still loses one. */
function lineCounts(lines) {
  const m = new Map();
  for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1);
  return m;
}
function takeOne(counts, line) {
  const left = counts.get(line) ?? 0;
  if (left === 0) return false;
  counts.set(line, left - 1);
  return true;
}

/** Why a renamed test is flagged, or "" when `before` was not a test. Every rename of a test
 *  is: to a path that is not a test, to a name no `*.test.ts` glob collects, or to a test
 *  path that the runner's own include may still not collect (this repo's vitest reads only
 *  `tests/**\/*.test.ts`), which nothing here can see. */
function renamedAway(before, after) {
  if (!isTestCode(before)) return "";
  if (!isTestFile(after)) return `test file renamed to ${after}, which is not a test`;
  if (TEST_NAME.test(before) && !TEST_NAME.test(after)) {
    return `test file renamed to ${after}, which is not named as a test`;
  }
  return `test file renamed to ${after}: say the runner still collects it`;
}

// ── exact line states (#1936) ───────────────────────────────────────────────────────────

const LINE_STATE = ["code", "comment", "template"];
const ASSERTION_START = new RegExp(`^(?:${ASSERTION.source})`);
// The callee text of an `assert` call in any chain: `assert.deepEqual`, `t.assert.deepEqual`.
const ASSERTION_CALLEE = /\bassert\w*(\s*\.\s*\w+){0,3}$/;

function scriptKindOf(ts, name) {
  if (/\.[cm]?tsx$/i.test(name)) return ts.ScriptKind.TSX;
  if (/\.[cm]?jsx$/i.test(name)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(name)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** The state each line of `text` starts and ends in, as the TypeScript parser reads the file
 *  (#1936): one `{ start, end, snapshot, value }` per line, `start` and `end` being `"code"`,
 *  `"comment"` or `"template"`. `snapshot` is whether the line lies in the template argument of
 *  `toMatchInlineSnapshot`; `value` whether it lies in an assertion call past the call's first
 *  line, so it is a value the matcher checks however far the matcher is. `null` when the file
 *  does not parse without a diagnostic, or TypeScript cannot be loaded: the caller then reads
 *  the patch alone, as before. */
export async function lineStatesOf(text, fileName) {
  let ts;
  try {
    ts = (await import("typescript")).default;
  } catch {
    return null;
  }
  const templates = new Set([
    ts.SyntaxKind.NoSubstitutionTemplateLiteral,
    ts.SyntaxKind.TemplateHead,
    ts.SyntaxKind.TemplateMiddle,
    ts.SyntaxKind.TemplateTail,
  ]);
  const lines = text.split("\n");
  const starts = [];
  for (let at = 0, k = 0; k < lines.length; k++) {
    starts.push(at);
    at += lines[k].length + 1;
  }
  // The line holding `pos`, by the same breaks as `lines` (\n only): TypeScript also breaks at a
  // lone CR or U+2028, so its own line number would drift from the arrays after one.
  const lineAt = (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const cls = new Uint8Array(text.length); // 0 code, 1 comment, 2 template
  const snapshot = new Array(lines.length).fill(false);
  const value = new Array(lines.length).fill(false);
  let jsx = false;
  const visit = (node) => {
    for (const c of node.getChildren(sf)) {
      if (c.kind >= ts.SyntaxKind.FirstJSDocNode && c.kind <= ts.SyntaxKind.LastJSDocNode) continue;
      if (ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c) || ts.isJsxFragment(c)) jsx = true;
      for (const r of [
        ...(ts.getLeadingCommentRanges(text, c.pos) ?? []),
        ...(ts.getTrailingCommentRanges(text, c.end) ?? []),
      ]) {
        cls.fill(1, r.pos, r.end);
      }
      if (templates.has(c.kind)) cls.fill(2, c.getStart(sf), c.end);
      if (ts.isCallExpression(c)) {
        const from = c.getStart(sf);
        const first = lineAt(from);
        const last = lineAt(c.end);
        // A matcher on any receiver (`ctx.expect(x).toEqual({`), a bare `expect(`, or an `assert`
        // call in any chain.
        const callee = c.expression;
        const matcher =
          ts.isPropertyAccessExpression(callee) && OPENS_VALUE.test(`.${callee.name.text}(`);
        if (
          last > first &&
          (matcher ||
            ASSERTION_START.test(text.slice(from, from + 200)) ||
            ASSERTION_CALLEE.test(callee.getText(sf)))
        ) {
          for (let k = first + 1; k <= last; k++) value[k] = true;
        }
        const arg = c.arguments[0];
        if (
          ts.isPropertyAccessExpression(c.expression) &&
          c.expression.name.text === "toMatchInlineSnapshot" &&
          arg &&
          templates.has(arg.kind)
        ) {
          for (let k = lineAt(arg.getStart(sf)); k <= lineAt(arg.end); k++) snapshot[k] = true;
        }
      }
      visit(c);
    }
  };
  // A file that cannot be walked (a parse or a walk too deep for the stack) is read as on main.
  let sf;
  try {
    sf = ts.createSourceFile(
      fileName,
      text,
      ts.ScriptTarget.Latest,
      true,
      scriptKindOf(ts, fileName),
    );
    if (!Array.isArray(sf.parseDiagnostics) || sf.parseDiagnostics.length > 0) return null;
    visit(sf);
  } catch {
    return null;
  }
  // JSX text is not read by the comment scan, so a file with JSX is read as on main (#1936).
  if (jsx) return null;
  return lines.map((_, k) => {
    const from = starts[k];
    const to = from + lines[k].length;
    const start = k === 0 ? 0 : cls[from - 1];
    const end = to < text.length ? cls[to] : cls[Math.max(0, text.length - 1)];
    return {
      start: LINE_STATE[start],
      end: LINE_STATE[end],
      snapshot: snapshot[k],
      value: value[k],
    };
  });
}

/** The text a file had before the PR, rebuilt from its text after it (`after`, read at the head)
 *  and its patch, or `null` when a context or an added line of the patch is not in `after` where
 *  the patch puts it (#1936). A line number the hunk header gives must also come out right. */
export function rebuildBefore(after, patch) {
  const lines = String(after).split("\n");
  const out = [];
  let next = 0;
  for (const h of hunksOf(patch)) {
    const newIdx = h.newCount === 0 ? h.newStart : h.newStart - 1;
    if (newIdx < next) return null;
    while (next < newIdx) out.push(lines[next++]);
    const oldIdx = h.oldCount === 0 ? h.oldStart : h.oldStart - 1;
    if (out.length !== oldIdx) return null;
    const at = next;
    for (const l of h.lines) {
      if (l.kind === "-") {
        out.push(l.text);
        continue;
      }
      if (lines[next] !== l.text) return null;
      if (l.kind === " ") out.push(l.text);
      next++;
    }
    if (next - at !== h.newCount) return null;
  }
  while (next < lines.length) out.push(lines[next++]);
  return out.join("\n");
}

/** The exact states a file's `texts` input gives for `hunks`, or `null` when there is no input,
 *  or it does not cover every line the patch names. `texts` is `{ before, after }`, each the
 *  `lineStatesOf` result for that side's text. */
function exactStates(f, hunks) {
  const t = f?.texts;
  if (!t || !Array.isArray(t.before) || !Array.isArray(t.after)) return null;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.oldNo !== undefined && !t.before[l.oldNo - 1]) return null;
      if (l.newNo !== undefined && !t.after[l.newNo - 1]) return null;
    }
  }
  return t;
}

/** A line that is a value in exact mode: a line of an assertion call past its first line, or
 *  of an inline snapshot. */
const exactValue = (s) => s.value || s.snapshot;

/** A line that starts and ends inside one block comment or one template literal (#1936). An
 *  inline snapshot's lines count here too, so they re-add nothing but a removed template value
 *  (`templateLeft`): an assertion or a skip parked in a snapshot is still removed (#1822). */
const exactlyWholly = (s) => s.start === s.end && s.start !== "code";

/** A line that is a value and lies wholly in template text: an inline snapshot's, or a
 *  matcher's template argument. */
const valueText = (s) => exactValue(s) && s.start === "template" && s.end === "template";

/** The block-comment shifts of a patch read from exact states: the same three lists as
 *  `blockCommentShifts`, but one reading per hunk, from the line states of the file as it is. */
function exactShifts(hunks, t) {
  const wrapped = [];
  const commented = [];
  const dead = [];
  for (const h of hunks) {
    let done = false;
    for (const l of h.lines) {
      const o = l.oldNo === undefined ? null : t.before[l.oldNo - 1];
      const n = l.newNo === undefined ? null : t.after[l.newNo - 1];
      const text = l.text.trim();
      if (l.kind === " ") {
        if (
          !done &&
          n.start === "comment" &&
          o.start !== "comment" &&
          text !== "" &&
          !text.startsWith("*/")
        ) {
          wrapped.push(text);
          done = true;
        }
      } else if (l.kind === "+") {
        if (exactlyWholly(n)) commented.push(text);
      } else if (exactlyWholly(o)) {
        dead.push(text);
      }
    }
  }
  return { wrapped, commented, dead };
}

/** The reasons a runner config's patch gives (#1822). A removed line that is re-added counts as
 *  unchanged only when both sit in one run of changed lines, with no context line between them (a
 *  re-indent). Re-added in another run it is moved; a line with no counterpart is changed. A line
 *  with no code on it is not read. */
function configReasons(patch) {
  const runs = [];
  let run = null;
  for (const raw of String(patch).split("\n")) {
    if (raw.startsWith("@@")) {
      run = null;
      continue;
    }
    if (raw.startsWith("\\") || raw === "" || !" -+".includes(raw[0])) continue;
    if (raw[0] === " ") {
      run = null;
      continue;
    }
    if (run === null) {
      run = { removed: [], added: [] };
      runs.push(run);
    }
    const t = raw.slice(1).trim();
    if (codeOf(t).code !== "") (raw[0] === "-" ? run.removed : run.added).push(t);
  }
  const leftRemoved = [];
  const leftAdded = [];
  for (const r of runs) {
    const addedCounts = lineCounts(r.added);
    for (const t of r.removed) if (!takeOne(addedCounts, t)) leftRemoved.push(t);
    const removedCounts = lineCounts(r.removed);
    for (const t of r.added) if (!takeOne(removedCounts, t)) leftAdded.push(t);
  }
  const unmatched = lineCounts(leftAdded);
  const reasons = [];
  for (const t of leftRemoved) {
    if (takeOne(unmatched, t)) reasons.push(`test runner config line moved: ${t}`);
    else reasons.push(`test runner config changed: -${t}`);
  }
  for (const t of leftAdded) {
    if (takeOne(unmatched, t)) reasons.push(`test runner config changed: +${t}`);
  }
  return reasons;
}

/** Each changed test file with its exact line states (`texts`), read from the head: the head text
 *  is read once, the old text is rebuilt from it and the patch (`rebuildBefore`), and both are
 *  parsed (`lineStatesOf`). A file the PR added has no old text. Any step that fails leaves the
 *  file without `texts`, so it is read from its patch alone, as on `main`. */
async function withLineStates(ctx, sha, files) {
  const out = [];
  for (const f of files) {
    const name = String(f?.filename ?? "");
    const hunks = typeof f?.patch === "string" ? hunksOf(f.patch) : [];
    if (!isTestCode(name) || f.status === "removed" || hunks.length === 0) {
      out.push(f);
      continue;
    }
    const after = await headText(ctx, sha, name);
    const before =
      after === null ? null : f.status === "added" ? "" : rebuildBefore(after, f.patch);
    const states =
      before === null
        ? null
        : await Promise.all([lineStatesOf(before, name), lineStatesOf(after, name)]);
    out.push(states?.every(Boolean) ? { ...f, texts: { before: states[0], after: states[1] } } : f);
  }
  return out;
}

/** The text of a file at `sha`, or `null` when GitHub does not give it as base64 text. */
async function headText(ctx, sha, path) {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const r = await api(ctx, `contents/${encoded}?ref=${sha}`);
  if (r.code !== 0) return null;
  const body = parseJson(r.stdout);
  if (body?.encoding !== "base64" || typeof body.content !== "string") return null;
  return Buffer.from(body.content, "base64").toString("utf8");
}

/** The flagged test files of a PR's files, `[{ file, reasons }]`, in the API's order.
 *
 *  Flagged: a test file deleted or renamed (see `renamedAway`); a removed assertion, or an
 *  assertion's matcher on its own line, not added back (re-indented or moved counts as added
 *  back), as many times as it was removed in the same file; an added skip or `.only` (see
 *  `SKIP`, `ONLY`) not backed by a removed line; a changed line too long to scan; a changed test
 *  file whose patch GitHub left out; a runner config line changed, or moved to another run of
 *  changed lines (`configReasons`).
 *
 *  Block comments and template literals are read from `f.texts` when the gate has it: `{ before,
 *  after }`, each the `lineStatesOf` result for that side. Then a line is text exactly where the
 *  parser reads it, and a value is a line of an assertion call past its first line, or of an
 *  inline snapshot. Without `texts`, or when it does not cover the patch, the patch alone is
 *  read, from a guess at each hunk's start state; that guess flags a Markdown bullet or a glob in a
 *  template literal, and misses a closer moved down past text. Only a line that is code counts.
 *  `checkTestChanges` gives each changed test file its `texts` (`withLineStates`, #1936). */
export function testChangeFlags(files) {
  const out = [];
  for (const f of Array.isArray(files) ? files : []) {
    const name = String(f?.filename ?? "");
    const before = typeof f?.previous_filename === "string" ? f.previous_filename : "";
    if (f?.status === "removed" && isTestFile(name)) {
      out.push({
        file: name,
        reasons: [
          isTestCode(name) ? "test file deleted" : "fixture deleted (not a test's code): say why",
        ],
      });
      continue;
    }
    const config = RUNNER_CONFIG.test(name) || RUNNER_CONFIG.test(before);
    if (config && typeof f?.patch !== "string") {
      out.push({
        file: name,
        reasons: [
          f?.status === "renamed"
            ? `test runner config renamed from ${before}`
            : "test runner config changed, and GitHub left out the patch: read the diff",
        ],
      });
      continue;
    }
    if (config) {
      // Any changed line: an include or exclude is often a multi-line array, and
      // Playwright's grep and grepInvert pick tests too, so no keyword list is safe.
      const reasons = [
        ...(f?.status === "renamed" ? [`test runner config renamed from ${before}`] : []),
        ...configReasons(f.patch),
      ];
      if (reasons.length > 0) out.push({ file: name, reasons });
      continue;
    }
    // A renamed test is flagged for the rename and still scanned: `git mv` plus an edit
    // must not hide a weakened assertion behind the rename's one line.
    const away = f?.status === "renamed" ? renamedAway(before, name) : "";
    if (!away && !isTestCode(name)) continue;
    const file = away ? before : name;
    if (typeof f.patch !== "string") {
      if (away) out.push({ file, reasons: [away] });
      else if (Number(f.changes ?? 1) > 0) {
        out.push({
          file,
          reasons: [`GitHub left out the patch (${f.changes ?? "?"} changed lines): read the diff`],
        });
      }
      continue;
    }
    const { removed, added } = patchLines(f.patch);
    const addedLeft = lineCounts(added.map(matchKey));
    const removedLeft = lineCounts(removed.map(matchKey));
    const hunks = hunksOf(f.patch);
    const oldNos = hunks.flatMap((h) => h.lines.filter((l) => l.kind === "-").map((l) => l.oldNo));
    const exact = oldNos.length === removed.length ? exactStates(f, hunks) : null;
    const valueLeft = lineCounts(valueLines(f.patch));
    const shifts = exact ? exactShifts(hunks, exact) : blockCommentShifts(f.patch);
    // An added line wholly inside a block comment or a template literal re-adds nothing (#1941
    // item 2). A removed line wholly inside one backs no added skip or .only (#1941 item 1), and
    // that is all it does: it stays in `removedLeft`, and a removed assertion is judged against
    // `addedLeft` as on `main`. Both only take credit away, so neither can pass what `main` flags
    // (#1998 round 6; rounds 1 to 5 paired dead and commented text, which could).
    for (const c of shifts.commented) takeOne(addedLeft, matchKey(c));
    // The added template values, which only a removed template value may take (a value parked in
    // a snapshot is not a re-added copy of a value elsewhere).
    const templateLeft = lineCounts(
      exact
        ? hunks.flatMap((h) =>
            h.lines
              .filter((l) => l.kind === "+" && valueText(exact.after[l.newNo - 1]))
              .map((l) => matchKey(l.text.trim())),
          )
        : [],
    );
    const liveLeft = new Map(removedLeft);
    for (const d of shifts.dead) takeOne(liveLeft, matchKey(d));
    const reasons = away ? [away] : [];
    const tooLong = (t) => `a changed line of ${t.length} characters, too long to scan: read it`;
    for (const [i, t] of removed.entries()) {
      if (exact && valueText(exact.before[oldNos[i] - 1]) && takeOne(templateLeft, matchKey(t)))
        continue;
      if (t.length > MAX_LINE) {
        if (!takeOne(addedLeft, matchKey(t))) reasons.push(tooLong(t));
        continue;
      }
      const assertion =
        hasCall(t, ASSERTION, withoutGenerics) || hasCall(t, MATCHER_LINE, withoutGenerics);
      // Exact: a value is a line of an assertion call past its first line, or an inline snapshot's.
      // The guess (`valueLines`) is kept beside the parser's, so exact mode never reads less.
      const guessed = takeOne(valueLeft, t);
      const value = guessed || (exact !== null && exactValue(exact.before[oldNos[i] - 1]));
      if (!value && !assertion) continue;
      if (!takeOne(addedLeft, matchKey(t))) reasons.push(`removed assertion not re-added: ${t}`);
    }
    for (const t of added) {
      if (t.length > MAX_LINE) {
        if (!takeOne(removedLeft, matchKey(t))) reasons.push(tooLong(t));
        continue;
      }
      const only = hasCall(t, ONLY);
      if (!only && !hasCall(t, SKIP) && !SKIP_BRACKET.test(t)) continue;
      // `removedLeft` moves exactly as on `main`, so a removed line that backs a skip here is one
      // `main` would also spend on it, never one an over-long added line also claims (round 6).
      const backed = takeOne(removedLeft, matchKey(t));
      if (!takeOne(liveLeft, matchKey(t)) || !backed) {
        reasons.push(only ? `added .only: ${t}` : `added skip: ${t}`);
      }
    }
    for (const w of shifts.wrapped) reasons.push(`existing line now inside a block comment: ${w}`);
    if (reasons.length > 0) out.push({ file, reasons });
  }
  return out;
}

const ATX = /^\s{0,3}(#{1,6})\s/;
const UNDERLINE = /^\s{0,3}(=+|-+)\s*$/;
// A line that carries on a label's section past a blank line: a list item, an indented
// line, a table row, a quote or a line opening with inline code.
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s|^\s{2,}\S|^\s*[|>`]/;

/** `text` with every closed HTML comment taken out (`<!-->` and `<!--->` are whole comments,
 *  as in CommonMark); an unclosed `<!--` and what follows it are left for `visibleBody`. An
 *  `indexOf` scan, not a regex replace: linear, and nothing is re-scanned. This decides only
 *  what text a reader sees; it is not a sanitizer, and nothing it returns is rendered. */
function withoutHtmlComments(text) {
  let out = "";
  let from = 0;
  for (;;) {
    const open = text.indexOf("<!--", from);
    if (open < 0) return out + text.slice(from);
    out += text.slice(from, open);
    const short = /^<!---?>/.exec(text.slice(open, open + 6));
    if (short) {
      from = open + short[0].length;
      continue;
    }
    const close = text.indexOf("-->", open + 4);
    if (close < 0) return out + text.slice(open);
    from = close + 3;
  }
}

/** The PR body as a reader sees it, line by line: HTML comments taken out (a PR template's
 *  `<!-- Test changes: … -->` would otherwise satisfy every PR), an unclosed `<!--` at a
 *  line's start hiding the rest (as GitHub does), fenced code blocks dropped (a backtick
 *  fence's info string has no backtick, so ```` ```x``` ```` is inline code; a fence closes
 *  only on a run of its own character at least as long), and link reference definitions
 *  (`[//]: # (…)`, the markdown comment idiom) dropped. `<!-->` is a whole comment, as in
 *  CommonMark. Linear. */
function visibleBody(body) {
  const out = [];
  let fence = null;
  for (const line of withoutHtmlComments(String(body ?? "")).split(/\r?\n/)) {
    if (fence) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
    if (open) {
      fence = open[1] ?? open[2];
      continue;
    }
    if (/^ {0,3}<!--/.test(line)) break;
    if (/^ {0,3}\[[^\]]+\]:/.test(line)) continue;
    out.push(line);
  }
  return out;
}

/** The PR body's `Test changes:` sections, joined, or `null` when it has none.
 *
 *  One starts at a heading "Test changes" (`#` or underlined) or at a line labelled
 *  "Test changes:" (bold, quoted or as a list item are all fine). A heading's section runs
 *  to the next heading of its level or higher, so `### tests/a.test.ts` subheadings stay in
 *  it. A label's ends at any heading, or at a blank line followed by anything but a list
 *  item, so "Test changes: none" does not swallow the paragraphs below it; a label with
 *  nothing after its colon takes the paragraph that follows. A `---` after a list item is a
 *  rule, not a heading underline. Linear. */
export function testChangesSection(body) {
  const lines = visibleBody(body);
  const atxLevel = (l) => ATX.exec(l)?.[1].length ?? 0;
  // The level of the setext heading whose text is line i (it starts a paragraph and is
  // underlined), else 0.
  const setextLevel = (i) => {
    const u = UNDERLINE.exec(lines[i + 1] ?? "");
    const l = lines[i];
    if (!u || l.trim() === "" || LIST_ITEM.test(l) || atxLevel(l) || UNDERLINE.test(l)) return 0;
    if (i > 0 && lines[i - 1].trim() !== "") return 0;
    return u[1][0] === "=" ? 1 : 2;
  };
  const headingLevel = (i) => atxLevel(lines[i]) || setextLevel(i);
  // The next non-blank line after each index, found in one backward pass.
  const nextText = new Array(lines.length + 1).fill(undefined);
  for (let i = lines.length - 1; i >= 0; i--) {
    nextText[i] = lines[i].trim() === "" ? nextText[i + 1] : lines[i];
  }
  const sections = [];
  for (let start = 0; start < lines.length; start++) {
    const first = lines[start];
    const atx = /^[\s#*_]*test changes\b/i.test(first) ? atxLevel(first) : 0;
    const setext = !atx && /^[\s*_]*test changes\b[\s*_:]*$/i.test(first) ? setextLevel(start) : 0;
    const level = atx || setext;
    const label = level
      ? null
      : /^test changes[*_]*\s*:(.*)$/i.exec(first.replace(/^(\s|>|[-*+_]|\d+[.)])+/, ""));
    if (!level && !label) continue;
    const bareLabel = label !== null && label[1].replace(/[\s*_]/g, "") === "";
    const out = [first];
    let seen = false;
    let i = start + (setext ? 2 : 1);
    for (; i < lines.length; i++) {
      const l = lines[i];
      const h = l.trim() === "" ? 0 : headingLevel(i);
      if (h && (!level || h <= level)) break;
      if (!level && l.trim() === "") {
        const next = nextText[i + 1];
        if (next === undefined) break;
        if (!LIST_ITEM.test(next) && !(bareLabel && !seen)) break;
      }
      if (l.trim() !== "") seen = true;
      out.push(l);
    }
    sections.push(out.join("\n"));
    start = i - 1;
  }
  return sections.length === 0 ? null : sections.join("\n");
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What may come right before a named path: nothing, a non-path character, `./`, or a
 *  GitHub `/blob/<ref>/` or `/tree/<ref>/` link to it, where the ref is one of `refs` (the
 *  PR's own branches, which may hold slashes: `claude/x`), a SHA, or one path segment. A
 *  ref is never "any run of segments", or `…/blob/main/packages/web/tests/a.test.ts` would
 *  name a different `tests/a.test.ts`. */
function nameBefore(refs) {
  const listed = refs.filter((r) => typeof r === "string" && r !== "").map(escapeRe);
  const ref = [...listed, "[0-9a-f]{7,40}", "[^\\s/]+"].join("|");
  return `(?:^|[^\\w./-]|(?<![\\w.])\\./|/(?:blob|tree)/(?:${ref})/)`;
}

/** The section as a reader sees it: a link's or an image's destination and HTML tags taken
 *  out, so `none[](tests/a.test.ts)` or `<span title="tests/a.test.ts">` names nothing, and
 *  a link names a file only through its text. */
const readerText = (section) => withoutTags(section.replace(/\]\([^)]*\)/g, "]"));

/** `text` with each `<…>` that holds no other `<` replaced by a space, in one pass: a tag's
 *  attributes are not text a reader sees. Like `withoutHtmlComments`, it only decides what
 *  counts as written; nothing it returns is rendered. */
function withoutTags(text) {
  const out = [];
  let open = -1;
  for (const c of text) {
    if (c === "<") open = out.length;
    else if (c === ">" && open >= 0) {
      out.length = open;
      out.push(" ");
      open = -1;
      continue;
    }
    out.push(c);
  }
  return out.join("");
}

/** The flagged files that `section` (the joined `Test changes` sections) does not name. */
function unnamedIn(flags, section, refs = []) {
  const text = readerText(section);
  const before = nameBefore(refs);
  return flags
    .map((f) => f.file)
    .filter((file) => !new RegExp(`${before}${escapeRe(file)}(?![\\w/-]|\\.\\w)`).test(text));
}

/** The flagged files the PR body's `Test changes:` sections do not name. A name is the
 *  whole path: `tests/a.test.tsx` does not name `tests/a.test.ts`. */
export function unnamedTestChanges(flags, body, refs = []) {
  if (flags.length === 0) return [];
  return unnamedIn(flags, testChangesSection(body) ?? "", refs);
}

/** Every file the PR changed. GitHub lists at most 3000; a PR with more cannot be checked,
 *  and says so, but a PR of exactly 3000 (`changed_files` from the view) is complete. */
async function prFiles(ctx, n, changedFiles) {
  const items = [];
  for (let page = 1; page <= MAX_FILES_PAGES; page++) {
    const body = await apiJson(ctx, `pulls/${n}/files?per_page=100&page=${page}`);
    const got = Array.isArray(body) ? body : [];
    items.push(...got);
    if (got.length < 100) return items;
  }
  if (Number.isFinite(changedFiles) && items.length >= changedFiles) return items;
  throw new Stop(
    `gh api pulls/${n}/files listed ${items.length} of ${Number.isFinite(changedFiles) ? changedFiles : "an unknown number of"} changed files (GitHub lists at most 3000): the test-change check cannot see them all`,
  );
}

/** Read the PR's files, list what is flagged (when `seen` differs from it), and stop unless
 *  `pr.body` names every flagged file. Returns the flags' key, so the second check can
 *  print the list only when it changed. */
async function checkTestChanges(ctx, n, pr, { seen = null, at = "" } = {}) {
  const files = await withLineStates(ctx, pr.headRefOid, await prFiles(ctx, n, pr.changedFiles));
  const flags = testChangeFlags(files);
  const key = JSON.stringify(flags);
  if (key !== seen) {
    for (const f of flags) {
      for (const why of f.reasons) ctx.log(`LAND #${n} test change: ${f.file}: ${why}`);
    }
  }
  const section = flags.length > 0 ? testChangesSection(pr.body) : null;
  const refs = [pr.headRefName, pr.baseRefName, pr.headRefOid];
  const missing = flags.length > 0 ? unnamedIn(flags, section ?? "", refs) : [];
  if (missing.length > 0) {
    const count = `${missing.length} flagged test file${missing.length === 1 ? " is" : "s are"} not named in the PR body`;
    const fix =
      section === null
        ? `add a "Test changes:" line or heading to the PR body naming ${missing.join(", ")}, each with why its test changed, then land again`
        : `the "Test changes:" section does not name ${missing.join(", ")}; add each, with why its test changed, then land again`;
    // Say why a file the author did write is not counted (#1617, rounds 2 and 3).
    const visible = readerText(visibleBody(pr.body).join("\n"));
    const raw = String(pr.body ?? "");
    const named = (text, file) =>
      new RegExp(`${nameBefore(refs)}${escapeRe(file)}(?![\\w/-]|\\.\\w)`).test(text);
    const notes = missing
      .map((file) =>
        named(visible, file)
          ? section === null
            ? `; ${file} is written in the body, but not under a "Test changes:" line or heading`
            : `; ${file} is written outside the "Test changes:" section, which ends at a heading, or at a blank line followed by anything but a list item`
          : named(raw, file)
            ? `; ${file} is written only where a reader cannot see it (an HTML comment, a fenced block or a link's destination), which does not count`
            : "",
      )
      .join("");
    throw new Stop(`${count}: ${fix}${notes}${at}`);
  }
  if (key !== seen) {
    ctx.log(
      flags.length === 0
        ? `LAND #${n} test changes: none flagged`
        : `LAND #${n} test changes: ${flags.length} flagged file${flags.length === 1 ? "" : "s"}, named in the PR body`,
    );
  }
  return key;
}

// ── cleanup ──────────────────────────────────────────────────────────────────────────

async function cleanupWorktree(ctx, n, branch, mergedSha) {
  const git = (args, cwd = ctx.cwd) => ctx.run("git", args, { cwd, timeoutMs: GIT_TIMEOUT_MS });
  const list = await git(["worktree", "list", "--porcelain"]);
  if (list.code !== 0) {
    ctx.log(`LAND #${n} cleanup skipped: git worktree list failed: ${firstLine(list.stderr)}`);
    return;
  }
  const ref = `refs/heads/${branch}`;
  const all = parseWorktreeList(list.stdout);
  const onBranch = all.filter((w) => w.branch === ref);
  if (onBranch.length === 0) {
    ctx.log(`LAND #${n} cleanup: no local worktree on ${branch}`);
    return;
  }
  for (const w of onBranch) {
    const verb = ctx.dryRun ? "would leave" : "left";
    if (w === all[0]) {
      ctx.log(`LAND #${n} cleanup ${verb} ${w.path}: it is the main checkout`);
      continue;
    }
    if (isWithin(w.path, ctx.cwd)) {
      ctx.log(`LAND #${n} cleanup ${verb} ${w.path}: it is the current directory`);
      continue;
    }
    const status = await git(["-C", w.path, "status", "--porcelain"]);
    if (status.code !== 0) {
      ctx.log(
        `LAND #${n} cleanup ${verb} ${w.path}: git status failed: ${firstLine(status.stderr)}`,
      );
      continue;
    }
    const changed = status.stdout.split("\n").filter((l) => l.trim().length > 0);
    if (changed.length > 0) {
      ctx.log(
        `LAND #${n} cleanup ${verb} ${w.path}: ${changed.length} uncommitted change${changed.length === 1 ? "" : "s"}`,
      );
      continue;
    }
    if (ctx.dryRun) {
      ctx.log(`LAND #${n} cleanup would remove ${w.path} (clean, on ${branch})`);
      continue;
    }
    const removed = await git(["worktree", "remove", w.path]);
    if (removed.code !== 0) {
      ctx.log(
        `LAND #${n} cleanup left ${w.path}: git worktree remove failed: ${firstLine(removed.stderr)}`,
      );
      continue;
    }
    ctx.log(`LAND #${n} cleanup removed ${w.path}`);
    // A squash or rebase merge leaves the branch's commits unreachable from main, so
    // `branch -d` refuses; a merge commit keeps them reachable, but only from a main this
    // checkout has not fetched yet, so `-d` cannot be trusted there either. The test is the
    // same for every method: force-delete only when the local tip is an ANCESTOR of the
    // head GitHub merged — then every local commit is in what landed — and keep it otherwise.
    // Equality is not enough: `update-branch` adds a merge commit on GitHub that the local
    // branch never sees, so the first live run kept a fully-landed branch. That merged
    // head is usually not in the local object store, so fetch it (the PR ref survives
    // --delete-branch; the bare SHA is the fallback) without touching FETCH_HEAD.
    const tipR = await git(["rev-parse", "--verify", "-q", ref]);
    const tip = tipR.stdout.trim();
    if (tipR.code !== 0 || !tip) {
      ctx.log(`LAND #${n} cleanup kept branch ${branch}: cannot resolve its local tip`);
      continue;
    }
    if (tip !== mergedSha) {
      const fetch = (what) =>
        ctx.run("git", ["fetch", "--no-tags", "--no-write-fetch-head", "origin", what], {
          cwd: ctx.cwd,
          timeoutMs: GIT_FETCH_TIMEOUT_MS,
        });
      if ((await fetch(`refs/pull/${n}/head`)).code !== 0) await fetch(mergedSha);
    }
    const anc = await git(["merge-base", "--is-ancestor", tip, mergedSha]);
    if (anc.code === 1) {
      ctx.log(
        `LAND #${n} cleanup kept branch ${branch}: local tip ${short(tip)} is not an ancestor of the merged head ${short(mergedSha)} (it has commits that did not land)`,
      );
      continue;
    }
    if (anc.code !== 0) {
      ctx.log(
        `LAND #${n} cleanup kept branch ${branch}: cannot compare local tip ${short(tip)} with the merged head ${short(mergedSha)}: ${firstLine(anc.stderr) || `exit ${anc.code}`}`,
      );
      continue;
    }
    const del = await git(["branch", "-D", branch]);
    ctx.log(
      del.code === 0
        ? `LAND #${n} cleanup deleted branch ${branch}`
        : `LAND #${n} cleanup kept branch ${branch}: ${firstLine(del.stderr)}`,
    );
  }
}

// ── one PR ───────────────────────────────────────────────────────────────────────────

/** The base's live tip, not the PR's `base.sha`, which is a snapshot from its last push. */
async function requireBaseTip(ctx, base) {
  const live = (await apiJson(ctx, `branches/${refPath(base)}`)).commit?.sha;
  if (live !== ctx.baseTip) {
    throw new Stop(`${base} moved: its tip is ${short(live)}, not ${short(ctx.baseTip)}`);
  }
}

async function landOne(ctx, n) {
  let pr = await settledFirstView(ctx, n);
  if (pr.state === "MERGED") {
    ctx.log(`LAND #${n} skipped reason=already merged`);
    return { status: "skipped" };
  }
  const refused = refusal(pr, ctx.base);
  if (refused) throw new Stop(refused);
  const base = await baseRulesFor(ctx, n, pr.baseRefName);
  let method = await methodFor(ctx, n, pr, base);
  const methodHead = pr.headRefOid;
  const rulesetRequired = base.required;
  ctx.log(
    `LAND #${n} open head=${short(pr.headRefOid)} merge=${pr.mergeStateStatus} method=${method} "${pr.title}"`,
  );
  const testChanges = await checkTestChanges(ctx, n, pr);

  if (ctx.dryRun) {
    const steps = [];
    if (pr.mergeStateStatus === "BEHIND") steps.push("update-branch and wait for the new head");
    // The dry-run makes only reads, and this one is made before it returns, so the steps can
    // name every required check the wait holds for. A classic read that fails is a note.
    let holds = rulesetRequired;
    try {
      holds = await withClassicRequired(ctx, n, pr.baseRefName, rulesetRequired);
    } catch (e) {
      ctx.log(
        `LAND #${n} note: classic protection not read for the dry-run: ${firstLine(e.message)}`,
      );
    }
    const named = [...new Set(holds.map((r) => `\`${r.context}\``))].join(", ");
    steps.push(
      holds.length > 0
        ? `wait for every check (≤ ${ctx.checksTimeoutMin} min), required: ${named}`
        : `wait for checks (≤ ${ctx.checksTimeoutMin} min)`,
      "require CLEAN",
    );
    steps.push(
      `merge --${method} pinned to sha=${pr.mergeStateStatus === "BEHIND" ? "<the new head>" : pr.headRefOid}`,
    );
    if (pr.sameRepo) steps.push(`delete branch ${pr.headRefName}`);
    ctx.log(`LAND #${n} dry-run would: ${steps.join("; ")}`);
    if (ctx.cleanup) await cleanupWorktree(ctx, n, pr.headRefName, pr.headRefOid);
    return { status: "dry-run" };
  }

  const required = await withClassicRequired(ctx, n, pr.baseRefName, rulesetRequired);
  if (pr.mergeStateStatus === "BEHIND") pr = await updateBranch(ctx, n, pr);

  for (let round = 1; ; round++) {
    const began = pr.headRefOid;
    const passed = await waitForChecks(ctx, n, began, required);
    pr = await gateView(ctx, n, began);
    if (pr.state === "MERGED") {
      ctx.log(`LAND #${n} skipped reason=merged elsewhere during the checks wait`);
      return { status: "skipped" };
    }
    if (pr.state !== "OPEN") throw new Stop(`state=${pr.state} after the checks wait`);
    // The first view's refusals, again: the base, the title and draft can all change while
    // the checks run, and this view — not the first one — is what the merge acts on.
    const refusedNow = refusal(pr, ctx.base);
    if (refusedNow) throw new Stop(`${refusedNow}; seen after the checks wait on ${short(began)}`);
    // A wait that did not pass handed back a PR that moved on; if the head came back to
    // `began`, its checks were still never seen to pass, so it re-gates all the same.
    if (pr.headRefOid !== began || !passed) {
      if (round >= ctx.t.maxCheckRounds) {
        throw new Stop(`head kept moving: ${round} check rounds, now ${short(pr.headRefOid)}`);
      }
      ctx.log(
        pr.headRefOid !== began
          ? `LAND #${n} head moved during checks ${short(began)} -> ${short(pr.headRefOid)}; re-gating`
          : `LAND #${n} checks on ${short(began)} did not pass before the wait handed back; re-gating`,
      );
      continue;
    }
    // main moved while the checks ran (typically: the previous PR in this run, or another
    // session, merged). The checks just watched are on a head that can no longer merge
    // under strict protection, so update again and re-check — within the same round cap.
    if (pr.mergeStateStatus === "BEHIND") {
      if (round >= ctx.t.maxCheckRounds) {
        throw new Stop(
          `still BEHIND after ${round} check rounds on ${short(began)}: main kept moving`,
        );
      }
      ctx.log(`LAND #${n} BEHIND at the gate on ${short(began)}; updating again`);
      pr = await updateBranch(ctx, n, pr);
      continue;
    }
    if (pr.mergeStateStatus !== "CLEAN") {
      throw new Stop(`mergeStateStatus=${pr.mergeStateStatus} on ${short(began)}`);
    }
    break;
  }

  // Again on the head and body that merge: a push or a body edit during the checks wait
  // can add a flagged change or drop the section that named it.
  await checkTestChanges(ctx, n, pr, {
    seen: testChanges,
    // The file list is read unpinned, so it can be one push newer than this head; the
    // merge itself is pinned to it.
    at: `; checked before merging head ${short(pr.headRefOid)}`,
  });
  const sha = pr.headRefOid;
  // The method was picked for the first head. One that moved (a push, or update-branch) may
  // have merged main in, or dropped it: pick again for the head that merges.
  if (sha !== methodHead) method = await methodFor(ctx, n, pr, base);
  if (ctx.baseTip) await requireBaseTip(ctx, pr.baseRefName);
  const mergeCommit = await merge(ctx, n, pr, method);
  ctx.log(`LAND #${n} merged ${mergeCommit} head=${sha} method=${method}`);
  if (ctx.cleanup) await cleanupWorktree(ctx, n, pr.headRefName, sha);
  return { status: "merged", mergeCommit, head: sha, method };
}

// ── the run ──────────────────────────────────────────────────────────────────────────

/**
 * Land `prs` in order. Returns `{ code, results }`: code 0 when every PR merged or was
 * skipped, 1 at the first stop (later PRs are not touched).
 */
export async function landPrs({
  prs,
  repo,
  dryRun = false,
  cleanup = false,
  checksTimeoutMin = 20,
  base = "main",
  baseTip = undefined,
  run = realRunner,
  sleep = realSleep,
  now = () => Date.now(),
  log = (line) => console.log(line),
  cwd = process.cwd(),
  timing = {},
}) {
  const ctx = {
    repo,
    dryRun,
    cleanup,
    checksTimeoutMin,
    base,
    baseTip,
    run,
    sleep,
    now,
    log,
    cwd,
    t: { ...DEFAULT_TIMING, ...timing },
  };
  const results = [];
  for (const n of prs) {
    try {
      results.push({ pr: n, ...(await landOne(ctx, n)) });
    } catch (e) {
      const reason = e instanceof Stop ? e.reason : `error: ${e?.message ?? e}`;
      log(`LAND #${n} stopped reason=${reason}`);
      results.push({ pr: n, status: "stopped", reason });
      return { code: 1, results };
    }
  }
  const count = (s) => results.filter((r) => r.status === s).length;
  log(
    dryRun
      ? `LAND dry-run done: nothing was changed (${results.length} PR${results.length === 1 ? "" : "s"} viewed)`
      : `LAND done merged=${count("merged")} skipped=${count("skipped")}`,
  );
  return { code: 0, results };
}

/** `owner/repo` from a git remote URL (https, ssh or scp-style). Empty when it names none. */
export function repoFromRemoteUrl(url) {
  const m = String(url ?? "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .match(/[/:]([\w.-]+)\/([\w.-]+)$/);
  return m ? `${m[1]}/${m[2]}` : "";
}

/** The repo `origin` points at, as GitHub names it (`gh api repos/…` follows a rename). */
export async function resolveRepo({
  run = realRunner,
  cwd = process.cwd(),
  sleep = realSleep,
} = {}) {
  const remote = await run("git", ["remote", "get-url", "origin"], {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (remote.code !== 0) {
    return { error: `git remote get-url origin failed: ${ghFailureDetail(remote)}` };
  }
  const guess = repoFromRemoteUrl(remote.stdout);
  if (!guess) return { error: `origin ${firstLine(remote.stdout)} does not name owner/repo` };
  const r = await withReadRetries(
    () =>
      run("gh", ["api", `repos/${guess}`, "--jq", ".full_name"], { cwd, timeoutMs: GH_TIMEOUT_MS }),
    sleep,
    DEFAULT_TIMING,
  );
  const repo = r.stdout.trim();
  if (r.code !== 0 || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return { error: `gh api repos/${guess} failed${afterAttempts(r)}: ${ghFailureDetail(r)}` };
  }
  return { repo };
}

async function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`land-prs: ${e.message}\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (!o.repo) {
    const { repo, error } = await resolveRepo();
    if (!repo) {
      process.stderr.write(`land-prs: cannot tell the repo (pass --repo): ${error}\n`);
      process.exitCode = 2;
      return;
    }
    o.repo = repo;
  }
  const { code } = await landPrs(o);
  process.exitCode = code;
}

if (isMain(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`land-prs: ${e?.stack ?? e}\n`);
    process.exitCode = 1;
  });
}
