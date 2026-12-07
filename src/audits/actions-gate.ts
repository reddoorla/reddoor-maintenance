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
 * nightly already read was green: the ruleset was sound, the workflow was
 * registered and `active`, Renovate ran. Only the workflow's own runs said so.
 *
 * So for each check the default branch's rulesets require, this finds the
 * workflow that produces it and reads that workflow's newest DECISIVE completed
 * run, with the same verdict `release-health.yml` applies to maintenance's own
 * release (#1614): `startup_failure` is decisive and red; `cancelled`,
 * `skipped`, `action_required`, `neutral` and `stale` are skipped past, since
 * one of them says nothing about whether the workflow can start. `failure` is
 * NOT red here: it means the workflow started, and `main-gate` fails by design
 * on every PR it refuses (Dependabot's, a `claude/` branch).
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

export type RequiredCheck = { context: string; integrationId: number | null };
export type WorkflowFile = { path: string; sha: string };
export type WorkflowRun = { conclusion: string | null; createdAt: string; url: string };

export type ActionsGateDeps = {
  defaultBranch: (repo: string) => Promise<string>;
  /** Every `required_status_checks` context GitHub applies to one branch
   *  (`rules/branches/{b}`, so ruleset targeting is GitHub's own evaluation). */
  requiredStatusChecks: (repo: string, branch: string) => Promise<RequiredCheck[]>;
  /** Files directly in `.github/workflows` with their blob sha; `[]` when the
   *  directory is absent. */
  listWorkflowFiles: (repo: string) => Promise<WorkflowFile[]>;
  repoTextFile: (repo: string, path: string) => Promise<string | null>;
  /** One workflow's COMPLETED runs, newest first, or `null` when Actions has
   *  no workflow registered at that file (404). */
  workflowRuns: (repo: string, file: string) => Promise<WorkflowRun[] | null>;
};

export type StartVerdict =
  | { state: "starts"; run: WorkflowRun }
  | { state: "startup_failure"; run: WorkflowRun }
  | { state: "no_verdict"; completed: number; run: WorkflowRun }
  | { state: "no_runs" };

/** The newest decisive run decides. Sorted here rather than trusting the
 *  page's order; ISO-8601 UTC strings sort lexicographically. */
export function startVerdict(runs: WorkflowRun[]): StartVerdict {
  if (runs.length === 0) return { state: "no_runs" };
  const newestFirst = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const decisive = newestFirst.find((r) => r.conclusion !== null && DECISIVE.has(r.conclusion));
  if (!decisive) return { state: "no_verdict", completed: runs.length, run: newestFirst[0]! };
  return decisive.conclusion === "startup_failure"
    ? { state: "startup_failure", run: decisive }
    : { state: "starts", run: decisive };
}

type ParsedWorkflow = { events: string[]; checkNames: string[] };

/** The events a workflow runs on and the check-run names its jobs post, or
 *  `null` when the file is not a YAML mapping this can read. `on:` takes three
 *  shapes (a string, a list, a map). A YAML 1.1 reader turns the bare key `on`
 *  into `true`; js-yaml does not, but both are accepted so a parser change
 *  cannot make every trigger vanish. A job's check name is its `name:` or, without
 *  one, its id; a name built from an expression cannot be known in advance
 *  and is left out. */
export function parseWorkflow(text: string): ParsedWorkflow | null {
  let doc: unknown;
  try {
    doc = load(text);
  } catch {
    return null;
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return null;
  const map = doc as Record<string, unknown>;
  const on = "on" in map ? map.on : map.true;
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
      const name =
        job !== null &&
        typeof job === "object" &&
        typeof (job as { name?: unknown }).name === "string"
          ? (job as { name: string }).name
          : id;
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

/** The gap lines for one repo, and notes that show the check PASSING. A read
 *  that throws is one "(unverified, not clean)" gap, never a clean row, and
 *  never a row-wide probe failure that would hide the repo's other surfaces. */
export async function actionsGateVerdict(
  repo: string,
  deps: ActionsGateDeps,
): Promise<{ gaps: string[]; notes: string[] }> {
  const gaps: string[] = [];
  const notes: string[] = [];
  try {
    const files = await deps.listWorkflowFiles(repo);
    const parsed = new Map<string, ParsedWorkflow>();
    for (const file of files) {
      const name = basename(file.path);
      if (name === MAIN_GATE_FILE && file.sha !== MAIN_GATE_TEMPLATE_BLOB) {
        gaps.push(
          `${file.path} is not the runbook's main-gate (blob ${file.sha.slice(0, 7)}, template ` +
            `${MAIN_GATE_TEMPLATE_BLOB.slice(0, 7)}). It runs on pull_request_target with the ` +
            `base repo's token, so only the reviewed template may. Fix: copy ` +
            `${MAIN_GATE_TEMPLATE_PATH} from reddoor-maintenance over it.`,
        );
      }
      const text = await deps.repoTextFile(repo, file.path);
      if (text === null) continue; // deleted between the listing and the read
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
          `${file.path} runs on pull_request_target, which only ${MAIN_GATE_FILE} may use: it ` +
            `runs with the base repo's token on a PR's input, and the org policy now lets any ` +
            `workflow do so. Fix: move it to pull_request, or review it and add it to ` +
            `src/audits/actions-gate.ts.`,
        );
      }
    }

    const branch = await deps.defaultBranch(repo);
    const required = await deps.requiredStatusChecks(repo, branch);
    // One read and one line per workflow, however many required contexts it posts.
    const contextsByFile = new Map<string, string[]>();
    for (const check of required) {
      if (check.integrationId !== null && check.integrationId !== GITHUB_ACTIONS_APP_ID) continue;
      const producers = [...parsed].filter(([, wf]) =>
        wf.checkNames.some((n) => contextFromJob(check.context, n)),
      );
      if (producers.length === 0) {
        // A context pinned to Actions that no workflow posts can never be
        // satisfied. One with no app pinned may come from another app.
        if (check.integrationId === GITHUB_ACTIONS_APP_ID)
          gaps.push(
            `required check "${check.context}" on ${branch} is pinned to GitHub Actions, but no ` +
              `workflow in .github/workflows posts it, so it can never report`,
          );
        continue;
      }
      for (const [path] of producers)
        contextsByFile.set(path, [...(contextsByFile.get(path) ?? []), check.context]);
    }

    for (const [path, contexts] of contextsByFile) {
      const named = contexts.map((c) => `"${c}"`).join(", ");
      const runs = await deps.workflowRuns(repo, basename(path));
      if (runs === null) {
        gaps.push(
          `required check ${named} comes from ${path}, which Actions has not registered ` +
            `(unverified, not clean)`,
        );
        continue;
      }
      const v = startVerdict(runs);
      const day = v.state === "no_runs" ? "" : v.run.createdAt.slice(0, 10);
      if (v.state === "startup_failure") {
        gaps.push(
          `required check ${named} cannot start: the newest run of ${path} is startup_failure ` +
            `(${day}, ${v.run.url}). GitHub posts no check run for it, so every PR into ${branch} ` +
            `waits with no red anywhere. Usual cause: an Actions policy blocking the workflow's ` +
            `event (pull_request_target on public repos since 2026-12-02) or an invalid file; ` +
            `the run page names it.`,
        );
      } else if (v.state === "no_verdict") {
        gaps.push(
          `required check ${named}: none of the last ${v.completed} completed runs of ${path} ` +
            `reached a verdict (cancelled, skipped or awaiting approval), so whether it can ` +
            `start is unknown (unverified, not clean). Newest: ${v.run.url}`,
        );
      } else if (v.state === "no_runs") {
        notes.push(`required check ${named} has no completed run of ${basename(path)} yet`);
      } else {
        notes.push(
          `required check ${named} starts (${basename(path)}: newest ${v.run.conclusion} ${day})`,
        );
      }
    }
  } catch (e) {
    gaps.push(
      `required-check startup unverified — ${e instanceof Error ? e.message : String(e)} ` +
        `(unverified, not clean)`,
    );
  }
  return { gaps, notes };
}
