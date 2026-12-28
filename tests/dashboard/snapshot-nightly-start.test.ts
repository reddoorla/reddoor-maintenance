import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { openDb, type Db } from "../../src/db/client.js";
import { recordNightlyStart } from "../../src/fleet-daily/start.js";
import { loadCockpitSnapshot } from "../../src/dashboard/snapshot.js";

/**
 * #2087: the snapshot carries the newest night's recorded run start, so the nightly bar can
 * read it. A real file database, as the cockpit has in production.
 */
const NOW = new Date("2026-12-27T03:00:00.000Z");

describe("loadCockpitSnapshot — the nightly run's recorded start (#2087)", () => {
  let dir: string;
  let db: Db;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "snapshot-start-"));
    db = await openDb({ url: `file:${join(dir, "fleet.db")}` });
  });
  afterEach(async () => {
    await db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is null before any start is recorded, with no gap", async () => {
    const snap = await loadCockpitSnapshot(db, NOW, "https://dash");
    expect(snap.nightlyStart).toBeNull();
    expect(snap.gaps).toEqual([]);
  });

  it("with the record unreadable, still loads: no start, and the gap is named", async () => {
    await sql`DROP TABLE nightly_starts`.execute(db);
    const snap = await loadCockpitSnapshot(db, NOW, "https://dash");
    expect(snap.nightlyStart).toBeNull();
    expect(snap.gaps).toEqual(["fleet-daily"]);
  });

  it("carries the newest night's night and start", async () => {
    await recordNightlyStart(db, { startedAt: "2026-12-27T02:17:00Z", runId: 5 });
    const snap = await loadCockpitSnapshot(db, NOW, "https://dash");
    expect(snap.nightlyStart).toEqual({
      night: "2026-12-25",
      startedAt: "2026-12-27T02:17:00.000Z",
    });
  });
});
