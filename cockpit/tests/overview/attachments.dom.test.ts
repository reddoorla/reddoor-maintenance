import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { overviewFromSnapshot } from "../../src/lib/overview/view.js";
import { snapshot, NOW } from "./fixtures.js";

vi.mock("$app/navigation", () => ({
  invalidate: vi.fn(async () => undefined),
  afterNavigate: () => {},
}));

/**
 * P1-165: svelte 5.63 deprecates `use:`, so the overview's count-up moved to
 * `{@attach fromAction(countUp, …)}`. The action marks every figure it runs on, counted or
 * counting, at mount; a figure with neither mark was never handed to it.
 */
describe("the overview's figures are handed to the count-up (P1-165)", () => {
  let target: HTMLDivElement;
  let unmountApp: (() => Promise<void>) | null = null;

  beforeEach(() => {
    target = document.createElement("div");
    document.body.append(target);
    vi.useFakeTimers({ now: NOW.getTime() });
    vi.resetModules();
  });
  afterEach(async () => {
    if (unmountApp) await unmountApp();
    unmountApp = null;
    target.remove();
    vi.useRealTimers();
  });

  it("marks every tile's figure counted or counting at mount", async () => {
    const { mount, unmount, flushSync } = await import("svelte");
    const { page: props } = await import("./page-props.svelte.js");
    props.data = { view: overviewFromSnapshot(snapshot(), NOW), clockOffsetMs: 0 };
    const { default: Page } = await import("../../src/routes/+page.svelte");
    const app = mount(Page, { target, props: props as never });
    flushSync();
    unmountApp = () => unmount(app);

    const figures = [...target.querySelectorAll<HTMLElement>(".ov-tile p.ov-num")];
    expect(figures.length, "the fixture draws tiles").toBeGreaterThan(0);
    for (const f of figures) {
      expect(f.hasAttribute("data-counted") || f.hasAttribute("data-counting"), f.outerHTML).toBe(
        true,
      );
    }
  });
});
