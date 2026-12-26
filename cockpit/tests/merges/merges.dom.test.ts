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
  beforeEach(() => void vi.useFakeTimers({ now: NOW }));
  afterEach(() => void vi.useRealTimers());
  const flush = async () => {
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
  };
  it("ages its answer, and reads again when he comes back to it", async () => {
    answer({ status: 200, json: board({ readAt: NOW.toISOString() }) });
    app = mount(Page, { target, props: { data: { source: "/api/merges" } } });
    await flush();
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    flushSync();
    expect(text(".meta")).toContain("Read from GitHub 2 hours ago.");
    expect(fetchMock).toHaveBeenCalledOnce();

    answer({ status: 200, json: board({ rows: [], ahead: [], readAt: new Date().toISOString() }) });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(target.querySelectorAll(".merges-row")).toHaveLength(0);

    unmount(app);
    app = null;
    await vi.advanceTimersByTimeAsync(3_600_000);
    window.dispatchEvent(new Event("focus"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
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
