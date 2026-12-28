import type { Db } from "../db/client.js";

/** A lead reader over the real store, on its own connection, for a read-only
 *  preview or the selftest. `close` ends the connection. */
export type LeadReader = {
  read: (site: { id: string; url: string }) => Promise<string[]>;
  close: () => Promise<void>;
};

/** Open a {@link LeadReader} from the environment's Turso settings. Null when they
 *  are missing or the store cannot be opened, so the caller renders without a
 *  LEADS block rather than failing. Opening runs the store's idempotent migrations
 *  once per process; the reader itself only reads. */
export async function openLeadReader(): Promise<LeadReader | null> {
  const { openDb, readDbConfig } = await import("../db/client.js");
  const { listLeadTimestampsForSite } = await import("../db/submissions.js");
  let db: Db;
  try {
    db = await openDb(readDbConfig());
  } catch (e) {
    console.warn(`⚠ leads skipped: ${(e as Error).message}`);
    return null;
  }
  return {
    read: (site) => listLeadTimestampsForSite(db, site),
    close: () => db.destroy(),
  };
}
