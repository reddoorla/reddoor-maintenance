// Frozen-page freeze: shared types + token contract. A frozen site keeps the
// Blux export's own markup as the layout (byte-faithful) and exposes only the
// editable leaves — text runs and image urls — as Prismic slots. The template
// carries a placeholder token per slot; the render substitutes current Prismic
// values back in. See docs/superpowers/specs/2026-07-24-blux-frozen-page-design.md.

import type { MapConfig } from "../grid/extract-map.js";

export type SlotKind = "text" | "image";

export interface Slot {
  /** Stable, document-order key `s{section}.{t|i}{n}` (see `slotKey`). */
  key: string;
  kind: SlotKind;
  /**
   * Present when kind === "text": the export's text-node value as HTML source,
   * entities kept (`Airport &amp; Hub`). The manifest keeps this form so a seed
   * that already decodes it does not decode twice after a re-freeze. A seed that
   * writes the text into Prismic decodes it with `decodeSlotText`, exported from
   * the `@reddoorla/maintenance/blux` subpath.
   */
  text?: string;
  /** Present when kind === "image": the assembled (cloudfront) image url. */
  url?: string;
  /** Grouping label for editor sanity — the owning section key. */
  section: string;
}

/**
 * Slots a SITE declares, on top of the ones the freeze derives from the export.
 *
 * Every derived slot exists because the template carries a token for it. Some
 * editable content has no token and never can: the render composes it itself,
 * from markup the export never had. Two real cases on the-pointe — a `<video>`
 * poster (the export ships none, so there is no attribute to tokenize) and a
 * data panel the export baked as a flattened PNG (rebuilt as real text, so the
 * text exists only in the render).
 *
 * Without this, that content can only live in committed files and a deploy is
 * required to change a leasing number. Declaring it here puts it in Prismic
 * alongside everything else, and — because `blux migrate-frozen` PUTs the whole
 * document — keeps it there across re-migrations, which a row added by hand in
 * the Prismic UI would not survive.
 *
 * Kept generic on purpose: the tool serves several frozen sites, so it knows
 * only that extra slots exist, never what any one site puts in them.
 */
export interface ExtraSlotsFile {
  /** Free-form note for whoever opens the file; ignored by the freeze. */
  comment?: string;
  slots: Slot[];
}

/** Prefix reserved for site-declared slots, so a synthetic key can never
 *  collide with a derived `s{n}.t{n}` / `h.i{n}` one. */
export const EXTRA_SLOT_PREFIX = "x.";

export interface FrozenManifest {
  site: string;
  uid: string;
  title: string;
  metaTitle?: string | undefined;
  metaImageUrl?: string | undefined;
  /** External stylesheet hrefs from the export <head> (e.g. Google Fonts) that
   *  the render must re-inject — font metrics are load-bearing for layout. */
  fontLinks: string[];
  slots: Slot[];
}

/** The emitted freeze artifact: the manifest plus the repo files' bodies. */
/**
 * One image's painted box, measured on the settled page, with the widest render
 * that exists behind it.
 *
 * Both halves are needed to size a request safely: the box says what the page
 * paints, and `source` is a hard ceiling because image CDNs UPSCALE past it —
 * asking a 123px badge for 900px took it from 4.9KB to 30KB — so an image whose
 * source is already at or below what its box needs must be left alone.
 */
export interface ImageBox {
  /** Painted width in CSS px at the settle viewport. */
  w: number;
  /** Painted height in CSS px at the settle viewport. */
  h: number;
  /** The CDN variant width the export was serving, or null if it declared none. */
  source: number | null;
}

/**
 * Painted boxes per image slot, emitted as `frozen/<uid>.image-boxes.json`.
 *
 * A sidecar rather than a field on each slot: the slots manifest is what
 * `blux migrate-frozen` PUTs into Prismic, and a measurement is a property of
 * the LAYOUT, not of the content an editor owns.
 */
export interface ImageBoxFile {
  /** Layout width the boxes were measured at — the freeze's own viewport. */
  viewport: number;
  boxes: Record<string, ImageBox>;
}

export interface FrozenResult {
  manifest: FrozenManifest;
  /** Tokenized `<body>` innerHTML — the repo template. */
  templateHtml: string;
  /** The extracted `<style>` block text — the repo style file. */
  styleCss: string;
  /** Present when the export carries a Blux map widget whose mount survives
   *  in the template — emitted as `frozen/<uid>.map.json`, hydrated by the
   *  starter's frozen-map layer. */
  mapConfig?: MapConfig | undefined;
  /** Painted box per image slot — emitted as `frozen/<uid>.image-boxes.json`,
   *  read by the starter's image-size layer to request the size the page
   *  actually paints. */
  imageBoxes: ImageBoxFile;
}

/** The placeholder a slot's value is substituted for at render time.
 *  Text: replaces the whole text node. Image: sits inside `url(...)`. */
export function tokenFor(kind: SlotKind, key: string): string {
  return `⟦${kind === "text" ? "t" : "i"}:${key}⟧`;
}

/** Build a slot key. `section` is the nearest-ancestor <section> index (or
 *  "h" for chrome above the first section); `n` is a per-kind counter. */
export function slotKey(section: string, kind: SlotKind, n: number): string {
  return `${section}.${kind === "text" ? "t" : "i"}${n}`;
}

/** Matches any slot token; group 1 = "t"|"i", group 2 = key. Global — callers
 *  that reuse it across `.test()`/`.replace()` should construct a fresh copy or
 *  reset `lastIndex`. Use `TOKEN_RE()` to get a fresh instance. */
export const TOKEN_RE = (): RegExp => /⟦([ti]):([^⟧]+)⟧/g;
