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

/** `yours`: only the merge is left, and it is the operator's. An open question always comes first. */
export type Held = { by: "body"; line: string; yours: boolean } | { by: "decision"; file: string };

/** `ready` is green, up to date, free of conflicts, not a draft, and waiting for nothing but the merge. */
export type MergeGroup = "ready" | "running" | "blocked";

export type MergeRow = {
  site: { name: string; slug: string } | null;
  repo: string;
  number: number;
  url: string;
  title: string;
  kind: MergeKind;
  /**
   * The body's own words, or the open decision file's name. A promotion or release PR is
   * the operator's anyway, so it has one only when something comes before the merge.
   */
  held: Held | null;
  draft: boolean;
  headSha: string;
  base: string;
  ci: Ci;
  /** Commits the base has that the branch lacks; null when it could not be read. */
  behindBy: number | null;
  /** true: conflicts; null: GitHub had not worked it out yet. */
  conflicts: boolean | null;
  /** GitHub's own word that a branch rule stops the merge, whatever the reads here say. */
  ruleBlocks: boolean;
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
      /** Sites with no repo recorded, so never read. */
      noRepo: string[];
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
  /** False for a fork, by the PR's own two repos (a renamed repo's old name still answers). Only someone who can push to the repo opens a PR from inside it. */
  sameRepo: boolean;
  openedAt: string;
};

export const isPromotion = (pr: ListedPr): boolean =>
  pr.sameRepo && pr.headRef === STAGING_BRANCH && pr.baseRef === PRODUCTION_BRANCH;

/**
 * The words workers already use in a PR body to hand it to the operator (read
 * from 1,141 of the org's PR bodies on 2026-12-26; no label marks one). Each is
 * matched only where a clause starts, so "it is not held for the operator" and
 * "the secret is the operator's to set" are not holds.
 */
