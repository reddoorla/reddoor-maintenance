import { afterEach, describe, expect, it, vi } from "vitest";
import { chromium, type LaunchOptions } from "@playwright/test";
// First, as `reddoor-maint audit` loads it: the a11y audit reads the shared
// Playwright config, which guards every browser type in this process.
import "../../src/audits/index.js";
import { defaultTagProbe } from "../../src/audits/analytics.js";
import { launchBrowser } from "../../src/util/analytics-block.js";
import { analyticsCounter, TAG_ID } from "../_helpers/analytics-counter.js";

let net: Awaited<ReturnType<typeof analyticsCounter>>;

async function probe(loaderStatus: number, path = "") {
  net = await analyticsCounter(undefined, loaderStatus);
  const launch = chromium.launch.bind(chromium);
  vi.spyOn(chromium, "launch").mockImplementation((o?: LaunchOptions) =>
    launch({ ...o, proxy: { server: net.origin } }),
  );
  return (await defaultTagProbe(300))(net.origin + path);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await net.close();
});

describe("the ga-tag probe inside the CLI", () => {
  it("runs where the shared config has already guarded Chromium", async () => {
    net = await analyticsCounter();
    const browser = await chromium.launch({ proxy: { server: net.origin } });
    const page = await browser.newPage();
    await page.goto(net.origin, { waitUntil: "load" });
    await browser.close();
    expect(net.leaked).toEqual([]);
  });

  it("still sees a live tag load, and sends no hit", async () => {
    expect((await probe(200)).loadedIds).toEqual([TAG_ID]);
    expect(new Set(net.leaked)).toEqual(new Set(["www.googletagmanager.com/gtag/js"]));
  });

  it("still sees a tag that Tag Manager loads", async () => {
    expect((await probe(200, "/gtm")).loadedIds).toEqual([TAG_ID]);
  });

  it("still sees a dead tag fail", async () => {
    const { loadedIds, failed } = await probe(404);
    expect(loadedIds).toEqual([]);
    expect(failed?.[0]).toMatchObject({ id: TAG_ID, reason: "HTTP 404" });
  });

  it("blocks the loader again for a caller that does not ask for it", async () => {
    net = await analyticsCounter();
    const browser = await launchBrowser(chromium, { proxy: { server: net.origin } });
    const page = await browser.newPage();
    await page.goto(net.origin, { waitUntil: "load" });
    await browser.close();
    expect(net.leaked).toEqual([]);
  });
});
