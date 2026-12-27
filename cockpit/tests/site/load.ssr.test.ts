import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../../../src/db/client.js";
import { loadCockpitSnapshot } from "../../../src/dashboard/snapshot.js";
import type { CockpitSnapshot } from "../../../src/dashboard/snapshot-views.js";
import type { SnapshotData } from "../../src/lib/snapshot.js";
import { load } from "../../src/routes/s/[slug]/+page.js";

/** The /s/[slug] load, run on a snapshot of a site whose stored slug is not the slug of
 *  its name (a rename leaves `sites.slug` behind, #1887). Its links must use the stored
 *  slug, since the endpoints look the site up by it. */
const NOW = new Date("2026-11-01T18:00:00.000Z");
const BASE = "https://dash.example";
const FRESH = "2026-11-01T06:30:00.000Z";

let dir: string;
let db: Db;
let snapshot: CockpitSnapshot;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "site-load-"));
  db = await openDb({ url: `file:${join(dir, "db.sqlite")}` });
  await db
    .insertInto("sites")
    .values({
      id: "recR",
      slug: "acme-renamed",
      name: "Acme Co",
      url: "https://acme.example.com",
      status: "maintained",
      git_repo: "https://github.com/reddoorla/acme-co",
    } as never)
    .execute();
  await db
    .insertInto("site_health")
    .values({
      site_id: "recR",
      // A failing link check, so the alarm offers a Re-test.
      links_ok: 0,
      broken_links: 2,
      browser_checked_at: FRESH,
      cert_days_remaining: 20,
      domain_checked_at: FRESH,
    } as never)
    .execute();
  snapshot = structuredClone(await loadCockpitSnapshot(db, NOW, BASE));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("/s/[slug] load, stored slug differs from the name slug", () => {
  it("builds the details, re-test and trigger-renovate URLs from the stored slug", async () => {
    const parent = async (): Promise<SnapshotData> => ({
      snapshot,
      failure: null,
      clockOffsetMs: NOW.getTime() - Date.now(),
    });
    const data = (await load({ parent, params: { slug: "acme-renamed" } } as never)) as {
      view: {
        details: { url: string; triggerUrl: string | null };
        alarm: { retest: { url: string } | null } | null;
      };
    };
    expect(data.view.details.url).toBe("/api/sites/acme-renamed/details");
    expect(data.view.details.triggerUrl).toBe("/api/sites/acme-renamed/trigger-renovate");
    expect(data.view.alarm?.retest?.url).toBe("/api/sites/acme-renamed/retest");
  });
});
