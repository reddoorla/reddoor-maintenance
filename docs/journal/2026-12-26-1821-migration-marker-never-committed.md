# 2026-12-26: a migration marker could be reported and never committed

Landed in reddoorla/reddoor-maintenance (this PR), for the last box of #1822: `tests/db/migrate-processes.test.ts` failed once in CI with two processes reporting the same migration.

**The cause is the local-file driver, not the race.** `@libsql/client` 0.8.1 never resets a prepared statement that met `SQLITE_BUSY`; it stays active until it is garbage-collected. SQLite defers autocommit while another write statement is active on the connection. So the retry's `INSERT … RETURNING id` returned its row and never committed, the row vanished when that process exited, and the next process recorded and reported the marker again. It is worse than a wrong report: migrations the first process ran afterwards on that connection were lost too.

**Reading the row back does not detect it.** The same client sees its own uncommitted row. The write itself has to change, and `executeMultiple` finalizes its statements, so it commits or throws. One read at the end then finds the markers that carry this client's `applied_at`, which now has nine extra digits so that two clients in one millisecond differ. No schema change, and an open with nothing pending costs what it did.

**Measured** with six processes looping over one file on a loaded 4-core machine (load average 17 to 33). Before, rounds with a double report: 0 of 115 with one migration pending (the test's own shape), 8 of 116 with 40 pending, and 2 of 70 with 10 pending in WAL; 5 and 2 of those rounds also ended with markers missing. After: 0 of 336, 0 of 120 and 0 of 181, with none missing. The race was therefore not reproduced in the test's exact shape; the same symptom with one migration pending is now a deterministic test that holds a real lock.

**Belief corrected**: `busy.ts` said a caller that needs to know whether its statement wrote should read `RETURNING`. After a BUSY that is wrong on a local file.

**Not fixed here**: `healCockpitVersion` and the two prospect-audit reservations still retry through `execute`. A refused SELECT leaks in the same way; its later writes commit, but they can keep a lock or meet `SQLITE_LOCKED` (1 of 106 rounds with four processes and 75 migrations pending). Production talks to Turso over HTTP and has none of this.

Usage: see ledger, session_013FT5PBnhxfAawUbij3fMTC
