import { assertUrlSegment } from "../github/gh.js";
import { assertHeaderSafe } from "../util/header-safe.js";
import { WORKSPACE_REPO } from "./backlog.js";
import {
  MAINTENANCE_REPO,
  PRODUCTION_BRANCH,
  STAGING_BRANCH,
  ciOf,
  classify,
  groupOf,
  isPromotion,
  openDecisionPrs,
  previewUrl,
  sortRows,
  type AheadRow,
  type CheckRun,
  type Ci,
  type CommitStatus,
  type ListedPr,
  type MergeRow,
  type MergesBoard,
  type Problem,
  type RequiredCheck,
} from "./merges.js";

/**
 * Reads the Merges board from GitHub's REST API. REST, not GraphQL: a cloud
 * session can run these reads against real repos and cannot run GraphQL ones.
 * About 60 requests for 29 repos, one more for each repo with no `staging`, six for
 * each PR that waits, and one for each recent decision file (some 200) that this
 * function has not read before; 24 at a time.
 *
 * One repo's failure is a sentence in `problems` and never an empty answer; when
 * no repo could be read the whole board is `unavailable`.
 */

export type RosterSite = { name: string; slug: string; gitRepo: string | null };
type RepoSite = RosterSite & { gitRepo: string };

const GITHUB_API = "https://api.github.com";
const CONCURRENCY = 24;
/** All the reads together. Later ones fail and are named, so the page answers inside a function's limit. */
const DEADLINE_MS = 9_000;
const MAX_PAGES = 5;
/** GitHub works out conflicts only when asked, so a first "not known yet" is asked again once. */
const MERGEABLE_RETRY_MS = 1_200;
/** Decision files older than this are not read; their names carry the date. */
const DECISION_DAYS = 30;

class GitHubReadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (typeof v === "object" && v !== null ? (v as Json) : {});
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const numOrNull = (v: unknown): number | null => (typeof v === "number" ? v : null);

/** A decision blob's open PRs by blob sha. A blob never changes, so this never goes stale. */
export type DecisionMemo = Map<string, string[]>;

export type MergesDeps = {
  token: string;
  sites: readonly RosterSite[];
  now: Date;
  fetch?: typeof fetch;
  memo?: DecisionMemo;
  sleep?: (ms: number) => Promise<void>;
};

