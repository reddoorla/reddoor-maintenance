// #2322: text the same colour as its ground, reported as clean. Serialized
// into the a11y audit's generated Playwright spec with
// `Function.prototype.toString()`, like contrast-unmeasured.ts, so each
// function stays self-contained: no import, no module-scope identifier, and
// no named inner helper.
//
// axe-core (4.14.1's color-contrast evaluate) computes the ratio, truncates it
// to two places, and when that is exactly 1 it leaves the node `incomplete`
// with `messageKey: "equalRatio"` ("Element has a 1:1 contrast ratio with the
// background") instead of failing it, on the theory that the text may be
// hidden on purpose. Text hidden by display, visibility, opacity 0, an sr-only
// clip or being off-screen never reaches the rule, so on an audited route a
// 1:1 node is usually text that became invisible: white on white, black on
// black, the defect a theme swap or a palette change makes most often.
//
// But a 1:1 node is not always invisible text (#2322's fleet evidence, the
// operator's pick of 12-03). axe measures 1:1 whenever it cannot see the real
// backdrop and falls through to the body's white: Williamson Homes' nav links,
// white over a hero <img>, measured #ffffff on #ffffff; Revogen's white text
// over a fixed -z-10 gradient layer, about 500 nodes on 10 pages. And text
// whose own fill is transparent is drawn by something axe does not read: an
// outline headline's thin -webkit-text-stroke, a solid background-clip: text.
// So the spec confirms each 1:1 node by pixels (screenEqualNode): it
// screenshots the node's box twice with the text painted, then with only the
// node's own text's paint hidden (hideTextPaint), and puts the paint back
// (restoreTextPaint). Only when hiding the text changes nothing is it
// invisible and reported. An empty field is judged on a probe value, and a
// run-wide time budget bounds the check (EQUAL_CHECK_BUDGET_MS). Nodes whose text does change the pixels are
// visible, and named in the artifact's equalRatioVisible, never failed.
//
// julia-johnson's `/contact` in its Day theme (the email link left
// `text-white` on a white page) gave `violations: []` and one `equalRatio`
// node, and the gate read 0 violations; that is the case this keeps failing.
//
// It needs both colours resolved: a colour axe could not determine gives a
// null ratio, which truncates to 0, never 1. So the rule's other incomplete
// reasons (bgImage, bgGradient, elmPartiallyObscured, colorParse, ...) never
// carry this key, and none of them is reported here.

/** The part of one axe check this reads. */
type AxeCheck = {
  data?: { messageKey?: unknown; fgColor?: unknown; bgColor?: unknown } | null;
} | null;

/** The part of one axe result node this reads. */
export type AxeEqualNode = {
  html?: string;
  target?: unknown;
  any?: AxeCheck[];
  all?: AxeCheck[];
  none?: AxeCheck[];
  /** Set by the spec on a node it reports without the pixels' confirmation. */
  unconfirmed?: "unresolved" | "error";
};

/**
 * The `color-contrast` nodes axe left `incomplete` because the text measured
 * 1:1 against its background. Empty when there are none, when the rule was
 * inapplicable, and when every incomplete node is incomplete for another reason.
 */
export function equalContrastNodes<N extends AxeEqualNode>(results: {
  incomplete?: Array<{ id: string; nodes?: N[] }>;
}): N[] {
  const rule = (results.incomplete ?? []).find((r) => r.id === "color-contrast");
  if (!rule) return [];
  return (rule.nodes ?? []).filter((n) =>
    [...(n.any ?? []), ...(n.all ?? []), ...(n.none ?? [])].some(
      (c) => !!c && !!c.data && c.data.messageKey === "equalRatio",
    ),
  );
}

/**
 * The per-channel difference two screenshots of the same box may show and
 * still count as the same pixels. Measured, not guessed (#2322): text painted
 * in exactly its background's colour, over 465 random colours, weights, sizes
 * and families in Playwright's Chromium, differed from the same box with the
 * text hidden by at most 2 in any channel (blending rounds mid-tones; white on
 * white and black on black differ by 0). Visible text differs by far more.
 */
