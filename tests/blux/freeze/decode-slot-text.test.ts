import { describe, it, expect } from "vitest";
import { TextNode } from "node-html-parser";
import { decodeSlotText } from "../../../src/blux/freeze/decode-slot-text.js";
import { escapeHtml } from "../../../src/util/html.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as blux from "../../../src/blux/index.js";

// A slot's text is the export's HTML source. Seeds decode it once, before they
// write it into a Prismic rich-text field, which escapes it again on render.
const pageText = (html: string) => new TextNode(html).text;

describe("decodeSlotText", () => {
  it("decodes named, decimal and hex entities", () => {
    expect(decodeSlotText("Airport &amp; Hub")).toBe("Airport & Hub");
    expect(decodeSlotText("&copy; 2026")).toBe("\u00a9 2026");
    expect(decodeSlotText("&#38; &#x26; &#X26;")).toBe("& & &");
  });

  it("decodes once, so an escaped entity keeps its inner text", () => {
    expect(decodeSlotText("&amp;lt;")).toBe("&lt;");
  });

  it("decodes &nbsp; and &#160; to U+00A0", () => {
    expect(decodeSlotText("&nbsp;")).toBe("\u00a0");
    expect(decodeSlotText("&#160;")).toBe("\u00a0");
  });

  it("leaves text with no entity as it is, and does not read a tag-like run as markup", () => {
    expect(decodeSlotText("Plain copy, 3 < 4")).toBe("Plain copy, 3 < 4");
    expect(decodeSlotText("a <b>c</b> &amp;")).toBe("a <b>c</b> &");
  });

  it("gives back the same page text after the renderer escapes it", () => {
    for (const src of [
      "Airport &amp; Hub",
      "&amp;lt;b&amp;gt;",
      "&nbsp;x&#8217;s",
      "Tom &amp; Jerry",
    ]) {
      const decoded = decodeSlotText(src);
      expect(decoded).toBe(pageText(src));
      expect(pageText(escapeHtml(decoded))).toBe(pageText(src));
    }
  });

  it("is exported from the light @reddoorla/maintenance/blux subpath", () => {
    expect(blux.decodeSlotText).toBe(decodeSlotText);
    const pkg = JSON.parse(readFileSync(join(__dirname, "../../../package.json"), "utf-8"));
    expect(pkg.exports["./blux"]).toEqual({
      types: "./dist/blux/index.d.ts",
      import: "./dist/blux/index.js",
    });
  });
});