const YOURS = [
  /^(?:the |this )?merge is the operator['’]s\b/i,
  /^for the operator to (?:read and |review and )?(?:merge|land)\b/i,
  /^the operator (?:merges|lands) this\b/i,
  /^no agent (?:merges|lands) this\b/i,
];
/** "Merging deploys the site, so the merge is the operator's." */
const SO_YOURS = /\bso (?:the|this) merge is the operator['’]s\b/i;
/** Something comes before the merge: an answer of his, or a person or event the body names. */
const NOT_YET = [
  /^before merging:/i,
  /^(?:please )?(?:do not|don['’]t) (?:merge|land)\b/i,
  /^(?:this (?:pr|pull request) |it )?(?:is )?(?:not to be|must not be|should not be) (?:merged|landed)\b/i,
  /^(?:this (?:pr|pull request) |it )?(?:is )?(?:waits|waiting|held|holds) (?:for|on) the operator\b/i,
  /^(?:[^.;:]|[.;:](?!\s))*?\bthis (?:pr|pull request) (?:waits|is waiting|is held) (?:for|on) the operator\b/i,
];
/** The same mid-sentence. It counts only against a "yours": "for the operator to merge, but do not merge before #12". */
const BUT_NOT_YET =
  /\b(?:do not|don['’]t|must not|not to be|must not be|should not be) (?:merged?|land(?:ed)?)\b.*\b(?:until|before|yet|unless)\b/i;
const HOLD_LABEL = /^hold:\s*/i;
const HELD_LINE_MAX = 160;
/** A pasted blob on one line is not a hold, and would take seconds to search. */
const LINE_READ_MAX = 2_000;

const plain = (text: string): string =>
  text
    .replace(/[*`]/g, "")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .trim();

/** Each clause of a line to the line's end: as written, and with quoted text and code blanked for matching. */
function clauses(line: string): Array<{ shown: string; read: string }> {
  // A mark straight after a letter or digit is inches or a closing quote, and opens nothing.
  const read = line.replace(/`[^`]*`|(?<![\p{L}\p{N}])"[^"]*"|“[^”]*”/gu, (m) =>
    "x".repeat(m.length),
  );
  const starts = [0, ...[...read.matchAll(/\*\*|[.;:·]\s+/g)].map((m) => m.index + m[0].length)];
  return starts.map((at) => ({ shown: plain(line.slice(at)), read: plain(read.slice(at)) }));
}

/** A body's lines of prose: no fenced code, and no table rows. */
function* prose(body: string): Generator<string> {
  let fence: string | null = null;
  for (const raw of body.split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})([^`]*)$/.exec(raw);
    if (fence !== null) {
      if (mark?.[1]!.startsWith(fence) && mark[2]!.trim() === "") fence = null;
    } else if (mark) fence = mark[1]!;
    else if (!/^\s*\|/.test(raw)) {
      yield raw.slice(0, LINE_READ_MAX).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
    }
  }
}

/**
 * Why a body holds its PR, from the words that say so, or null. `yours` is a
 * merge handed to the operator; without it something else comes first. A "not
 * yet" anywhere beats a "yours", and so does a `Hold:` whose next words are not
 * a "yours".
 */
export function holdLine(body: string): { line: string; yours: boolean } | null {
  let yours: string | null = null;
  let butNotYet: string | null = null;
  for (const line of prose(body)) {
    const parts = clauses(line);
    const isYours = (text: string): boolean => YOURS.some((re) => re.test(text));
    const notYet = parts.find(
      ({ read }) =>
        NOT_YET.some((re) => re.test(read)) ||
        (HOLD_LABEL.test(read) && !isYours(read.replace(HOLD_LABEL, ""))),
    );
    if (notYet !== undefined) return { line: shorten(notYet.shown), yours: false };
    yours ??= parts.find(({ read }) => isYours(read))?.shown ?? null;
    if (SO_YOURS.test(parts[0]!.read)) yours ??= parts[0]!.shown;
    if (BUT_NOT_YET.test(parts[0]!.read)) butNotYet ??= parts[0]!.shown;
  }
  if (yours === null) return null;
  return butNotYet === null
    ? { line: shorten(yours), yours: true }
    : { line: shorten(butNotYet), yours: false };
}

const shorten = (line: string): string =>
  line.length > HELD_LINE_MAX ? `${line.slice(0, HELD_LINE_MAX - 1).trimEnd()}…` : line;

const prKey = (repo: string, number: number): string => `${repo.toLowerCase()}#${number}`;

/**
 * The PRs an open decision file is about: `owner/repo#N` or a pull request URL in its
 * `from:` and `refs:`. Its text also names PRs in passing. None when it is not open.
 */
export function openDecisionPrs(text: string): string[] {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  if (!/^status:\s*open\s*$/m.test(front)) return [];
  const out = new Set<string>();
  const named = /(?:github\.com\/)?([\w.-]+\/[\w.-]+?)(?:#|\/pull\/)(\d+)/g;
  const about = (front.match(/^(?:from|refs):.*(?:\n[ \t-].*)*/gm) ?? []).join("\n");
  for (const m of about.matchAll(named)) out.add(prKey(m[1]!, Number(m[2])));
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
  const file = decisions.get(prKey(repo, pr.number));
  // A bot's body quotes other projects' release notes.
  const said = pr.byBot ? null : holdLine(pr.body);
  const held: Held | null =
    file !== undefined ? { by: "decision", file } : said && { by: "body", ...said };
  const his: MergeKind | null = isPromotion(pr)
    ? "promotion"
    : repo.toLowerCase() === MAINTENANCE_REPO && pr.headRef === RELEASE_BRANCH
      ? "release"
      : null;
  if (his !== null) return { kind: his, held: onHold(held) ? held : null };
  return held && { kind: "held", held };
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
 * one, or, when GitHub itself calls the PR clean, a failed run to a newer pass (a
 * gate that ran again on an edit). A required check that has not reported is
 * still being waited for.
 */
export function ciOf(
  runs: readonly CheckRun[],
  statuses: readonly CommitStatus[],
  required: readonly RequiredCheck[],
  githubClean = false,
): Ci {
  if (runs.length === 0 && statuses.length === 0) return { state: "none" };
  const live = runs.filter(
    (r) =>
      !(
        r.status === "completed" &&
        !PASSED.has(r.conclusion ?? "") &&
        runs.some(
          (o) =>
            (SUPERSEDABLE.has(r.conclusion ?? "") || (githubClean && o.conclusion === "success")) &&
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

/** Whether something other than the merge comes first. */
export const onHold = (held: Held | null): boolean =>
  held !== null && !(held.by === "body" && held.yours);

/** Where a row sits: ready first, then still running, then everything that needs work first. */
export function groupOf(
  r: Pick<MergeRow, "ci" | "behindBy" | "conflicts" | "draft" | "held" | "ruleBlocks">,
): MergeGroup {
  if (onHold(r.held)) return "blocked";
  if (r.draft || r.conflicts === true || r.behindBy === null || r.behindBy > 0) return "blocked";
  if (r.ci.state === "running") return "running";
  if (r.ci.state !== "green" || r.ruleBlocks) return "blocked";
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
