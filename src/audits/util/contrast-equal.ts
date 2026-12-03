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
// screenshots the node's box with the text painted, again with only the
// text's paint hidden (hideTextPaint), and again once the paint is restored
// (restoreTextPaint). Only when hiding the text changes nothing is it
// invisible and reported. Nodes whose text does change the pixels are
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
 * Hide only the paint of an element's text, in the page: its `color`, its
 * `-webkit-text-fill-color`, its stroke and its shadow, on the element and
 * every descendant, and the background of any of them, or of any ancestor,
 * clipped to text (a solid `background-clip: text` draws the glyphs with it).
 * Set inline through the CSSOM, `!important`, so a strict CSP cannot refuse
 * it (a `style` attribute written as text it would); what it replaced is
 * returned for restoreTextPaint.
 */
export function hideTextPaint(el: Element): SavedPaint {
  const saved: SavedPaint = [];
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
  const ancestors: Element[] = [];
  for (let a = el.parentElement; a; a = a.parentElement) ancestors.push(a);
  const own = [el, ...Array.from(el.querySelectorAll("*"))];
  for (const e of [...ancestors, ...own]) {
    const styled = e as ElementCSSInlineStyle & Element;
    if (!styled.style) continue;
    const props: Array<[string, string]> = [];
    if (own.includes(e)) props.push(...hide);
    const computed = window.getComputedStyle(e);
    if (
      computed.backgroundClip === "text" ||
      computed.getPropertyValue("-webkit-background-clip") === "text"
    ) {
      props.push(...unclip);
    }
    if (props.length === 0) continue;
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
  for (let i = 0; i < x.px.length; i++) {
    if (Math.abs(x.px[i]! - y.px[i]!) > tolerance) return false;
  }
  return true;
}

/** What the pixel check found for one 1:1 node. Only `invisible`,
 *  `unresolved` and `error` are reported. */
export type EqualVerdict = "invisible" | "drawn" | "unsettled" | "unresolved" | "error";

/** The parts of Playwright's page and handles screenEqualNode uses. */
type ShotElement = {
  screenshot(opts: object): Promise<Uint8Array>;
  evaluateHandle<R>(fn: (el: Element) => R): Promise<PaintHandle>;
  dispose(): Promise<void>;
};
type PaintHandle = {
  evaluate(fn: (saved: SavedPaint) => void): Promise<void>;
  dispose(): Promise<void>;
};
type ShotPage = {
  evaluate(fn: () => void): Promise<void>;
  evaluateHandle(
    fn: (selector: string | string[]) => Element | null,
    arg: unknown,
  ): Promise<{ asElement(): ShotElement | null; dispose(): Promise<void> }>;
};

/**
 * Confirm one 1:1 node by pixels, in the spec: screenshot its box painted,
 * with only its text's paint hidden, and painted again. `invisible` when
 * hiding the text changed nothing (within `tolerance`): the finding. `drawn`
 * when it changed the pixels: axe could not see what is behind or on the text,
 * and a visitor can read it. `unsettled` when the box changed by itself
 * between the two painted shots, so the comparison means nothing; named, not
 * failed. A target in a frame (more than one entry) or one that resolves to no
 * element is `unresolved`, and any error is `error`: both stay reported, so a
 * node is dropped only on evidence.
 *
 * The target's single entry is resolved whole: a string selector in the
 * document, or a shadow path (`["#host", "p"]`) walked root by root.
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
    restoreTextPaint: (saved: SavedPaint) => void;
    samePixels: typeof samePixels;
    inflate: (data: Uint8Array) => Uint8Array;
    tolerance: number;
    timeout: number;
  },
): Promise<EqualVerdict> {
  if (!Array.isArray(target) || target.length !== 1) return "unresolved";
  const handles: Array<{ dispose(): Promise<void> }> = [];
  try {
    await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
    const found = await page.evaluateHandle(deps.resolveTargetElement, target[0]);
    handles.push(found);
    const el = found.asElement();
    if (!el) return "unresolved";
    const opts = { animations: "disabled", caret: "hide", timeout: deps.timeout };
    const painted = await el.screenshot(opts);
    const saved = await el.evaluateHandle(deps.hideTextPaint);
    handles.push(saved);
    let hidden: Uint8Array;
    try {
      hidden = await el.screenshot(opts);
    } finally {
      await saved.evaluate(deps.restoreTextPaint);
    }
    const repainted = await el.screenshot(opts);
    if (!deps.samePixels(painted, repainted, deps.inflate, deps.tolerance)) return "unsettled";
    return deps.samePixels(painted, hidden, deps.inflate, deps.tolerance) ? "invisible" : "drawn";
  } catch {
    return "error";
  } finally {
    for (const h of handles) await h.dispose().catch(() => undefined);
  }
}

/**
 * The `contrast-equal` finding's `help`, which is also its line in the CI
 * summary: the count, up to two of the colour pairs axe measured (what to look
 * for on the page), and the remedy.
 */
export function contrastEqualHelp(nodes: AxeEqualNode[]): string {
  const pairs: string[] = [];
  for (const n of nodes) {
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
  return (
    `${nodes.length} element(s) the same colour as the background behind them (1:1 contrast${named}),` +
    " so they cannot be seen — give the text a colour that contrasts with that background"
  );
}
