import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { mount, unmount, flushSync } from "svelte";
import { overviewFromSnapshot } from "../../src/lib/overview/view.js";
import { markerAt } from "../../src/lib/overview/cycle.js";
import { setBarWindow, startFreshness, type FreshnessDeps } from "../../src/lib/freshness.js";
import { snapshot, night } from "./fixtures.js";
import { page as props } from "./page-props.svelte.js";

vi.mock("$app/navigation", () => ({ invalidate: async () => undefined, afterNavigate: () => {} }));

/**
 * P1-87 PR 5a, review round 4 and the bar's minors: the page's clock reads the layout's offset
 * for the snapshot in hand, live (#2091), and the newer-data notice is not raised inside the bar's
 * own refresh window (#2086). Both are the page's wiring to the layout, so they are tested on the
 * mounted page and on the freshness check it hands its window to.
 */

const MIN = 60_000;

/** The page's own marker as a fraction of the bar, from its inline style. */
const markerFraction = (target: HTMLElement): number =>
  Number.parseFloat(target.querySelector<HTMLElement>(".ov-cycle-marker")!.style.left) / 100;

describe("the page's clock reads the layout's offset, live (#2091)", () => {
  let target: HTMLDivElement;
  let app: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    target = document.createElement("div");
    document.body.append(target);
  });
  afterEach(async () => {
    if (app) await unmount(app);
    app = null;
    target.remove();
    setBarWindow(null);
    vi.useRealTimers();
  });

  it("a re-read's offset moves the marker at the next tick, not only the one measured at mount", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-10-27T12:00:00.000Z") });
    // A recorded night after its window: the marker moves with the page's clock.
    const view = overviewFromSnapshot(
      snapshot({ nights: [night("2026-10-26")], sites: [] }),
      new Date("2026-10-27T12:00:00.000Z"),
    );
    props.data = { view, clockOffsetMs: 0 };
    const { default: Page } = await import("../../src/routes/+page.svelte");
    app = mount(Page, { target, props: props as never });
    flushSync();
    // The layout's offset for a re-read's snapshot: the server's clock is now 10 minutes ahead.
    props.data = { view, clockOffsetMs: 10 * MIN };
    flushSync();
    await vi.advanceTimersByTimeAsync(MIN);
    flushSync();
    // The page's clock is 12:11 now (12:01 by this browser, plus the new offset).
    const at = Date.parse("2026-10-27T12:11:00.000Z");
    expect(markerFraction(target)).toBeCloseTo(
      markerAt({ next: view.cycle.next }, view.cycle.windowEndIso, at),
      6,
    );
  });

  it("the wait's spoken phrase carries the countdown the bar shows (#2094)", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-10-27T12:00:00.000Z") });
    const view = overviewFromSnapshot(
      snapshot({ nights: [night("2026-10-26")], sites: [] }),
      new Date("2026-10-27T12:00:00.000Z"),
    );
    props.data = { view, clockOffsetMs: 0 };
    const { default: Page } = await import("../../src/routes/+page.svelte");
    app = mount(Page, { target, props: props as never });
    flushSync();
    const wait = target.querySelector(".ov-cycle-seg.wait")!;
    // The visible countdown is hidden from a screen reader, so the phrase is its only source.
    const shown = wait.querySelector(".ov-cycle-until")!.textContent!.trim();
    expect(shown).toBe("in 18 hours");
    expect(wait.querySelector(".visually-hidden")!.textContent).toBe(
      `Next run, ${view.cycle.next.startsAt} ${shown}`,
    );
  });
});

