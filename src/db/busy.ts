/** Attempts `retryOnBusy` makes before letting SQLITE_BUSY through. */
export const BUSY_ATTEMPTS = 8;

/** SQLite's "another writer holds the lock" — including the WAL form, where a
 *  writer's snapshot went stale — as libSQL reports it. */
export function isBusy(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code.startsWith("SQLITE_BUSY")) return true;
  return err instanceof Error && /SQLITE_BUSY|database is locked/i.test(err.message);
}

/**
 * Run a statement, retrying while the database says it is busy.
 *
 * SQLITE_BUSY is how SQLite refuses the SECOND of two concurrent writers
 * rather than letting it write on a stale read — the atomicity working, and it
 * arrives exactly when a burst does. Retried, the statement re-reads and gets
 * a real answer. Any other error throws at once, and BUSY itself throws after
 * `attempts` tries. Only for statements that are safe to run again: a retry
 * re-runs all of `run`.
 *
 * On the local-file driver (`@libsql/client` 0.8), a WRITE sent with `execute`
 * is not safe to retry on the same client: a prepared statement that met BUSY is
 * not reset until it is garbage-collected, and SQLite defers autocommit while it
 * is active. The retry then returns its `RETURNING` row, and the same client
 * reads the row back, but it never commits (#1822). Send the write with
 * `executeMultiple`, which finalizes its statements. HTTP clients are unaffected.
 * `healCockpitVersion` and `prospect-audits.ts` still retry such writes.
 */
export async function retryOnBusy<T>(
  run: () => Promise<T>,
  attempts: number = BUSY_ATTEMPTS,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (!isBusy(err) || attempt >= attempts) throw err;
      await new Promise((r) => setTimeout(r, attempt * 25 + Math.random() * 25));
    }
  }
}
