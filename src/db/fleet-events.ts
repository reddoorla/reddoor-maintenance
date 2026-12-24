import type { Selectable } from "kysely";
import type { Db } from "./client.js";
import type { FleetEventsTable } from "./schema.js";
import { countWorkDone, WORK_DONE_EVENTS, type WorkDone } from "../reports/work-done.js";

export type FleetEventType =
  | "pr_automerged"
  | "vuln_cleared"
  | "ci_recovered"
  | "site_launched"
  | "fleet_swept"
  | "cert_renewed"
  | "report_sent_with_override"
  | "backup_verified"
  | "site_deployed"
  | "prismic_sync_opened";

/** One recorded fleet activity event. `id` is deterministic (see the detectors)
 *  so re-runs INSERT OR IGNORE without duplicating. `siteId`/`siteName` are null
 *  for fleet-wide rollups; `data` is optional structured detail (e.g. the PR url). */
export type FleetEvent = {
  id: string;
  ts: string;
  type: FleetEventType;
  siteId: string | null;
  siteName: string | null;
  summary: string;
  data: unknown | null;
};

/** Tolerant JSON parse for the stored `data` column — a malformed value (should
 *  never happen, we wrote it) degrades to null rather than throwing the read. */
function parseData(raw: string | null): unknown | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function rowToEvent(r: Selectable<FleetEventsTable>): FleetEvent {
  return {
    id: r.id,
    ts: r.ts,
    type: r.type as FleetEventType,
    siteId: r.site_id,
    siteName: r.site_name,
    summary: r.summary,
    data: parseData(r.data),
  };
}

/** Idempotent append: INSERT OR IGNORE on the deterministic primary key, so an
 *  overlapping/re-run sweep never duplicates an event. The first write wins. */
export async function recordFleetEvent(db: Db, e: FleetEvent): Promise<void> {
  await db
    .insertInto("fleet_events")
    .values({
      id: e.id,
      ts: e.ts,
      type: e.type,
      site_id: e.siteId,
      site_name: e.siteName,
      summary: e.summary,
      data: e.data == null ? null : JSON.stringify(e.data),
      created_at: new Date().toISOString(),
    })
    .onConflict((oc) => oc.column("id").doNothing())
    .execute();
}

/** Recent events at/after `sinceIso`, newest-first, capped at `limit`. `excludeTypes`
 *  leaves those types out in the query, before the cap, so they cannot fill it (the
 *  Lately feed leaves out `fleet_swept`, P1-87 PR 4). `types` reads only those types,
 *  in the query too (the feed's deploys are read on their own, P1-87 PR 9); an empty
 *  `types` allows none, so it reads nothing. */
export async function listFleetEvents(
  db: Db,
  opts: {
    sinceIso: string;
    limit: number;
    excludeTypes?: readonly FleetEventType[];
    types?: readonly FleetEventType[];
  },
): Promise<FleetEvent[]> {
  if (opts.types && opts.types.length === 0) return [];
  let q = db.selectFrom("fleet_events").selectAll().where("ts", ">=", opts.sinceIso);
  if (opts.excludeTypes && opts.excludeTypes.length > 0)
    q = q.where("type", "not in", [...opts.excludeTypes]);
  if (opts.types) q = q.where("type", "in", [...opts.types]);
  const rows = await q.orderBy("ts", "desc").limit(opts.limit).execute();
  return rows.map(rowToEvent);
}

/** Retention prune: delete events strictly older than `beforeIso`. */
export async function pruneFleetEvents(db: Db, beforeIso: string): Promise<void> {
  await db.deleteFrom("fleet_events").where("ts", "<", beforeIso).execute();
}

/** R22: the work done on one site between two days (`YYYY-MM-DD`, both included). */
export async function workDoneForSite(
  db: Db,
  siteId: string,
  start: string,
  end: string,
): Promise<WorkDone> {
  const oldest = await db
    .selectFrom("fleet_events")
    .select((eb) => eb.fn.min("ts").as("ts"))
    .executeTakeFirst();
  const rows = await db
    .selectFrom("fleet_events")
    .selectAll()
    .where("ts", ">=", start)
    .where("site_id", "=", siteId)
    .where("type", "in", [...WORK_DONE_EVENTS])
    .execute();
  return countWorkDone(rows.map(rowToEvent), { start, end }, oldest?.ts ?? null);
}
