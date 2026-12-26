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

/** A `cid:` a browser loads: the `src` of an image (any case of the attribute
 *  name, quoted or not), or a CSS `url()`. Group 1 is the text before the scheme,
 *  kept as it is; group 2 is the id, matched whole up to the attribute's end, so
 *  `cid:a-header` never matches inside `cid:a-header2`. Anchoring to the load
 *  keeps commentary that only names a cid (`cid:rd-check-png`, or `src="cid:…"`
 *  as escaped text, `&quot;`) out of the rewrite and out of the attach gate. */
const CID_REF = /(\b[sS][rR][cC]\s*=\s*["']?|\burl\(\s*["']?)cid:([^"'\s()<>]+)/g;

/**
 * The header ids a stored body references: each `cid:` id ending in `-header`
 * (one per body; {@link headerCidFor}). Read from the body, not derived from the
 * site's name now, so a site renamed after its body was stored, or a body whose
 * site row is gone, still gets its header.
 */
export function headerCidsIn(html: string): string[] {
  const ids = new Set<string>();
  for (const m of html.matchAll(CID_REF)) {
    const id = m[2]!;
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
  return html.replace(CID_REF, (ref, prefix: string, id: string) => {
    const url = sources.get(id);
    return url === undefined ? ref : `${prefix}${url}`;
  });
}

/**
 * True when the HTML loads the cid `id` (an image `src` or a CSS `url()`). The
 * send attaches an inline image only when this is true, so a bundled image is
 * never attached for text that merely names its cid.
 */
export function referencesCid(html: string, id: string): boolean {
  for (const m of html.matchAll(CID_REF)) {
    if (m[2] === id) return true;
  }
  return false;
}
