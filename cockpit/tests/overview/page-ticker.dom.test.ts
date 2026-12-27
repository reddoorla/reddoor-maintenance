import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { mount, unmount, flushSync } from "svelte";
import { overviewFromSnapshot } from "../../src/lib/overview/view.js";
import { snapshot, healthy, NOW } from "./fixtures.js";
import { page as props } from "./page-props.svelte.js";

vi.mock("$app/navigation", () => ({ invalidate: async () => undefined, afterNavigate: () => {} }));

/**
 * P1-87 PR 5b follow-ups: when the ticker's row stands still. The browser suite
 * (`tests/cockpit/snapshot-navigation.test.ts`) drives the real gestures; the event orders here are
 * the ones it logged from Chromium, replayed one by one, so a race there (a stale hover, a mixed pen
 * and mouse, a touch drag headless Linux never starts) is a plain sequence here.
 */
describe("the ticker's still layout, event by event", () => {
  let target: HTMLDivElement;
  let app: ReturnType<typeof mount> | null = null;
  let win: HTMLElement;
  let link: HTMLElement;
  let fact: HTMLElement;
  let hovered: boolean;
  /** What the browser finds under the drop point. */
  let under: Element | null;
  const matches = Element.prototype.matches;
  const fromPoint = Object.getOwnPropertyDescriptor(document, "elementFromPoint");

  beforeEach(() => {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    hovered = false;
    // Happy-dom has no focus ring and no hover: a focused element here is always a ringed one.
    Element.prototype.matches = function (this: Element, sel: string) {
      if (sel === ":focus-visible") return this === document.activeElement;
      if (sel === ":hover") return hovered;
      return matches.call(this, sel);
    } as typeof matches;
    Object.defineProperty(document, "elementFromPoint", {
      value: () => under,
      configurable: true,
    });
    target = document.createElement("div");
    document.body.append(target);
  });
  afterEach(async () => {
    if (app) await unmount(app);
    app = null;
    target.remove();
    Element.prototype.matches = matches;
    if (fromPoint) Object.defineProperty(document, "elementFromPoint", fromPoint);
    else delete (document as { elementFromPoint?: unknown }).elementFromPoint;
    vi.useRealTimers();
  });

  async function mountTicker(): Promise<void> {
    vi.useFakeTimers({ now: NOW.getTime() });
    const view = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" }), healthy({ id: "recB", name: "Beta" })],
        slugById: new Map([
          ["recA", "acme"],
          ["recB", "beta"],
        ]),
      }),
      NOW,
    );
    props.data = { view, clockOffsetMs: 0 };
    const { default: Page } = await import("../../src/routes/+page.svelte");
    app = mount(Page, { target, props: props as never });
    flushSync();
    win = target.querySelector<HTMLElement>(".ov-ticker-window")!;
    link = win.querySelector<HTMLElement>("a")!;
    fact = win.querySelector<HTMLElement>(".ov-ticker-fact")!;
    expect(link, "the ticker's first entry is a link").not.toBeNull();
  }

  type Init = { pointerType?: string; relatedTarget?: Element | null; x?: number; y?: number };
  const fire = (el: EventTarget, type: string, init: Init = {}) => {
    const e = new Event(type, { bubbles: !["pointerenter", "pointerleave"].includes(type) });
    for (const [k, v] of Object.entries({
      pointerType: init.pointerType,
      relatedTarget: init.relatedTarget ?? null,
      clientX: init.x ?? 0,
      clientY: init.y ?? 0,
    }))
      Object.defineProperty(e, k, { value: v });
    el.dispatchEvent(e);
  };
  /** A re-check waits a frame. */
  const frame = (ms = 40) => {
    vi.advanceTimersByTime(ms);
    flushSync();
  };
  const isStill = () => {
    frame();
    return win.hasAttribute("data-still");
  };
  const key = () => fire(document, "keydown");
  const focus = (from: Element | null = null) => {
    link.focus();
    fire(link, "focusin", { relatedTarget: from });
    flushSync();
  };
  const moveOver = (type: string) => {
    for (const t of ["pointerover", "pointerenter", "pointermove"])
      fire(t === "pointerenter" ? win : link, t, { pointerType: type });
  };
  /** The pointer rests over the row and has pressed link 1, which is focused and ringed. */
  const pressed = (type = "mouse") => {
    moveOver(type);
    fire(link, "pointerdown", { pointerType: type });
    focus();
  };
  const ringedUnder = () => {
    pressed();
    fire(link, "pointerup", { pointerType: "mouse" });
    key();
    expect(isStill(), "a mouse over the row keeps it moving").toBe(false);
  };
  /** Chromium's logged order for a link drag: dragstart, pointercancel, the window's leave. */
  const startDrag = (type = "mouse") => {
    fire(link, "dragstart");
    fire(link, "pointercancel", { pointerType: type });
    fire(win, "pointerleave", { pointerType: type });
  };
  const POINT = { inside: [100, 120], outside: [100, 120], unknown: [0, 0], offPage: [60, -30] };
  const drop = (where: keyof typeof POINT) => {
    under = where === "inside" ? fact : document.body;
    const [x, y] = POINT[where];
    fire(link, "dragend", { x, y });
  };

  it("a keyboard focus from outside stands the row still, and a mouse over it does not let one (the controls)", async () => {
    await mountTicker();
    focus();
    expect(isStill()).toBe(true);
    link.blur();
    fire(link, "focusout");
    expect(isStill()).toBe(false);
    ringedUnder();
    fire(win, "pointerleave", { pointerType: "mouse" });
    expect(isStill(), "the mouse leaves").toBe(true);
  });

  it("a pen that passes over the row and leaves does not clear a mouse resting there (#2132)", async () => {
    await mountTicker();
    ringedUnder();
    moveOver("pen");
    fire(win, "pointerleave", { pointerType: "pen" });
    key();
    expect(isStill()).toBe(false);
    fire(win, "pointerleave", { pointerType: "mouse" });
    expect(isStill()).toBe(true);
  });

  it("a pen moving elsewhere after a mouse's drag does not clear the resting mouse (#2132)", async () => {
    await mountTicker();
    pressed();
    startDrag();
    drop("inside");
    fire(document.body, "pointerover", { pointerType: "pen" });
    fire(document.body, "pointermove", { pointerType: "pen" });
    key();
    expect(isStill()).toBe(false);
  });

  it("after a drop outside, a pointerover with no move is a stale hover and is not believed (#2134)", async () => {
    await mountTicker();
    pressed();
    startDrag();
    drop("outside");
    fire(link, "pointerover", { pointerType: "mouse" });
    fire(win, "pointerenter", { pointerType: "mouse" });
    key();
    expect(isStill()).toBe(true);
  });

  it("after a drop outside, a real move back over the row is believed (#2134)", async () => {
    await mountTicker();
    pressed();
    startDrag();
    drop("outside");
    moveOver("mouse");
    key();
    expect(isStill()).toBe(false);
  });

  it("only the dragging pointer's own hover is doubted after a drop: another's is believed (#2134)", async () => {
    await mountTicker();
    pressed();
    startDrag();
    drop("outside");
    fire(link, "pointerover", { pointerType: "pen" });
    key();
    expect(isStill()).toBe(false);
  });

  it("once the pointer has moved after a drag, a hover with no move is believed again: the page scrolled under it (#2134)", async () => {
    await mountTicker();
    pressed();
    startDrag();
    drop("outside");
    fire(document.body, "pointermove", { pointerType: "mouse" });
    fire(link, "pointerover", { pointerType: "mouse" });
    key();
    expect(isStill()).toBe(false);
  });

  it("a touch drag longer than the tap's 1000 ms does not still the row until it ends (#2138)", async () => {
    await mountTicker();
    fire(link, "pointerdown", { pointerType: "touch" });
    focus();
    startDrag("touch");
    frame(1_100);
    expect(isStill(), "the finger still drags").toBe(false);
    drop("outside");
    expect(isStill(), "the drop").toBe(true);
  });

  // Review round 1: Chromium sends nothing after a drop on the tab strip or another window, so the
  // dragend is the last word on where the mouse went.
  it.each(["offPage", "unknown"] as const)(
    "a drag dropped off the page, or at an unknown point, stands the row still at the next key (%s)",
    async (where) => {
      await mountTicker();
      pressed();
      startDrag();
      drop(where);
      key();
      expect(isStill()).toBe(true);
    },
  );

  it("a drag dropped off the page is over the row no longer, even in a browser that sent no leave", async () => {
    await mountTicker();
    pressed();
    fire(link, "dragstart");
    fire(link, "pointercancel", { pointerType: "mouse" });
    drop("offPage");
    key();
    expect(isStill()).toBe(true);
  });

  it("a tap after a mouse's drag does not take the drag over: the mouse's next move still settles it", async () => {
    await mountTicker();
    pressed();
    startDrag();
    drop("inside");
    fire(fact, "pointerdown", { pointerType: "touch" });
    fire(fact, "pointerup", { pointerType: "touch" });
    frame(1_100);
    fire(document.body, "pointermove", { pointerType: "mouse" });
    key();
    expect(isStill()).toBe(true);
  });

  it.each(["on the page", "straight off it"])(
    "a touch's drag after a mouse's does not leave the mouse over the row for good (its move %s)",
    async (way) => {
      await mountTicker();
      pressed();
      startDrag();
      drop("inside");
      fire(link, "pointerdown", { pointerType: "touch" });
      startDrag("touch");
      drop("outside");
      frame(1_100);
      if (way === "on the page") fire(document.body, "pointermove", { pointerType: "mouse" });
      else fire(document.body, "mouseout", { relatedTarget: null });
      key();
      expect(isStill()).toBe(true);
    },
  );

  it("a tap while a mouse drags a ringed link does not end the drag", async () => {
    await mountTicker();
    pressed();
    key();
    startDrag();
    fire(fact, "pointerdown", { pointerType: "touch" });
    fire(fact, "pointerup", { pointerType: "touch" });
    frame(1_100);
    key();
    expect(isStill()).toBe(false);
  });

  it("a new press ends a drag whose dragend was lost, so its own timer can still the row", async () => {
    await mountTicker();
    const gone = document.createElement("a");
    fact.append(gone);
    fire(gone, "pointerdown", { pointerType: "touch" });
    fire(gone, "dragstart");
    fire(gone, "pointercancel", { pointerType: "touch" });
    fire(win, "pointerleave", { pointerType: "touch" });
    gone.remove();
    fire(link, "pointerdown", { pointerType: "touch" });
    focus();
    fire(link, "pointerup", { pointerType: "touch" });
    fire(win, "pointerleave", { pointerType: "touch" });
    frame(1_100);
    expect(isStill()).toBe(true);
  });

  it("a page mouseout during a drag whose dragend is lost leaves its next move to end the drag", async () => {
    await mountTicker();
    pressed();
    key();
    startDrag();
    fire(document.body, "mouseout", { relatedTarget: null });
    fire(fact, "pointermove", { pointerType: "mouse" });
    key();
    expect(isStill(), "the mouse rests on the row").toBe(false);
    fire(win, "pointerleave", { pointerType: "mouse" });
    frame();
    expect(isStill(), "and then leaves it").toBe(true);
  });

  it("a mouse that leaves during a touch's drag is gone", async () => {
    await mountTicker();
    moveOver("mouse");
    fire(link, "pointerdown", { pointerType: "touch" });
    focus();
    startDrag("touch");
    fire(win, "pointerleave", { pointerType: "mouse" });
    drop("outside");
    frame(1_100);
    key();
    expect(isStill()).toBe(true);
  });

  it.each([true, false])(
    "a drag whose link a refresh removed, so no dragend comes, is over at the next key (its start sent a leave: %s)",
    async (left) => {
      await mountTicker();
      pressed();
      const gone = document.createElement("a");
      fact.append(gone);
      fire(gone, "dragstart");
      fire(gone, "pointercancel", { pointerType: "mouse" });
      if (left) fire(win, "pointerleave", { pointerType: "mouse" });
      gone.remove();
      key();
      expect(isStill()).toBe(true);
    },
  );

  it("a touch drag dropped inside marks no pointer as over the row (#2135)", async () => {
    await mountTicker();
    fire(link, "pointerdown", { pointerType: "touch" });
    focus();
    startDrag("touch");
    drop("inside");
    expect(isStill(), "within the tap's 1000 ms").toBe(false);
    frame(1_100);
    expect(isStill()).toBe(true);
  });

  it("a pen drag dropped inside keeps the row moving under the pen", async () => {
    await mountTicker();
    pressed("pen");
    startDrag("pen");
    drop("inside");
    frame(1_100);
    key();
    expect(isStill()).toBe(false);
  });

  it("a touch after a drag leaves the page listener armed for the mouse (#2137)", async () => {
    await mountTicker();
    pressed();
    startDrag();
    drop("inside");
    for (const t of ["pointerover", "pointermove"])
      fire(document.body, t, { pointerType: "touch" });
    key();
    expect(isStill(), "the touch says nothing about the mouse").toBe(false);
    // The first move out of the window after a drag: no pointerleave, only the page's own move.
    fire(document.body, "pointermove", { pointerType: "mouse" });
    expect(isStill(), "the mouse's own move does").toBe(true);
  });

  it("a drag of a link that already has a ring does not still the row mid-drag (#2138)", async () => {
    await mountTicker();
    ringedUnder();
    fire(link, "pointerdown", { pointerType: "mouse" });
    startDrag();
    fire(link, "mouseout");
    expect(isStill(), "during the drag").toBe(false);
    key();
    expect(isStill(), "a key during the drag").toBe(false);
    drop("inside");
    expect(isStill(), "the mouse rests on the row").toBe(false);
    fire(document.body, "pointermove", { pointerType: "mouse" });
    expect(isStill(), "the mouse moves off the row").toBe(true);
  });

  it("a drag whose dragend never comes is over at the pointer's next move (#2138)", async () => {
    await mountTicker();
    ringedUnder();
    fire(link, "pointerdown", { pointerType: "mouse" });
    startDrag();
    fire(document.body, "pointermove", { pointerType: "mouse" });
    expect(isStill()).toBe(true);
  });

  it("a Tab during a press held on text in the still list keeps the row still (#2126)", async () => {
    await mountTicker();
    focus();
    expect(isStill()).toBe(true);
    fire(fact, "pointerdown", { pointerType: "mouse" });
    link.blur();
    fire(link, "focusout");
    expect(isStill(), "the press holds the layout").toBe(true);
    focus();
    expect(isStill(), "the Tab").toBe(true);
    fire(fact, "pointerup", { pointerType: "mouse" });
    expect(isStill(), "the release, with the focus inside").toBe(true);
  });

  it("a key during a held touch, or within 1000 ms of its release, does not still the row (#2125)", async () => {
    await mountTicker();
    fire(fact, "pointerdown", { pointerType: "touch" });
    focus();
    key();
    expect(isStill(), "the finger is down").toBe(false);
    fire(fact, "pointerup", { pointerType: "touch" });
    key();
    frame(800);
    expect(isStill(), "within the tap's window").toBe(false);
    frame(300);
    expect(isStill(), "once it ends").toBe(true);
  });

  it("a mouse already over the row when the page loads is not over it until it moves (#2133)", async () => {
    hovered = true;
    await mountTicker();
    focus();
    expect(isStill(), "a focus from outside").toBe(true);
    // The mount's own reading, seen through the re-check: a pressed link's ring after a key.
    link.blur();
    fire(link, "focusout");
    fire(link, "pointerdown", { pointerType: "mouse" });
    focus();
    fire(link, "pointerup", { pointerType: "mouse" });
    key();
    expect(isStill(), "a key, with no move since the load").toBe(true);
  });
});
