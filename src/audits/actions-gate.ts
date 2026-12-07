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
 * workflow that posts it on a pull request (a job of that name in a workflow
 * that runs on `pull_request`, `pull_request_target` or `merge_group`; a nightly
 * job that shares the name posts no PR check), checks that the workflow is
 * `active`, and reads its newest DECISIVE completed run OF THAT EVENT, with the
 * verdict `release-health.yml` applies to maintenance's own release (#1614):
 * `startup_failure` is decisive and red; `cancelled`, `skipped`,
 * `action_required`, `neutral` and `stale` are skipped past, since one of them
 * says nothing about whether the workflow can start. `failure` is NOT red here:
 * it means the workflow started, and `main-gate` fails by design on every PR it
 * refuses (Dependabot's, a `claude/` branch).
 *
 * `pull_request` is judged per head branch, because such a run uses the PR's
 * own copy of the file: one branch that breaks `ci.yml` blocks only itself. It
 * is red when the newest decisive runs of the two most recent PR branches are
 * both `startup_failure` (or the only branch's is). `pull_request_target` and
 * `merge_group` run the base branch's copy, so their newest decisive run speaks
 * for every PR.
 *
 * The same reads answer the companion ask from #2337's 12-06 comment. The org
 * Actions policy that cleared the incident allows `pull_request_target` fleet-
 * wide, so any workflow may now use it, including one that checks out PR code
 * with the base repo's token. Today exactly one workflow per repo uses it,
 * `main-gate.yml`, byte-identical to the runbook template (no checkout, a
 * read-only token, PR values only through `env`). Any other workflow on that
 * event, or a `main-gate.yml` that is not the template, is a gap.
 */

/** GitHub Actions' app id, as a ruleset's `required_status_checks` entry
 *  names it in `integration_id` (read from reddoorla/espada's "main: reviewed
 *  changes only", 2026-12-07). */
export const GITHUB_ACTIONS_APP_ID = 15368;

/** The one workflow allowed on `pull_request_target`, and the git blob of
 *  `docs/runbooks/staging-flow/main-gate.yml` it must equal. A test hashes the
 *  template and fails when the two part, so a template change cannot leave
 *  the whole fleet reading as drifted (or a drifted copy reading as clean). */
export const MAIN_GATE_FILE = "main-gate.yml";
export const MAIN_GATE_TEMPLATE_PATH = "docs/runbooks/staging-flow/main-gate.yml";
export const MAIN_GATE_TEMPLATE_BLOB = "a0ac6ebf7643433653cdc1e623d9ad03f1fa169a";

/** Conclusions that say whether a workflow can start. The same set as
 *  release-health.yml's guard 2. */
const DECISIVE = new Set(["success", "failure", "timed_out", "startup_failure"]);

/** The events on which a workflow posts a check a PR's ruleset waits for. */
export const PR_EVENTS = ["pull_request", "pull_request_target", "merge_group"] as const;
export type PrEvent = (typeof PR_EVENTS)[number];

export type RequiredCheck = { context: string; integrationId: number | null };
export type WorkflowFile = { path: string; sha: string };
export type WorkflowRun = {
  conclusion: string | null;
  createdAt: string;
  url: string;
  headBranch: string | null;
};
export type WorkflowState = { present: false } | { present: true; state: string };

export type ActionsGateDeps = {
  defaultBranch: (repo: string) => Promise<string>;
  /** Every `required_status_checks` context GitHub applies to one branch
   *  (`rules/branches/{b}`, so ruleset targeting is GitHub's own evaluation).
   *  Classic branch protection is out of scope: the fleet uses rulesets. */
  requiredStatusChecks: (repo: string, branch: string) => Promise<RequiredCheck[]>;
  /** Files directly in `.github/workflows` with their blob sha; `[]` when the
   *  directory is absent. */
  listWorkflowFiles: (repo: string) => Promise<WorkflowFile[]>;
  repoTextFile: (repo: string, path: string) => Promise<string | null>;
  /** Whether Actions has the workflow registered, and its state. The
   *  renovate liveness read, reused. */
  workflowHealth: (repo: string, file: string) => Promise<WorkflowState>;
  /** One workflow's newest COMPLETED runs of one event, newest first. */
  workflowRuns: (repo: string, file: string, event: PrEvent) => Promise<WorkflowRun[]>;
};

export type StartVerdict =
  | { state: "starts"; run: WorkflowRun }
  | { state: "startup_failure"; run: WorkflowRun }
  | { state: "no_verdict"; completed: number; run: WorkflowRun }
  | { state: "no_runs" };

const newestFirst = (runs: WorkflowRun[]) =>
  [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
const isDecisive = (r: WorkflowRun) => r.conclusion !== null && DECISIVE.has(r.conclusion);

/** The newest decisive run decides. Sorted here rather than trusting the
 *  page's order; ISO-8601 UTC strings sort lexicographically. */
export function startVerdict(runs: WorkflowRun[]): StartVerdict {
  if (runs.length === 0) return { state: "no_runs" };
  const sorted = newestFirst(runs);
  const decisive = sorted.find(isDecisive);
  if (!decisive) return { state: "no_verdict", completed: runs.length, run: sorted[0]! };
  return decisive.conclusion === "startup_failure"
    ? { state: "startup_failure", run: decisive }
    : { state: "starts", run: decisive };
}

/** For `pull_request` runs, which use each PR's own copy of the workflow: red
 *  only when the newest decisive runs of the two most recent head branches
 *  are both `startup_failure`, or the only branch's is. One PR that breaks
 *  the file is that PR's problem, not every PR's. */
export function startVerdictPerBranch(runs: WorkflowRun[]): StartVerdict {
  if (runs.length === 0) return { state: "no_runs" };
  const sorted = newestFirst(runs);
  const perBranch: WorkflowRun[] = [];
  const seen = new Set<string>();
  for (const r of sorted) {
    const branch = r.headBranch ?? "";
    if (seen.has(branch) || !isDecisive(r)) continue;
    seen.add(branch);
    perBranch.push(r);
    if (perBranch.length === 2) break;
  }
  const [first, second] = perBranch;
  if (!first) return { state: "no_verdict", completed: runs.length, run: sorted[0]! };
  if (first.conclusion !== "startup_failure") return { state: "starts", run: first };
  if (!second || second.conclusion === "startup_failure")
    return { state: "startup_failure", run: first };
  return { state: "starts", run: second };
}

type ParsedWorkflow = { events: string[]; checkNames: string[] };

/** The events a workflow runs on and the check-run names its jobs post, or
 *  `null` when the file is not a YAML mapping this can read. `on:` takes three
 *  shapes (a string, a list, a map). A job's check name is its `name:` or,
 *  without one, its id; a name built from an expression cannot be known in
 *  advance and is left out. */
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
  const events =
    typeof on === "string"
      ? [on]
      : Array.isArray(on)
        ? on.filter((e): e is string => typeof e === "string")
        : on !== null && typeof on === "object"
          ? Object.keys(on)
          : [];
  const jobs = map.jobs;
  const checkNames: string[] = [];
  if (jobs !== null && typeof jobs === "object" && !Array.isArray(jobs)) {
    for (const [id, job] of Object.entries(jobs as Record<string, unknown>)) {
      const raw =
        job !== null && typeof job === "object" ? (job as { name?: unknown }).name : undefined;
      const name = typeof raw === "string" || typeof raw === "number" ? String(raw) : id;
      if (!name.includes("${{")) checkNames.push(name);
    }
  }
  return { events, checkNames };
}

/** Does a required context come from this job? A reusable-workflow job posts
 *  `<caller> / <called>` (`ci / ci`) and a matrix job `<name> (<values>)`. */
export function contextFromJob(context: string, checkName: string): boolean {
  return (
    context === checkName ||
    context.startsWith(`${checkName} / `) ||
    context.startsWith(`${checkName} (`)
  );
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The gap lines for one repo, and notes that show each check PASSING. Every
 *  read has its own guard: one that throws is one "(unverified, not clean)"
 *  gap naming that read, and the reads after it still run. */
export async function actionsGateVerdict(
  repo: string,
  deps: ActionsGateDeps,
): Promise<{ gaps: string[]; notes: string[] }> {
  const gaps: string[] = [];
  const notes: string[] = [];
  const attempt = async <T>(what: string, read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (e) {
      gaps.push(`${what} unreadable — ${message(e)} (unverified, not clean)`);
      return undefined;
    }
  };

  const files = await attempt("workflow files", () => deps.listWorkflowFiles(repo));
  const parsed = new Map<string, ParsedWorkflow>();
  for (const file of files ?? []) {
    const name = basename(file.path);
    if (name === MAIN_GATE_FILE && file.sha !== MAIN_GATE_TEMPLATE_BLOB) {
      gaps.push(
        `${file.path} differs from the reviewed template (blob ${file.sha.slice(0, 7)}, template ` +
          `${MAIN_GATE_TEMPLATE_BLOB.slice(0, 7)}). Fix: copy ${MAIN_GATE_TEMPLATE_PATH} from ` +
          `reddoor-maintenance over it.`,
      );
    }
    const text = await attempt(file.path, () => deps.repoTextFile(repo, file.path));
    if (text === undefined || text === null) continue; // unreadable (a gap), or deleted since the listing
    const wf = parseWorkflow(text);
    if (wf === null) {
      gaps.push(
        `${file.path} could not be parsed, so its triggers and jobs were not read ` +
          `(unverified, not clean)`,
      );
      continue;
    }
    parsed.set(file.path, wf);
    if (wf.events.includes("pull_request_target") && name !== MAIN_GATE_FILE) {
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
  const required = await attempt(`required checks on ${branch}`, () =>
    deps.requiredStatusChecks(repo, branch),
  );
  // One health read, one runs read per event and one line per workflow, however
  // many required contexts it posts.
  const contextsByFile = new Map<string, Set<string>>();
  for (const check of required ?? []) {
    if (check.integrationId !== null && check.integrationId !== GITHUB_ACTIONS_APP_ID) continue;
    const producers = [...parsed].filter(
      ([, wf]) =>
        wf.events.some((e) => (PR_EVENTS as readonly string[]).includes(e)) &&
        wf.checkNames.some((n) => contextFromJob(check.context, n)),
    );
    if (producers.length === 0) {
      gaps.push(
        check.integrationId === GITHUB_ACTIONS_APP_ID
          ? `required check "${check.context}" on ${branch} is pinned to GitHub Actions, but no ` +
              `workflow that runs on a pull request posts it, so it can never report`
          : `required check "${check.context}" on ${branch}: no workflow that runs on a pull ` +
              `request posts it, and the ruleset pins no app, so whether it can report was not ` +
              `judged (unverified, not clean). Fix: pin it to its app in the ruleset, or restore ` +
              `the job that posts it.`,
      );
      continue;
    }
    for (const [path] of producers)
      contextsByFile.set(path, (contextsByFile.get(path) ?? new Set()).add(check.context));
  }

  for (const [path, contexts] of contextsByFile) {
    const named = [...contexts].map((c) => `"${c}"`).join(", ");
    const file = basename(path);
    const health = await attempt(`state of ${path}`, () => deps.workflowHealth(repo, file));
    if (health === undefined) continue;
    if (!health.present) {
      gaps.push(
        `required check ${named} comes from ${path}, which Actions has not registered ` +
          `(unverified, not clean)`,
      );
      continue;
    }
    if (health.state !== "active") {
      gaps.push(
        `required check ${named} comes from ${path}, which is ${health.state}, so it never ` +
          `reports and PRs into ${branch} wait. Fix: \`gh workflow enable ${file} -R ${repo}\`.`,
      );
      continue;
    }
    const events = PR_EVENTS.filter((e) => parsed.get(path)!.events.includes(e));
    for (const event of events) {
      const runs = await attempt(`${event} runs of ${path}`, () =>
        deps.workflowRuns(repo, file, event),
      );
      if (runs === undefined) continue;
      const v = event === "pull_request" ? startVerdictPerBranch(runs) : startVerdict(runs);
      if (v.state === "no_runs") {
        notes.push(`required check ${named} has no completed ${event} run of ${file} yet`);
        continue;
      }
      const day = v.run.createdAt.slice(0, 10);
      if (v.state === "startup_failure") {
        gaps.push(
          `required check ${named} cannot start: the newest decisive ${event} run of ${path} ` +
            (event === "pull_request" ? "on the latest PR branches " : "") +
            `is startup_failure (${day}, ${v.run.url}). It posts no check run, so PRs into ` +
            `${branch} wait with no red; the run page names the cause.`,
        );
      } else if (v.state === "no_verdict") {
        gaps.push(
          `required check ${named}: none of the last ${v.completed} completed ${event} runs of ` +
            `${path} reached a verdict (newest ${v.run.conclusion}, ${v.run.url}) ` +
            `(unverified, not clean)`,
        );
      } else {
        notes.push(
          `required check ${named} starts (${file} on ${event}: newest ${v.run.conclusion} ${day})`,
        );
      }
    }
  }
  return { gaps, notes };
}
