import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit, type Browser, type LaunchOptions } from "@playwright/test";
import { glob } from "tinyglobby";
import { defaultTagProbe } from "../../src/audits/analytics.js";
import { defaultBrowserRunner } from "../../src/audits/browser.js";
import { defaultFormRunner } from "../../src/audits/form-e2e.js";
import { lighthouseAudit } from "../../src/audits/lighthouse.js";
import { checkTurnstileCoverage } from "../../src/audits/turnstile-coverage.js";
import { settleExport } from "../../src/blux/freeze/settle.js";
import { runDesignRulesCommand } from "../../src/cli/commands/design-rules.js";
import { lighthouseConfig } from "../../src/configs/lighthouse.js";
import { defaultCrawlDeps } from "../../src/prospect/crawl.js";
import { defaultShooter } from "../../src/reports/header-image/capture.js";
import {
  ANALYTICS_HOSTS,
  ANALYTICS_REQUEST,
  launchBrowser,
  LIGHTHOUSE_BLOCKED_URLS,
} from "../../src/util/analytics-block.js";
import { analyticsCounter, TAG_ID, TAGGED_PAGE } from "../_helpers/analytics-counter.js";

/**
 * Roadmap R21: a monitor's page load must not count as a visitor in a client's
 * GA4. Each runner below opens a page with a live tag through a proxy that
 * counts what would have reached Google.
 */

const REPO = fileURLToPath(new URL("../..", import.meta.url));

let net: Awaited<ReturnType<typeof analyticsCounter>>;

/** Send every browser the code under test launches through the counter. */
async function counted(forms?: Record<string, unknown>): Promise<void> {
  net = await analyticsCounter(forms);
  for (const type of [chromium, firefox, webkit]) {
    const launch = type.launch.bind(type);
    vi.spyOn(type, "launch").mockImplementation((o?: LaunchOptions) =>
      launch({ ...o, proxy: { server: net.origin } }),
    );
  }
}

beforeEach(() => counted());
afterEach(async () => {
  vi.restoreAllMocks();
  await net.close();
});

/** Load the tagged page, give its hits time to go, then leave it. */
async function visit(browser: Browser): Promise<void> {
  try {
    const page = await browser.newPage();
    await page.goto(net.origin, { waitUntil: "load" });
    await page.waitForTimeout(300);
    await page.goto("about:blank");
    await page.waitForTimeout(200);
  } finally {
    await browser.close();
  }
}

describe("the counter", () => {
  it("sees a hit on every analytics host from a browser that blocks nothing", async () => {
    await visit(await chromium.launch());
    for (const host of [...ANALYTICS_HOSTS, "www.google.com:443"]) {
      expect(net.leaked.join("\n")).toContain(host);
    }
    expect(net.leaked).toContain("CONNECT www.google-analytics.com:443");
  });
});

