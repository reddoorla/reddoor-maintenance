// Hand-written types for land-prs.mjs. The script stays plain JS so it runs with bare
// `node` and no build step; this file is only so `tsc --noEmit` can type the test's import.

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface RunOptions {
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
}

export type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

export interface Timing {
  afterUpdateSleepMs: number;
  headPollIntervalMs: number;
  headPollMaxMs: number;
  maxCheckRounds: number;
  checksPollIntervalMs: number;
  noChecksRetries: number;
  noChecksIntervalMs: number;
  freshHeadMaxAgeMs: number;
  noChecksFreshRetries: number;
  settleRetries: number;
  settleIntervalMs: number;
  mergeVerifyRetries: number;
  mergeVerifyIntervalMs: number;
  branchGoneRetries: number;
  branchGoneIntervalMs: number;
  readAttempts: number;
  readRetryMs: number;
}

export interface LandOptions {
  prs: number[];
  repo: string;
  dryRun?: boolean;
  cleanup?: boolean;
  checksTimeoutMin?: number;
  base?: string;
  baseTip?: string | undefined;
  run?: Runner;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  cwd?: string;
  timing?: Partial<Timing>;
}

export interface LandResult {
  pr: number;
  status: "merged" | "skipped" | "stopped" | "dry-run";
  reason?: string;
  mergeCommit?: string;
  head?: string;
  method?: MergeMethod;
}

export type MergeMethod = "squash" | "merge" | "rebase";

export const MERGE_METHODS: MergeMethod[];

/** The method to merge with, from `GET repos/{o}/{r}` and the rules in force on the base
 *  (`GET repos/{o}/{r}/rules/branches/{base}`): squash, then merge, then rebase, narrowed to
 *  `only` when given (a bring-main PR passes `["merge"]`). */
export function chooseMergeMethod(
  repo: Record<string, unknown> | null | undefined,
  rules: Array<{
    type: string;
    ruleset_id?: number;
    parameters?: { allowed_merge_methods?: string[] } & Record<string, unknown>;
  }>,
  only?: MergeMethod[],
): { method: MergeMethod; error?: undefined } | { method?: undefined; error: string };

/** Whether `GET compare/{staging}...{mb}`'s status says `mb` has commits `staging` lacks:
 *  true for `ahead`/`diverged`, false for `behind`/`identical`, undefined otherwise. */
export function bringsCommits(status: unknown): boolean | undefined;

export const DEFAULT_TIMING: Timing;

export function parseArgs(argv: string[]): {
  prs: number[];
  repo: string | undefined;
  dryRun: boolean;
  cleanup: boolean;
  checksTimeoutMin: number;
  base: string;
  baseTip: string | undefined;
};
export const realRunner: Runner;
export function realSleep(ms: number): Promise<void>;
export function isReleasePr(pr: { title?: string; headRefName?: string }): boolean;
export function parseWorktreeList(porcelain: string): Array<{
  path: string;
  head: string;
  branch: string;
  detached: boolean;
  bare: boolean;
}>;
/** Why a `gh` call failed, in a form that is never the empty string. */
export function ghFailureDetail(r: {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}): string;

/** True when the flags after a `gh api` path leave it a plain GET (only `--jq <expr>`). */
export function isReadOnlyApiCall(args: string[]): boolean;

/** True when a failed `gh api` GET failed in transport (reset, EOF, timeout, or a
 *  502/503/504 without a JSON body) rather than being answered. */
export function isTransientReadFailure(r: {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}): boolean;

/** Issue a read again, up to `readAttempts` times, while it fails in transport. */
export function withReadRetries(
  call: () => Promise<RunResult>,
  sleep: (ms: number) => Promise<void>,
  t: Pick<Timing, "readAttempts" | "readRetryMs">,
  onRetry?: (r: RunResult, attempt: number) => void,
): Promise<RunResult & { attempts: number }>;

/** How many "no checks reported" rounds to tolerate, from the head's age. */
export function noChecksRetriesFor(
  committedAtMs: number,
  nowMs: number,
  t: Pick<Timing, "noChecksRetries" | "noChecksFreshRetries" | "freshHeadMaxAgeMs">,
): number;

/** Empty string when the PR may be landed; otherwise why it may not. */
export function refusal(
  pr: {
    state?: string;
    isDraft?: boolean;
    baseRefName?: string;
    headRefName?: string;
    title?: string;
    mergeStateStatus?: string;
  },
  allowedBase?: string,
): string;

