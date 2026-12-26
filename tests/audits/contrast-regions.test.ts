import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { ownTextRegions, scrollToOwnText } from "../../src/audits/util/contrast-equal.js";

/**
 * The 1:1 contrast check's geometry, in Chromium: what counts as text painting
 * outside its own box (#2333's four edges), what an ancestor's clip leaves of
 * it (#2332), and the scroll back to text scrolled out of view.
 */
let browser: Browser;
let page: Page;
beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

describe("ownTextRegions: text past an edge of its own box (#2333)", () => {
  /** The overflow of a box `by` px too small for its one line, spilling at `edge`. */
  async function spill(edge: string, by: number): Promise<boolean> {
    await page.setContent(
      `<div style="padding: 60px; font: 20px sans-serif"><p id="t" style="margin: 0; white-space: nowrap; width: fit-content">Spilling</p></div>`,
    );
    return page.evaluate(
      ([src, edge, by]) => {
        const el = document.getElementById("t")!;
        const range = document.createRange();
        range.selectNodeContents(el);
        const line = range.getBoundingClientRect();
        // A line box exactly as tall as the glyph box, so only the asked edge moves.
        el.style.lineHeight = `${line.height}px`;
        if (edge === "left" || edge === "right") el.style.width = `${line.width - by}px`;
        else el.style.height = `${line.height - by}px`;
        if (edge === "left") el.style.direction = "rtl";
        if (edge === "top") {
          el.style.display = "flex";
          el.style.alignItems = "flex-end";
        }
        const box = el.getBoundingClientRect();
        const now = range.getBoundingClientRect();
        const past = {
          left: box.left - now.left,
          top: box.top - now.top,
          right: now.right - box.right,
          bottom: now.bottom - box.bottom,
        } as Record<string, number>;
        for (const [side, px] of Object.entries(past)) {
          if (Math.abs(px - (side === edge ? by : 0)) > 0.3) {
            throw new Error(`fixture: ${side} is ${px}px past, asked ${edge} ${by}`);
          }
        }
        return (new Function(`return (${src});`)() as typeof ownTextRegions)(el).overflows;
      },
      [ownTextRegions.toString(), edge, by] as [string, string, number],
    );
  }

  for (const edge of ["left", "top", "right", "bottom"]) {
    it(`flags 2px past the ${edge} edge, and not the half pixel of rounding`, async () => {
      expect(await spill(edge, 2)).toBe(true);
      expect(await spill(edge, 0.5)).toBe(false);
    });
  }
});