export const EQUAL_PIXEL_TOLERANCE = 2;

/** Each element whose inline style this changed: the element, its `style`
 *  attribute's text before (null when it had none), and its inline
 *  declarations before. */
export type SavedPaint = Array<[ElementCSSInlineStyle & Element, string | null, string]>;

/**
 * Hide only the paint of an element's own text, in the page: its `color`, its
 * `-webkit-text-fill-color`, its stroke and its shadow, and the background of
 * the element or any ancestor clipped to text (a solid `background-clip:
 * text` draws the glyphs with it). Every descendant is first pinned to the
 * paint it computes now, so a coloured link or an icon inside a white
 * paragraph keeps painting: each descendant with text is axe's own node, and
 * hiding it here let invisible text pass because the link vanished (#2322
 * review, round 3). Set inline through the CSSOM, `!important`, so a strict
 * CSP cannot refuse it (a `style` attribute written as text it would); what
 * it replaced is returned for restoreTextPaint.
 */
export function hideTextPaint(el: Element): SavedPaint {
  const saved: SavedPaint = [];
  const paint = ["color", "-webkit-text-fill-color", "-webkit-text-stroke-color", "text-shadow"];
  const hide: Array<[string, string]> = [
    ["color", "transparent"],
    ["-webkit-text-fill-color", "transparent"],
    ["-webkit-text-stroke-color", "transparent"],
    ["text-shadow", "none"],
  ];
  const unclip: Array<[string, string]> = [
    ["background-image", "none"],
    ["background-color", "transparent"],
  ];
  // Read every value before writing any: hiding the element changes what its
  // descendants inherit.
  const plan: Array<[Element, Array<[string, string]>]> = [];
  for (const d of Array.from(el.querySelectorAll("*"))) {
    const computed = window.getComputedStyle(d);
    plan.push([
      d,
      paint.map((prop) => [prop, computed.getPropertyValue(prop)] as [string, string]),
    ]);
  }
  const ancestors: Element[] = [];
  for (let a: Element | null = el; a;) {
    const root: Node = a.getRootNode();
    a = a.assignedSlot ?? a.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    if (a) ancestors.push(a);
  }
  for (const e of [el, ...ancestors]) {
    const computed = window.getComputedStyle(e);
    const props: Array<[string, string]> = e === el ? [...hide] : [];
    if (
      computed.backgroundClip === "text" ||
      computed.getPropertyValue("-webkit-background-clip") === "text"
    ) {
      props.push(...unclip);
    }
    // A blended or filtered box is saved too, and marked, for forceTextPaint to
    // turn both off. The mark changes no pixel: such a box is already isolated.
    if (computed.mixBlendMode !== "normal" || computed.filter !== "none") {
      props.push(["isolation", "isolate"]);
    }
    if (props.length > 0) plan.push([e, props]);
  }
  for (const [e, props] of plan) {
    const styled = e as ElementCSSInlineStyle & Element;
    if (!styled.style) continue;
    saved.push([styled, e.getAttribute("style"), styled.style.cssText]);
    for (const [prop, value] of props) styled.style.setProperty(prop, value, "important");
  }
  return saved;
}

/**
 * Put back exactly what hideTextPaint replaced: each element's inline
 * declarations, whole, through the CSSOM (so their order and priorities
 * return too, and a strict CSP cannot refuse it); its `style` attribute's own
 * text; and no `style` attribute where there was none.
 *
 * Blink writes the attribute back from the CSSOM lazily, on the next read,
 * so it is read before it is removed: removed unread, it came back as
 * `style=""`. And it spells the declarations its own way, so an attribute
 * from the markup is written back as it was, but only when its declarations
 * were in force: that proves the page's CSP allows the attribute, and a
 * write it refused would post a violation report. One it refused (its text
 * there, its declarations not) keeps Chromium's empty spelling; nothing on
 * the page differs.
 */
export function restoreTextPaint(saved: SavedPaint): void {
  for (const [e, attribute, cssText] of [...saved].reverse()) {
    e.style.cssText = cssText;
    const now = e.getAttribute("style");
    if (attribute === null) e.removeAttribute("style");
    else if (cssText !== "" && now !== attribute) e.setAttribute("style", attribute);
  }
}

