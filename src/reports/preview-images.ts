import { siteSlug } from "../fleet/site-row.js";

/**
 * The dashboard preview's images (2026-12-16).
 *
 * A stored report body is the email's HTML, so its images are inline
 * attachments addressed as `cid:` URLs: the header as `cid:<slug>-header` and
 * the checklist tick as `cid:rd-check-png`. The send attaches the bytes; a
 * browser has no attachments and cannot load a `cid:` URL, so the preview
 * showed broken images. The preview endpoint rewrites each known `cid:` to a
 * `data:` URI of the bytes the send attaches and leaves the stored body, and
 * the sent email, as they are.
 *
 * Pure and sharp-free on purpose: it runs in the dashboard function, which
 * bundles no sharp.
 */

/** The `cid:` the send gives a site's header image (render-from-row, draft). */
export function headerCidFor(siteName: string): string {
  return `${siteSlug(siteName)}-header`;
}

/** A `data:` URI of raw bytes. */
export function dataUri(contentType: string, bytes: Uint8Array): string {
  return `data:${contentType};base64,${Buffer.from(bytes).toString("base64")}`;
}

/** A `cid:` reference: the scheme, then the id up to the attribute's end. An
 *  id is matched whole, so `cid:a-header` never matches inside
 *  `cid:a-header2`. */
const CID_REF = /cid:([^"'\s()<>]+)/g;

/**
 * The header ids a stored body references: each `cid:` id ending in `-header`
 * (one per body; {@link headerCidFor}). Read from the body, not derived from the
 * site's name now, so a site renamed after its body was stored, or a body whose
 * site row is gone, still gets its header.
 */
export function headerCidsIn(html: string): string[] {
  const ids = new Set<string>();
  for (const m of html.matchAll(CID_REF)) {
    const id = m[1]!;
    if (id.endsWith("-header")) ids.add(id);
  }
  return [...ids];
}

/**
 * Replace each `cid:<id>` whose id is in `sources` with its URL. A `cid:` with
 * no source is left exactly as it is (a broken image, as before), never
 * dropped or failed.
 */
export function resolvePreviewImages(html: string, sources: ReadonlyMap<string, string>): string {
  return html.replace(CID_REF, (ref, id: string) => sources.get(id) ?? ref);
}
