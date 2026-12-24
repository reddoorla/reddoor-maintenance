import { openDb, readDbConfig, type Db } from "../db/client.js";
import { recordFleetEvent, pruneFleetEvents, type FleetEvent } from "../db/fleet-events.js";

/** How long an event is kept. A client report counts the events of its own period,
 *  up to a year for a Yearly site; the rest is slack for a cycle that sends late. It
 *  was 30 days, a third of a quarterly period. Readers that want less pass `sinceIso`. */
const RETENTION_MS = 400 * 24 * 60 * 60 * 1000;

/** Persist a batch of fleet events + prune those past retention — best-effort.
 *  Opens its OWN libSQL connection.
 *  A missing TURSO_* (creds not yet added to the workflow) or any write error is
 *  swallowed with a console.error: recording fleet activity must NEVER fail the
 *  sweep that produced it. The feed ships dark until the creds are present.
 *  `open` is injectable for tests. */
export async function recordFleetEventsBestEffort(
  events: FleetEvent[],
  now: Date,
  open: () => Promise<Db> = () => openDb(readDbConfig()),
): Promise<void> {
  await recordFleetEventsReporting(events, now, open);
}

/** The same best-effort write, reporting whether the events were written: true when
 *  every event was (or there was none), false when the open, a write or the lookup
 *  failed (the reason is on stderr). A failed prune still counts as written. */
export async function recordFleetEventsReporting(
  events: FleetEvent[],
  now: Date,
  open: () => Promise<Db> = () => openDb(readDbConfig()),
): Promise<boolean> {
  if (events.length === 0) return true;
  let db: Db;
  try {
    db = await open();
  } catch (e) {
    console.error(`[fleet-events] skipped ${events.length} event(s): no libSQL (${String(e)})`);
    return false;
  }
  try {
    for (const e of events) await recordFleetEvent(db, e);
  } catch (e) {
    console.error(`[fleet-events] write failed: ${String(e)}`);
    return false; // no point pruning over the same broken connection
  }
  // Prune failures get their own greppable label — a recurring prune failure
  // (table growing unbounded) must be distinguishable from a write failure.
  try {
    await pruneFleetEvents(db, new Date(now.getTime() - RETENTION_MS).toISOString());
  } catch (e) {
    console.error(`[fleet-events] prune failed: ${String(e)}`);
  }
  return true; // the events are written; a failed prune does not un-record them
}