/**
 * Whether two PNG screenshots hold the same pixels, every channel within
 * `tolerance`. Decoded here, in Node, from the PNGs Chromium writes (8-bit
 * RGB or RGBA, not interlaced); `inflate` is `node:zlib`'s inflateSync,
 * passed in so this stays self-contained. A PNG it cannot decode throws, so
 * the caller keeps the node reported rather than guess.
 */
export function samePixels(
  a: Uint8Array,
  b: Uint8Array,
  inflate: (data: Uint8Array) => Uint8Array,
  tolerance: number,
  regions: TextRegion[] | null = null,
): boolean {
  const images: Array<{ w: number; h: number; px: Uint8Array }> = [];
  for (const png of [a, b]) {
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    let w = 0;
    let h = 0;
    let bpp = 0;
    const idat: Uint8Array[] = [];
    for (let p = 8; p + 8 <= png.length;) {
      const len = view.getUint32(p);
      const type = String.fromCharCode(png[p + 4]!, png[p + 5]!, png[p + 6]!, png[p + 7]!);
      const data = png.subarray(p + 8, p + 8 + len);
      if (type === "IHDR") {
        w = view.getUint32(p + 8);
        h = view.getUint32(p + 12);
        const depth = data[8];
        const colourType = data[9];
        const interlace = data[12];
        if (depth !== 8 || interlace !== 0 || (colourType !== 2 && colourType !== 6)) {
          throw new Error(`unsupported PNG: depth ${depth}, colour type ${colourType}`);
        }
        bpp = colourType === 6 ? 4 : 3;
      }
      if (type === "IDAT") idat.push(data);
      p += 12 + len;
    }
    if (bpp === 0) throw new Error("not a PNG");
    let total = 0;
    for (const d of idat) total += d.length;
    const joined = new Uint8Array(total);
    let at = 0;
    for (const d of idat) {
      joined.set(d, at);
      at += d.length;
    }
    const raw = inflate(joined);
    const stride = w * bpp;
    const px = new Uint8Array(h * stride);
    for (let y = 0; y < h; y++) {
      const filter = raw[y * (stride + 1)];
      for (let x = 0; x < stride; x++) {
        const r = raw[y * (stride + 1) + 1 + x]!;
        const left = x >= bpp ? px[y * stride + x - bpp]! : 0;
        const up = y > 0 ? px[(y - 1) * stride + x]! : 0;
        const corner = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp]! : 0;
        let v = r;
        if (filter === 1) v = r + left;
        else if (filter === 2) v = r + up;
        else if (filter === 3) v = r + ((left + up) >> 1);
        else if (filter === 4) {
          const est = left + up - corner;
          const pa = Math.abs(est - left);
          const pb = Math.abs(est - up);
          const pc = Math.abs(est - corner);
          v = r + (pa <= pb && pa <= pc ? left : pb <= pc ? up : corner);
        } else if (filter !== 0) throw new Error(`unsupported PNG filter ${filter}`);
        px[y * stride + x] = v & 255;
      }
    }
    // Compared as RGB: an opaque page's alpha says nothing.
    const rgb = new Uint8Array(w * h * 3);
    for (let i = 0, j = 0; i < px.length; i += bpp, j += 3) {
      rgb[j] = px[i]!;
      rgb[j + 1] = px[i + 1]!;
      rgb[j + 2] = px[i + 2]!;
    }
    images.push({ w, h, px: rgb });
  }
  const [x, y] = images as [
    { w: number; h: number; px: Uint8Array },
    { w: number; h: number; px: Uint8Array },
  ];
  if (x.w !== y.w || x.h !== y.h) return false;
  const areas = regions ?? [[0, 0, x.w, x.h]];
  for (const [left, top, width, height] of areas) {
    const x0 = Math.max(0, Math.floor(left));
    const y0 = Math.max(0, Math.floor(top));
    const x1 = Math.min(x.w, Math.ceil(left + width));
    const y1 = Math.min(x.h, Math.ceil(top + height));
    for (let row = y0; row < y1; row++) {
      for (let i = (row * x.w + x0) * 3; i < (row * x.w + x1) * 3; i++) {
        if (Math.abs(x.px[i]! - y.px[i]!) > tolerance) return false;
      }
    }
  }
  return true;
}

