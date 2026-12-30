import { load } from "js-yaml";

/**
 * Can every required check from GitHub Actions on a repo's default branch
 * actually START? (P1-140, #2337.)
 *
 * From about 6:00am PT on 2026-12-03, `main-gate` ended in `startup_failure`
 * on all 16 staging-flow repos: GitHub began blocking `pull_request_target`
 * on public repos by default on 12-02. A run that cannot start posts no check
 * run, so the `main` ruleset waited on 31 PRs with no red anywhere, for more
 * than two days, until a launch promotion could not merge. Every surface the
 * nightly read was green (the ruleset was sound, Renovate ran), and main-gate
 * itself was registered and `active`. Only the workflow's own runs said so.
 *
 * So for each check the default branch's rulesets require, this finds the
 * workflows that post it on a pull request (a job of that name in a workflow
 * that runs on `pull_request` or `pull_request_target`; a nightly job that
 * shares the name posts no PR check), and judges each one: it must be
 * `active`, its trigger must take PRs into the default branch, run when a PR
 * is opened and when it gets a new commit (`types`), and carry no `paths`
 * filter (a check skipped by a path filter never reports, and the PR waits),
 * and its newest DECISIVE completed run OF THAT EVENT must have started, with
 * the verdict `release-health.yml` applies to maintenance's own release
 * (#1614): `startup_failure` is decisive and red; `cancelled`, `skipped`,
 * `action_required`, `neutral` and `stale` are skipped past, since one of them
 * says nothing about whether the workflow can start. `failure` is NOT red here:
 * it means the workflow started, and `main-gate` fails by design on every PR it
 * refuses (Dependabot's, a `claude/` branch). A check is a gap only when no
 * workflow that posts it passes; while one does, the others are notes. A PR
 * poster that has never run passes only when it is the only one (a poster
 * judged on its push runs never passes, below), and posters that each fail only on a paths
 * filter (a `paths`/`paths-ignore` pair) are one unverified line, since
 * together they may cover every PR.
 *
 * `pull_request` is judged per head branch, because such a run uses the PR's
 * own copy of the file: one branch that breaks `ci.yml` blocks only itself. It
 * is red when the newest decisive runs of the two most recent PR branches are
 * both `startup_failure`. When one branch has failed to start and no other
 * branch has run since its failures began, that cannot be told from a
 * fleet-wide break, so it is unverified (a gap, not silence).
 * `pull_request_target` runs the base branch's copy, so its newest decisive
 * run speaks for every PR.
 *
 * A `push` run on a PR's head branch posts its checks on that branch's head
 * commit, which is the PR's, so a `push` trigger that reaches head branches is
 * a poster too, judged the same way (state, `paths`, its newest decisive runs
 * per branch, as each push runs its branch's own copy). Only runs on head
 * branches count: the default branch's own push runs a copy no open PR
 * carries, and a tag's runs the tag's; a page of runs with none on a head
 * branch is unverified, not untried. It covers only PRs from the repo's own
 * branches, so a fork's PR may not get the check. Push runs never clear a
 * check (the operator, round 9): they are read only when the workflow's PR
 * triggers take no PR into the default branch, and a push route that starts,
 * or has not run on a head branch yet, is unverified, not clean; one that
 * cannot start, is disabled, or reaches only some heads is red or unverified.
 * Only a push that reaches every head is a poster beside a workflow whose PR
 * trigger posts on PRs into the default branch, where it adds its red or
 * unverified line and never clears. Beside a PR poster or a push that reaches
 * every head, a push that reaches only some heads, or whose reach cannot be
 * evaluated, is no poster. `merge_group` is not read: no fleet repo
 * uses a merge queue, and a queue's run carries the queued PR's changes, so it
 * would need judging per PR.
 *
 * The same reads answer the companion ask from #2337's 12-06 comment. The org
 * Actions policy that cleared the incident allows `pull_request_target` fleet-
 * wide, so any workflow may now use it, including one that checks out PR code
 * with the base repo's token. Today exactly one workflow per repo uses it,
 * `main-gate.yml`, byte-identical to the runbook template (no checkout, a
 * read-only token, PR values only through `env`). Any other workflow on that
 * event, or a `main-gate.yml` that is not a reviewed template, is a gap.
 */

/** GitHub Actions' app id, as a ruleset's `required_status_checks` entry
 *  names it in `integration_id` (read from reddoorla/espada's "main: reviewed
 *  changes only", 2026-12-07). */
export const GITHUB_ACTIONS_APP_ID = 15368;

/** The one workflow allowed on `pull_request_target`, and the git blob of
 *  `docs/runbooks/staging-flow/main-gate.yml` it should equal. A test hashes the
 *  template and fails when the two part, so a template change cannot leave
 *  the whole fleet reading as drifted (or a drifted copy reading as clean). */
export const MAIN_GATE_FILE = "main-gate.yml";
export const MAIN_GATE_TEMPLATE_PATH = "docs/runbooks/staging-flow/main-gate.yml";
export const MAIN_GATE_TEMPLATE_BLOB = "1ac83a829bc3fa2c4223da71bd2e9b48e34fa78e";
/** The template before that one, also reviewed. A template change reaches each
 *  repo by its own PR and promotion, so a repo still on this one is a note, not a
 *  gap (#1897). On the next change, move the old blob here. */
export const MAIN_GATE_PREVIOUS_BLOB = "a0ac6ebf7643433653cdc1e623d9ad03f1fa169a";
const REVIEWED_BLOBS: ReadonlySet<string> = new Set([
  MAIN_GATE_TEMPLATE_BLOB,
  MAIN_GATE_PREVIOUS_BLOB,
]);

/** Where `claude/` and Renovate PRs land in a staging-flow repo. */
export const STAGING_BRANCH = "staging";

/** Conclusions that say whether a workflow can start. The same set as
 *  release-health.yml's guard 2. */
const DECISIVE = new Set(["success", "failure", "timed_out", "startup_failure"]);

/** The events on which a workflow posts a check a PR's ruleset waits for. */
export const PR_EVENTS = ["pull_request", "pull_request_target"] as const;
export type PrEvent = (typeof PR_EVENTS)[number];
/** The PR events plus `push`, whose run on a PR's head branch posts on the
 *  PR's head commit. */
export type PosterEvent = PrEvent | "push";

