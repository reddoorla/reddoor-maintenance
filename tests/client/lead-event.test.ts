import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium, firefox, webkit, type Browser, type Page } from "@playwright/test";
import { findFreePort } from "../../src/util/free-port.js";

/**
 * Roadmap R29, end to end: a real SvelteKit site whose forms use this package's
 * handlers and whose layout calls `initAnalytics`, with nothing written for
 * leads. The ingest behind it is a stub that answers by the message it is sent.
 * Every request to Google is refused, so the events are read off `dataLayer`.
 * The site is on 127.0.0.1 because the tag refuses `localhost`.
 */

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const src = (path: string) => JSON.stringify(join(REPO, "src", path));
const VITE = join(REPO, "node_modules/vite/bin/vite.js");
const ID = "G-LEADTEST01";

const fields = `<input name="ts" value="1"><input name="bot-field"><input name="message"><button>Send</button>`;
const formPage = (enhanced: boolean) =>
  enhanced
    ? `<script>import { enhance } from "$app/forms"; let { form } = $props();</script>
<form method="POST" use:enhance>${fields}</form><p id="out">{form?.success ? "sent" : form?.error ? "failed" : ""}</p>`
    : `<script>let { form } = $props();</script>
<form method="POST">${fields}</form><p id="out">{form?.success ? "sent" : form?.error ? "failed" : ""}</p><a href="/">Away</a>`;
const action = (ingest: string, extra = "") =>
  `import { createIngestAction } from ${src("forms/action.ts")};
export const actions = { default: createIngestAction({ formType: "contact", ${extra}
  getConfig: () => ({ url: ${JSON.stringify(ingest)}, token: "t" }),
  buildPayload: (form) => ({ message: form.get("message")?.toString() }) }) };`;

const files = (ingest: string, slow: string): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "lead-site", type: "module", private: true }),
  "vite.config.js": `import { sveltekit } from "@sveltejs/kit/vite";
export default { cacheDir: ".vite", plugins: [sveltekit({})] };`,
  // Another server's metric on every response, which is no lead.
  "src/hooks.server.js": `export const handle = ({ event, resolve }) => {
  event.setHeaders({ "server-timing": "cdn;desc=hit" });
  return resolve(event); };`,
  "src/app.html": `<!doctype html><html lang="en"><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>`,
  "src/routes/+layout.svelte": `<script>import { onMount } from "svelte";
import { initAnalytics } from ${src("client/analytics.ts")};
let { children } = $props();
onMount(() => {
  const start = () => initAnalytics({ measurementId: "${ID}", productionHost: "127.0.0.1" });
  document.documentElement.dataset.started = document.readyState;
  window.startTag = start;
  if (location.pathname !== "/late") { start(); start(); }
  document.documentElement.dataset.ready = "1";
});</script>{@render children()}`,
  "src/routes/+page.svelte": `<p id="out">home</p>`,
  "src/routes/thanks/+page.svelte": `<p id="out">sent</p>`,
  "src/routes/enhanced/+page.svelte": formPage(true),
  "src/routes/enhanced/+page.server.js": action(ingest),
  "src/routes/late/+page.svelte": formPage(true),
  "src/routes/late/+page.server.js": action(ingest),
  "src/routes/redirected/+page.svelte": formPage(true),
  "src/routes/redirected/+page.server.js": action(ingest, `redirectTo: "/thanks",`),
  // Still loading when the tag starts, as any real page is.
  "src/routes/plain/+page.svelte": `${formPage(false)}<img alt="" src="${slow}">`,
  "src/routes/plain/+page.server.js": action(ingest),
  "src/routes/json/+page.svelte": `<script>let out = $state("");
async function send(e) { e.preventDefault();
  const body = Object.fromEntries(new FormData(e.currentTarget));
  const res = await fetch("/api/forms", { method: "POST", body: JSON.stringify({ ...body, type: "newsletter" }) });
  out = (await res.json()).ok ? "sent" : "failed"; }</script>
<form onsubmit={send}>${fields}</form><p id="out">{out}</p>`,
  "src/routes/api/forms/+server.js": `import { createIngestEndpoint } from ${src("forms/endpoint.ts")};
export const POST = createIngestEndpoint({
  getConfig: () => ({ url: ${JSON.stringify(ingest)}, token: "t" }),
  buildPayload: (body) => ({ formType: body.type, message: body.message }) });`,
});

let ingest: Server;
let dir = "";
let vite: ChildProcess;
let origin = "";
/** Messages the stub ingest stored. */
const stored: string[] = [];
/** Answers to the plain page's image that a test holds back, if it does. */
let held: (() => void)[] | null = null;

