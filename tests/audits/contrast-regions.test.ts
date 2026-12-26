import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { inflateSync } from "node:zlib";
import {
  EQUAL_PIXEL_TOLERANCE,
  forceTextPaint,
  hideTextPaint,
  ownTextRegions,
  restoreTextPaint,
  samePixels,
  screenEqualNode,
  scrollToOwnText,
} from "../../src/audits/util/contrast-equal.js";

/**
 * The 1:1 contrast check's geometry, in Chromium: what counts as text painting
 * outside its own box (#2333's four edges), the verdict on text a parent clips
 * (#2332), and the scroll back to text scrolled out of view.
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

/**
 * The verdict itself, on real pages: text a parent clips (#2332), text whose
 * blend mode hides any forced colour, and a page that moves on (#2331).
 */
describe("screenEqualNode, in Chromium", () => {
  const LONG = "A very long white title that overflows its box";
  /** `t`'s own text runs about 300px past its 100px box, to the right. */
  const text = (style = "", tag = "p") =>
    `<${tag} id="t" style="margin: 0; white-space: nowrap; width: 100px; color: #fff; ${style}">${LONG}</${tag}>`;
  const inBox = (style: string, inner: string) =>
    `<div style="width: 100px; ${style}">${inner}</div>`;
  const on = (ground: string, inner: string) =>
    `<div style="background: ${ground}; padding: 20px; font: 16px sans-serif">${inner}</div>`;

  /** A page script, given as text, runs as the check starts. */
  async function verdict(html: string, during?: string): Promise<string> {
    await page.goto("about:blank");
    await page.setContent(
      `<!doctype html><style>body { margin: 0; background: #fff }</style>${html}`,
    );
    await page.evaluate(() => {
      for (const t of Array.from(document.querySelectorAll("template"))) {
        const host = t.parentElement!;
        host.attachShadow({ mode: "open" }).append(t.content);
        t.remove();
      }
    });
    if (during) await page.evaluate(during);
    return screenEqualNode(page as unknown as Parameters<typeof screenEqualNode>[0], ["#t"], {
      resolveTargetElement: () => {
        const roots = [
          document,
          ...Array.from(document.querySelectorAll("*"), (e) => e.shadowRoot),
        ];
        return roots.map((r) => r?.getElementById("t")).find(Boolean) ?? null;
      },
      hideTextPaint,
      forceTextPaint,
      restoreTextPaint,
      samePixels,
      ownTextRegions,
      scrollToOwnText,
      inflate: (d) => new Uint8Array(inflateSync(d)),
      tolerance: EQUAL_PIXEL_TOLERANCE,
      timeout: 5000,
    });
  }

  it.each([
    ["overflow: hidden on the parent", inBox("overflow: hidden", text())],
    ["the clip has a border", inBox("overflow: hidden; border: 2px solid #ddd", text())],
    ["overflow: hidden two levels up", inBox("overflow: hidden", `<div>${text()}</div>`)],
    ["contain: paint", inBox("contain: paint", text())],
    [
      "clip-path cuts inside the box",
      `<div style="width: 300px; clip-path: inset(0 200px 0 0)">${text()}</div>`,
    ],
    [
      "a static clip with `translate` round an absolute box",
      inBox("overflow: hidden; height: 30px; translate: 0 1px", text("position: absolute")),
    ],
    [
      "a clip above an inline positioned parent",
      inBox(
        "overflow: hidden; height: 30px; transform: translateX(0)",
        `<span style="position: relative">${text("position: absolute")}</span>`,
      ),
    ],
    [
      "a clip round the text's shadow host",
      inBox("overflow: hidden", `<div><template>${text()}</template></div>`),
    ],
    ["nothing clips it, and all of it is white on white", text()],
  ])("fails white text on white, black past the clip: %s", async (_what, html) => {
    // The ground past the clip is black, so reading past it would see the text.
    const ground = html.startsWith("<p")
      ? "#fff"
      : "linear-gradient(90deg, #fff 124px, #000 124px)";
    const inner = html.startsWith("<p")
      ? html
      : html.replace("width: 100px;", "background: #fff; width: 100px;");
    expect(await verdict(on(ground, inner))).toBe("invisible");
  });

  it.each([
    ["nothing clips it", inBox("background: #fff", text())],
    [
      "the clip is wider than the box",
      inBox(
        "background: linear-gradient(90deg, #fff 100px, #000 100px); overflow: hidden; width: 200px",
        text(),
      ),
    ],
    ["a clip-path opens outward", inBox("background: #fff; clip-path: inset(0 -100vmax)", text())],
    [
      "overflow-clip-margin",
      inBox("background: #fff; overflow: clip; overflow-clip-margin: 400px", text()),
    ],
    [
      "an absolute box escapes a static clip",
      inBox("background: #fff; overflow: hidden; height: 30px", text("position: absolute")),
    ],
  ])("passes white text that shows on black past its box: %s", async (_what, html) => {
    expect(await verdict(on("#000", html))).toBe("drawn");
  });

  it("names, unjudged, spilled text a visitor would scroll the page to read, or that shows nowhere", async () => {
    const wide = `<div style="width: 1300px">${text("margin-left: 1200px; width: 50px")}</div>`;
    expect(await verdict(wide)).toBe("overflow");
    // No sideways scroll: what is past the edge is seen by nobody.
    expect(await verdict(`<style>html { overflow-x: hidden }</style>${wide}`)).toBe("invisible");
    expect(await verdict(`<style>body { overflow-x: hidden }</style>${wide}`)).toBe("invisible");
    const low = text("position: absolute; top: 690px; height: 2px; white-space: normal");
    expect(await verdict(`${low}<div style="height: 710px"></div>`)).toBe("overflow");
    const gone = inBox("overflow: clip", text("position: relative; left: 300px"));
    expect(await verdict(gone)).toBe("overflow");
    expect(await verdict(text("text-indent: -9999px; overflow: hidden"))).toBe("overflow");
  });

  it("judges text low in a scroll box where it can be read", async () => {
    const low = (ground: string) =>
      `<div style="overflow: auto; height: 100px; background: ${ground}"><p id="t" style="margin: 0; padding-top: 600px; color: #fff">Low text</p></div>`;
    expect(await verdict(low("#fff"))).toBe("invisible");
    const hosted = low("#fff")
      .replace("<p", "<div><template><p")
      .replace("</p>", "</p></template></div>");
    expect(await verdict(hosted)).toBe("invisible");
    expect(await verdict(low("#123"))).toBe("drawn");
    const far = (ground: string) =>
      `<div style="overflow: auto; width: 100px; background: ${ground}"><p id="t" style="margin: 0; padding-left: 3000px; width: 80px; color: #fff">Far</p></div>`;
    expect(await verdict(far("#fff"))).toBe("invisible");
    expect(await verdict(far("#123"))).toBe("drawn");
  });

  it.each([
    ["overlay", "#fff", "#fff"],
    ["screen", "#fff", "#fff"],
    ["soft-light", "#fff", "#fff"],
    ["multiply", "#000", "#000"],
  ])(
    "fails invisible text under mix-blend-mode: %s, on it or round it",
    async (mode, ink, ground) => {
      const h = (style: string) =>
        `<h1 id="t" style="margin: 0; color: ${ink}; ${style}">Heading</h1>`;
      const blend = `mix-blend-mode: ${mode}`;
      expect(await verdict(on(ground, h(blend)))).toBe("invisible");
      expect(await verdict(on(ground, `<div style="${blend}">${h("")}</div>`))).toBe("invisible");
      // Put back: the page is left as the site wrote it.
      expect(await page.evaluate(() => document.querySelectorAll('[style*="normal"]').length)).toBe(
        0,
      );
    },
  );

  it.each([
    [
      "blended, over a positioned background",
      `<section style="position: relative; padding: 40px"><div style="position: absolute; inset: 0; background: #fff"></div><p id="t" style="margin: 0; color: #fff; mix-blend-mode: multiply">Title</p></section>`,
    ],
    [
      "behind its blended parent's content",
      `<div style="mix-blend-mode: screen; background: #fff"><p id="t" style="margin: 0; color: #fff; position: relative; z-index: -1">Title</p></div>`,
    ],
    [
      "in a shadow tree, its host blended",
      `<div style="mix-blend-mode: screen"><template><p id="t" style="color: #fff">Title</p></template></div>`,
    ],
    [
      "slotted into a blended box",
      `<div><template><div style="mix-blend-mode: screen"><slot></slot></div></template><p id="t" style="color: #fff">Title</p></div>`,
    ],
    [
      "under a filter that makes everything white",
      `<div style="filter: brightness(0) invert(1)"><p id="t" style="color: #fff">Title</p></div>`,
    ],
    [
      "fixed inside a filtered box",
      `<div style="filter: saturate(2); margin: 90px; height: 50px"><p id="t" style="position: fixed; top: 0; left: 0; width: 5px; margin: 0; color: #fff">Title</p></div>`,
    ],
    [
      "under a filter of its own",
      `<p id="t" style="filter: brightness(0) invert(1); color: #fff">Title</p>`,
    ],
    ["spilling, below the fold", `<div style="height: 2000px"></div>${text()}`],
    [
      "past the bottom of a page that cannot scroll",
      `<style>html { overflow-y: hidden }</style>${text("position: absolute; top: 690px; height: 2px; white-space: normal")}<div style="height: 710px"></div>`,
    ],
    [
      "low in the scroll box it is slotted into",
      `<div><template><div style="overflow: auto; height: 100px"><slot></slot></div></template><p id="t" style="margin: 0; padding-top: 600px; color: #fff">Low text</p></div>`,
    ],
  ])("fails white text on white %s", async (_what, html) => {
    expect(await verdict(html)).toBe("invisible");
    expect(
      await page.evaluate(
        () => document.querySelectorAll('[style*="isola"], [style*="opacity"]').length,
      ),
    ).toBe(0);
  });

  it("passes text a clipped background draws from round its slot, and puts that box back", async () => {
    const clipped = `<div><template><div style="background: #123; background-clip: text"><slot></slot></div></template><p id="t" style="margin: 0; color: transparent">Title</p></div>`;
    expect(await verdict(clipped)).toBe("drawn");
    const blended = clipped.replace(
      "background: #123; background-clip: text",
      "mix-blend-mode: screen",
    );
    expect(await verdict(blended.replace("transparent", "#fff"))).toBe("invisible");
    const style = () =>
      document.querySelector("body > div")!.shadowRoot!.querySelector("div")!.getAttribute("style");
    expect(await page.evaluate(style)).toBe("mix-blend-mode: screen");
  });

  it("leaves alone a box the page blends or filters during the check", async () => {
    // The class lands as the text is hidden, before it is painted black.
    const during = `new MutationObserver((_, seen) => { seen.disconnect(); document.querySelector("main").className = "b"; }).observe(document.getElementById("t"), { attributes: true, attributeFilter: ["style"] })`;
    await verdict(
      `<style>.b { filter: blur(4px); mix-blend-mode: multiply }</style><main><p id="t" style="color: #fff">Title</p></main>`,
      during,
    );
    expect(await page.evaluate(() => document.querySelector("main")!.outerHTML)).toMatch(
      /^<main class="b"><p/,
    );
  });

  it("names, unjudged, text that runs off the left or the top of a page scrolled to it", async () => {
    const rtl = `<div style="width: 6000px; height: 40px">${text("margin-left: 4000px; width: 50px; direction: rtl").replace(LONG, `${LONG} `.repeat(8))}</div>`;
    expect(await verdict(rtl)).toBe("overflow");
    const up = `<div style="height: 3000px"></div>${text("display: flex; align-items: flex-end; height: 20px; white-space: normal; line-height: 200px")}<div style="height: 1500px"></div>`;
    expect(await verdict(up)).toBe("overflow");
  });

  it("looks where the text is on a screen with a device scale", async () => {
    const plain = page;
    page = await browser.newPage({ deviceScaleFactor: 2 });
    try {
      const lines = `<p id="t" style="margin: 0; width: 100px; height: 2px; white-space: nowrap; line-height: 100px; color: #fff">First line<br>Second line</p>`;
      const ground = "linear-gradient(#fff 120px, #000 120px)";
      const at = (g: string) => `<div style="background: ${g}; height: 300px">${lines}</div>`;
      expect(await verdict(at(ground))).toBe("drawn");
      expect(await verdict(at("#fff"))).toBe("invisible");
    } finally {
      await page.close();
      page = plain;
    }
  });

  it("never fails legible text because a popup over it closed during the check", async () => {
    // The popup goes on the nth time the check styles the text, not on a clock.
    const legible = `<p id="t" style="color: #fff; background: linear-gradient(#123, #123)">Legible on a dark image</p><div id="popup" style="position: fixed; inset: 0; background: #fff"></div>`;
    const found: string[] = [];
    for (let n = 1; n <= 5; n++) {
      found.push(
        await verdict(
          legible,
          `(() => { let left = ${n}; new MutationObserver(() => { if (--left === 0) document.getElementById("popup").remove(); }).observe(document.getElementById("t"), { attributes: true, attributeFilter: ["style"] }); })()`,
        ),
      );
    }
    expect(found).not.toContain("invisible");
    // Not vacuous: closed after the first hidden shot, the forced text shows.
    expect(found).toContain("unsettled");
  });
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
        const { from } = (new Function(`return (${src});`)() as typeof scrollToOwnText)(el);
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