export type RequiredCheck = { context: string; integrationId: number | null };
export type WorkflowFile = { path: string; sha: string };
export type WorkflowRun = {
  conclusion: string | null;
  createdAt: string;
  url: string;
  headBranch: string | null;
  /** `owner/repo` of the head: a fork's for a fork PR, null once it is deleted. */
  headRepo?: string | null;
};
export type OpenPull = { number: number; headSha: string };
export type WorkflowState = { present: false } | { present: true; state: string };

export type ActionsGateDeps = {
  defaultBranch: (repo: string) => Promise<string>;
  /** Every `required_status_checks` context GitHub applies to one branch
   *  (`rules/branches/{b}`, so ruleset targeting is GitHub's own evaluation).
   *  Classic branch protection is out of scope: the fleet uses rulesets. */
  requiredStatusChecks: (repo: string, branch: string) => Promise<RequiredCheck[]>;
  /** Files directly in `.github/workflows` with their blob sha; `[]` when the
   *  directory is absent. */
  listWorkflowFiles: (repo: string, ref?: string) => Promise<WorkflowFile[]>;
  repoTextFile: (repo: string, path: string, ref?: string) => Promise<string | null>;
  /** Whether Actions has the workflow registered, and its state. */
  workflowState: (repo: string, file: string) => Promise<WorkflowState>;
  /** One workflow's newest COMPLETED runs of one event, newest first. */
  workflowRuns: (repo: string, file: string, event: PosterEvent) => Promise<WorkflowRun[]>;
  /** Open PRs into one branch, drafts included. */
  openPullsInto: (repo: string, base: string) => Promise<OpenPull[]>;
  /** The names of every check run on one commit, whatever its state. */
  checkRunNames: (repo: string, sha: string) => Promise<string[]>;
};

export type StartVerdict =
  /** `past`: in per-branch mode, the newest run of another branch that could
   *  not start, whose failures began at `since`; `run` is newer than that. */
  | { state: "starts"; run: WorkflowRun; past?: { run: WorkflowRun; since: string } }
  | { state: "startup_failure"; run: WorkflowRun }
  /** Per-branch mode: one branch fails to start, and no other branch has run
   *  since its failures began (`since`), so a fleet-wide break cannot be
   *  ruled out. */
  | { state: "one_branch"; run: WorkflowRun; since: string }
  | { state: "no_verdict"; completed: number; run: WorkflowRun }
  /** Runs on `heads` different branches, all newer than the newest decisive
   *  run, wait for someone to approve them, so none has posted its check. */
  | { state: "awaiting_approval"; run: WorkflowRun; heads: number }
  | { state: "no_runs" };

