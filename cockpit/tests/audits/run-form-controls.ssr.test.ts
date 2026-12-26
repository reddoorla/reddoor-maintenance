import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// iOS Safari zooms the viewport on focus of any form control whose font-size is
// under 16px. Every control RunForm renders must be covered by a 16px rule in
// audits.css, so a new control cannot slip in at the surrounding 0.9rem.
const ROOT = join(import.meta.dirname, "../../src");
const FORM = readFileSync(join(ROOT, "lib/audits/RunForm.svelte"), "utf8");
const CSS = readFileSync(join(ROOT, "routes/audits/audits.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

/** Each rule as its selector list and its declarations, comments already removed. */
const RULES = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selectors: m[1]!.split(",").map((s) => s.trim()),
  body: m[2]!,
}));

/** The selector each control in the form needs, e.g. `.run-form select`. */
function controlSelectors(): Array<{ tag: string; selector: string }> {
  const out: Array<{ tag: string; selector: string }> = [];
  for (const m of FORM.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
    const tag = m[1]!;
    if (tag === "input") {
      const type = /\btype="([^"]+)"/.exec(m[2]!)?.[1] ?? "text";
      out.push({ tag, selector: `.run-form input[type="${type}"]` });
    } else {
      out.push({ tag, selector: `.run-form ${tag}` });
    }
  }
  return out;
}

const sixteenPx = (selector: string) =>
  RULES.some((r) => r.selectors.includes(selector) && /font-size\s*:\s*16px\s*;?/.test(r.body));

describe("RunForm controls in audits.css", () => {
  const controls = controlSelectors();

  it("renders the controls this test checks", () => {
    expect(controls.map((c) => c.tag).sort()).toEqual(
      ["input", "input", "select", "textarea", "textarea"].sort(),
    );
  });

  for (const { selector } of controls) {
    it(`gives ${selector} a 16px font size`, () => {
      expect(sixteenPx(selector)).toBe(true);
    });
  }

  it("has no form control left at a smaller size", () => {
    const uncovered = controls.filter((c) => !sixteenPx(c.selector)).map((c) => c.selector);
    expect(uncovered).toEqual([]);
  });
});
