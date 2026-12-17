import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 2026-12-16: the report preview shows the images a browser cannot load from a
 * stored body (`cid:` attachments). Nothing is mocked: the handler opens a real
 * libSQL file database, as report-commentary-turso.test.ts does, with
 * TURSO_DATABASE_URL overwritten and TURSO_AUTH_TOKEN deleted so a shell with
 * real credentials can never point it at production.
 */

import reportPreview from "../../cockpit/src/lib/server/endpoints/report-preview.js";
import { openDb, type Db } from "../../src/db/client.js";
import { mirrorSiteInsert, getReportHtml } from "../../src/db/fleet-state.js";
import { storeHeaderImage } from "../../src/db/header-images.js";
import { loadBundledImages } from "../../src/reports/maintenance-email/assets/index.js";

const AUTH = "Basic " + Buffer.from("op:s3cret").toString("base64");
const DIR = mkdtempSync(join(tmpdir(), "report-preview-images-"));
let dbSeq = 0;
let db: Db;

const SITE = "recJJ";
const REPORT = "report_01MA0JGV5Z026RR17MMRTX9AZE";
const PLATE = new Uint8Array([0xff, 0xd8, 0xff, 0x01, 0x02]);
const PREPARED = new Uint8Array([0xff, 0xd8, 0xff, 0x09]);
const BODY =
  '<img src="cid:julia-johnson-header" alt="Julia Johnson"><img src="cid:rd-check-png" alt="✓"><img src="cid:somebody-else">';

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

async function get(id: string, headers: Record<string, string> = { authorization: AUTH }) {
  const req = new Request(`https://x/api/reports/${id}/preview`, { headers });
  // @ts-expect-error — minimal Netlify Context (only params are read)
  return reportPreview(req, { params: { id } });
}

async function seedReport(over: Record<string, unknown> = {}) {
  await db
    .insertInto("reports")
    .values({
      id: REPORT,
      site_id: SITE,
      report_id: "jj-launch",
      report_type: "Launch",
      draft_ready: 1,
      approved_to_send: 0,
      send_override: 0,
      rendered_html: BODY,
      ...over,
    } as never)
    .execute();
}

const ORIGINAL_ENV = { ...process.env };

beforeEach(async () => {
  process.env = { ...ORIGINAL_ENV };
  process.env.DASHBOARD_PASSWORD = "s3cret";
  delete process.env.TURSO_AUTH_TOKEN;
  const url = `file:${join(DIR, `db-${++dbSeq}.sqlite`)}`;
  process.env.TURSO_DATABASE_URL = url;
  db = await openDb({ url });
  await mirrorSiteInsert(
    db,
    { id: SITE, fields: { Name: "Julia Johnson", Status: "launching", url: "https://jj.example" } },
    "2026-12-01T00:00:00.000Z",
  );
  await storeHeaderImage(db, SITE, {
    bytes: PLATE,
    filename: "jjHeader.jpg",
    contentType: "image/jpeg",
    generatedAt: null,
  });
});

afterEach(async () => {
  await db.destroy();
  process.env = { ...ORIGINAL_ENV };
});

afterAll(() => rmSync(DIR, { recursive: true, force: true }));

describe("report preview images", () => {
  it("serves the stored header and the send's check as data: URIs, leaving no known cid", async () => {
    await seedReport({ preview_header: PREPARED });
    const res = await get(REPORT);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`src="data:image/jpeg;base64,${b64(PREPARED)}"`);
    const check = (await loadBundledImages()).check;
    // The very bytes the send attaches as rd-check-png.
    expect(html).toContain(`src="data:image/png;base64,${b64(check.bytes)}"`);
    expect(html).not.toContain("cid:julia-johnson-header");
    expect(html).not.toContain("cid:rd-check-png");
    // An id the preview has no image for is left alone, not dropped.
    expect(html).toContain('src="cid:somebody-else"');
  });

  it("falls back to the site's plate for a body stored before its header was", async () => {
    await seedReport();
    const html = await (await get(REPORT)).text();
    expect(html).toContain(`src="data:image/jpeg;base64,${b64(PLATE)}"`);
    expect(html).not.toContain("cid:julia-johnson-header");
  });

  it("leaves the header cid when the site has no plate either", async () => {
    await db.updateTable("sites").set({ header_image: null }).where("id", "=", SITE).execute();
    await seedReport();
    const html = await (await get(REPORT)).text();
    expect(html).toContain('src="cid:julia-johnson-header"');
    expect(html).not.toContain("cid:rd-check-png");
  });

  it("finds the header by the body's own cid after the site is renamed", async () => {
    await seedReport({ preview_header: PREPARED });
    await db
      .updateTable("sites")
      .set({ name: "Julia Johnson Productions" })
      .where("id", "=", SITE)
      .execute();
    const html = await (await get(REPORT)).text();
    expect(html).toContain(`src="data:image/jpeg;base64,${b64(PREPARED)}"`);
    expect(html).not.toContain("cid:julia-johnson-header");
  });

  it("serves a stored header even when the site row is gone", async () => {
    await seedReport({ preview_header: PREPARED, site_id: "recGONE" });
    const html = await (await get(REPORT)).text();
    expect(html).toContain(`src="data:image/jpeg;base64,${b64(PREPARED)}"`);
  });

  it("does not change the stored body", async () => {
    await seedReport({ preview_header: PREPARED });
    await get(REPORT);
    expect((await getReportHtml(db, REPORT))?.html).toBe(BODY);
  });

  it("keeps no-store and noindex", async () => {
    await seedReport({ preview_header: PREPARED });
    const res = await get(REPORT);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  it("still refuses a visitor without the operator's sign-in, before any read", async () => {
    await seedReport({ preview_header: PREPARED });
    const res = await get(REPORT, {});
    expect(res.status).not.toBe(200);
    expect(await res.text()).not.toContain("data:image");
  });
});