export interface Pr {
  number: number;
  title: string;
  body: string;
  changedFiles: number | null;
  state: string;
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  mergeStateStatus: string;
  mergeCommit: { oid: string } | null;
  sameRepo: boolean;
}

/** A REST pull request (`GET repos/{o}/{r}/pulls/{n}`) in the shape the gates read. */
export function prFromRest(p: Record<string, unknown>): Pr;

export type CheckBucket = "pass" | "fail" | "pending" | "skipping" | "cancel";

/** The bucket `gh pr checks` puts a check run's conclusion/status or a commit status in. */
export function checkBucket(state: string | null | undefined): CheckBucket;

export function checksFromRest(
  checkRuns: Array<{
    name: string;
    status: string;
    conclusion: string | null;
    app?: { id?: number } | null;
  }>,
  statuses: Array<{ context: string; state: string }>,
): Array<{ name: string; bucket: CheckBucket; source: "run" | "status"; appId: number | null }>;

/** A required check: its context, and the app its check run must come from (null: any). */
export interface RequiredCheck {
  context: string;
  appId: number | null;
}

/** The required checks the base's `required_status_checks` rules name, in order, once per
 *  context and app (#2035). Bypass is not read: see the doc comment in land-prs.mjs. */
export function requiredChecksFrom(
  rules:
    | Array<{
        type: string;
        ruleset_id?: number;
        parameters?: Record<string, unknown>;
      } | null>
    | null
    | undefined,
): RequiredCheck[];
/** The checks classic branch protection requires, from `GET branches/{b}` (#2035). */
export function classicRequiredChecksFrom(branch: unknown): RequiredCheck[];
/** Each required check the head's checks do not yet satisfy. */
export function unmetRequiredChecks(
  required: RequiredCheck[],
  checks: Array<{
    name: string;
    bucket: CheckBucket;
    source?: "run" | "status";
    appId?: number | null;
  }>,
): Array<{ name: string; state: "missing" | "fail" | "pending" | "cancel" }>;

/** A branch name as a REST path: only `%`, `#`, `?` and space are percent-encoded. */
export function refPath(branch: string): string;

/** `owner/repo` from a git remote URL, or "" when it names none. */
export function repoFromRemoteUrl(url: string): string;

export function resolveRepo(opts?: {
  run?: Runner;
  cwd?: string;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ repo: string; error?: undefined } | { repo?: undefined; error: string }>;

export function landPrs(opts: LandOptions): Promise<{ code: number; results: LandResult[] }>;

/** One entry of `GET repos/{o}/{r}/pulls/{n}/files`; `patch` is absent when GitHub leaves
 *  it out. */
export interface PrFile {
  filename: string;
  status: string;
  changes?: number;
  patch?: string;
  previous_filename?: string;
}

/** Whether a path is a test file (a tests/, test/, __tests__/ or e2e/ directory, or a
 *  `*.test.*` / `*.spec.*` name). */
export function isTestFile(path: string): boolean;

/** One side of a test file's line states: how the line starts and ends, and where it is. */
export interface LineState {
  start: "code" | "comment" | "template";
  end: "code" | "comment" | "template";
  snapshot: boolean;
  value: boolean;
}
/** A file's line states before and after the PR, for `testChangeFlags` (#1936). */
export interface FileTexts {
  before: LineState[];
  after: LineState[];
}
/** The test files a PR deletes, skips or weakens, each with why it was flagged. */
export function testChangeFlags(
  files: Array<PrFile & { texts?: FileTexts }>,
): Array<{ file: string; reasons: string[] }>;
/** The states each line of `text` starts and ends in, as the TypeScript parser reads it, or
 *  `null` when the file does not parse cleanly, holds JSX, or is too deep to walk. */
export function lineStatesOf(text: string, fileName: string): Promise<LineState[] | null>;
/** The text before the PR, rebuilt from its text after it and its patch, or `null`. */
export function rebuildBefore(after: string, patch: string): string | null;

/** The PR body's `Test changes:` section, or null when it has none. */
export function testChangesSection(body: string | null | undefined): string | null;

/** The flagged files that the body's `Test changes:` section does not name. */
export function unnamedTestChanges(
  flags: Array<{ file: string; reasons: string[] }>,
  body: string | null | undefined,
  refs?: Array<string | null | undefined>,
): string[];
