/**
 * The Merges page's rules: which open pull requests wait on the operator, what
 * their CI says, and which `staging` branches are ahead with no promotion open.
 * Pure: `merges-source.ts` does the reading, `cockpit/src/lib/merges/view.ts`
 * the wording.
 */

export const MAINTENANCE_REPO = "reddoorla/reddoor-maintenance";
export const PRODUCTION_BRANCH = "main";
export const STAGING_BRANCH = "staging";
/** The branch changesets opens maintenance's release PR from. */
export const RELEASE_BRANCH = "changeset-release/main";

export type MergeKind = "promotion" | "held" | "release";

/** CI on a PR's newest commit. `unread` is a failed read, never "no checks". */
export type Ci =
  | { state: "green" }
  | { state: "red"; failing: string[] }
  | { state: "running"; waiting: string[] }
  | { state: "none" }
  | { state: "unread"; reason: string };

/** `ready` is green, up to date, free of conflicts and not a draft. */
export type MergeGroup = "ready" | "running" | "blocked";

export type MergeRow = {
  site: { name: string; slug: string } | null;
  repo: string;
  number: number;
  url: string;
  title: string;
  kind: MergeKind;
  /** Why a held PR is held: the body's own words, or the decision file's name. */
  held: { by: "body"; line: string } | { by: "decision"; file: string } | null;
  draft: boolean;
  headSha: string;
  base: string;
  ci: Ci;
  /** Commits the base has that the branch lacks; null when it could not be read. */
  behindBy: number | null;
  /** true: conflicts; null: GitHub had not worked it out yet. */
  conflicts: boolean | null;
  previewUrl: string | null;
  openedAt: string;
  group: MergeGroup;
};

export type AheadRow = {
  site: { name: string; slug: string };
  repo: string;
  commits: number;
  oldestAt: string | null;
  /** False when the commits change no file, as after bringing `main` into `staging`. */
  changesFiles: boolean;
  compareUrl: string;
};

/** One read that failed, in a sentence, and whose answer it leaves open. */
export type Problem = { about: { slug: string } | "maintenance" | "any site"; text: string };

export type MergesBoard =
  | {
      kind: "ok";
      readAt: string;
      rows: MergeRow[];
      ahead: AheadRow[];
      /** Never dropped: a repo in here is unknown, not clear. */
      problems: Problem[];
    }
  | { kind: "unavailable"; reason: string };

/** What a PR in GitHub's list says that the rules need. */
export type ListedPr = {
  number: number;
  title: string;
  url: string;
  body: string;
  byBot: boolean;
  headRef: string;
  baseRef: string;
  /** False for a fork: only someone who can push to the repo opens a PR from inside it. */
  sameRepo: boolean;
  openedAt: string;
};

export const isPromotion = (pr: ListedPr): boolean =>
  pr.sameRepo && pr.headRef === STAGING_BRANCH && pr.baseRef === PRODUCTION_BRANCH;

/**
 * The words workers already use in a PR body to hand it to the operator (read
 * from the org's PRs on 2026-12-26; no label marks one): "Hold: do not merge",
 * "the merge is the operator's", "For the operator to merge", "The operator
 * merges this", "waits for the operator", "held for the operator".
 */