describe("launchBrowser", () => {
  it.each([
    ["chromium", chromium],
    ["firefox", firefox],
    ["webkit", webkit],
  ])("lets no analytics request out of %s, and logs no error for it", async (_name, type) => {
    const browser = await launchBrowser(type);
    const errors: string[] = [];
    try {
      const page = await (await browser.newContext()).newPage();
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      const asked: string[] = [];
      page.on("request", (r) => ANALYTICS_REQUEST.test(r.url()) && asked.push(r.url()));
      await page.goto(net.origin, { waitUntil: "load" });
      await page.waitForTimeout(300);
      await page.goto("about:blank");
      await page.waitForTimeout(200);
      // The page did try: a fixture that sends nothing would pass on its own.
      expect(asked.length).toBeGreaterThanOrEqual(7);
    } finally {
      await browser.close();
    }
    expect(net.leaked).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("allowLoader lets the tag's script through and still sends no hit", async () => {
    await visit(await launchBrowser(chromium, undefined, { allowLoader: true }));
    expect(net.leaked).toEqual(["www.googletagmanager.com/gtag/js"]);
  });

  it("allowLoader fails an image hit as a refused request does, and logs nothing", async () => {
    const browser = await launchBrowser(chromium, undefined, { allowLoader: true });
    const errors: string[] = [];
    try {
      const page = await browser.newPage();
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      await page.goto("about:blank");
      await page.setContent(`<meta http-equiv="Content-Security-Policy" content="img-src https://www.google-analytics.com">
<script>const i = new Image(); i.onerror = () => (document.title = "failed");
i.src = "https://www.google-analytics.com/g/collect?v=2";</script>`);
      await page.waitForFunction(() => document.title === "failed");
    } finally {
      await browser.close();
    }
    expect(errors).toEqual([]);
    expect(net.leaked).toEqual([]);
  });
});

describe("no audit or browser check reaches Google's analytics hosts", () => {
  it("the browser audit, on all three engines and both phones", async () => {
    const [route] = await (await defaultBrowserRunner()).probe([net.origin]);
    expect(route!.desktop.map((d) => d.ok)).toEqual([true, true, true]);
    expect(route!.mobile.map((m) => m.ok)).toEqual([true, true]);
    expect(net.leaked).toEqual([]);
  });

  it("form-e2e's look for a form", async () => {
    const runner = await defaultFormRunner({ hydrationTimeoutMs: 500 });
    const out = await runner.submit({ baseUrl: net.origin, testMode: true, testSitekey: "k" });
    expect(out).toMatchObject({ declaredNone: { formAt: expect.any(String) } });
    expect(net.leaked).toEqual([]);
  });

  it("form-e2e's submission", async () => {
    await net.close();
    vi.restoreAllMocks();
    await counted({ testMode: true });
    const runner = await defaultFormRunner({
      hydrationTimeoutMs: 500,
      settleMs: 1,
      submitTimeoutMs: 1_000,
      fillTimeoutMs: 300,
    });
    const out = await runner.submit({ baseUrl: net.origin, testMode: true, testSitekey: "k" });
    expect(out).not.toHaveProperty("testModeUndeclared");
    expect(net.leaked).toEqual([]);
  });

  it("the Turnstile coverage pass", async () => {
    const { pages } = await checkTurnstileCoverage([net.origin], { hydrationTimeoutMs: 500 });
    expect(pages[0]).toMatchObject({ pageForm: true });
    expect(net.leaked).toEqual([]);
  });

  it("the design rules", async () => {
    const { output } = await runDesignRulesCommand([net.origin], {});
    expect(output).not.toMatch(/did not launch/);
    expect(net.leaked).toEqual([]);
  });

  it("the report's header screenshot", async () => {
    const shot = await (
      await defaultShooter()
    ).shoot({ url: net.origin, width: 800, height: 600, deviceScaleFactor: 1, settleMs: 10 });
    expect(shot.length).toBeGreaterThan(0);
    expect(net.leaked).toEqual([]);
  });

  it("the Blux freeze, on the file and on its served copy", async () => {
    const dir = await mkdtemp(join(tmpdir(), "reddoor-ga-freeze-"));
    try {
      await writeFile(join(dir, "index.html"), TAGGED_PAGE);
      expect((await settleExport(join(dir, "index.html"))).html).toContain("Tagged");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(net.leaked).toEqual([]);
  });

  it("the ga-tag probe, which loads the tag and stops its hits", async () => {
    const probe = await (await defaultTagProbe(300))(net.origin);
    expect(probe.loadedIds).toEqual([TAG_ID]);
    expect(new Set(net.leaked)).toEqual(new Set(["www.googletagmanager.com/gtag/js"]));
  });

  it("the prospect crawl, on the pages after its form probe too", async () => {
    const urls = [`${net.origin}/contact`, `${net.origin}/`];
    const pages = await defaultCrawlDeps({ delayMs: 0 }).renderPages!(urls);
    expect([...pages.keys()].sort()).toEqual([...urls].sort());
    expect(new Set(net.leaked)).toEqual(new Set(["www.googletagmanager.com/gtag/js"]));
  });

  it("a site's own specs under the shared Playwright config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "reddoor-ga-config-"));
    try {
      await writeFile(join(dir, "package.json"), JSON.stringify({ type: "module" }));
      await symlink(join(REPO, "node_modules"), join(dir, "node_modules"), "dir");
      await writeFile(
        join(dir, "playwright.config.ts"),
        `import base from ${JSON.stringify(join(REPO, "src/configs/playwright-a11y.ts"))};
export default { ...base, testDir: ".", webServer: undefined, retries: 0, reporter: "line",
  projects: ["chromium", "firefox", "webkit"].map((name) => ({ name, use: { browserName: name } })),
  use: { ...base.use, baseURL: ${JSON.stringify(net.origin)}, proxy: { server: ${JSON.stringify(net.origin)} } } };`,
      );
      await writeFile(
        join(dir, "a.spec.ts"),
        `import { test, expect } from "@playwright/test";
test("the page fixture", async ({ page }) => {
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto("/"); await page.waitForTimeout(300);
  expect(errors).toEqual([]);
});
test("a page the spec opens itself", async ({ browser, baseURL }) => {
  const page = await browser.newPage();
  await page.goto(baseURL); await page.waitForTimeout(300);
});`,
      );
      const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
      const out = await new Promise<string>((resolve) =>
        execFile(process.execPath, [cli, "test"], { cwd: dir }, (_e, stdout, stderr) =>
          resolve(stdout + stderr),
        ),
      );
      expect(out).toContain("6 passed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(net.leaked).toEqual([]);
  });
});

describe("Lighthouse", () => {
  it("is told to block the same hosts, in the shared config and in a deployed run", async () => {
    expect(LIGHTHOUSE_BLOCKED_URLS).toEqual([
      ...ANALYTICS_HOSTS.map((h) => `*${h}/*`),
      "*www.google.com/g/collect*",
    ]);
    expect(lighthouseConfig.ci.collect.settings.blockedUrlPatterns).toEqual(
      LIGHTHOUSE_BLOCKED_URLS,
    );
    let settings: { blockedUrlPatterns?: string[] } = {};
    await lighthouseAudit({
      site: { path: "/nowhere", deployedUrl: "https://x.test" },
      spawn: async (_cmd, args) => {
        const path = args.find((a) => a.startsWith("--config="))!.slice("--config=".length);
        settings = JSON.parse(await readFile(path, "utf-8")).ci.collect.settings;
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(settings.blockedUrlPatterns).toEqual(LIGHTHOUSE_BLOCKED_URLS);
  });
});

describe("every browser goes through the block", () => {
  it("no source file launches one directly or clears a context's routes", async () => {
    const files = await glob(["src/**/*.ts", "scripts/design-rules.mts"], { cwd: REPO });
    expect(files.length).toBeGreaterThan(200);
    const direct: string[] = [];
    for (const f of files) {
      if (f === "src/util/analytics-block.ts") continue;
      const code = (await readFile(join(REPO, f), "utf-8")).replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
      // A launch, an alias to launch through, or a route that skips the block.
      const past =
        /\b(chromium|firefox|webkit|type)\s*\.\s*launch\w*\(|\bconst \w+ = (chromium|firefox|webkit)\b|\.connectOverCDP\(|\.unrouteAll\(|\.continue\(/;
      if (past.test(code)) direct.push(relative(REPO, join(REPO, f)));
    }
    expect(direct).toEqual([]);
  });
});

describe("ANALYTICS_REQUEST", () => {
  it.each([
    "https://www.googletagmanager.com/gtag/js?id=G-1",
    "https://www.googletagmanager.com/gtm.js?id=GTM-1",
    "https://region1.google-analytics.com/g/collect?v=2",
    "https://google-analytics.com/collect",
    "https://region1.analytics.google.com/g/collect",
    "https://stats.g.doubleclick.net/g/collect",
    "https://www.google.com/g/collect?v=2",
    "https://www.google.co.uk/g/collect?v=2",
  ])("refuses %s", (url) => expect(ANALYTICS_REQUEST.test(url)).toBe(true));

  it.each([
    "https://www.google.com/recaptcha/api.js",
    "https://www.google.com/maps/embed?pb=1",
    "https://fonts.googleapis.com/css2?family=Inter",
    "https://challenges.cloudflare.com/turnstile/v0/api.js",
    "https://site.test/?next=https://www.google-analytics.com/",
    "https://google-analytics.com.evil.test/g/collect",
    "https://notgoogletagmanager.com/gtag/js",
  ])("leaves %s alone", (url) => expect(ANALYTICS_REQUEST.test(url)).toBe(false));
});