function client(deps: MergesDeps) {
  const doFetch = deps.fetch ?? fetch;
  assertHeaderSafe(deps.token, "the read-only App's token");
  const signal = AbortSignal.timeout(DEADLINE_MS);
  let running = 0;
  const queue: Array<() => void> = [];
  const slot = async <T>(f: () => Promise<T>): Promise<T> => {
    if (running >= CONCURRENCY) await new Promise<void>((go) => queue.push(go));
    else running++;
    try {
      return await f();
    } finally {
      const next = queue.shift();
      if (next) next();
      else running--;
    }
  };

  const get = (path: string, accept = "application/vnd.github+json"): Promise<Response> =>
    slot(async () => {
      let res: Response;
      try {
        res = await doFetch(`${GITHUB_API}/${path}`, {
          headers: {
            authorization: `Bearer ${deps.token}`,
            accept,
            "x-github-api-version": "2022-11-28",
            "user-agent": "reddoor-maintenance-dashboard",
          },
          signal,
        });
      } catch (err) {
        const late = err instanceof Error && err.name === "TimeoutError";
        throw new GitHubReadError(0, late ? "GitHub took too long" : "GitHub did not answer");
      }
      if (!res.ok) {
        const limited =
          res.status === 429 ||
          (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
        throw new GitHubReadError(
          res.status,
          limited ? "GitHub's rate limit is spent" : `GitHub answered ${res.status}`,
        );
      }
      return res;
    });

  /** Every page of a list, `pick` taking the rows out of each answer. */
  const list = async (path: string, pick: (body: unknown) => Json[]): Promise<Json[]> => {
    const out: Json[] = [];
    for (let page = 1; ; page++) {
      const res = await get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const rows = pick(await res.json());
      out.push(...rows);
      if (rows.length < 100) return out;
      if (page === MAX_PAGES) throw new GitHubReadError(0, `more than ${MAX_PAGES * 100} rows`);
    }
  };
  return { get, json: async (path: string) => obj(await (await get(path)).json()), list };
}
type Client = ReturnType<typeof client>;

const why = (err: unknown): string =>
  err instanceof GitHubReadError ? err.message : "the answer could not be read";

function listedPr(raw: Json): ListedPr {
  const head = obj(raw.head);
  const headRepo = str(obj(head.repo).full_name);
  return {
    number: Number(raw.number),
    title: str(raw.title),
    url: str(raw.html_url),
    body: str(raw.body),
    byBot: obj(raw.user).type === "Bot",
    headRef: str(head.ref),
    baseRef: str(obj(raw.base).ref),
    sameRepo: headRepo !== "" && headRepo === str(obj(obj(raw.base).repo).full_name),
    openedAt: str(raw.created_at),
  };
}

/** Which PRs an open decision file names, by `owner/repo#N`, with the file's name. */
async function readDecisions(
  gh: Client,
  now: Date,
  memo: DecisionMemo,
  problems: Problem[],
): Promise<Map<string, string>> {
  const byPr = new Map<string, string>();
  let files: Array<{ path: string; sha: string }>;
  try {
    // The tree, not the folder listing, which stops at 1,000 files without saying so.
    const tree = await gh.json(`repos/${WORKSPACE_REPO}/git/trees/main:decisions`);
    if (tree.truncated === true) throw new GitHubReadError(0, "the folder's list was cut short");
    const since = new Date(now.getTime() - DECISION_DAYS * 86_400_000).toISOString().slice(0, 10);
    files = arr(tree.tree)
      .map((t) => ({ path: str(t.path), sha: str(t.sha) }))
      .filter((f) => /^\d{4}-\d\d-\d\d-.*\.md$/.test(f.path) && f.path >= since);
  } catch (err) {
    problems.push({
      about: "any site",
      text: `Open decision files: ${why(err)}, so a PR held only by one of them is not listed.`,
    });
    return byPr;
  }
  let unread = 0;
  await Promise.all(
    files.map(async ({ path, sha }) => {
      let prs = memo.get(sha);
      if (prs === undefined) {
        try {
          const res = await gh.get(
            `repos/${WORKSPACE_REPO}/git/blobs/${sha}`,
            "application/vnd.github.raw+json",
          );
          prs = openDecisionPrs(await res.text());
        } catch {
          unread++;
          return;
        }
        memo.set(sha, prs);
      }
      for (const pr of prs) byPr.set(pr, path);
    }),
  );
  if (unread > 0) {
    problems.push({
      about: "any site",
      text: `${unread} decision file${unread === 1 ? "" : "s"} could not be read, so a PR held only by one of them is not listed.`,
    });
  }
  return byPr;
}

async function hasStaging(gh: Client, repo: string): Promise<boolean> {
  try {
    await gh.get(`repos/${repo}/branches/${STAGING_BRANCH}`);
    return true;
  } catch (err) {
    if (err instanceof GitHubReadError && err.status === 404) return false;
    throw err;
  }
}

/** `staging` against `main`, or null for a repo with no `staging`. */
async function readAhead(gh: Client, site: RepoSite): Promise<AheadRow | null> {
  const path = `repos/${site.gitRepo}/compare/${PRODUCTION_BRANCH}...${STAGING_BRANCH}`;
  let body: Json;
  try {
    // Oldest commit first, so the first page always holds the one the row dates from.
    body = await gh.json(`${path}?per_page=100`);
  } catch (err) {
    if (!(err instanceof GitHubReadError && err.status === 404)) throw err;
    // Also GitHub's answer when the two branches cannot be compared, so ask for the branch itself.
    if (await hasStaging(gh, site.gitRepo)) {
      throw new GitHubReadError(404, "GitHub could not compare staging with main");
    }
    return null;
  }
  const commits = numOrNull(body.ahead_by);
  if (commits === null) throw new GitHubReadError(0, "the comparison had no count");
  if (commits === 0) return null;
  const dates = arr(body.commits)
    .map((c) => str(obj(obj(c.commit).committer).date))
    .filter((d) => !Number.isNaN(Date.parse(d)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return {
    site: { name: site.name, slug: site.slug },
    repo: site.gitRepo,
    commits,
    oldestAt: dates[0] ?? null,
    changesFiles: arr(body.files).length > 0,
    compareUrl: `https://github.com/${site.gitRepo}/compare/${PRODUCTION_BRANCH}...${STAGING_BRANCH}`,
  };
}

/** The base branch's required checks, from its rulesets and from classic branch protection: a repo can use both. */
async function readRequired(gh: Client, repo: string, base: string): Promise<RequiredCheck[]> {
  assertUrlSegment("branch", base);
  const [rules, branch] = await Promise.all([
    gh.list(`repos/${repo}/rules/branches/${base}`, arr),
    gh.json(`repos/${repo}/branches/${base}`),
  ]);
  const classic = obj(obj(branch.protection).required_status_checks);
  return [
    ...rules
      .filter((r) => r.type === "required_status_checks")
      .flatMap((r) => arr(obj(r.parameters).required_status_checks))
      .map((c) => ({ context: str(c.context), appId: numOrNull(c.integration_id) })),
    ...arr(classic.checks).map((c) => ({ context: str(c.context), appId: numOrNull(c.app_id) })),
  ];
}

async function readCommit(
  gh: Client,
  repo: string,
  sha: string,
): Promise<{ runs: CheckRun[]; statuses: CommitStatus[] }> {
  const [runs, statuses] = await Promise.all([
    gh.list(`repos/${repo}/commits/${sha}/check-runs`, (b) => arr(obj(b).check_runs)),
    // The rows, never the combined `state`: that says "pending" on a commit with none.
    gh.list(`repos/${repo}/commits/${sha}/status`, (b) => arr(obj(b).statuses)),
  ]);
  return {
    runs: runs.map((r) => ({
      name: str(r.name),
      appId: numOrNull(obj(r.app).id),
      status: str(r.status),
      conclusion: str(r.conclusion) || null,
      startedAt: str(r.started_at) || null,
    })),
    statuses: statuses.map((s) => ({ context: str(s.context), state: str(s.state) })),
  };
}

/** One waiting PR in full, or null when it closed since the list was read. */
async function readRow(
  gh: Client,
  repo: string,
  site: MergeRow["site"],
  pr: ListedPr,
  verdict: Pick<MergeRow, "kind" | "held">,
  sleep: (ms: number) => Promise<void>,
): Promise<MergeRow | null> {
  const path = `repos/${repo}/pulls/${pr.number}`;
  let detail = await gh.json(path);
  if (detail.state === "open" && detail.mergeable === null) {
    await sleep(MERGEABLE_RETRY_MS);
    detail = await gh.json(path);
  }
  if (detail.state !== "open") return null;
  const headSha = str(obj(detail.head).sha);
  if (headSha === "") throw new GitHubReadError(0, "the PR had no head commit");
  assertUrlSegment("branch", pr.baseRef);

  const [commit, required, compare] = await Promise.allSettled([
    readCommit(gh, repo, headSha),
    readRequired(gh, repo, pr.baseRef),
    gh.json(`repos/${repo}/compare/${pr.baseRef}...${headSha}?per_page=1`),
  ]);
  const ci: Ci =
    commit.status === "rejected"
      ? { state: "unread", reason: why(commit.reason) }
      : required.status === "rejected"
        ? { state: "unread", reason: `${why(required.reason)} for the required checks` }
        : ciOf(
            commit.value.runs,
            commit.value.statuses,
            required.value,
            detail.mergeable_state === "clean",
          );
  const row = {
    site,
    repo,
    number: pr.number,
    url: pr.url,
    title: str(detail.title) || pr.title,
    ...verdict,
    draft: detail.draft === true,
    headSha,
    base: pr.baseRef,
    ci,
    behindBy: compare.status === "fulfilled" ? numOrNull(compare.value.behind_by) : null,
    conflicts: typeof detail.mergeable === "boolean" ? !detail.mergeable : null,
    ruleBlocks: detail.mergeable_state === "blocked",
    previewUrl:
      commit.status === "fulfilled"
        ? previewUrl(pr.number, commit.value.runs, commit.value.statuses)
        : null,
    openedAt: pr.openedAt,
  };
  return { ...row, group: groupOf(row) };
}

export async function loadMergesBoard(deps: MergesDeps): Promise<MergesBoard> {
  const gh = client(deps);
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)));
  const problems: Problem[] = [];
  const noRepo = deps.sites.filter((s) => !s.gitRepo).map((s) => s.name);
  const sites = new Map(
    deps.sites.filter((s): s is RepoSite => !!s.gitRepo).map((s) => [s.gitRepo.toLowerCase(), s]),
  );
  sites.delete(MAINTENANCE_REPO);
  const repos: Array<{ repo: string; site: RepoSite | null }> = [
    ...[...sites.values()].map((site) => ({ repo: site.gitRepo, site })),
    { repo: MAINTENANCE_REPO, site: null },
  ];
  const decisions = readDecisions(gh, deps.now, deps.memo ?? new Map(), problems);

  const rows: MergeRow[] = [];
  const ahead: AheadRow[] = [];
  let listed = 0;
  let firstFailure = "";
  await Promise.all(
    repos.map(async ({ repo, site }) => {
      const about: Problem["about"] = site === null ? "maintenance" : { slug: site.slug };
      const problem = (text: string): void => void problems.push({ about, text });
      let prs: ListedPr[];
      try {
        for (const part of repo.split("/")) assertUrlSegment("path", part);
        prs = (await gh.list(`repos/${repo}/pulls?state=open`, arr)).map(listedPr);
      } catch (err) {
        firstFailure ||= why(err);
        problem(`${repo}: ${why(err)}, so its pull requests are not known.`);
        return;
      }
      listed++;
      const named = await decisions;
      const aheadRead =
        site === null || prs.some(isPromotion)
          ? null
          : readAhead(gh, site).then(
              (row) => void (row && ahead.push(row)),
              (err) => problem(`${repo}: ${why(err)}, so staging's lead is not known.`),
            );
      await Promise.all([
        aheadRead,
        ...prs.map(async (pr) => {
          const verdict = classify(repo, pr, named);
          if (verdict === null) return;
          try {
            const where = site === null ? null : { name: site.name, slug: site.slug };
            const row = await readRow(gh, repo, where, pr, verdict, sleep);
            if (row !== null) rows.push(row);
          } catch (err) {
            problem(`${repo}#${pr.number} waits on you, but ${why(err)} reading it.`);
          }
        }),
      ]);
    }),
  );
  if (listed === 0) {
    return { kind: "unavailable", reason: `No repository could be read: ${firstFailure}.` };
  }
  return {
    kind: "ok",
    readAt: deps.now.toISOString(),
    rows: sortRows(rows),
    ahead: ahead.sort(
      (a, b) =>
        Date.parse(a.oldestAt ?? deps.now.toISOString()) -
          Date.parse(b.oldestAt ?? deps.now.toISOString()) || a.repo.localeCompare(b.repo),
    ),
    noRepo,
    problems: problems.sort((a, b) => a.text.localeCompare(b.text)),
  };
}

/** A clean board is kept this long; one with a problem, or none at all, only briefly. */
export const BOARD_TTL_MS = 3 * 60_000;
export const TROUBLED_TTL_MS = 20_000;

/** Keeps the last board in the function's memory, and lets callers that arrive together share one read. */
export function cachedBoard(load: () => Promise<MergesBoard>, clock: () => number = Date.now) {
  let held: { board: MergesBoard; until: number } | null = null;
  let flying: Promise<MergesBoard> | null = null;
  return (): Promise<MergesBoard> => {
    if (held !== null && clock() < held.until) return Promise.resolve(held.board);
    flying ??= load()
      .then((board) => {
        const clean = board.kind === "ok" && board.problems.length === 0;
        held = { board, until: clock() + (clean ? BOARD_TTL_MS : TROUBLED_TTL_MS) };
        return board;
      })
      .finally(() => {
        flying = null;
      });
    return flying;
  };
}