beforeAll(async () => {
  ingest = createServer((req, res) => {
    if (req.url === "/slow.png") {
      const answer = () => res.writeHead(404).end();
      if (held) held.push(answer);
      else answer();
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const { message, _screenOut } = JSON.parse(raw) as Record<string, string>;
      const status = message === "reject" ? 400 : message === "break" ? 500 : 200;
      const probe = message === "probe";
      if (status === 200 && !_screenOut && !probe) stored.push(message!);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          status === 200 ? { ok: true, id: probe ? "test-mode" : "sub_1" } : { ok: false },
        ),
      );
    });
  });
  await new Promise<void>((r) => ingest.listen(0, "127.0.0.1", r));
  dir = await mkdtemp(join(tmpdir(), "reddoor-lead-"));
  const stub = `http://127.0.0.1:${(ingest.address() as AddressInfo).port}`;
  const url = `${stub}/api/forms/x`;
  for (const [path, text] of Object.entries(files(url, `${stub}/slow.png`))) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  await symlink(join(REPO, "node_modules"), join(dir, "node_modules"), "dir");
  const port = await findFreePort();
  origin = `http://127.0.0.1:${port}`;
  // The production build: the page starts its scripts sooner than under `dev`.
  await promisify(execFile)(process.execPath, [VITE, "build"], { cwd: dir });
  let log = "";
  vite = spawn(
    process.execPath,
    [VITE, "preview", "--host", "127.0.0.1", "--port", `${port}`, "--strictPort"],
    { cwd: dir },
  );
  vite.stdout!.on("data", (c) => (log += c));
  vite.stderr!.on("data", (c) => (log += c));
  for (let i = 0; ; i++) {
    const up = await fetch(`${origin}/`).then(
      (r) => r.ok,
      () => false,
    );
    if (up) break;
    if (i > 200 || vite.exitCode !== null)
      throw new Error(`the fixture site did not start: ${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }
});

afterAll(async () => {
  vite?.kill();
  ingest?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function open(browser: Browser, path: string): Promise<Page> {
  const context = await browser.newContext();
  await context.route(/google/, (route) => route.abort());
  const page = await context.newPage();
  await visit(page, path);
  return page;
}

async function visit(page: Page, path: string): Promise<void> {
  await page.goto(origin + path);
  await page.waitForSelector("html[data-ready]");
}

/** Fill the form on the page, send it, and wait for its answer. */
async function send(page: Page, message: string, bot = ""): Promise<string> {
  await page.fill("[name=message]", message);
  await page.fill("[name=bot-field]", bot);
  await page.evaluate(() => Object.assign(window, { before: true }));
  const answered = page.waitForResponse((r) => r.request().method() === "POST");
  await page.click("button");
  await answered;
  // A plain post's answer is a new document. Read nothing off the old one.
  if (page.url().endsWith("/plain")) await page.waitForFunction(() => !("before" in window));
  await page.waitForSelector("html[data-ready]");
  await page.waitForFunction(() =>
    /sent|failed/.test(document.querySelector("#out")!.textContent!),
  );
  return page.textContent("#out") as Promise<string>;
}

/** The lead events on the page's dataLayer, once late entries had time to land.
 *  Waits for the tag first, so "no lead" is never "no tag". */
async function leads(page: Page): Promise<unknown[]> {
  const commands = () =>
    ((window as unknown as { dataLayer?: ArrayLike<unknown>[] }).dataLayer ?? []).map((a) =>
      Array.from(a),
    );
  await page.waitForFunction(`(${commands})().some((c) => c[0] === "config")`);
  await page.waitForLoadState("load");
  await page.waitForTimeout(400);
  return (await page.evaluate(commands)).filter((c) => c[1] === "generate_lead");
}

const lead = (form_type: string) => ["event", "generate_lead", { send_to: ID, form_type }];

describe.each([
  ["chromium", chromium],
  ["firefox", firefox],
  ["webkit", webkit],
])("generate_lead in %s", (_name, type) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await type.launch();
  });
  afterAll(() => browser.close());
  beforeEach(() => {
    stored.splice(0);
    held = null;
  });

  it.each([
    ["an enhanced form", "/enhanced", "contact"],
    ["an enhanced form that redirects to a thank-you page", "/redirected", "contact"],
    ["a plain post", "/plain", "contact"],
    ["a JSON endpoint, typed by its body", "/json", "newsletter"],
  ])("is sent once for %s", async (_what, path, formType) => {
    const page = await open(browser, path);
    expect(await leads(page)).toEqual([]);
    expect(await send(page, "hello")).toBe("sent");
    expect(stored).toEqual(["hello"]);
    expect(await leads(page)).toEqual([lead(formType)]);
  });

  it.each(["/enhanced", "/redirected", "/plain", "/json"])(
    "is not sent by %s for one that failed, was screened out or was a probe",
    async (path) => {
      const page = await open(browser, path);
      for (const message of ["reject", "break"]) {
        await visit(page, path);
        expect(await send(page, message)).toBe("failed");
        expect(await leads(page)).toEqual([]);
      }
      await visit(page, path);
      // The visitor is told "sent" here, as a bot must be.
      expect(await send(page, "spam", "filled")).toBe("sent");
      expect(await leads(page)).toEqual([]);
      await visit(page, path);
      expect(await send(page, "probe")).toBe("sent");
      expect(await leads(page)).toEqual([]);
      expect(stored).toEqual([]);
    },
  );

  it("is sent again for a second submission from the same page, and not by a failure between", async () => {
    const page = await open(browser, "/enhanced");
    for (const message of ["one", "break", "two"]) await send(page, message);
    expect(stored).toEqual(["one", "two"]);
    expect(await leads(page)).toEqual([lead("contact"), lead("contact")]);
  });

  it("is sent for a submission made before the tag loaded", async () => {
    const page = await open(browser, "/late");
    expect(await send(page, "hello")).toBe("sent");
    await page.evaluate(() => (window as unknown as { startTag(): void }).startTag());
    expect(await leads(page)).toEqual([lead("contact")]);
  });

  it("is sent once while a plain post's answer still loads, and not again on Back", async () => {
    const page = await open(browser, "/plain");
    held = [];
    await send(page, "hello");
    // Before `load`: Chromium and Firefox show an observer the page's own
    // response twice then, which once sent two events.
    expect(await page.getAttribute("html", "data-started")).toBe("interactive");
    held.forEach((answer) => answer());
    held = null;
    expect(await leads(page)).toHaveLength(1);
    await page.goto(`${origin}/`);
    await page.goBack();
    await page.waitForSelector("html[data-ready]");
    // Back reloads the page or restores it whole; neither may add an event.
    expect((await leads(page)).length).toBeLessThanOrEqual(1);
    expect(stored).toEqual(["hello"]);
  });
});