const HOLD_WORDS = [
  /^[\s>*_#-]*hold:/i,
  /\bis the operator['’]s\b/i,
  /\bfor the operator to merge\b/i,
  /\bthe operator merges\b/i,
  /\b(?:waits?|waiting|held|holds?) (?:for|on) the operator\b/i,
];
const HELD_LINE_MAX = 160;

/** The first body line that holds the PR for the operator, without its Markdown marks. */
export function holdLine(body: string): string | null {
  for (const raw of body.split("\n")) {
    if (!HOLD_WORDS.some((re) => re.test(raw))) continue;
    const line = raw
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*`]/g, "")
      .replace(/^[\s>#-]+/, "")
      .trim();
    return line.length > HELD_LINE_MAX ? `${line.slice(0, HELD_LINE_MAX - 1).trimEnd()}…` : line;
  }
  return null;
}

const prKey = (repo: string, number: number): string => `${repo.toLowerCase()}#${number}`;

/** An open decision file's PRs (`owner/repo#N`, or a pull request URL), or none when it is not open. */
export function openDecisionPrs(text: string): string[] {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  if (!/^status:\s*open\s*$/m.test(front)) return [];
  const out = new Set<string>();
  const named = /(?:github\.com\/)?([\w.-]+\/[\w.-]+?)(?:#|\/pull\/)(\d+)/g;
  for (const m of text.matchAll(named)) out.add(prKey(m[1]!, Number(m[2])));
  return [...out];
}

/** Whether, and why, an open PR waits on the operator. */
export function classify(
  repo: string,
  pr: ListedPr,
  decisions: ReadonlyMap<string, string>,
): Pick<MergeRow, "kind" | "held"> | null {
  // A fork's body is anyone's text, and these repos are public.
  if (!pr.sameRepo) return null;
  if (isPromotion(pr)) return { kind: "promotion", held: null };
  if (repo.toLowerCase() === MAINTENANCE_REPO && pr.headRef === RELEASE_BRANCH) {
    return { kind: "release", held: null };
  }
  const file = decisions.get(prKey(repo, pr.number));
  if (file !== undefined) return { kind: "held", held: { by: "decision", file } };
  // A bot's body quotes other projects' release notes.
  const line = pr.byBot ? null : holdLine(pr.body);
  return line === null ? null : { kind: "held", held: { by: "body", line } };
}

export type CheckRun = {
  name: string;
  appId: number | null;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
};
export type CommitStatus = { context: string; state: string };
export type RequiredCheck = { context: string; appId: number | null };

const PASSED = new Set(["success", "neutral", "skipped"]);
/** Ended without a verdict: a newer run of the same check replaces it. */
const SUPERSEDABLE = new Set(["cancelled", "stale"]);

/**
 * The CI verdict on one commit, from every check run and commit status on it
 * and the base branch's required checks. Red beats running beats green. Two
 * runs of one name (a push and a pull request each start `ci / ci`) both count,
 * so a pass never hides a failure; only a cancelled run gives way to a newer
 * one. A required check that has not reported is still being waited for.
 */
export function ciOf(
  runs: readonly CheckRun[],
  statuses: readonly CommitStatus[],
  required: readonly RequiredCheck[],
): Ci {
  if (runs.length === 0 && statuses.length === 0) return { state: "none" };
  const live = runs.filter(
    (r) =>
      !(
        SUPERSEDABLE.has(r.conclusion ?? "") &&
        runs.some(
          (o) =>
            o !== r &&
            o.name === r.name &&
            o.appId === r.appId &&
            (o.startedAt ?? "") > (r.startedAt ?? ""),
        )
      ),
  );
  const failing = [
    ...live
      .filter((r) => r.status === "completed" && !PASSED.has(r.conclusion ?? ""))
      .map((r) => r.name),
    ...statuses.filter((s) => s.state === "failure" || s.state === "error").map((s) => s.context),
  ];
  if (failing.length > 0) return { state: "red", failing: [...new Set(failing)] };
  const missing = required.filter(
    (q) =>
      !live.some((r) => r.name === q.context && (q.appId === null || q.appId === r.appId)) &&
      !(q.appId === null && statuses.some((s) => s.context === q.context)),
  );
  const waiting = [
    ...live.filter((r) => r.status !== "completed").map((r) => r.name),
    ...statuses.filter((s) => s.state !== "success").map((s) => s.context),
    ...missing.map((q) => q.context),
  ];
  if (waiting.length > 0) return { state: "running", waiting: [...new Set(waiting)] };
  const passed =
    live.some((r) => r.conclusion === "success") || statuses.some((s) => s.state === "success");
  return passed ? { state: "green" } : { state: "none" };
}

/** Where a row sits: ready first, then still running, then everything that needs work first. */
export function groupOf(r: Pick<MergeRow, "ci" | "behindBy" | "conflicts" | "draft">): MergeGroup {
  if (r.draft || r.conflicts === true || r.behindBy === null || r.behindBy > 0) return "blocked";
  if (r.ci.state === "running") return "running";
  if (r.ci.state !== "green") return "blocked";
  // Green, but GitHub has not said whether it conflicts: not ready until it does.
  return r.conflicts === null ? "running" : "ready";
}

const GROUP_ORDER: Record<MergeGroup, number> = { ready: 0, running: 1, blocked: 2 };

/** Ready, running, blocked; the longest wait first within each. */
export function sortRows(rows: readonly MergeRow[]): MergeRow[] {
  return [...rows].sort(
    (a, b) =>
      GROUP_ORDER[a.group] - GROUP_ORDER[b.group] ||
      Date.parse(a.openedAt) - Date.parse(b.openedAt) ||
      a.repo.localeCompare(b.repo) ||
      a.number - b.number,
  );
}

const NETLIFY_CHECK = /^(?:Header rules|Redirect rules|Pages changed) - ([a-z0-9-]+)$/;
const NETLIFY_STATUS = /^(?:netlify|deploy)\/([a-z0-9-]+)(?:\/deploy-preview)?$/;

/** The PR's deploy preview, from the Netlify site its own checks name, or null. */
export function previewUrl(
  number: number,
  runs: readonly CheckRun[],
  statuses: readonly CommitStatus[],
): string | null {
  const site =
    runs.map((r) => NETLIFY_CHECK.exec(r.name)?.[1]).find((s) => s !== undefined) ??
    statuses.map((s) => NETLIFY_STATUS.exec(s.context)?.[1]).find((s) => s !== undefined);
  return site === undefined ? null : `https://deploy-preview-${number}--${site}.netlify.app`;
}
