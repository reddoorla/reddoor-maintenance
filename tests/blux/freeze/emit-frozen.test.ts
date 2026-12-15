import { describe, it, expect } from "vitest";
import { randomInt } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitFrozen } from "../../../src/blux/freeze/index.js";
import type { FrozenResult } from "../../../src/blux/freeze/types.js";

// emitFrozen's frozen/ dir is site-repo-ready: uid-keyed filenames matching
// the starter's artifact globs (frozen/<uid>.{html,style.css,fonts.json}
// [+ .map.json]), while the slots manifest stays site-keyed for migrate-frozen.
const base: FrozenResult = {
  manifest: {
    site: "the-pointe",
    uid: "home",
    title: "T",
    fontLinks: ["https://fonts.googleapis.com/css?family=X"],
    slots: [],
  },
  templateHtml: `<div id="burbank_map"></div>`,
  styleCss: ".x{}",
  imageBoxes: {
    viewport: 1440,
    boxes: { "s0.i0": { w: 1425, h: 760, source: 3960 } },
  },
};

describe("emitFrozen", () => {
  it("emits uid-keyed template/style/fonts + site-keyed slots manifest", async () => {
    const out = mkdtempSync(join(tmpdir(), "emit-"));
    const paths = await emitFrozen(out, base);

    expect(paths.template).toBe(join(out, "frozen", "home.html"));
    expect(paths.style).toBe(join(out, "frozen", "home.style.css"));
    expect(paths.fonts).toBe(join(out, "frozen", "home.fonts.json"));
    expect(paths.manifest).toBe(join(out, "the-pointe.slots.json"));
    expect(paths.imageBoxes).toBe(join(out, "frozen", "home.image-boxes.json"));
    expect(paths.map).toBeUndefined();

    // The render reads this to ask the CDN for the size the page paints, so it
    // has to land in frozen/ under the uid like every other artifact glob.
    expect(JSON.parse(readFileSync(paths.imageBoxes, "utf-8"))).toEqual(base.imageBoxes);

    // fonts.json is the starter's expected shape: a plain array of hrefs.
    expect(JSON.parse(readFileSync(paths.fonts, "utf-8"))).toEqual(base.manifest.fontLinks);
    expect(existsSync(join(out, "frozen", "home.map.json"))).toBe(false);
  });

  it("emits <uid>.map.json when the freeze carried a map config", async () => {
    const out = mkdtempSync(join(tmpdir(), "emit-"));
    const mapConfig = {
      mountId: "burbank_map",
      mid: "1KwcmcAbc-9",
      layers: [{ name: "Hotels", lid: "L1", initiallyVisible: true, preserveViewport: false }],
      toggles: [],
      styles: [],
    };
    const paths = await emitFrozen(out, { ...base, mapConfig });

    expect(paths.map).toBe(join(out, "frozen", "home.map.json"));
    expect(JSON.parse(readFileSync(paths.map!, "utf-8"))).toEqual(mapConfig);
  });

  it("stores no third-party key from the export (reddoor-workspace P1-148)", async () => {
    const pick = (n: number) =>
      Array.from(
        { length: n },
        () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[randomInt(62)],
      ).join("");
    const key = "AIza" + pick(35);
    const out = mkdtempSync(join(tmpdir(), "emit-"));
    const paths = await emitFrozen(out, {
      ...base,
      templateHtml: `<div id="burbank_map"><iframe src="https://www.google.com/maps/embed/v1/place?key=${key}&q=x"></iframe></div>`,
      styleCss: `.map{background:url("https://maps.googleapis.com/maps/api/staticmap?key=${key}")}`,
    });
    for (const p of [paths.template, paths.style]) {
      const stored = readFileSync(p, "utf8");
      expect(stored).not.toContain(key);
      expect(stored).toContain("REDACTED-gcp-api-key");
    }
  });

  it("stores no key in any emitted JSON: slots, fonts, image boxes, map (reddoor-workspace P1-148)", async () => {
    const key =
      "AIza" +
      Array.from({ length: 35 }, () => "abcdefghijklmnop0123456789"[randomInt(26)]).join("");
    const out = mkdtempSync(join(tmpdir(), "emit-"));
    const paths = await emitFrozen(out, {
      ...base,
      manifest: {
        ...base.manifest,
        fontLinks: [`https://fonts.example/css?family=X&key=${key}`],
        metaImageUrl: `https://maps.googleapis.com/maps/api/staticmap?key=${key}`,
        slots: [
          {
            key: "s0.i0",
            kind: "image",
            url: `https://cdn.example/a.jpg?key=${key}`,
            section: "s0",
          },
          { key: "s0.t0", kind: "text", text: `Our key is ${key}`, section: "s0" },
        ],
      },
      imageBoxes: { viewport: 1440, boxes: { [`s0.i0?key=${key}`]: { w: 1, h: 1, source: 1 } } },
      mapConfig: {
        mountId: "burbank_map",
        mid: key,
        layers: [],
        toggles: [],
        styles: [],
      },
    });
    for (const p of [paths.manifest, paths.fonts, paths.imageBoxes, paths.map!]) {
      const stored = readFileSync(p, "utf8");
      expect(stored, p).not.toContain(key);
      expect(stored, p).toContain("REDACTED-gcp-api-key");
      expect(() => JSON.parse(stored), p).not.toThrow();
    }
  });
});
