import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBluxCommand } from "../../../src/cli/commands/blux.js";
import type { Slot } from "../../../src/blux/freeze/types.js";

// freezeSite settles the export in a browser; the CLI wiring is what is under
// test here, so the freezer returns a canned manifest.
const frozen = vi.hoisted(() => ({ slots: [] as unknown[] }));

vi.mock("../../../src/blux/freeze/index.js", () => ({
  freezeSite: async () => ({
    manifest: { site: "s", uid: "home", title: "T", fontLinks: [], slots: frozen.slots },
    templateHtml: "",
    styleCss: "",
    imageBoxes: { viewport: 1440, boxes: {} },
  }),
  emitFrozen: async () => ({
    template: "t.html",
    style: "t.css",
    fonts: "t.fonts.json",
    manifest: "s.slots.json",
    imageBoxes: "t.image-boxes.json",
  }),
}));

vi.mock("../../../src/blux/freeze/favicon.js", () => ({
  emitFavicon: async () => null,
}));

const text = (key: string, t: string): Slot => ({ key, kind: "text", text: t, section: "s0" });

describe("blux freeze prints a note for entity text", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "freeze-note-"));
    writeFileSync(join(dir, "index.html"), "<html></html>");
  });

  it("names the count and decodeSlotText when slot text holds entities", async () => {
    frozen.slots = [
      text("s0.t0", "Airport &amp; Hub"),
      text("s0.t1", "&#8217;s"),
      text("s0.t2", "plain copy"),
    ];
    const r = await runBluxCommand("freeze", dir, { out: join(dir, "out") });
    expect(r.code).toBe(0);
    const lines = r.output.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("2 text slots hold HTML entities");
    expect(lines[1]).toContain("decodeSlotText");
  });

  it("reads one slot as 'holds', not 'hold'", async () => {
    frozen.slots = [text("s0.t0", "Airport &amp; Hub")];
    const r = await runBluxCommand("freeze", dir, { out: join(dir, "out") });
    expect(r.output.split("\n")[1]).toContain("1 text slot holds HTML entities");
  });

  it("prints no note when no slot text holds an entity", async () => {
    frozen.slots = [text("s0.t0", "plain copy"), text("s0.t1", "3 < 4")];
    const r = await runBluxCommand("freeze", dir, { out: join(dir, "out") });
    expect(r.code).toBe(0);
    expect(r.output).not.toContain("decodeSlotText");
    expect(r.output.split("\n")).toHaveLength(1);
  });
});
