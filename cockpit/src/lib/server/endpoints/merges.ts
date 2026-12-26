import { requireOperator, denialResponse } from "../../../../../src/dashboard/index.js";
import {
  cachedBoard,
  loadMergesBoard,
  type DecisionMemo,
  type RosterSite,
} from "../../../../../src/dashboard/merges-source.js";
import type { MergesBoard } from "../../../../../src/dashboard/merges.js";
import { mintReadToken, ReadAppError } from "../../../../../src/dashboard/read-app-token.js";
import { openDb, readDbConfig } from "../../../../../src/db/client.js";
import { listSites, listSiteSlugs } from "../../../../../src/db/fleet-state.js";

/**
 * `GET /api/merges`: the pull requests that wait on the operator, and each site
 * whose `staging` is ahead with no promotion open. Read from GitHub with the
 * dashboard's read-only App, never `GH_TOKEN` (the operator, 2026-12-26), and
 * kept in this function's memory for three minutes. An endpoint and not a page
 * load, so no page waits on GitHub. It only reads.
 */
const ORG = "reddoorla";
/** GitHub's tokens last an hour; one this close to its end is replaced. */
const TOKEN_MARGIN_MS = 5 * 60_000;
const memo: DecisionMemo = new Map();
let token: { token: string; expiresAt: number } | null = null;

const timed: typeof fetch = (input, init) =>
  fetch(input, { ...init, signal: AbortSignal.timeout(5_000) });

async function roster(): Promise<RosterSite[]> {
  const db = await openDb(readDbConfig());
  const [sites, slugs] = await Promise.all([listSites(db), listSiteSlugs(db)]);
  // The stored slug is what `/s/<slug>` matches; a renamed site keeps it.
  const slugById = new Map(slugs.map((r) => [r.id, r.slug]));
  return sites.map((s) => ({
    name: s.name,
    slug: slugById.get(s.id) ?? "",
    gitRepo: s.gitRepo?.trim() || null,
  }));
}

async function read(): Promise<MergesBoard> {
  try {
    const now = new Date();
    if (token === null || token.expiresAt - TOKEN_MARGIN_MS <= now.getTime()) {
      token = await mintReadToken({ env: process.env, org: ORG, fetch: timed, now });
    }
    let sites: RosterSite[];
    try {
      sites = await roster();
    } catch (err) {
      console.error(`[merges] site list failed: ${err instanceof Error ? err.name : "unknown"}`);
      return { kind: "unavailable", reason: "The list of sites could not be read from the store." };
    }
    const board = await loadMergesBoard({ token: token.token, sites, now, memo });
    // A token GitHub stopped taking (a new key, a changed App) is not kept for its hour.
    if (board.kind === "unavailable") token = null;
    return board;
  } catch (err) {
    token = null;
    if (err instanceof ReadAppError) return { kind: "unavailable", reason: err.message };
    console.error(`[merges] read failed: ${err instanceof Error ? err.name : "unknown"}`);
    return { kind: "unavailable", reason: "Reading GitHub failed." };
  }
}

const board = cachedBoard(read);

export default async (req: Request): Promise<Response> => {
  if (req.method !== "GET") {
    return Response.json({ ok: false, error: "method-not-allowed" }, { status: 405 });
  }
  const auth = requireOperator(req, { wants: "json" });
  if (!auth.ok) return denialResponse(auth.denial);
  return Response.json(await board(), {
    status: 200,
    headers: { "cache-control": "private, no-store" },
  });
};
