import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, unmount, flushSync } from "svelte";
import Page from "../../src/routes/merges/+page.svelte";
import SiteMerges from "../../src/lib/merges/SiteMerges.svelte";
import SitePage from "../../src/routes/s/[slug]/+page.svelte";
import { buildSiteView } from "../../src/lib/site/view.js";
import { buildSiteAlarmContext } from "../../../src/dashboard/fleet-cockpit.js";
import { input, siteRow } from "../site/fixtures.js";
import { NOW, board } from "./fixtures.js";

/** What the page and the site badge do with each answer from `/api/merges`. */
let target: HTMLElement;
let app: ReturnType<typeof mount> | null = null;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  target = document.createElement("div");
  document.body.append(target);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  if (app) unmount(app);
  app = null;
  target.remove();
  vi.unstubAllGlobals();
});

function answer(r: { status: number; json?: unknown } | Error) {
  fetchMock.mockImplementation(() =>
    r instanceof Error
      ? Promise.reject(r)
      : Promise.resolve({
          status: r.status,
          ok: r.status < 300,
          json: () => Promise.resolve(r.json ?? null),
        }),
  );
}
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  flushSync();
}
const text = (sel: string) =>
  target.querySelector(sel)?.textContent?.replace(/\s+/g, " ").trim() ?? null;

describe("/merges", () => {
  const open = async () => {
    app = mount(Page, { target, props: { data: { source: "/api/merges" } } });
    flushSync();
    await settle();
  };
  it("asks once and lists the answer", async () => {
    answer({ status: 200, json: board() });
    await open();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/merges");
    expect(target.querySelectorAll(".merges-row")).toHaveLength(16);
  });
  it.each([
    [{ status: 401 }, "Signed out: reload the page to sign in."],
    [{ status: 502 }, "The read failed (HTTP 502)."],
    [new TypeError("offline"), "The read failed: no answer from the cockpit."],
  ])("shows an error, never an empty list (%#)", async (r, message) => {
    answer(r);
    await open();
    expect(text('[role="alert"]')).toBe(`What is waiting on you is not known. ${message}`);
    expect(target.querySelector(".empty")).toBeNull();
  });
});

describe("a tab left open", () => {
  let hidden = false;
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    hidden = false;
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
      hidden ? "hidden" : "visible",
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    flushSync();
  };
  const back = async (event: "focus" | "visibilitychange" = "focus") => {
    (event === "focus" ? window : document).dispatchEvent(new Event(event));
    await pass(0);
  };
  const good = () => answer({ status: 200, json: board({ readAt: new Date().toISOString() }) });
  const open = async () => {
    app = mount(Page, { target, props: { data: { source: "/api/merges" } } });
    await pass(0);
  };
  const asked = () => fetchMock.mock.calls.length;

  it.each(["focus", "visibilitychange"] as const)(
    "ages its answer, and reads again on %s once it is three minutes old",
    async (event) => {
      good();
      await open();
      await pass(3 * 60_000 - 1);
      await back(event);
      expect(asked()).toBe(1);
      expect(text(".meta")).toContain("Read from GitHub 2 minutes ago.");
      await pass(1);
      hidden = true;
      await back(event);
      expect(asked()).toBe(1);
      hidden = false;
      good();
      await back(event);
      expect(asked()).toBe(2);
      expect(text(".meta")).toContain("Read from GitHub just now.");
    },
  );

  it("counts the three minutes from when GitHub was read, not from its own request", async () => {
    const readAt = new Date(NOW.getTime() - 175_000).toISOString();
    answer({ status: 200, json: board({ readAt }) });
    await open();
    await pass(5_000);
    await back();
    expect(asked()).toBe(2);
  });

  it.each([
    ["a failed read", { status: 502 }],
    [
      "a partial one",
      { status: 200, json: board({ problems: [{ about: "any site", text: "x" }] }) },
    ],
  ])("comes back from %s after seconds, not minutes", async (_name, r) => {
    answer(r);
    await open();
    await pass(19_000);
    await back();
    expect(asked()).toBe(1);
    await pass(1_000);
    good();
    await back();
    expect(asked()).toBe(2);
    expect(target.querySelector('[role="alert"]')).toBeNull();
  });

  it("gives up on a request that never answers, and asks only once meanwhile", async () => {
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) =>
          init.signal!.addEventListener("abort", () => reject(new Error("timed out"))),
        ),
    );
    // happy-dom's own timeout signal keeps real time.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const c = new AbortController();
      setTimeout(() => c.abort(), ms);
      return c.signal;
    });
    await open();
    await back();
    expect(asked()).toBe(1);
    await pass(40_000);
    expect(text('[role="alert"]')).toContain("The read failed");
    good();
    await pass(20_000);
    await back();
    expect(asked()).toBe(2);
    expect(target.querySelectorAll(".merges-row").length).toBeGreaterThan(0);
  });

  it("stops everything when the page is left", async () => {
    good();
    await open();
    const signal = (fetchMock.mock.calls[0]![1] as RequestInit).signal!;
    unmount(app!);
    app = null;
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await pass(3_600_000);
    await back();
    await back("visibilitychange");
    expect(asked()).toBe(1);
  });
});

describe("the site page's badge", () => {
  const open = async (slug: string) => {
    app = mount(SiteMerges, { target, props: { source: "/api/merges", slug } });
    flushSync();
    await settle();
  };
  it("links a site with a row to the Merges page", async () => {
    answer({ status: 200, json: board() });
    await open("acme-dental");
    expect(text("a.chip")).toBe("1 merge waiting on you, ready");
    expect(target.querySelector("a")!.getAttribute("href")).toBe("/merges");
  });
  it("is on the real site page", async () => {
    answer({ status: 200, json: board() });
    const i = input();
    const alarm = buildSiteAlarmContext(siteRow({}), [], "", i.now);
    const view = buildSiteView(siteRow({}), [], [], null, i.now, alarm, "acme-dental");
    const merges = { source: "/api/merges", slug: "acme-dental" };
    app = mount(SitePage, { target, props: { data: { view, merges } } });
    flushSync();
    await settle();
    expect(text(".site-merges a")).toBe("1 merge waiting on you, ready");
  });
  it("draws nothing for a site with no row, and says so when the read failed", async () => {
    answer({ status: 200, json: board() });
    await open("quiet-site");
    expect(target.querySelector("a")).toBeNull();
    unmount(app!);
    answer({ status: 502 });
    await open("quiet-site");
    expect(text("a.muted")).toBe("Merges not known");
  });
});