/** A box in a screenshot's own pixels: left, top, width, height. */
export type TextRegion = [number, number, number, number];

/** An element's own text as the viewport shows it: see ownTextRegions. */
export type TextView = {
  clip: { x: number; y: number; width: number; height: number };
  regions: TextRegion[];
  cut: boolean;
};

/**
 * Where an element's own text paints, in the page, as boxes in its
 * screenshot's pixels: the client rects of its own text nodes from their
 * first to their last non-space character, measured from its border box,
 * padded by its text-shadow's lengths and its stroke width, plus 1px for
 * rounding. Not the spaces: a trailing one abuts whatever follows it. The
 * regions are null when it has no text of its own (an empty field: its probe
 * value fills the box), so the whole box is compared. `overflows` when any of
 * its text paints outside its own box (text spilling from a box 2px tall):
 * the element's screenshot cannot show that text, and compared over what is
 * left, legible text read as invisible (#2322 review, round 4). Also when none
 * of its text is left inside its box (scrolled out of a scrolling row): with
 * nothing to compare, any text read as invisible (#2322 review, round 6).
 *
 * `view` is the same text for a screenshot of the viewport instead, which
 * shows what spills: the area to take, the regions within it, and `cut` when
 * some of the text lies past the viewport where a visitor could scroll to it.
 * Null when none of it is in the viewport. Whether an ancestor clips the text
 * is not worked out here: the pixels say (#2332: a card with `overflow:
 * hidden` round a `nowrap` heading, white on white, passed as `overflow`).
 *
 * The comparison is held to these boxes because the rest of the box is not
 * the node's text, and Chromium can raster it differently once the node's
 * styles were touched, with every computed style the same: a white link
 * holding an icon on a dark badge differed by over 40 per channel at the
 * badge's edge and read as drawn (#2322 review, round 3).
 */
