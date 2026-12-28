import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { mount, unmount, flushSync } from "svelte";
import { overviewFromSnapshot } from "../../src/lib/overview/view.js";
import { snapshot, healthy, NOW } from "./fixtures.js";
import { page as props } from "./page-props.svelte.js";

vi.mock("$app/navigation", () => ({ invalidate: async () => undefined, afterNavigate: () => {} }));

/**
 * P1-87 PR 5b (#2136): a drag that ends at a point outside the viewport has no position the
 * ticker can trust. Firefox reports a drop above the page at (0, -86), where elementFromPoint
 * finds nothing, so the ticker reads the drop only from a point inside the viewport, and a drop
 * at 0,0 stays unknown as it always did.
 */
describe("the ticker's dragend position (#2136)", () => {
  let target: HTMLDivElement;
  let app: ReturnType<typeof mount> | null = null;
  let elementFromPoint: ReturnType<typeof vi.fn>;
  let had: boolean;

  beforeEach(() => {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    target = document.createElement("div");
    document.body.append(target);
    // Happy-dom's hit test is not the browser's; the spy records which drop points the page asks about.
    had = "elementFromPoint" in document;
    elementFromPoint = vi.fn(() => null);
    Object.defineProperty(document, "elementFromPoint", {
      value: elementFromPoint,
      configurable: true,
    });
  });
  afterEach(async () => {
    if (app) await unmount(app);
    app = null;
    target.remove();
    if (!had) delete (document as { elementFromPoint?: unknown }).elementFromPoint;
    vi.useRealTimers();
  });

  /** Mount the page with one maintained site in its ticker, and return the ticker's window. */
  async function mountTicker(): Promise<HTMLElement> {
    vi.useFakeTimers({ now: NOW.getTime() });
    const view = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme" })] }),
      NOW,
    );
    props.data = { view, clockOffsetMs: 0 };
    const { default: Page } = await import("../../src/routes/+page.svelte");
    app = mount(Page, { target, props: props as never });
    flushSync();
    const win = target.querySelector<HTMLElement>(".ov-ticker-window");
    expect(win, "the ticker's window is on the page").not.toBeNull();
    return win!;
  }

  const dragEndAt = (el: HTMLElement, x: number, y: number) => {
    const e = new Event("dragend", { bubbles: true });
    Object.defineProperty(e, "clientX", { value: x });
    Object.defineProperty(e, "clientY", { value: y });
    el.dispatchEvent(e);
  };

  it("a drop above the page (Firefox's 0, -86) is unknown: the page asks the browser nothing", async () => {
    const win = await mountTicker();
    dragEndAt(win, 0, -86);
    expect(elementFromPoint).not.toHaveBeenCalled();
  });

  it("a drop past the viewport's edges is unknown too", async () => {
    const win = await mountTicker();
    dragEndAt(win, -5, 100);
    dragEndAt(win, 100, -5);
    dragEndAt(win, window.innerWidth + 1, 100);
    dragEndAt(win, 100, window.innerHeight + 1);
    expect(elementFromPoint).not.toHaveBeenCalled();
  });

  it("a drop at 0, 0 stays unknown, as before", async () => {
    const win = await mountTicker();
    dragEndAt(win, 0, 0);
    expect(elementFromPoint).not.toHaveBeenCalled();
  });

  it("a drop inside the viewport is read from the point under it (the control)", async () => {
    const win = await mountTicker();
    dragEndAt(win, 100, 120);
    expect(elementFromPoint).toHaveBeenCalledWith(100, 120);
  });
});
