import { describe, it, expect } from "vitest";
import { openDb } from "../../src/db/client.js";
import type { RawRecord } from "../../src/db/field-map.js";
import { storeHeaderImage, loadHeaderImage } from "../../src/db/header-images.js";
import { getSiteBySlug, mirrorSiteInsert } from "../../src/db/fleet-state.js";

const NOW = new Date("2026-08-24T12:00:00.000Z");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

const site = (id: string, name: string): RawRecord => ({ id, fields: { Name: name } });

async function seeded(rec: RawRecord) {
  const db = await openDb({ url: ":memory:" });
  await mirrorSiteInsert(db, rec, NOW.toISOString());
  return db;
}

describe("storeHeaderImage + the read layer", () => {
  it("a stored image reads back through headerImage (filename + type; url is the row itself)", async () => {
    const db = await seeded(site("recA", "Acme"));
    await storeHeaderImage(db, "recA", {
      bytes: PNG,
      filename: "acme.jpg",
      contentType: "image/jpeg",
      generatedAt: "2026-08-24T12:00:00.000Z",
    });
    const row = await getSiteBySlug(db, "acme");
    expect(row?.headerImage).toEqual({ url: "", filename: "acme.jpg", type: "image/jpeg" });
    const stored = await db.selectFrom("sites").select("header_image").executeTakeFirst();
    expect(new Uint8Array(stored!.header_image as Uint8Array)).toEqual(PNG);
  });

  it("a re-mirror never wipes the stored image (D5 held end-to-end)", async () => {
    const db = await seeded(site("recA", "Acme"));
    await storeHeaderImage(db, "recA", {
      bytes: PNG,
      filename: "acme.jpg",
      contentType: "image/jpeg",
      generatedAt: null,
    });
    await mirrorSiteInsert(db, site("recA", "Acme"), NOW.toISOString());
    expect((await getSiteBySlug(db, "acme"))?.headerImage).toEqual({
      url: "",
      filename: "acme.jpg",
      type: "image/jpeg",
    });
    // The metadata surviving is not the image surviving: the bytes must too.
    expect(await loadHeaderImage(db, "recA")).toEqual({
      bytes: PNG,
      filename: "acme.jpg",
      contentType: "image/jpeg",
      generatedAt: null,
    });
  });
});

/**
 * The reader half of D5: reading back the BLOB `storeHeaderImage` writes.
 *
 * Deliberately a separate query from the site read: `getSiteBySlug` excludes the
 * BLOB on purpose (it is 0.6–0.8 MB per site in production, and a selectAll
 * would haul megabytes into every dashboard GET and every form ingest). Reading
 * the bytes has to be an explicit, per-site act.
 */
describe("loadHeaderImage", () => {
  it("reads back exactly what storeHeaderImage wrote", async () => {
    const db = await seeded(site("recA", "Acme"));
    await storeHeaderImage(db, "recA", {
      bytes: PNG,
      filename: "acme.jpg",
      contentType: "image/jpeg",
      generatedAt: "2026-08-24T12:00:00.000Z",
    });

    const got = await loadHeaderImage(db, "recA");
    expect(got).not.toBeNull();
    expect(new Uint8Array(got!.bytes)).toEqual(PNG);
    expect(got!.filename).toBe("acme.jpg");
    expect(got!.contentType).toBe("image/jpeg");
  });

  it.each([
    ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d]],
    ["image/jpeg", [0xff, 0xd8, 0xff, 0xe0]],
    ["image/gif", [0x47, 0x49, 0x46, 0x38, 0x39]],
    ["image/webp", [0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]],
    ["application/octet-stream", [0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x41, 0x56, 0x45]],
  ])("an image stored with no type is read as %s from its first bytes (#2407)", async (type, b) => {
    const db = await seeded(site("recA", "Acme"));
    await db
      .updateTable("sites")
      .set({ header_image: new Uint8Array(b), header_image_type: null })
      .where("id", "=", "recA")
      .execute();
    expect((await loadHeaderImage(db, "recA"))?.contentType).toBe(type);
  });

  it("returns null for a site with no stored image", async () => {
    const db = await seeded(site("recA", "Acme"));
    expect(await loadHeaderImage(db, "recA")).toBeNull();
  });

  it("returns null for an unknown site id rather than throwing", async () => {
    const db = await seeded(site("recA", "Acme"));
    expect(await loadHeaderImage(db, "recNOPE")).toBeNull();
  });

  it("returns null for a ZERO-LENGTH blob, not just a null one", async () => {
    // The two half-written shapes are different rows in the database and only
    // one of them is a NULL. A failed or truncated store leaves an empty buffer,
    // which `!bytes` does not catch — mutation-testing the null check is what
    // surfaced that the sibling test below never exercised this branch.
    const db = await seeded(site("recA", "Acme"));
    await storeHeaderImage(db, "recA", {
      bytes: new Uint8Array([]),
      filename: "acme.jpg",
      contentType: "image/jpeg",
      generatedAt: null,
    });
    expect(await loadHeaderImage(db, "recA")).toBeNull();
  });

  it("returns null when metadata is present and the BLOB column is NULL", async () => {
    // A half-written row must not read as usable: handing a consumer an empty
    // buffer with a filename would produce a report with a broken header rather
    // than a loud "no header image" failure.
    const db = await seeded(site("recA", "Acme"));
    await db
      .updateTable("sites")
      .set({ header_image_filename: "acme.jpg", header_image_type: "image/jpeg" })
      .where("id", "=", "recA")
      .execute();
    expect(await loadHeaderImage(db, "recA")).toBeNull();
  });
});

describe("storeHeaderImage clears the stored preview header (2026-12-16)", () => {
  // A report's preview header is made from the plate; the send renders from the
  // plate stored at send time. A new plate must not leave an old header showing.
  const report = (id: string, siteId: string, over: Record<string, unknown> = {}) => ({
    id,
    site_id: siteId,
    report_type: "Maintenance",
    draft_ready: 1,
    approved_to_send: 0,
    send_override: 0,
    rendered_html: "<p>b</p>",
    preview_header: new Uint8Array([7]),
    ...over,
  });
  const headerOf = async (db: Awaited<ReturnType<typeof seeded>>, id: string) => {
    const r = await db
      .selectFrom("reports")
      .select("preview_header")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return r.preview_header === null ? null : [...new Uint8Array(r.preview_header)];
  };

  it("clears it on the site's unsent reports, keeps a sent one's and another site's", async () => {
    const db = await seeded(site("recA", "Acme"));
    await mirrorSiteInsert(db, site("recB", "Beta"), NOW.toISOString());
    await db
      .insertInto("reports")
      .values([
        report("rUnsent", "recA"),
        report("rSent", "recA", { sent_at: "2026-08-01T00:00:00.000Z" }),
        report("rOther", "recB"),
      ] as never)
      .execute();
    await storeHeaderImage(db, "recA", {
      bytes: PNG,
      filename: "a.png",
      contentType: "image/png",
      generatedAt: null,
    });
    expect(await headerOf(db, "rUnsent")).toBeNull();
    expect(await headerOf(db, "rSent")).toEqual([7]);
    expect(await headerOf(db, "rOther")).toEqual([7]);
  });
});