export function ownTextRegions(el: Element): {
  regions: TextRegion[] | null;
  overflows: boolean;
  view: TextView | null;
} {
  const box = el.getBoundingClientRect();
  const scale = window.devicePixelRatio || 1;
  const style = window.getComputedStyle(el);
  let pad = 1 + (parseFloat(style.getPropertyValue("-webkit-text-stroke-width")) || 0);
  for (const length of style.textShadow.match(/-?\d+(\.\d+)?px/g) ?? []) {
    pad += Math.abs(parseFloat(length));
  }
  const regions: TextRegion[] = [];
  let overflows = false;
  // Text the element clips on an axis (truncate, line-clamp, a fixed-height
  // excerpt) paints nothing outside its box there: its rects run on past the
  // box, but only the part inside is drawn, and that part is compared
  // (#2322 review, round 5).
  const clipsX = style.overflowX !== "visible";
  const clipsY = style.overflowY !== "visible";
  // The viewport's own scrolling: `<html>`'s overflow, or `<body>`'s when that is visible.
  const page = document.documentElement;
  const pageStyle = window.getComputedStyle(page);
  const bodyStyle = window.getComputedStyle(document.body);
  const pageX = pageStyle.overflowX === "visible" ? bodyStyle.overflowX : pageStyle.overflowX;
  const pageY = pageStyle.overflowY === "visible" ? bodyStyle.overflowY : pageStyle.overflowY;
  const fixed = /hidden|clip/;
  const width = page.clientWidth;
  const height = window.innerHeight;
  const reachRight = fixed.test(pageX) ? width : page.scrollWidth - window.scrollX;
  const reachBottom = fixed.test(pageY) ? height : page.scrollHeight - window.scrollY;
  const seen: Array<[number, number, number, number]> = [];
  let cut = false;
  let ownRects = 0;
  for (const node of Array.from(el.childNodes)) {
    const content = node.textContent ?? "";
    const start = content.search(/\S/);
    if (node.nodeType !== 3 || start < 0) continue;
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, content.trimEnd().length);
    for (const r of Array.from(range.getClientRects())) {
      ownRects++;
      if (
        Math.min(r.right, reachRight) > width + 1 ||
        Math.min(r.bottom, reachBottom) > height + 1 ||
        (r.left < -1 && window.scrollX > 0) ||
        (r.top < -1 && window.scrollY > 0)
      ) {
        cut = true;
      }
      if (r.right > 0 && r.left < width && r.bottom > 0 && r.top < height) {
        seen.push([r.left - pad, r.top - pad, r.right + pad, r.bottom + pad]);
      }
      if (
        (!clipsX && (r.left < box.left - 1 || r.right > box.right + 1)) ||
        (!clipsY && (r.top < box.top - 1 || r.bottom > box.bottom + 1))
      ) {
        overflows = true;
      }
      // Wholly outside the box, it paints nothing in the screenshot: there
      // is nothing of it to compare (#2322 review, round 6).
      if (
        r.right <= box.left ||
        r.left >= box.right ||
        r.bottom <= box.top ||
        r.top >= box.bottom
      ) {
        continue;
      }
      regions.push([
        (r.left - box.left - pad) * scale,
        (r.top - box.top - pad) * scale,
        (r.right - r.left + 2 * pad) * scale,
        (r.bottom - r.top + 2 * pad) * scale,
      ]);
    }
  }
  if (ownRects > 0 && regions.length === 0) overflows = true;
  let view: TextView | null = null;
  if (seen.length > 0) {
    const x = Math.max(0, Math.floor(Math.min(...seen.map((r) => r[0]))));
    const y = Math.max(0, Math.floor(Math.min(...seen.map((r) => r[1]))));
    view = {
      clip: {
        x,
        y,
        width: Math.min(width, Math.ceil(Math.max(...seen.map((r) => r[2])))) - x,
        height: Math.min(height, Math.ceil(Math.max(...seen.map((r) => r[3])))) - y,
      },
      regions: seen.map(([left, top, right, bottom]) => [
        (left - x) * scale,
        (top - y) * scale,
        (right - left) * scale,
        (bottom - top) * scale,
      ]),
      cut,
    };
  }
  return { regions: regions.length > 0 ? regions : null, overflows, view };
}

/**
 * Scroll an element's own text into the scroll boxes that hold it, in the
 * page, itself first and then outward, wherever all of that text is scrolled
 * out: a visitor can scroll to it, so it is judged there (#2332). A box a
 * visitor cannot scroll (`hidden`, `clip`) is left. `from` is the element's
 * own offsets to put back, null when they did not change; `around` says a box
 * round it moved, so the text may sit low in an element taller than that box.
 */
export function scrollToOwnText(el: Element): { from: [number, number] | null; around: boolean } {
  const scrolls = /auto|scroll/;
  let from: [number, number] | null = null;
  let around = false;
  for (let at: Element | null = el; at;) {
    const style = window.getComputedStyle(at);
    const x = scrolls.test(style.overflowX);
    const y = scrolls.test(style.overflowY);
    if ((x || y) && at !== document.body && at !== document.documentElement) {
      const box = at.getBoundingClientRect();
      let first: DOMRect | null = null;
      let shows = false;
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType !== 3 || (node.textContent ?? "").trim() === "") continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of Array.from(range.getClientRects())) {
          first ??= r;
          shows ||=
            r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom;
        }
      }
      if (first && !shows) {
        const before: [number, number] = [at.scrollLeft, at.scrollTop];
        at.scrollTo({
          left: before[0] + (x ? first.left - box.left : 0),
          top: before[1] + (y ? first.top - box.top : 0),
          behavior: "instant",
        });
        if (at.scrollLeft !== before[0] || at.scrollTop !== before[1]) {
          if (at === el) from = before;
          else around = true;
        }
      }
    }
    const root = at.getRootNode();
    at = at.assignedSlot ?? at.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  return { from, around };
}

