import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { mount, unmount, flushSync } from "svelte";
import { overviewFromSnapshot } from "../../src/lib/overview/view.js";
import { FEED_MS } from "../../src/lib/overview/motion.js";
import { snapshot, night, event, NOW } from "./fixtures.js";
import { page as props } from "./page-props.svelte.js";

vi.mock("$app/navigation", () => ({ invalidate: async () => undefined, afterNavigate: () => {} }));

/**
 * P1-87 minors: what a data refresh keeps. A feed line's slide is its own (#2166), and a focused
 * trend chart stays on its night when the window moves on (#2174). The page is mounted once and
 * given new views, as a re-read gives it one.
 */
describe("the overview across a data refresh (P1-87 minors)", () => {
  let target: HTMLDivElement;
  let app: ReturnType<typeof mount> | null = null;
  const DAY = 86_400_000;

  beforeEach(() => {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    target = document.createElement("div");
    document.body.append(target);
  });
  afterEach(async () => {
    if (app) await unmount(app);
    app = null;
    target.remove();
    vi.useRealTimers();
  });

  // The layout's offset for the view: the server's clock against this one (#2091).
  const withOffset = (view: ReturnType<typeof overviewFromSnapshot>) => ({
    view,
    clockOffsetMs: Date.parse(view.cycle.nowIso) - Date.now(),
  });
  async function mountWith(view: ReturnType<typeof overviewFromSnapshot>) {
    props.data = withOffset(view);
    const { default: Page } = await import("../../src/routes/+page.svelte");
    app = mount(Page, { target, props: props as never });
    flushSync();
  }
  const show = (view: ReturnType<typeof overviewFromSnapshot>) => {
    props.data = withOffset(view);
    flushSync();
  };

  /** The feed's lines marked new, by their words. */
  const marked = () =>
    [...target.querySelectorAll(".ov-lately li[data-new]")].map((li) =>
      li.textContent!.replace(/\s+/g, " ").trim(),
    );

  it("a second refresh within FEED_MS keeps the first one's new line marked until its own slide ends (#2166)", async () => {
    vi.useFakeTimers({ now: NOW.getTime() });
    // Each event keeps its own stamp across the views, as a stored event does.
    const hoursAgo = { old: 3, x: 2, y: 1 } as Record<string, number>;
    const at = (id: string) => new Date(NOW.getTime() - hoursAgo[id]! * 3_600_000).toISOString();
    const feed = (...ids: string[]) =>
      overviewFromSnapshot(
        snapshot({
          feedEvents: ids.map((id) =>
            event({ id, ts: at(id), type: id === "old" ? "pr_automerged" : "vuln_cleared" }),
          ),
        }),
        NOW,
      );
    await mountWith(feed("old"));
    expect(marked(), "the first render marks nothing").toEqual([]);
    show(feed("x", "old"));
    const [x] = marked();
    expect(x, "one line marked").toBeDefined();
    expect(marked()).toEqual([x]);
    await vi.advanceTimersByTimeAsync(100);
    show(feed("y", "x", "old"));
    const both = marked();
    expect(both, "both new lines slide: the second refresh adds to the first").toHaveLength(2);
    expect(both).toContain(x);
    const y = both.find((t) => t !== x)!;
    await vi.advanceTimersByTimeAsync(FEED_MS - 100);
    flushSync();
    expect(marked(), "the first line's slide is over; the second's is not").toEqual([y]);
    await vi.advanceTimersByTimeAsync(100);
    flushSync();
    expect(marked(), "each mark ends with its own slide").toEqual([]);
  });

  // Review round 1 (correctness and accessibility lenses): a line that leaves the feed and comes
  // back within FEED_MS slides again for the whole of FEED_MS; the first timer does not cut it.
  it("a line that comes back within FEED_MS slides for its whole time again (#2166, review round 1)", async () => {
    vi.useFakeTimers({ now: NOW.getTime() });
    const feed = (...ids: string[]) =>
      overviewFromSnapshot(
        snapshot({
          feedEvents: ids.map((id) =>
            event({
              id,
              ts: new Date(NOW.getTime() - (id === "x" ? 1 : 3) * 3_600_000).toISOString(),
              type: id === "x" ? "vuln_cleared" : "pr_automerged",
            }),
          ),
        }),
        NOW,
      );
    await mountWith(feed("old"));
    show(feed("x", "old"));
    const [x] = marked();
    expect(x).toBeDefined();
    await vi.advanceTimersByTimeAsync(100);
    show(feed("old"));
    await vi.advanceTimersByTimeAsync(100);
    show(feed("x", "old"));
    expect(marked(), "back, and new again").toEqual([x]);
    await vi.advanceTimersByTimeAsync(FEED_MS - 200);
    flushSync();
    expect(marked(), "the first add's time is up; the second's is not").toEqual([x]);
    await vi.advanceTimersByTimeAsync(200);
    flushSync();
    expect(marked()).toEqual([]);
  });

  /** The first trend chart's slider. */
  const slider = () => target.querySelector<SVGElement>("figure.ov-trend svg.ov-chart")!;
  const key = (k: string) => {
    slider().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    flushSync();
  };
  /** Twenty nights (the charts draw from 14) ending the night before `now`, newest first, as the
   *  reader returns them. */
  const nightsTo = (now: Date) =>
    Array.from({ length: 20 }, (_, i) =>
      night(new Date(now.getTime() - (i + 1) * DAY).toISOString().slice(0, 10)),
    );
  const viewAt = (now: Date) => overviewFromSnapshot(snapshot({ nights: nightsTo(now) }), now);

  it("a refresh that moves the window on keeps a focused chart on the same night, and a night that left reads as none (#2174)", async () => {
    vi.useFakeTimers({ now: NOW.getTime() });
    await mountWith(viewAt(NOW));
    const n = Number(slider().getAttribute("aria-valuemax"));
    expect(n, "the chart has nights to step through").toBeGreaterThan(3);
    key("Home");
    key("ArrowRight");
    key("ArrowRight");
    expect(slider().getAttribute("aria-valuenow")).toBe("3");
    const night3 = slider().getAttribute("aria-valuetext")!.split(":")[0]!;
    const later = new Date(NOW.getTime() + DAY);
    vi.setSystemTime(later);
    show(viewAt(later));
    expect(
      slider().getAttribute("aria-valuetext")!.split(":")[0],
      "the same night after the window moved on",
    ).toBe(night3);
    expect(slider().getAttribute("aria-valuenow"), "one place earlier now").toBe("2");

    key("Home");
    const oldest = slider().getAttribute("aria-valuetext")!.split(":")[0]!;
    const next = new Date(later.getTime() + DAY);
    vi.setSystemTime(next);
    show(viewAt(next));
    expect(slider().getAttribute("aria-valuetext")!.split(":")[0]).not.toBe(oldest);
    expect(
      slider().getAttribute("aria-valuenow"),
      "the chosen night left the window: no night is chosen, so the slider reports the newest",
    ).toBe(slider().getAttribute("aria-valuemax"));
  });

  // #2209: a preview is a place, so it ends when a chart's nights change length (a column is added,
  // and every hit rect moves under a resting pointer) or the charts go back to collecting.
  const TREND_IDLE = "Point at a night, or focus the chart and use the arrow keys, to read it.";
  const viewWith = (count: number, now: Date) =>
    overviewFromSnapshot(
      snapshot({
        nights: Array.from({ length: count }, (_, i) =>
          night(new Date(now.getTime() - (i + 1) * DAY).toISOString().slice(0, 10)),
        ),
      }),
      now,
    );
  const hoverOn = (k: number) => {
    const enter = new Event("pointerenter");
    Object.defineProperty(enter, "pointerType", { value: "mouse" });
    target.querySelectorAll<SVGRectElement>("figure.ov-trend rect.ov-hit")[k]!.dispatchEvent(enter);
    flushSync();
  };
  const readoutText = () =>
    target.querySelector("figure.ov-trend p.ov-trend-readout")!.textContent!.trim();

  it("a preview ends when a chart gains a column (#2209)", async () => {
    vi.useFakeTimers({ now: NOW.getTime() });
    await mountWith(viewWith(20, NOW));
    hoverOn(5);
    expect(readoutText()).not.toBe(TREND_IDLE);
    show(viewWith(21, NOW));
    expect(readoutText(), "the resting pointer names no night now").toBe(TREND_IDLE);
  });

  it("a preview ends when the charts go back to collecting and return (#2209)", async () => {
    vi.useFakeTimers({ now: NOW.getTime() });
    await mountWith(viewWith(20, NOW));
    hoverOn(5);
    expect(readoutText()).not.toBe(TREND_IDLE);
    show(viewWith(10, NOW));
    expect(target.querySelector("figure.ov-trend")).toBeNull();
    show(viewWith(20, NOW));
    expect(readoutText(), "the same length back, but the preview began before").toBe(TREND_IDLE);
  });

  // Review round 1 (correctness and accessibility lenses): a hover is where the pointer rests, so
  // after the window moves on the preview is the night now under the pointer, not the old date.
  it("after a refresh moves the window on, a resting mouse previews the night under it (#2174, review round 1)", async () => {
    vi.useFakeTimers({ now: NOW.getTime() });
    await mountWith(viewAt(NOW));
    const fig = () => target.querySelector("figure.ov-trend")!;
    const rect = (k: number) => fig().querySelectorAll<SVGRectElement>("rect.ov-hit")[k]!;
    const readout = () => fig().querySelector("p.ov-trend-readout")!.textContent!.trim();
    const k = 5;
    const enter = new Event("pointerenter");
    Object.defineProperty(enter, "pointerType", { value: "mouse" });
    rect(k).dispatchEvent(enter);
    flushSync();
    expect(readout()).toBe(rect(k).getAttribute("data-title"));
    const before = readout();
    const later = new Date(NOW.getTime() + DAY);
    vi.setSystemTime(later);
    show(viewAt(later));
    expect(readout(), "the night now under the pointer").toBe(rect(k).getAttribute("data-title"));
    expect(readout(), "which is another night than before").not.toBe(before);
  });

  it("unmounted mid-slide, the page leaves no timer behind: each slide's timer is cleared (#2208)", async () => {
    vi.useFakeTimers({ now: NOW.getTime() });
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    const feed = (...ids: string[]) =>
      overviewFromSnapshot(
        snapshot({
          feedEvents: ids.map((id) => event({ id, ts: at(3_600_000), type: "vuln_cleared" })),
        }),
        NOW,
      );
    await mountWith(feed("old"));
    // Let the frame the ticker asks for at mount run, so only the page's own timers are counted.
    await vi.advanceTimersByTimeAsync(20);
    const mounted = vi.getTimerCount();
    show(feed("old", "new"));
    await vi.advanceTimersByTimeAsync(20);
    // Mid-slide: the new line's timer is pending.
    expect(vi.getTimerCount(), "a slide's timer is pending").toBeGreaterThan(mounted);
    await unmount(app!);
    app = null;
    expect(vi.getTimerCount(), "unmount clears every timer the page set").toBe(0);
  });
});
