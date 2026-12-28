import {
  onHold,
  type AheadRow,
  type Ci,
  type MergeGroup,
  type MergeRow,
  type MergesBoard,
} from "../../../../src/dashboard/merges.js";
import { agoInWords, pacificStamp } from "../overview/view.js";

/** The Merges page and the site page's badge, every string decided here. */
export type MergeRowView = {
  key: string;
  /** The pill: its words, and the shared pill class that draws it. */
  pill: string;
  pillClass: "attention" | "watch";
  site: { name: string; href: string } | null;
  ref: string;
  href: string;
  kind: string;
  title: string;
  held: { text: string; href: string | null } | null;
  /** What stands between the PR and a merge, CI first. */
  facts: string[];
  previewHref: string | null;
  waiting: string;
};

export type AheadRowView = {
  key: string;
  site: { name: string; href: string };
  repo: string;
  line: string;
  note: string | null;
  href: string;
};

export type MergesView =
  | { kind: "unavailable"; meta: string; age: null; reason: string }
  | {
      kind: "ok";
      meta: string;
      /** When GitHub was read. Apart from `meta`, which is announced and so must not change by the minute. */
      age: string;
      /** Sites that are never read, or null when there are none. */
      noRepo: string | null;
      problems: string[];
      groups: Array<{ id: MergeGroup; label: string; rows: MergeRowView[] }>;
      /** Shown when no PR is listed. Says so plainly only when every read worked. */
      empty: string | null;
      ahead: AheadRowView[];
      aheadEmpty: string | null;
    };

const DECISIONS = "https://github.com/reddoorla/reddoor-workspace/blob/main/decisions";

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

const KIND: Record<MergeRow["kind"], string> = {
  promotion: "Promotion",
  held: "Held for you",
  release: "Release",
};

const GROUPS: ReadonlyArray<{ id: MergeGroup; label: string }> = [
  { id: "ready", label: "Ready to merge" },
  { id: "running", label: "Still checking" },
  { id: "blocked", label: "Not ready" },
];

/** At most three names, so one bad run cannot fill the page. */
function names(list: readonly string[]): string {
  const shown = list.slice(0, 3).join(", ");
  return list.length > 3 ? `${shown} and ${list.length - 3} more` : shown;
}

function ciLine(ci: Ci, sha: string): string {
  const on = `on ${sha.slice(0, 7)}`;
  switch (ci.state) {
    case "green":
      return `CI green ${on}`;
    case "red":
      return `CI red ${on}: ${names(ci.failing)}`;
    case "running":
      return `CI running ${on}: waiting for ${names(ci.waiting)}`;
    case "none":
      return `No CI ${on}`;
    case "unread":
      return `CI could not be read ${on}: ${ci.reason}`;
  }
}

function pillOf(r: MergeRow): string {
  if (r.group === "ready") return "Ready";
  if (onHold(r.held)) return r.held?.by === "decision" ? "Question open" : "On hold";
  if (r.ci.state === "red") return "CI red";
  if (r.ci.state === "unread") return "CI unread";
  if (r.conflicts === true) return "Conflicts";
  if (r.behindBy !== null && r.behindBy > 0) return "Behind";
  if (r.draft) return "Draft";
  if (r.ci.state === "running") return "CI running";
  if (r.ci.state === "none") return "No CI";
  if (r.behindBy === null) return "Not known";
  return r.ruleBlocks ? "Blocked" : "Checking";
}

function waited(iso: string, now: Date): string {
  const ago = agoInWords(iso, now);
  if (ago === null) return "Opened at an unknown time";
  const since = `since ${pacificStamp(iso)}`;
  return ago === "just now"
    ? `Just opened, ${since}`
    : `Waiting ${ago.replace(/ ago$/, "")}, ${since}`;
}