/** What the pixel check found for one 1:1 node. Only `invisible`,
 *  `unresolved` and `error` are reported. `overflow`: its text leaves
 *  its own box and part of it is off the screen, or none of it can be made to
 *  show: named, not judged.
 *  `unchecked` is set by the spec, not here: the node came after the run's
 *  time budget ran out. */
export type EqualVerdict =
  "invisible" | "drawn" | "unsettled" | "overflow" | "unresolved" | "error" | "unchecked";

/**
 * How long one run may spend confirming 1:1 nodes by pixels, all routes
 * together. The spec is one Playwright test with a 5-minute timeout for every
 * route, and each node cost about 210 ms (three screenshots; 300 nodes took
 * 62.4 s on a bare page, #2322 review round 3). One that reads invisible takes
 * six since #2331. Revogen's production pages
 * hold about 500 such nodes. A node past the budget is `unchecked`: named,
 * not failed, and the audit warns, so it is never read as clean.
 */
export const EQUAL_CHECK_BUDGET_MS = 90_000;

/** The summary note for 1:1 nodes the budget left unchecked, by route; empty
 *  when there are none. */
export function describeEqualUnchecked(records: Array<{ route: string; reason: string }>): string {
  const routes = new Map<string, number>();
  for (const r of records) {
    if (r.reason === "unchecked") routes.set(r.route, (routes.get(r.route) ?? 0) + 1);
  }
  if (routes.size === 0) return "";
  const n = [...routes.values()].reduce((a, b) => a + b, 0);
  const where = [...routes].map(([route, k]) => `${route} (${k})`).join(", ");
  return `${n} element(s) measured at 1:1 not checked for visibility — the run's time budget ran out: ${where}`;
}

/**
 * Paint an element's own text in a colour given, in the page, over what
 * hideTextPaint set (and restoreTextPaint puts back, whole). With every blend
 * mode and filter round it off: `overlay` or `screen` on white turns black text
 * white, and so does `brightness(0) invert(1)`. Each keeps what else it does: a
 * blended box stays a stacking context (without one, text drops behind a
 * positioned background), and a filtered one a containing block. Only on the
 * boxes hideTextPaint marked `isolation: isolate`: one the page blends or
 * filters since is not saved, so it would never be put back.
 */
