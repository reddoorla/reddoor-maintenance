/** Header images live in Turso `sites.header_image*` (#539, design D5).
 *
 *  - `storeHeaderImage` — the shared write, used by `header-image --write-back`
 *    and by the draft-time refresh. It also clears the stored preview header
 *    of the site's unsent reports, which was made from the old plate.
 *  - `loadHeaderImage` — the reader the send and the re-render use.
 */
import type { Db } from "./client.js";

export type StoredHeaderImage = {
  bytes: Uint8Array;
  filename: string;
  contentType: string;
  /** The generator's stamp; null for a backfilled copy (a backfill is not a
   *  generation — the column keeps meaning "when the generator made it"). */
  generatedAt: string | null;
};

export async function storeHeaderImage(
  db: Db,
  siteId: string,
  image: StoredHeaderImage,
): Promise<void> {
  await db
    .updateTable("sites")
    .set({
      header_image: image.bytes,
      header_image_filename: image.filename,
      header_image_type: image.contentType,
      header_image_generated_at: image.generatedAt,
    })
    .where("id", "=", siteId)
    .execute();
  // A report's stored preview header (0068) was made from the plate it replaces,
  // and the send renders from the plate stored at send time. Clear it on the
  // site's unsent reports, so their preview falls back to this plate rather than
  // show a header the send will not attach; the next draft or Refresh preview
  // stores the exact one again, and a render that was under way stores none
  // (`headerOfCurrentPlate` in fleet-state.ts). The send stores the header it
  // attached, so a sent report keeps its own (#2407).
  await db
    .updateTable("reports")
    .set({ preview_header: null })
    .where("site_id", "=", siteId)
    .where("sent_at", "is", null)
    .where("preview_header", "is not", null)
    .execute();
}

/** The type of an image stored without one, from its first bytes: a browser shows
 *  no `application/octet-stream` picture (#2407). */
function sniffImageType(b: Uint8Array): string {
  const starts = (...sig: number[]) => sig.every((x, i) => b[i] === x);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && String.fromCharCode(...b.slice(8, 12)) === "WEBP")
    return "image/webp";
  return "application/octet-stream";
}

/**
 * Read one site's stored header image back.
 *
 * A SEPARATE query from the site read, deliberately. `getSiteBySlug` excludes
 * the BLOB on purpose — it is 0.6–0.8 MB per site in production, so a selectAll
 * would haul megabytes into every dashboard GET and every form ingest — which
 * means reading the bytes has to be an explicit, per-site act rather than a
 * field that arrives for free.
 *
 * Null when the site has no image, when the id is unknown, and when the
 * metadata is present but the BLOB is not: handing a consumer an empty buffer
 * with a filename would render a report with a broken header instead of failing
 * loudly with "no header image".
 */
export async function loadHeaderImage(db: Db, siteId: string): Promise<StoredHeaderImage | null> {
  const row = await db
    .selectFrom("sites")
    .select([
      "header_image",
      "header_image_filename",
      "header_image_type",
      "header_image_generated_at",
    ])
    .where("id", "=", siteId)
    .executeTakeFirst();
  if (!row) return null;
  // Normalize BEFORE measuring. libSQL can hand the BLOB back as an ArrayBuffer
  // rather than a Uint8Array, and an ArrayBuffer has `byteLength`, not `length` —
  // so a naive `bytes.length === 0` compares `undefined` to 0, passes, and lets a
  // zero-length image through as if it were real. Mutation-testing the null check
  // is what exposed that; the guard did not do what its own name said.
  const raw = row.header_image;
  if (raw === null || raw === undefined) return null;
  // `raw` is a Uint8Array on some drivers and an ArrayBuffer on others; the
  // Uint8Array constructor accepts either, but the two do not share a TS type.
  const bytes = new Uint8Array(raw as unknown as ArrayBufferLike);
  if (bytes.length === 0) return null;

  return {
    bytes,
    filename: row.header_image_filename ?? "header-image",
    contentType: row.header_image_type ?? sniffImageType(bytes),
    generatedAt: row.header_image_generated_at ?? null,
  };
}