function rowView(r: MergeRow, now: Date): MergeRowView {
  const facts = [ciLine(r.ci, r.headSha)];
  if (r.behindBy === null) facts.push(`Could not tell whether it is behind ${r.base}`);
  else if (r.behindBy > 0) facts.push(`${plural(r.behindBy, "commit")} behind ${r.base}`);
  if (r.conflicts === true) facts.push(`Conflicts with ${r.base}`);
  else if (r.conflicts === null) facts.push("GitHub is still checking for conflicts");
  if (r.draft) facts.push("Still a draft");
  if (r.ruleBlocks && r.ci.state === "green") facts.push("GitHub says a branch rule blocks it");
  return {
    key: `${r.repo}#${r.number}`,
    pill: pillOf(r),
    pillClass: r.group === "ready" ? "attention" : "watch",
    site: r.site === null ? null : { name: r.site.name, href: `/s/${r.site.slug}` },
    ref: `${r.repo.split("/")[1] ?? r.repo}#${r.number}`,
    href: r.url,
    kind: KIND[r.kind],
    title: r.title,
    held:
      r.held === null
        ? null
        : r.held.by === "body"
          ? { text: `The PR says: ${r.held.line}`, href: null }
          : { text: `Open question: ${r.held.file}`, href: `${DECISIONS}/${r.held.file}` },
    facts,
    previewHref: r.previewUrl,
    waiting: waited(r.openedAt, now),
  };
}

function aheadView(a: AheadRow, now: Date): AheadRowView {
  const ago = agoInWords(a.oldestAt, now);
  const age =
    a.oldestAt === null || ago === null
      ? "oldest date unknown"
      : `the oldest from ${ago}, ${pacificStamp(a.oldestAt)}`;
  return {
    key: a.repo,
    site: { name: a.site.name, href: `/s/${a.site.slug}` },
    repo: a.repo.split("/")[1] ?? a.repo,
    line: `${plural(a.commits, "commit")} not on main, ${age}`,
    note: a.changesFiles ? null : "No file changes",
    href: a.compareUrl,
  };
}

export function buildMergesView(board: MergesBoard, now: Date): MergesView {
  if (board.kind === "unavailable") return { ...board, meta: "GitHub was not read.", age: null };
  const clean = board.problems.length === 0;
  const ago = agoInWords(board.readAt, now) ?? "at an unknown time";
  return {
    kind: "ok",
    meta: `${plural(board.rows.length, "pull request")} ${clean ? "waiting on you" : "found, but not everything could be read"}.`,
    age: `Read from GitHub ${ago}.`,
    noRepo:
      board.noRepo.length === 0 ? null : `Not read, no repo recorded: ${names(board.noRepo)}.`,
    problems: board.problems.map((p) => p.text),
    groups: GROUPS.map((g) => ({
      ...g,
      rows: board.rows.filter((r) => r.group === g.id).map((r) => rowView(r, now)),
    })).filter((g) => g.rows.length > 0),
    empty: board.rows.length > 0 || !clean ? null : "No pull request is waiting on you.",
    ahead: board.ahead.map((a) => aheadView(a, now)),
    aheadEmpty:
      board.ahead.length > 0
        ? null
        : clean
          ? "Every site with commits waiting on staging has a promotion open."
          : "None found in what could be read.",
  };
}

/** The site page's one line, or null when the site has nothing on the Merges page. */
export function siteBadge(
  board: MergesBoard,
  slug: string,
): { text: string; quiet: boolean } | null {
  if (board.kind === "unavailable") {
    return { text: "Merges not known", quiet: true };
  }
  const rows = board.rows.filter((r) => r.site?.slug === slug);
  const ready = rows.filter((r) => r.group === "ready").length;
  const ahead = board.ahead.find((a) => a.site.slug === slug);
  const open = board.problems.some(
    (p) => p.about === "any site" || (p.about !== "maintenance" && p.about.slug === slug),
  );
  const more = open ? ". Not everything could be read" : "";
  if (rows.length > 0) {
    const state = ready === rows.length ? "ready" : ready === 0 ? "none ready" : `${ready} ready`;
    return {
      text: `${plural(rows.length, "merge")} waiting on you, ${state}${more}`,
      quiet: false,
    };
  }
  if (ahead !== undefined) {
    return {
      text: `Staging is ${plural(ahead.commits, "commit")} ahead, no promotion open${more}`,
      quiet: false,
    };
  }
  return open ? { text: "Merges not fully known: a read from GitHub failed", quiet: true } : null;
}
