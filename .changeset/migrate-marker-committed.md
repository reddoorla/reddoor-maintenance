---
"@reddoorla/maintenance": patch
---

Several processes migrating one local database file at once no longer lose a migration marker, or report the same migration as run twice. After `SQLITE_BUSY` the local-file driver could hand back a row it never committed; migrations now write in a way that commits or throws, and report only the markers that were stored as their own. A local-file connection also waits up to a second for a lock, so one process no longer shuts the others out with "database is locked".
