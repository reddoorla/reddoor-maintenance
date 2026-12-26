import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// #2120: in forced-colours mode the browser paints a border, and drops the
// background and box-shadow. Each Broken and Attention marker therefore needs
// a border of its own (transparent, so the normal look is unchanged), or it
// shrinks to a bare fill next to its bordered siblings.
const SRC = join(import.meta.dirname, "../../src");
const SHEETS = [join(SRC, "lib/cockpit/health.css"), join(SRC, "routes/s/[slug]/site.css")];
const MARKERS = [".pill.broken", ".pill.attention", ".chip.broken"];

/** The declarations of every rule whose selector list names exactly this selector. */
function bodiesOf(css: string, selector: string): string[] {
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...bare.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, sel]) => sel!.split(",").some((s) => s.trim() === selector))
    .map(([, , body]) => body!);
}

describe("forced colours keep each Broken and Attention marker's border", () => {
  for (const sheet of SHEETS) {
    const css = readFileSync(sheet, "utf8");
    const name = sheet.slice(SRC.length);
    for (const marker of MARKERS) {
      it(`${name}: ${marker} has a border`, () => {
        const bodies = bodiesOf(css, marker);
        expect(bodies.length, `${marker} is styled in ${name}`).toBeGreaterThan(0);
        for (const body of bodies) {
          expect(body).toMatch(/(^|;|\s)border\s*:\s*1px\s+solid\s+transparent\s*;/);
        }
      });
    }
  }
});