export function forceTextPaint(el: Element, colour: string): void {
  const { style } = el as ElementCSSInlineStyle & Element;
  style.setProperty("color", colour, "important");
  style.setProperty("-webkit-text-fill-color", colour, "important");
  for (let e: Element | null = el; e;) {
    const computed = window.getComputedStyle(e);
    const own = (e as ElementCSSInlineStyle & Element).style;
    if (own?.getPropertyPriority("isolation") === "important") {
      own.setProperty("mix-blend-mode", "normal", "important");
      if (computed.filter !== "none") own.setProperty("filter", "opacity(1)", "important");
    }
    const root: Node = e.getRootNode();
    e = e.assignedSlot ?? e.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
}

/** The parts of Playwright's page and handles screenEqualNode uses. */
type ShotElement = {
  scrollIntoViewIfNeeded(opts: object): Promise<void>;
  screenshot(opts: object): Promise<Uint8Array>;
  evaluate<R, A = undefined>(fn: (el: Element, arg: A) => R, arg?: A): Promise<R>;
  evaluateHandle<R>(fn: (el: Element) => R): Promise<PaintHandle>;
  dispose(): Promise<void>;
};
type PaintHandle = {
  evaluate(fn: (saved: SavedPaint) => void): Promise<void>;
  dispose(): Promise<void>;
};
type ShotPage = {
  screenshot(opts: object): Promise<Uint8Array>;
  evaluate(fn: () => void): Promise<void>;
  evaluateHandle(
    fn: (selector: string | string[]) => Element | null,
    arg: unknown,
  ): Promise<{ asElement(): ShotElement | null; dispose(): Promise<void> }>;
};

/**
 * Confirm one 1:1 node by pixels, in the spec: screenshot its box painted,
 * twice, then with only its own text's paint hidden, comparing only where
 * its own text paints (ownTextRegions). `invisible` when
 * hiding the text changed nothing (within `tolerance`): the finding. `drawn`
 * when it changed the pixels: axe could not see what is behind or on the text,
 * and a visitor can read it. `unsettled` when the box changed by itself
 * between the two painted shots, so the comparison means nothing; named, not
 * failed. Also when the text painted black and then white looks the same, so
 * nothing painted there would show: page scripts run on between axe's reading
 * and these shots, so a timed popup may have covered the node, or a slider
 * carried it away (#2331). And when hiding it once more no longer gives the
 * first hidden shot: the popup closed in between. Nothing is compared after the paint is restored: Chromium can
 * raster a box differently once its styles were touched and put back, with
 * every computed style the same (a white link holding an icon on a dark
 * badge differed by over 40 per channel at the badge's edge, #2322 review
 * round 3), which read as unsettled and passed invisible text. A target in a frame (more than one entry) or one that resolves to no
 * element is `unresolved`, and any error is `error`: both stay reported, so a
 * node is dropped only on evidence.
 *
 * Text that leaves its own box, or that lies low in a box taller than the
 * scroll box round it, is judged the same way on the viewport's pixels, since
 * the element's own screenshot does not show it. `overflow` when that cannot
 * be judged either: part of it is past the viewport, or no paint of it shows.
 *
 * The target's single entry is resolved whole: a string selector in the
 * document, or a shadow path (`["#host", "p"]`) walked root by root.
 *
 * An empty text field draws no text, so hiding its paint would change
 * nothing whatever is behind it, and every one would read invisible (#2322
 * review, round 3: Revogen's form, white text over its gradient). So an
 * empty `input` or `textarea` is given a probe value for the check, set as a
 * property (no event fires) and emptied again after: it is judged on the text
 * a visitor would type. A field that refuses both probes (a date or range
 * input) is left as it is and judged on what it draws.
 *
 * Each node is checked from the top of the page, scrolled there instantly
 * (a smooth-scrolling site would still be moving). The screenshot scrolls a
 * node into view itself, but a fixed one stays where it is, over whatever the
 * last scroll left beneath it: Williamson Homes' white nav links sit over its
 * hero photo at the top, where a visitor first sees them, and over a white
 * section 2,760px down.
 */
export async function screenEqualNode(
  page: ShotPage,
  target: unknown,
  deps: {
    resolveTargetElement: (selector: string | string[]) => Element | null;
    hideTextPaint: (el: Element) => SavedPaint;
    forceTextPaint: (el: Element, colour: string) => void;
    restoreTextPaint: (saved: SavedPaint) => void;
    samePixels: typeof samePixels;
    ownTextRegions: typeof ownTextRegions;
    scrollToOwnText: typeof scrollToOwnText;
    inflate: (data: Uint8Array) => Uint8Array;
    tolerance: number;
    timeout: number;
  },
): Promise<EqualVerdict> {
  if (!Array.isArray(target) || target.length !== 1) return "unresolved";
  const handles: Array<{ dispose(): Promise<void> }> = [];
  let filled: ShotElement | null = null;
  let scrolled: { el: ShotElement; from: [number, number] } | null = null;
  try {
    await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
    const found = await page.evaluateHandle(deps.resolveTargetElement, target[0]);
    handles.push(found);
    const el = found.asElement();
    if (!el) return "unresolved";
    if (
      await el.evaluate((e) => {
        const field = e as HTMLInputElement;
        if ((e.tagName !== "INPUT" && e.tagName !== "TEXTAREA") || field.value !== "") return false;
        field.value = "Mg Wy 0";
        // A number, date or range field refuses text and stays empty; a digit
        // fills a number field. Counted only when the field took it.
        if (field.value === "") field.value = "80";
        return field.value !== "";
      })
    ) {
      filled = el;
    }
    const opts = { animations: "disabled", caret: "hide", timeout: deps.timeout };
    await el.scrollIntoViewIfNeeded({ timeout: deps.timeout });
    const { from, around } = await el.evaluate(deps.scrollToOwnText);
    if (from) scrolled = { el, from };
    const { regions: own, overflows, view } = await el.evaluate(deps.ownTextRegions);
    const spills = overflows || around;
    if (spills && (!view || view.cut)) return "overflow";
    const regions = spills ? view!.regions : own;
    const shoot = () =>
      spills ? page.screenshot({ ...opts, clip: view!.clip }) : el.screenshot(opts);
    const same = (a: Uint8Array, b: Uint8Array) =>
      deps.samePixels(a, b, deps.inflate, deps.tolerance, regions);
    const first = await shoot();
    const painted = await shoot();
    if (!same(first, painted)) return "unsettled";
    let saved = await el.evaluateHandle(deps.hideTextPaint);
    handles.push(saved);
    try {
      const hidden = await shoot();
      if (!same(painted, hidden)) return "drawn";
      await el.evaluate(deps.forceTextPaint, "#000");
      const black = await shoot();
      await el.evaluate(deps.forceTextPaint, "#fff");
      if (same(black, await shoot())) return spills ? "overflow" : "unsettled";
      await saved.evaluate(deps.restoreTextPaint);
      saved = await el.evaluateHandle(deps.hideTextPaint);
      handles.push(saved);
      return same(hidden, await shoot()) ? "invisible" : "unsettled";
    } finally {
      await saved.evaluate(deps.restoreTextPaint);
    }
  } catch {
    return "error";
  } finally {
    if (filled) {
      await filled
        .evaluate((e) => {
          (e as HTMLInputElement).value = "";
        })
        .catch(() => undefined);
    }
    if (scrolled) {
      await scrolled.el
        .evaluate(
          (e, [left, top]: [number, number]) => e.scrollTo({ left, top, behavior: "instant" }),
          scrolled.from,
        )
        .catch(() => undefined);
    }
    for (const h of handles) await h.dispose().catch(() => undefined);
  }
}

/**
 * The `contrast-equal` finding's `help`, which is also its line in the CI
 * summary: the count, up to two of the colour pairs axe measured (what to look
 * for on the page), and the remedy. A node the pixel check could not run on
 * is counted apart, with why, and never called invisible (#2330).
 */
export function contrastEqualHelp(nodes: AxeEqualNode[]): string {
  const pairs: string[] = [];
  const confirmed = nodes.filter((n) => !n.unconfirmed);
  for (const n of confirmed.length > 0 ? confirmed : nodes) {
    for (const c of [...(n.any ?? []), ...(n.all ?? []), ...(n.none ?? [])]) {
      const d = c && c.data ? c.data : null;
      if (!d || d.messageKey !== "equalRatio") continue;
      if (typeof d.fgColor !== "string" || typeof d.bgColor !== "string") continue;
      const pair = `${d.fgColor} on ${d.bgColor}`;
      if (!pairs.includes(pair)) pairs.push(pair);
    }
  }
  const named =
    pairs.length === 0
      ? ""
      : `: ${pairs.slice(0, 2).join(", ")}${pairs.length > 2 ? `, +${pairs.length - 2} more` : ""}`;
  const why: Array<[string, number]> = [
    ["in a frame", 0],
    ["not found again", 0],
    ["its check errored", 0],
  ];
  for (const n of nodes) {
    if (n.unconfirmed === "error") why[2]![1]++;
    else if (n.unconfirmed) why[Array.isArray(n.target) && n.target.length > 1 ? 0 : 1]![1]++;
  }
  const reasons = why.filter(([, k]) => k > 0).map(([reason, k]) => `${k} ${reason}`);
  const unconfirmed = why.reduce((sum, [, k]) => sum + k, 0);
  const seen = nodes.length - unconfirmed;
  const parts: string[] = [];
  if (seen > 0) {
    parts.push(
      `${seen} element(s) the same colour as the background behind them (1:1 contrast${named}),` +
        " so they cannot be seen — give the text a colour that contrasts with that background",
    );
  }
  if (unconfirmed > 0) {
    parts.push(
      `${unconfirmed} ${seen > 0 ? "more " : ""}element(s) axe measured at 1:1${seen > 0 ? "" : named}` +
        ` that the pixel check could not confirm (${reasons.join(", ")}) — look at each`,
    );
  }
  return parts.join("; ");
}