const newestFirst = (runs: WorkflowRun[]) =>
  [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
const isDecisive = (r: WorkflowRun) => r.conclusion !== null && DECISIVE.has(r.conclusion);
/** One PR branch's identity. Two forks may both use a branch called `main`. */
const headKey = (r: WorkflowRun) => `${r.headRepo ?? ""}:${r.headBranch ?? ""}`;

/** The runs waiting for approval that are newer than every decisive run, when
 *  they come from two or more of `repo`'s own branches: one branch is that PR's
 *  own hold. A fork's held run does not count, because GitHub holds any
 *  newcomer's by default; an open one shows in `waitingPulls`. */
function approvalHold(sorted: WorkflowRun[], repo?: string): StartVerdict | undefined {
  const decided = sorted.findIndex(isDecisive);
  const held = (decided === -1 ? sorted : sorted.slice(0, decided)).filter(
    (r) => r.conclusion === "action_required" && (r.headRepo === undefined || r.headRepo === repo),
  );
  const heads = new Set(held.map(headKey)).size;
  return heads >= 2 ? { state: "awaiting_approval", run: held[0]!, heads } : undefined;
}

/** The newest decisive run decides. Sorted here rather than trusting the
 *  page's order; ISO-8601 UTC strings sort lexicographically. */
export function startVerdict(runs: WorkflowRun[], repo?: string): StartVerdict {
  if (runs.length === 0) return { state: "no_runs" };
  const sorted = newestFirst(runs);
  const decisive = sorted.find(isDecisive);
  if (decisive?.conclusion !== "startup_failure") {
    const held = approvalHold(sorted, repo);
    if (held) return held;
  }
  if (!decisive) return { state: "no_verdict", completed: runs.length, run: sorted[0]! };
  return decisive.conclusion === "startup_failure"
    ? { state: "startup_failure", run: decisive }
    : { state: "starts", run: decisive };
}

/** For `pull_request` and `push` runs, which use each branch's own copy of
 *  the workflow: one
 *  PR that breaks the file is that PR's problem, not every PR's. Red when the
 *  newest decisive runs of the two most recent head branches are both
 *  `startup_failure`. When only the newest branch fails, another branch's
 *  start clears it only if that run is newer than the first of the failing
 *  branch's current failures: an older success predates the break and says
 *  nothing about it (Renovate re-running one branch daily is one vote). A
 *  break that lands after the other branch's start, on a branch that had
 *  already broken its own copy, still reads as starting; the next run on any
 *  other branch makes it two failing branches, and red. Runs held for approval
 *  since that start outrank it (see `approvalHold`). */
export function startVerdictPerBranch(runs: WorkflowRun[], repo?: string): StartVerdict {
  if (runs.length === 0) return { state: "no_runs" };
  const sorted = newestFirst(runs);
  const byBranch = new Map<string, WorkflowRun[]>(); // decisive runs, newest first; insertion order = recency
  for (const r of sorted) {
    if (!isDecisive(r)) continue;
    const head = headKey(r);
    byBranch.set(head, [...(byBranch.get(head) ?? []), r]);
  }
  const [firstRuns, secondRuns] = [...byBranch.values()];
  const first = firstRuns?.[0];
  if (first?.conclusion !== "startup_failure") {
    const held = approvalHold(sorted, repo);
    if (held) return held;
  }
  if (!first) return { state: "no_verdict", completed: runs.length, run: sorted[0]! };
  if (first.conclusion !== "startup_failure") return { state: "starts", run: first };
  const second = secondRuns?.[0];
  if (second?.conclusion === "startup_failure") return { state: "startup_failure", run: first };
  let streakStart = first.createdAt;
  for (const r of firstRuns!) {
    if (r.conclusion !== "startup_failure") break;
    streakStart = r.createdAt;
  }
  if (!second || second.createdAt < streakStart)
    return { state: "one_branch", run: first, since: streakStart };
  // `second` is what clears the row, so a hold newer than it wins, whichever
  // branches failed to start in between: those runs posted no check either.
  const started = sorted.filter((r) => r.conclusion !== "startup_failure");
  return (
    approvalHold(started, repo) ?? {
      state: "starts",
      run: second,
      past: { run: first, since: streakStart },
    }
  );
}

/** What one event's trigger lets through: its branch filters (raw patterns)
 *  and whether it has a `paths`/`paths-ignore` filter. */
export type TriggerFilter = {
  branches?: string[] | undefined;
  branchesIgnore?: string[] | undefined;
  /** The activity types it runs for; absent means GitHub's default for a PR
   *  event, which is opened, synchronize and reopened. */
  types?: string[] | undefined;
  paths: boolean;
  /** `push` only: it has a `tags` or `tags-ignore` filter. */
  tags?: boolean | undefined;
  /** `push` only: its `tags` patterns, the tags whose pushes it runs on. */
  tagPatterns?: string[] | undefined;
};
/** A job as its check names show it: `calls` when it runs a reusable workflow
 *  (`uses:`), `matrix` when it has a `strategy.matrix`. */
export type CheckJob = { name: string; calls: boolean; matrix: boolean };
type ParsedWorkflow = {
  /** Keyed by event; the keys are the events it runs on. */
  triggers: Record<string, TriggerFilter>;
  jobs: CheckJob[];
  /** A job whose name is built from an expression, which may post any
   *  context. */
  expressionNames: boolean;
};

const stringList = (v: unknown): string[] | undefined =>
  typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : undefined;

/** The events a workflow runs on with each one's filters, and the check-run
 *  names its jobs post, or `null` when the file is not a YAML mapping this can
 *  read. `on:` takes three shapes (a string, a list, a map). A job's check name
 *  is its `name:` or, without one, its id; a name built from an expression
 *  cannot be known in advance, so it is left out and flagged. */
export function parseWorkflow(text: string): ParsedWorkflow | null {
  let doc: unknown;
  try {
    doc = load(text);
  } catch {
    return null;
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return null;
  const map = doc as Record<string, unknown>;
  const on = map.on;
  const triggers: Record<string, TriggerFilter> = {};
  if (on !== null && typeof on === "object" && !Array.isArray(on)) {
    for (const [event, cfg] of Object.entries(on as Record<string, unknown>)) {
      const c = cfg !== null && typeof cfg === "object" ? (cfg as Record<string, unknown>) : {};
      triggers[event] = {
        branches: stringList(c.branches),
        branchesIgnore: stringList(c["branches-ignore"]),
        types: stringList(c.types),
        paths: "paths" in c || "paths-ignore" in c,
        tags: (event === "push" && ("tags" in c || "tags-ignore" in c)) || undefined,
        tagPatterns: event === "push" ? stringList(c.tags) : undefined,
      };
    }
  } else {
    for (const event of stringList(on) ?? []) triggers[event] = { paths: false };
  }
  const jobs = map.jobs;
  const checkJobs: CheckJob[] = [];
  let expressionNames = false;
  if (jobs !== null && typeof jobs === "object" && !Array.isArray(jobs)) {
    for (const [id, job] of Object.entries(jobs as Record<string, unknown>)) {
      const j = (job !== null && typeof job === "object" ? job : {}) as Record<string, unknown>;
      const raw = j.name;
      const strategy = j.strategy;
      const name = typeof raw === "string" || typeof raw === "number" ? String(raw) : id;
      if (name.includes("${{")) expressionNames = true;
      else
        checkJobs.push({
          name,
          calls: "uses" in j,
          // `strategy: ${{ … }}` may hold a matrix, and nothing here can tell.
          matrix:
            typeof strategy === "string" ||
            (strategy !== null && typeof strategy === "object" && "matrix" in strategy),
        });
    }
  }
  return { triggers, jobs: checkJobs, expressionNames };
}

/** Filter syntax this does not evaluate. */
const UNEVALUATED = /[?+[\]]/;

/** One GitHub filter pattern against a branch name, or `null` when the pattern
 *  uses syntax this does not evaluate (`?`, `+`, `[...]`). `*` matches within
 *  one path segment, `**` across them. */
function globMatches(pattern: string, branch: string): boolean | null {
  if (UNEVALUATED.test(pattern)) return null;
  const re = pattern
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((lit) => lit.replace(/[.^$|(){}\\]/g, "\\$&"))
        .join("[^/]*"),
    )
    .join(".*");
  return new RegExp(`^${re}$`).test(branch);
}

/** Whether an event's trigger runs for PRs whose base is `branch`: `true`,
 *  `false`, or `null` when a pattern could not be evaluated. A `!` pattern
 *  later in the list overrides an earlier match, as GitHub reads it. */
export function triggerTakesBase(filter: TriggerFilter, branch: string): boolean | null {
  const lastMatch = (patterns: string[]): boolean | null => {
    let hit = false;
    for (const p of patterns) {
      const negated = p.startsWith("!");
      const m = globMatches(negated ? p.slice(1) : p, branch);
      if (m === null) return null;
      if (m) hit = !negated;
    }
    return hit;
  };
  if (filter.branches) return lastMatch(filter.branches);
  if (filter.branchesIgnore) {
    const ignored = lastMatch(filter.branchesIgnore);
    return ignored === null ? null : !ignored;
  }
  return true;
}

/** Which PR head branches a `push` trigger runs on, where its checks land on
 *  the PR's head commit. A push to `base` itself posts on no PR's head.
 *  - `none`: no trigger; tags only (a `tags`/`tags-ignore` filter and no branch
 *    filter); a list whose literals all fall to `base` or a later `!`
 *    (`[main]`, `['!main']`, `[]`); or `branches-ignore` whose last `**` is
 *    followed by no `!` pattern but `!base`.
 *  - `every`: no filter; a `**` that no later `!` narrows except `!base`; or a
 *    `branches-ignore` that is empty, names only `base`, or holds only `!`
 *    patterns.
 *  - `some`: anything else, with the heads (literals) or the patterns it takes.
 *  - `unknown`: a pattern this does not evaluate.
 *  A `!**` after the last `**` undoes everything before it, so only what
 *  follows it is read. */
export type PushReach =
  { kind: "none" } | { kind: "every" } | { kind: "some"; heads: string } | { kind: "unknown" };

export function pushReach(filter: TriggerFilter | undefined, base: string): PushReach {
  if (!filter) return { kind: "none" };
  const { branches, branchesIgnore } = filter;
  if (!branches && !branchesIgnore) return filter.tags ? { kind: "none" } : { kind: "every" };
  const list = branches ?? branchesIgnore!;
  if (list.some((p) => UNEVALUATED.test(p))) return { kind: "unknown" };
  const negated = (p: string) => p.startsWith("!");
  const lastAll = list.lastIndexOf("**");
  const lastNone = list.lastIndexOf("!**");
  if (lastNone > lastAll) {
    const rest = list.slice(lastNone + 1);
    return pushReach(
      branches ? { ...filter, branches: rest } : { ...filter, branchesIgnore: rest },
      base,
    );
  }
  const afterLastAll = lastAll >= 0 ? list.slice(lastAll + 1) : null;
  if (branches) {
    const positives = branches.filter((p) => !negated(p));
    if (positives.every((p) => !p.includes("*"))) {
      const heads = [...new Set(positives)].filter(
        (h) => h !== base && triggerTakesBase(filter, h) === true,
      );
      return heads.length === 0 ? { kind: "none" } : { kind: "some", heads: heads.join(", ") };
    }
    if (afterLastAll?.every((p) => !negated(p) || p === `!${base}`)) return { kind: "every" };
    return { kind: "some", heads: `branches matching ${branches.join(", ")}` };
  }
  const ignored = branchesIgnore!.filter((p) => p !== base);
  if (ignored.every(negated)) return { kind: "every" };
  if (afterLastAll?.every((p) => !negated(p) || p === `!${base}`)) return { kind: "none" };
  return { kind: "some", heads: `branches not matching ${ignored.join(", ")}` };
}

/** Does a required context come from this job? A reusable-workflow job posts
 *  `<caller> / <called>` (`ci / ci`) and a matrix job `<name> (<values>)`. No
 *  other job posts either shape: a plain `ci` in lint.yml does not post `ci / ci`. */
export function contextFromJob(context: string, job: CheckJob): boolean {
  return (
    context === job.name ||
    (job.calls && context.startsWith(`${job.name} / `)) ||
    (job.matrix && context.startsWith(`${job.name} (`))
  );
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Whether a push run ran on a PR's head branch: not the base's own push, and
 *  not a tag's. A tag push's run names the tag as its branch (or no branch).
 *  A named run is dropped as a tag's only when the trigger's `tags` list takes
 *  its name and its branch filter does not, so no push to a branch of that
 *  name runs it. Where the branch filter takes the name too (`**`,
 *  `branches-ignore: [main]`, `['**', '!main']`, no filter, only
 *  `tags-ignore`), or either match cannot be evaluated, a tag cannot be told
 *  from a branch by its name, and its run counts as a branch's. A real branch
 *  the tags take and the branch filter does not (`v2-redesign` beside
 *  `tags: ['v*']` and `branches: ['feature/**']`) is dropped too: it has push
 *  runs of this file only if the filter changed since. Since push runs never
 *  clear a check, which runs this keeps changes only which red or unverified
 *  line a push route shows, never whether it is clean. */
const onHeadBranch = (filter: TriggerFilter, base: string) => (r: WorkflowRun) =>
  r.headBranch !== null &&
  r.headBranch !== base &&
  !(
    filter.tagPatterns !== undefined &&
    triggerTakesBase({ paths: false, branches: filter.tagPatterns }, r.headBranch) === true &&
    triggerTakesBase(filter, r.headBranch) === false
  );

/** A gap or note, given the required contexts it is about and any other ways to
 *  fix it that only the whole group of files shows. */
type Line = (named: string, otherFixes?: string[]) => string;

/** One fix, or a numbered choice, so an "and" inside a fix cannot be read as
 *  part of the "or" between fixes. */
const fixText = (fixes: string[]) =>
  fixes.length === 1
    ? `Fix: ${fixes[0]}.`
    : `Fix, any one of: ${fixes.map((f, i) => `(${i + 1}) ${f}`).join("; ")}.`;
/** One workflow's judgement as a poster of required checks: whether it can
 *  post them on a PR into the default branch, and the lines that say why.
 *  `pathsOnly`: it fails only because of a paths filter. `untried`: it has no
 *  completed PR run at all, which clears a check only when it is the sole
 *  poster (a new workflow); beside a poster that has run, it is evidence that
 *  it does not post. */
type Outcome = { starts: boolean; lines: Line[]; pathsOnly?: boolean; untried?: boolean };

/** The activity types that put a PR's head commit under a check. */
const POSTING_TYPES = ["opened", "synchronize", "reopened"];
/** Whether one PR event's trigger runs at all on an open PR's commits: with
 *  no `types` it does (GitHub's default is the three above); `[closed]` or
 *  `[labeled]` alone does not. */
const postsOnOpenPr = (filter: TriggerFilter) =>
  !filter.types || filter.types.some((t) => POSTING_TYPES.includes(t));
/** Whether a workflow can post a check on a PR at all. */
const runsOnPr = (wf: ParsedWorkflow) =>
  PR_EVENTS.some((e) => wf.triggers[e] !== undefined && postsOnOpenPr(wf.triggers[e]!));

/** Whether a workflow posts a check on PRs into `base` from a PR event: a
 *  trigger that runs on an open PR's commits and whose branch filter does not
 *  leave `base` out (one this cannot evaluate counts). */
const prTakesBase = (wf: ParsedWorkflow, base: string) =>
  PR_EVENTS.some((e) => {
    const filter = wf.triggers[e];
    return (
      filter !== undefined && postsOnOpenPr(filter) && triggerTakesBase(filter, base) !== false
    );
  });

/** What to change so a file's PR trigger posts on PRs into `base`: a branch
 *  filter that leaves `base` out, types that post nothing on an open PR, or
 *  both. Read from `pull_request` (else, in main-gate.yml alone,
 *  `pull_request_target`; any other file's is forbidden, and its own line says
 *  to move it). `undefined` when there is no such trigger to change. */
function prTriggerFix(
  wf: ParsedWorkflow,
  file: string,
  base: string,
  whose: string,
): string | undefined {
  const event =
    wf.triggers.pull_request !== undefined
      ? "pull_request"
      : file === MAIN_GATE_FILE && wf.triggers.pull_request_target !== undefined
        ? "pull_request_target"
        : undefined;
  if (event === undefined) return undefined;
  const filter = wf.triggers[event]!;
  const reasons = [
    ...(triggerTakesBase(filter, base) === false
      ? [`let ${whose} \`${event}\` trigger take PRs into ${base}`]
      : []),
    ...(postsOnOpenPr(filter) ? [] : [`add opened and synchronize to ${whose} \`${event}\` types`]),
  ];
  return reasons.length === 0 ? undefined : reasons.join(", and ");
}

/** Whether a workflow can post a check on a PR into `base`'s head commit: on
 *  a PR event, or on a push to a head branch. */
const postsOnPrHeads = (wf: ParsedWorkflow, base: string) =>
  runsOnPr(wf) || pushReach(wf.triggers.push, base).kind !== "none";

/** The gap lines for one repo, and notes: checks passing, and failing posters
 *  a passing one covers. Every read has its own guard: one that throws is one "(unverified, not clean)"
 *  line naming that read, and later reads still run, except those that need
 *  the file list or the default branch. */
export async function actionsGateVerdict(
  repo: string,
  deps: ActionsGateDeps,
  /** Branches besides the default that PRs target. A branch the repo lacks
   *  lists no files, so it costs one read and says nothing. */
  otherBases: string[] = [STAGING_BRANCH],
): Promise<{ gaps: string[]; notes: string[] }> {
  const gaps: string[] = [];
  const notes: string[] = [];
  const unreadable = (what: string, e: unknown) =>
    `${what} unreadable — ${message(e)} (unverified, not clean)`;
  const attempt = async <T>(what: string, read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (e) {
      gaps.push(unreadable(what, e));
      return undefined;
    }
  };

  const files = await attempt("workflow files", () => deps.listWorkflowFiles(repo));
  const parsed = new Map<string, ParsedWorkflow>();
  const unread: string[] = []; // files whose jobs are unknown, so may post any check
  for (const file of files ?? []) {
    const name = basename(file.path);
    if (name === MAIN_GATE_FILE && file.sha === MAIN_GATE_PREVIOUS_BLOB) {
      notes.push(
        `${file.path} is the previous reviewed template (blob ${file.sha.slice(0, 7)}): copy ` +
          `${MAIN_GATE_TEMPLATE_PATH} from reddoor-maintenance over it`,
      );
    } else if (name === MAIN_GATE_FILE && file.sha !== MAIN_GATE_TEMPLATE_BLOB) {
      gaps.push(
        `${file.path} differs from the reviewed template (blob ${file.sha.slice(0, 7)}, template ` +
          `${MAIN_GATE_TEMPLATE_BLOB.slice(0, 7)}). Fix: copy ${MAIN_GATE_TEMPLATE_PATH} from ` +
          `reddoor-maintenance over it.`,
      );
    }
    const text = await attempt(file.path, () => deps.repoTextFile(repo, file.path));
    if (text === null) continue; // deleted since the listing
    if (text === undefined) {
      unread.push(file.path);
      continue;
    }
    const wf = parseWorkflow(text);
    if (wf === null) {
      gaps.push(
        `${file.path} could not be parsed, so its triggers and jobs were not read ` +
          `(unverified, not clean)`,
      );
      unread.push(file.path);
      continue;
    }
    parsed.set(file.path, wf);
    if ("pull_request_target" in wf.triggers && name !== MAIN_GATE_FILE) {
      gaps.push(
        `${file.path} runs on pull_request_target, which only ${MAIN_GATE_FILE} may use: it runs ` +
          `with the base repo's token on a PR's input. Fix: move it to pull_request; an ` +
          `exception needs a code change in src/audits/actions-gate.ts.`,
      );
    }
  }
  if (files === undefined) return { gaps, notes }; // nothing to map required checks onto

  const branch = await attempt("default branch", () => deps.defaultBranch(repo));
  if (branch === undefined) return { gaps, notes };

  // pull_request_target runs the copy on the PR's base branch, so a file that is
  // only on another base, or differs there, gets the base token on PRs into it.
  const onDefault = new Map(files.map((f) => [f.path, f.sha]));
  for (const base of new Set(otherBases)) {
    if (base === branch) continue;
    const there = await attempt(`workflow files on ${base}`, () =>
      deps.listWorkflowFiles(repo, base),
    );
    for (const file of there ?? []) {
      if (onDefault.get(file.path) === file.sha) continue; // the same copy, read above
      if (REVIEWED_BLOBS.has(file.sha) && basename(file.path) === MAIN_GATE_FILE) continue;
      const text = await attempt(`${file.path} on ${base}`, () =>
        deps.repoTextFile(repo, file.path, base),
      );
      if (text === null || text === undefined) continue;
      const wf = parseWorkflow(text);
      if (wf === null) {
        gaps.push(
          `${file.path} on ${base} could not be parsed, so whether it runs on ` +
            `pull_request_target was not read (unverified, not clean)`,
        );
        continue;
      }
      const filter = wf.triggers.pull_request_target;
      if (filter === undefined || triggerTakesBase(filter, base) === false) continue;
      gaps.push(
        `${file.path} on ${base} runs on pull_request_target for PRs into ${base}, which only ` +
          `the template ${MAIN_GATE_FILE} may use: it runs with the base repo's token on a PR's ` +
          `input. Fix: move it to pull_request on ${base}.`,
      );
    }
  }

  const required = await attempt(`required checks on ${branch}`, () =>
    deps.requiredStatusChecks(repo, branch),
  );

  // Each workflow is judged once, however many required contexts it posts.
  const outcomes = new Map<string, Promise<Outcome>>();
  const judge = (path: string) => {
    if (!outcomes.has(path))
      outcomes.set(path, judgeWorkflow(repo, branch, path, parsed.get(path)!, deps));
    return outcomes.get(path)!;
  };

  // Workflows that may post a context no job name shows.
  const unknown = [
    ...(unread.length > 0 ? [`${unread.join(", ")} could not be read`] : []),
    ...[...parsed]
      .filter(([, wf]) => postsOnPrHeads(wf, branch) && wf.expressionNames)
      .map(([path]) => `${path} names a job with an expression`),
  ];
  // One entry per context (an org ruleset and a repo ruleset can both require it).
  const contexts = new Map<string, RequiredCheck>();
  for (const check of required ?? []) {
    if (check.integrationId !== null && check.integrationId !== GITHUB_ACTIONS_APP_ID) continue;
    if (!contexts.has(check.context)) contexts.set(check.context, check);
  }
  // Contexts with the same posting workflows are judged, and named, together.
  const groups = new Map<
    string,
    { producers: string[]; contexts: string[]; otherFixes: string[] }
  >();
  for (const check of contexts.values()) {
    const posts = (wf: ParsedWorkflow) => wf.jobs.some((j) => contextFromJob(check.context, j));
    const candidates = [...parsed].filter(([, wf]) => postsOnPrHeads(wf, branch) && posts(wf));
    // A push that reaches only some heads, or whose reach cannot be evaluated,
    // may not post for every PR. So beside a poster that reaches every head
    // branch, it is no poster: a PR poster (a new ci.yml beside a deploy on
    // push to [main, staging]), or a push that reaches every head (a ci.yml on
    // push beside the same deploy), though no push reaches a fork's PR. A PR
    // trigger that leaves `branch` out, or posts nothing on an open PR, counts
    // on neither side. A push that reaches every head stays a poster beside a
    // PR poster: it never clears the check, but its red or unverified line
    // still shows.
    const everyHead = candidates.some(
      ([, wf]) => prTakesBase(wf, branch) || pushReach(wf.triggers.push, branch).kind === "every",
    );
    // A file that reaches `branch` by neither route (a.yml on pull_request:
    // [staging] beside a deploy.yml on push) is no poster while another
    // candidate reaches it; while none does, it is, and reads red.
    const reaches = (wf: ParsedWorkflow) =>
      prTakesBase(wf, branch) || pushReach(wf.triggers.push, branch).kind !== "none";
    const anyReach = candidates.some(([, wf]) => reaches(wf));
    const producers = candidates
      .filter(([, wf]) => !anyReach || reaches(wf))
      .filter(
        ([, wf]) =>
          !everyHead ||
          prTakesBase(wf, branch) ||
          pushReach(wf.triggers.push, branch).kind === "every",
      )
      .map(([path]) => path);
    if (producers.length === 0) {
      gaps.push(
        unknown.length > 0
          ? `required check "${check.context}" on ${branch}: no workflow that was read posts it, ` +
              `but ${unknown.join(", and ")}, so whether it can report was not ` +
              `judged (unverified, not clean)`
          : check.integrationId === GITHUB_ACTIONS_APP_ID
            ? `required check "${check.context}" on ${branch} is pinned to GitHub Actions, but no ` +
              `workflow in .github/workflows that runs on a pull request posts it, so PRs into ` +
              `${branch} wait on it forever (unless a dynamic workflow, such as CodeQL default ` +
              `setup, posts it: this does not read those)`
            : `required check "${check.context}" on ${branch}: no workflow that runs on a pull ` +
              `request posts it, and the ruleset pins no app, so whether it can report was not ` +
              `judged (unverified, not clean). Fix: pin it to its app in the ruleset, or restore ` +
              `the job that posts it.`,
      );
      continue;
    }
    // A file dropped because it reaches `branch` by neither route still posts the
    // check, and opening its PR trigger may be the smaller fix.
    const otherFixes = candidates
      .filter(([path, wf]) => !producers.includes(path) && !reaches(wf))
      .map(([path, wf]) => prTriggerFix(wf, basename(path), branch, `\`${basename(path)}\`'s`))
      .filter((fix) => fix !== undefined);
    const key = [producers.join("\n"), ...otherFixes].join("\0");
    const group = groups.get(key) ?? { producers, contexts: [], otherFixes };
    group.contexts.push(check.context);
    groups.set(key, group);
  }

  for (const { producers, contexts, otherFixes } of groups.values()) {
    const named = contexts.map((c) => `"${c}"`).join(", ");
    const judged = await Promise.all(producers.map((p) => judge(p).then((o) => ({ p, o }))));
    const passing =
      judged.find(({ o }) => o.starts && !o.untried) ??
      (judged.length === 1 && judged[0]!.o.starts ? judged[0] : undefined);
    if (!passing && judged.length > 1 && judged.every(({ o }) => o.pathsOnly)) {
      // e.g. ci.yml on `paths: [src/**]` and ci-skip.yml on `paths-ignore: [src/**]`:
      // together they may post on every PR.
      gaps.push(
        `required check ${named} is posted by ${producers.join(" and ")}, each only when ` +
          `its listed files change; whether together they cover every PR into ${branch} was ` +
          `not judged (unverified, not clean)`,
      );
      continue;
    }
    if (!passing) {
      for (const { o } of judged)
        gaps.push(
          ...o.lines.map((line) =>
            o.untried
              ? `${line(named, otherFixes)}, so it does not clear the check beside another poster ` +
                `(unverified, not clean)`
              : line(named, otherFixes),
          ),
        );
      continue;
    }
    for (const { o } of judged) {
      notes.push(
        ...o.lines.map((line) =>
          o.starts ? line(named) : `(not needed while ${passing.p} posts it) ${line(named)}`,
        ),
      );
    }
  }
  const waiting = await waitingPulls(
    repo,
    branch,
    [...groups.values()].flatMap((g) => g.contexts),
    deps,
  );
  return { gaps, notes: waiting === undefined ? notes : [...notes, waiting] };
}

const PULL_READS_AT_ONCE = 6;

/** Open PRs whose head commit has no check run for a required context. One good
 *  run after a fix reads as "starts" while PRs from before it still wait for
 *  something to run them again (31 of them on 2026-12-06). A note, not a gap: a
 *  PR pushed a minute ago reads the same. */
async function waitingPulls(
  repo: string,
  branch: string,
  contexts: string[],
  deps: ActionsGateDeps,
): Promise<string | undefined> {
  if (contexts.length === 0) return undefined;
  const list = (ns: number[]) => ns.map((n) => `#${n}`).join(", ");
  let pulls: OpenPull[];
  try {
    pulls = await deps.openPullsInto(repo, branch);
  } catch (e) {
    return `open PRs still waiting on a required check were not counted — ${message(e)}`;
  }
  const waiting: number[] = [];
  const unread: number[] = [];
  let why = "";
  const judge = async (pull: OpenPull) => {
    try {
      const names = new Set(await deps.checkRunNames(repo, pull.headSha));
      if (contexts.some((c) => !names.has(c))) waiting.push(pull.number);
    } catch (e) {
      unread.push(pull.number);
      why = message(e);
    }
  };
  // A few at a time: one read per open PR, inside the audit step's 15 minutes.
  for (let i = 0; i < pulls.length; i += PULL_READS_AT_ONCE)
    await Promise.all(pulls.slice(i, i + PULL_READS_AT_ONCE).map(judge));
  const byNumber = (a: number, b: number) => a - b;
  const said = [
    ...(waiting.length > 0
      ? [
          `${waiting.length} open PR(s) into ${branch} have no run of a required check on their ` +
            `newest commit and wait until one runs (${list(waiting.sort(byNumber))})`,
        ]
      : []),
    ...(unread.length > 0
      ? [`the checks on ${list(unread.sort(byNumber))} were not read — ${why}`]
      : []),
  ];
  return said.length > 0 ? said.join("; ") : undefined;
}

/** Can one workflow post its checks on a PR into `branch`? Its state, its
 *  trigger's filters, then its newest decisive run of each PR event, and of
 *  push only when the PR events take no PR into `branch`. Push runs never
 *  clear: a push route that starts is unverified, not clean. */
async function judgeWorkflow(
  repo: string,
  branch: string,
  path: string,
  wf: ParsedWorkflow,
  deps: ActionsGateDeps,
): Promise<Outcome> {
  const file = basename(path);
  const branchName = (r: WorkflowRun) =>
    (r.headRepo && r.headRepo !== repo ? `${r.headRepo}:` : "") + (r.headBranch ?? "(no branch)");
  const fail = (...lines: Line[]): Outcome => ({ starts: false, lines });
  // How to get the check from a PR event, for when push is read.
  const prTriggerProblem = prTriggerFix(wf, file, branch, "its");
  // A second problem, which repairing the first would only bring to light (#2357).
  const alsoNoPr = (text: string): string =>
    prTriggerProblem === undefined || prTakesBase(wf, branch)
      ? text
      : `${text}${text.endsWith(".") ? "" : "."} Its pull request triggers also take no PR into ` +
        `${branch}: ${prTriggerProblem}.`;
  let health: WorkflowState;
  try {
    health = await deps.workflowState(repo, file);
  } catch (e) {
    return fail(() => `state of ${path} unreadable — ${message(e)} (unverified, not clean)`);
  }
  if (!health.present)
    return fail((n) =>
      alsoNoPr(
        `required check ${n} comes from ${path}, which Actions has not registered ` +
          `(unverified, not clean)`,
      ),
    );
  if (health.state !== "active")
    return fail((n) =>
      alsoNoPr(
        `required check ${n} comes from ${path}, which is ${health.state}, so it never ` +
          `reports and PRs into ${branch} wait. Fix: \`gh workflow enable ${file} -R ${repo}\`.`,
      ),
    );

  const prFix = prTriggerProblem ?? "post it from a pull_request trigger";
  // A push route that starts, or has no run on a head branch yet: push runs
  // post only on PRs from this repo's own branches, never on a fork's, and
  // five review rounds found a silent green in every rule that let them clear.
  // (Its `untried` count is dropped with it: only a PR route's clears.)
  const pushUnverified =
    (start: string): Line =>
    (n) =>
      `required check ${n} comes from ${path}, which posts it on a PR's head only through ` +
      `push runs on head branches (${start}), and push runs post it only on PRs from this ` +
      `repo's own branches, never a fork's, so whether every PR into ${branch} gets it ` +
      `was not judged (unverified, not clean). ${fixText([prFix])}`;

  // One route's events: the PR events, or push. `taken`: events that reach PRs
  // into `branch`; `untried`: those with no completed run yet.
  const judgeRoute = async (events: readonly PosterEvent[]) => {
    const bad: Line[] = [];
    const good: Line[] = [];
    let taken = 0;
    let pathsBad = 0;
    let untried = 0;
    for (const event of events) {
      const filter = wf.triggers[event];
      if (!filter) continue;
      if (event === "push") {
        const reach = pushReach(filter, branch);
        if (reach.kind === "none") continue;
        taken++;
        if (reach.kind === "unknown") {
          bad.push(
            (n) =>
              `required check ${n} comes from ${path}, whose push branch filter this cannot ` +
              `evaluate, so whether its push runs reach PRs' head branches was not judged ` +
              `(unverified, not clean). Fix: write its push branches with \`*\`, \`**\` and ` +
              `literal names, not \`?\`, \`+\` or \`[...]\`.`,
          );
          continue;
        }
        if (reach.kind === "some")
          bad.push(
            (n, others = []) =>
              `required check ${n} comes from ${path}, which posts it on a PR's head only ` +
              `through push to ${reach.heads}, so a PR into ${branch} from any other branch has ` +
              `no check on its head and waits with no red. ` +
              fixText([prFix, "let its push take every branch", ...others]),
          );
      } else {
        const takes = triggerTakesBase(filter, branch);
        if (takes === false) continue;
        if (!postsOnOpenPr(filter)) continue; // `types: [closed]` posts nothing on an open PR
        const types = filter.types;
        taken++;
        if (takes === null) {
          bad.push(
            (n) =>
              `required check ${n} comes from ${path}, whose ${event} branch filter this ` +
              `cannot evaluate, so whether it runs on PRs into ${branch} was not judged ` +
              `(unverified, not clean)`,
          );
          continue;
        }
        const missing = types ? ["opened", "synchronize"].filter((t) => !types.includes(t)) : [];
        if (types && missing.length > 0) {
          bad.push(
            (n) =>
              `required check ${n} comes from ${path}, which runs on ${event} only for ` +
              `${types.join(", ")}, not on ${missing.join(" or ")}, so ` +
              (missing.length === 2
                ? `a PR that is opened, or gets a new commit,`
                : missing[0] === "opened"
                  ? `a newly opened PR, until its next commit,`
                  : `a PR that gets a new commit`) +
              ` has no check on its head and waits with no red. Fix: add ` +
              `${missing.join(" and ")} to its types.`,
          );
        }
      }
      if (filter.paths) {
        pathsBad++;
        bad.push(
          (n) =>
            `required check ${n} comes from ${path}, which runs on ${event} only when ` +
            `listed files change (a paths filter), so a PR into ${branch} that changes none of ` +
            `them waits on it with no red. Fix: drop the paths filter; skip inside the job instead.`,
        );
      }
      let runs: WorkflowRun[];
      try {
        runs = await deps.workflowRuns(repo, file, event);
      } catch (e) {
        bad.push(
          () => `${event} runs of ${path} unreadable — ${message(e)} (unverified, not clean)`,
        );
        continue;
      }
      const read = runs.length;
      if (event === "push") runs = runs.filter(onHeadBranch(filter, branch));
      // Only push filters runs: a page it empties holds runs, none on a head branch.
      if (read > 0 && runs.length === 0) {
        // Without tag patterns, only a run on `branch` or one with no branch (a
        // tag's) is dropped.
        const tags = filter.tagPatterns?.length
          ? `on ${branch}, a tag, or a branch named like one of its push tag patterns`
          : undefined;
        bad.push(
          (n) =>
            `required check ${n}: ` +
            (read === 1
              ? `the newest completed push run of ${path} ` +
                (tags ? `is ${tags}` : `is on ${branch} or has no branch (a tag's run)`) +
                `, so it is not counted as a head branch`
              : `the ${read} newest completed push runs of ${path} ` +
                (tags
                  ? `are all ${tags}`
                  : `are all on ${branch} or have no branch (a tag's run)`) +
                `, so none is counted as a head branch`) +
            `, and whether it starts on PRs' head branches was not judged (unverified, not clean)`,
        );
        continue;
      }
      const perBranch = event !== "pull_request_target"; // each run uses its branch's own copy
      const v = perBranch ? startVerdictPerBranch(runs, repo) : startVerdict(runs, repo);
      if (v.state === "no_runs") {
        untried++;
        good.push(
          event === "push"
            ? pushUnverified("no push run on a head branch yet")
            : (n) => `required check ${n} has no completed ${event} run of ${file} yet`,
        );
        continue;
      }
      const day = v.run.createdAt.slice(0, 10);
      if (v.state === "startup_failure") {
        bad.push(
          (n) =>
            `required check ${n} cannot start: the newest decisive ${event} run of ${path} ` +
            (perBranch
              ? `on each of the two latest ${event === "push" ? "" : "PR "}branches `
              : "") +
            `is startup_failure (${day}, ${v.run.url}). It posts no check run, so PRs into ` +
            `${branch} wait with no red; the run page names the cause.`,
        );
      } else if (v.state === "one_branch") {
        bad.push(
          (n) =>
            `required check ${n}: every decisive ${event} run of ${path} on ` +
            `${branchName(v.run)} since ${v.since.slice(0, 10)} is startup_failure (newest ` +
            `${day}, ${v.run.url}), and no other ${event === "push" ? "" : "PR "}branch has had a ` +
            `decisive run since, so ` +
            `whether every PR into ${branch} is blocked was not judged (unverified, not clean). ` +
            `Fix: open the run page; if the cause is that branch's own edit to ${file}, fix it ` +
            `there, otherwise fix ${file} on ${branch} or the org's Actions policy.`,
        );
      } else if (v.state === "awaiting_approval") {
        bad.push(
          (n) =>
            `required check ${n}: ${v.heads} branches have ${event} runs of ${path} waiting for ` +
            `approval (action_required, newest ${day}, ${v.run.url}), and no completed run has ` +
            `passed or failed its jobs since, so they post no check and PRs into ${branch} wait with no ` +
            `red. Fix: approve the runs, and check the repo's Settings, Actions, General for the ` +
            `approval rule that holds them.`,
        );
      } else if (v.state === "no_verdict") {
        bad.push(
          (n) =>
            `required check ${n}: none of the last ${v.completed} completed ${event} runs of ` +
            `${path} reached a verdict (newest ${v.run.conclusion}, ${v.run.url}) ` +
            `(unverified, not clean)`,
        );
      } else if (event === "push") {
        const past = v.past
          ? `, after ${branchName(v.past.run)} began failing to start on ` +
            v.past.since.slice(0, 10)
          : "";
        good.push(pushUnverified(`newest start ${day} on ${branchName(v.run)}${past}`));
      } else {
        const past = v.past
          ? ` on ${branchName(v.run)}, after ${branchName(v.past.run)} began failing to start ` +
            `on ${v.past.since.slice(0, 10)}`
          : "";
        good.push(
          (n) =>
            `required check ${n} starts (${file} on ${event}: newest ${v.run.conclusion} ` +
            `${day}${past})`,
        );
      }
    }
    return { taken, bad, good, pathsBad, untried };
  };
  const settle = (r: Awaited<ReturnType<typeof judgeRoute>>): Outcome =>
    r.bad.length === 0
      ? { starts: true, lines: r.good, untried: r.untried === r.good.length }
      : { starts: false, lines: r.bad, pathsOnly: r.pathsBad === r.bad.length };

  // Push runs never clear (the operator, round 9): they are read only when the
  // PR triggers take no PR into `branch`, and a push route that starts reads
  // unverified, never clean.
  const pr = await judgeRoute(PR_EVENTS);
  if (pr.taken > 0) return settle(pr);
  const push = await judgeRoute(["push"]);
  if (push.taken === 0)
    return fail(
      (n) =>
        `required check ${n} comes from ${path}, whose pull request triggers take no PR ` +
        `into ${branch}, so it never reports there and those PRs wait. Fix: ${prFix}.`,
    );
  const pushOutcome = settle(push);
  if (pushOutcome.starts) return fail(...pushOutcome.lines);
  // A PR trigger that leaves `branch` out is a second problem, which repairing
  // the push would only bring to light. The some-reach line already names it.
  if (prTriggerProblem === undefined || pushReach(wf.triggers.push, branch).kind === "some")
    return pushOutcome;
  const last = pushOutcome.lines.at(-1)!;
  return {
    ...pushOutcome,
    lines: [...pushOutcome.lines.slice(0, -1), (n) => alsoNoPr(last(n))],
  };
}