describe("ownTextRegions: text an ancestor clips (#2332)", () => {
  const LONG = "A very long white title that overflows its box";
  /** `t`'s own text runs about 300px past its 100px box, to the right. */
  const text = (style = "") =>
    `<p id="t" style="margin: 0; white-space: nowrap; width: 100px; ${style}">${LONG}</p>`;
  const inBox = (style: string, inner: string) =>
    `<div id="clip" style="width: 100px; ${style}">${inner}</div>`;

  async function read(html: string) {
    await page.setContent(`<div style="padding: 20px; font: 16px sans-serif">${html}</div>`);
    return page.evaluate((src) => {
      const find = (root: Document | ShadowRoot): Element | null => {
        const hit = root.getElementById("t");
        if (hit) return hit;
        for (const e of Array.from(root.querySelectorAll("*"))) {
          const inside = e.shadowRoot && find(e.shadowRoot);
          if (inside) return inside;
        }
        return null;
      };
      return (new Function(`return (${src});`)() as typeof ownTextRegions)(find(document)!);
    }, ownTextRegions.toString());
  }

  it.each([
    ["overflow: hidden on the parent", inBox("overflow: hidden", text())],
    ["overflow-x: clip on the parent", inBox("overflow-x: clip", text())],
    ["overflow: hidden two levels up", inBox("overflow: hidden", `<div>${text()}</div>`)],
    ["contain: paint", inBox("contain: paint", text())],
    ["clip-path", inBox("clip-path: inset(0)", text())],
    [
      "clip-path round an absolute box, which overflow would not clip",
      inBox("clip-path: inset(0); height: 30px", text("position: absolute")),
    ],
    [
      "a positioned clip round an absolute box",
      inBox("overflow: hidden; position: relative; height: 30px", text("position: absolute")),
    ],
    [
      "a transformed clip round a fixed box",
      inBox("overflow: hidden; transform: translateX(0); height: 30px", text("position: fixed")),
    ],
    [
      "a clip above an absolute box's positioned parent",
      inBox(
        "overflow: hidden; height: 30px",
        `<div style="position: relative; height: 30px">${text("position: absolute")}</div>`,
      ),
    ],
    [
      "a clip round the text's shadow host",
      inBox("overflow: hidden", `<div><template shadowrootmode="open">${text()}</template></div>`),
    ],
    [
      "a clip inside the shadow tree the text is slotted into",
      `<div><template shadowrootmode="open"><div style="overflow: hidden; width: 100px"><slot></slot></div></template>${text()}</div>`,
    ],
  ])("is compared where it shows, not called overflow: %s", async (_what, html) => {
    const { regions, overflows } = await readShadow(html);
    expect(overflows).toBe(false);
    // Only the 100px that show, and its 1px of padding each side.
    expect(regions).toHaveLength(1);
    expect(regions![0]![2]).toBeCloseTo(102, 0);
  });

  it.each([
    ["the clip is wider than the box", inBox("overflow: hidden; width: 200px", text())],
    ["only the other axis is clipped", inBox("overflow-y: clip", text())],
    [
      "an absolute box escapes a static clip",
      inBox("overflow: hidden; height: 30px", text("position: absolute")),
    ],
    [
      "a fixed box escapes a positioned clip",
      inBox("overflow: hidden; position: relative; height: 30px", text("position: fixed")),
    ],
    ["display: contents has no overflow", inBox("overflow: hidden; display: contents", text())],
    ["an inline box has no overflow", inBox("overflow: hidden; display: inline", text())],
    [
      "the clip left none of it",
      inBox("overflow: hidden", text("position: relative; left: 5000px")),
    ],
  ])("is still overflow when %s", async (_what, html) => {
    expect((await readShadow(html)).overflows).toBe(true);
  });

  /** setContent parses no declarative shadow roots, so they are attached here. */
  async function readShadow(html: string) {
    if (!html.includes("shadowrootmode")) return read(html);
    await page.goto("about:blank");
    await page.evaluate((body) => {
      const holder = document.createElement("div");
      holder.style.cssText = "padding: 20px; font: 16px sans-serif";
      holder.innerHTML = body;
      document.body.append(holder);
      for (const t of Array.from(holder.querySelectorAll("template"))) {
        const host = t.parentElement!;
        host.attachShadow({ mode: "open" }).append(t.content);
        t.remove();
      }
    }, html);
    return page.evaluate((src) => {
      const inRoots = [
        document,
        ...Array.from(document.querySelectorAll("*"), (e) => e.shadowRoot),
      ];
      const el = inRoots.map((r) => r?.getElementById("t")).find(Boolean)!;
      return (new Function(`return (${src});`)() as typeof ownTextRegions)(el);
    }, ownTextRegions.toString());
  }
});

describe("scrollToOwnText (#2332)", () => {
  const SPACER = '<span style="display: inline-block; width: 900px; height: 900px"></span>';
  async function scroll(style: string, at: [number, number], inner = `Own text${SPACER}`) {
    await page.setContent(
      `<div id="t" style="width: 150px; height: 40px; white-space: nowrap; line-height: 20px; ${style}">${inner}</div>`,
    );
    return page.evaluate(
      ([src, x, y]) => {
        const el = document.getElementById("t")!;
        el.scrollTo(x, y);
        const from = (new Function(`return (${src});`)() as typeof scrollToOwnText)(el);
        const range = document.createRange();
        range.setStart(el.firstChild!, 0);
        range.setEnd(el.firstChild!, el.firstChild!.nodeType === 3 ? 8 : 0);
        const box = el.getBoundingClientRect();
        const r = range.getBoundingClientRect();
        return {
          from,
          shows:
            r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom,
        };
      },
      [scrollToOwnText.toString(), ...at] as [string, number, number],
    );
  }

  it("scrolls back to text scrolled out on either axis, and says from where", async () => {
    const top = "vertical-align: top";
    const spacer = SPACER.replace("display", `${top}; display`);
    expect(await scroll("overflow: auto", [400, 0], `Own text${spacer}`)).toEqual({
      from: [400, 0],
      shows: true,
    });
    expect(await scroll("overflow: scroll", [0, 300], `Own text${spacer}`)).toEqual({
      from: [0, 300],
      shows: true,
    });
  });

  it("leaves a box whose text shows, one a visitor cannot scroll, and one with no text", async () => {
    const spacer = SPACER.replace("display", "vertical-align: top; display");
    expect((await scroll("overflow: auto", [0, 0], `Own text${spacer}`)).from).toBeNull();
    expect((await scroll("overflow: hidden", [400, 0], `Own text${spacer}`)).from).toBeNull();
    expect((await scroll("overflow: auto", [400, 0], spacer)).from).toBeNull();
  });
});
