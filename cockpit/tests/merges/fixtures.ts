import type { AheadRow, MergeRow, MergesBoard } from "../../../src/dashboard/merges.js";

/** A board with one row for each kind and CI state. The sites and titles are invented. */
export const NOW = new Date("2026-12-26T18:00:00Z");

const base: MergeRow = {
  site: { name: "Acme Dental", slug: "acme-dental" },
  repo: "reddoorla/acme-dental",
  number: 140,
  url: "https://github.com/reddoorla/acme-dental/pull/140",
  title: "Promote staging to main: the contact form",
  kind: "promotion",
  held: null,
  draft: false,
  headSha: "de383e4c8358c5032c6d9f0fe1e54ab19e8da938",
  base: "main",
  ci: { state: "green" },
  behindBy: 0,
  conflicts: false,
  ruleBlocks: false,
  previewUrl: "https://deploy-preview-140--acme-dental.netlify.app",
  openedAt: "2026-12-24T21:18:42Z",
  group: "ready",
};
const row = (slug: string, name: string, over: Partial<MergeRow>): MergeRow => {
  const repo = `reddoorla/${slug}`;
  return { ...base, site: { name, slug }, repo, previewUrl: null, ...over };
};

export const ROWS: MergeRow[] = [
  base,
  {
    ...base,
    site: null,
    repo: "reddoorla/reddoor-maintenance",
    number: 2422,
    title: "chore(release): version packages",
    kind: "release",
    previewUrl: null,
  },
  row("beta-homes", "Beta Homes", {
    number: 9,
    ci: { state: "running", waiting: ["ci / ci", "main-gate"] },
    group: "running",
  }),
  row("gamma", "Gamma", {
    number: 37,
    kind: "held",
    held: {
      by: "body",
      line: "Merging deploys gamma.example, so the merge is the operator's.",
      yours: true,
    },
    ci: { state: "red", failing: ["ci / ci"] },
    group: "blocked",
  }),
  row("delta", "Delta", { number: 157, behindBy: 1, group: "blocked" }),
  row("epsilon", "Epsilon", { number: 3, conflicts: true, group: "blocked" }),
  row("zeta", "Zeta", {
    number: 4,
    kind: "held",
    held: { by: "decision", file: "2026-12-24-1700-ask.md" },
    group: "blocked",
  }),
  row("lambda", "Lambda", {
    number: 192,
    kind: "held",
    held: { by: "body", line: "Do not merge until the lawyer approves.", yours: false },
    group: "blocked",
  }),
  row("mu", "Mu", { number: 12, draft: true, group: "blocked" }),
  row("nu", "Nu", { number: 13, ruleBlocks: true, group: "blocked" }),
  row("xi", "Xi", { number: 14, behindBy: null, group: "blocked" }),
  row("omicron", "Omicron", { number: 15, conflicts: null, group: "running" }),
  row("eta", "Eta", { number: 6, ci: { state: "none" }, group: "blocked" }),
  row("theta", "Theta", {
    number: 8,
    ci: { state: "unread", reason: "GitHub answered 403" },
    behindBy: null,
    group: "blocked",
  }),
];

export const AHEAD: AheadRow[] = [
  {
    site: { name: "Iota", slug: "iota" },
    repo: "reddoorla/iota",
    commits: 2,
    oldestAt: "2026-12-22T17:00:00Z",
    changesFiles: true,
    compareUrl: "https://github.com/reddoorla/iota/compare/main...staging",
  },
  {
    site: { name: "Kappa", slug: "kappa" },
    repo: "reddoorla/kappa",
    commits: 1,
    oldestAt: "2026-12-26T16:00:00Z",
    changesFiles: false,
    compareUrl: "https://github.com/reddoorla/kappa/compare/main...staging",
  },
];

export const board = (over: Partial<Extract<MergesBoard, { kind: "ok" }>> = {}): MergesBoard => ({
  kind: "ok",
  readAt: "2026-12-26T17:58:00Z",
  rows: ROWS,
  ahead: AHEAD,
  noRepo: [],
  problems: [],
  ...over,
});