describe("the newer-data notice inside the bar's refresh window (#2086)", () => {
  const version = (v: number) => async () => new Response(JSON.stringify({ ok: true, version: v }));
  const deps = (answer: () => Promise<Response>): FreshnessDeps => ({
    fetch: vi.fn<FreshnessDeps["fetch"]>(answer),
    signedOut: vi.fn(),
  });
  const env = { isVisible: () => true, listen: () => () => undefined };

  afterEach(() => {
    setBarWindow(null);
    vi.useRealTimers();
  });

  it("a newer store inside the window raises no notice; the check after the window does", async () => {
    vi.useFakeTimers();
    let inWindow = true;
    setBarWindow(() => inWindow);
    const onNewer = vi.fn();
    const c = startFreshness(() => ({ version: 41 }), deps(version(42)), env, onNewer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onNewer, "inside the window: the bar's own re-read brings it").not.toHaveBeenCalled();
    inWindow = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onNewer, "after the window the check asks again and raises it").toHaveBeenCalledTimes(1);
    c.stop();
  });

  it("a cleared window (the page unmounted) raises the notice as before", async () => {
    vi.useFakeTimers();
    setBarWindow(() => true);
    setBarWindow(null);
    const onNewer = vi.fn();
    const c = startFreshness(() => ({ version: 41 }), deps(version(42)), env, onNewer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onNewer).toHaveBeenCalledTimes(1);
    c.stop();
  });

  it("the overview clears the window on unmount, so a notice after it is raised", async () => {
    // 07:30Z: inside the run's window (it ends at 11:07Z), so the view's refresh window is open.
    const RUNNING = new Date("2026-10-27T07:30:00.000Z");
    vi.useFakeTimers({ now: RUNNING.getTime() });
    const target = document.createElement("div");
    document.body.append(target);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    // A running view: its window is open now, so the page holds the window while mounted.
    const view = overviewFromSnapshot(snapshot({ nights: [], sites: [] }), RUNNING);
    props.data = { view, clockOffsetMs: 0 };
    const { default: Page } = await import("../../src/routes/+page.svelte");
    const app = mount(Page, { target, props: props as never });
    flushSync();
    const onNewer = vi.fn();
    const c = startFreshness(() => ({ version: 41 }), deps(version(42)), env, onNewer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onNewer, "mounted, inside the window").not.toHaveBeenCalled();
    await unmount(app);
    c.stop();
    const after = startFreshness(() => ({ version: 41 }), deps(version(42)), env, onNewer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onNewer, "unmounted: the window is gone").toHaveBeenCalledTimes(1);
    after.stop();
    target.remove();
  });
  // The page's own window check (#2086): a notice outside the window is raised, and the page's
  // offset, not the browser's clock, decides which side of the window a moment is on.
  it("a newer store after a recorded view's window raises the notice on the mounted page", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-10-27T12:00:00.000Z") });
    const target = document.createElement("div");
    document.body.append(target);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    // A recorded night: its window is the next run's, which starts after this moment.
    const view = overviewFromSnapshot(
      snapshot({ nights: [night("2026-10-26")], sites: [] }),
      new Date("2026-10-27T12:00:00.000Z"),
    );
    props.data = { view, clockOffsetMs: 0 };
    const { default: Page } = await import("../../src/routes/+page.svelte");
    const app = mount(Page, { target, props: props as never });
    flushSync();
    const onNewer = vi.fn();
    const c = startFreshness(() => ({ version: 41 }), deps(version(42)), env, onNewer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onNewer, "outside the window: the notice is raised").toHaveBeenCalledTimes(1);
    c.stop();
    await unmount(app);
    target.remove();
  });

  it("the page's offset decides the window: a browser clock inside it, offset past its end, raises the notice", async () => {
    // The browser reads 07:30Z, inside the run's window (it ends at 11:07Z); the layout's offset
    // puts the page's clock at 13:30Z, past it. The window check reads the page's clock.
    vi.useFakeTimers({ now: Date.parse("2026-10-27T07:30:00.000Z") });
    const target = document.createElement("div");
    document.body.append(target);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    const view = overviewFromSnapshot(
      snapshot({ nights: [], sites: [] }),
      new Date("2026-10-27T07:30:00.000Z"),
    );
    props.data = { view, clockOffsetMs: 6 * 60 * MIN };
    const { default: Page } = await import("../../src/routes/+page.svelte");
    const app = mount(Page, { target, props: props as never });
    flushSync();
    const onNewer = vi.fn();
    const c = startFreshness(() => ({ version: 41 }), deps(version(42)), env, onNewer);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onNewer, "the page's clock is past the window").toHaveBeenCalledTimes(1);
    c.stop();
    await unmount(app);
    target.remove();
  });
});
