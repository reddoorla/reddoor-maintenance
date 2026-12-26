import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, devices, type Browser } from "@playwright/test";
import {
  browserStatus,
  probeDesktop,
  probeMobile,
  probeRoutes,
  renderFailure,
  stripHtmlComments,
  summarizeBrowser,
} from "../../src/audits/browser.js";

// A fail names its measured cause (#2402): the 2026-12-16 false Broken on ERP's /contact left one
// route and one engine to triage from. Kept beside browser.test.ts, whose timeouts take minutes.
describe("probeDesktop and probeMobile name a fail's cause, in real Chromium", () => {
  const head =
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>t</title>';
  const pages: Record<string, string> = {
    "/never-then-throws":
      `<!doctype html><html lang="en"><head>${head}</head>` +
      "<body><main hidden><p>Never shown.</p></main>" +
      "<script>setTimeout(() => { throw new TypeError('late'); }, 1500);</script>" +
      "</body></html>",
    "/throws":
      `<!doctype html><html lang="en"><head>${head}</head>` +
      "<body><main><p>Shown.</p></main>" +
      "<script>throw new TypeError('x is not a function');</script></body></html>",
    "/raw-text":
      `<!doctype html><html lang="en"><head>${head}</head><body>` +
      '<script><!-- legacy\nwindow.x="%sveltekit.env.PUBLIC_A%"\n</script>' +
      "<main><!--[--><p>Leaked.</p><!--]--></main></body></html>",
  };
  let server: Server;
  let base = "";
  let browser: Browser;
  const phone = { device: "Pixel 7", descriptor: devices["Pixel 7"]! };

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/drop") return void req.socket.destroy();
      const html = pages[req.url ?? ""];
      res.writeHead(html ? 200 : 404, { "content-type": "text/html" });
      res.end(html ?? "not found");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await new Promise((r) => server?.close(r));
  });

  it("a navigation that threw keeps its own error, on one line without the call log", async () => {
    const r = await probeDesktop(browser, `${base}/drop`, "firefox");
    expect(r).toMatchObject({ ok: false, status: null, threw: true });
    expect(r.reason).toMatch(/^load failed: net::ERR_\w+ at http\S+$/);
  }, 60_000);

  it("a never-closed <!-- inside a script does not hide a leaked placeholder (#2413)", async () => {
    const r = await probeDesktop(browser, `${base}/raw-text`, "chromium");
    expect(r.page?.leakedTemplateTokens).toEqual(["%sveltekit.env.PUBLIC_A%"]);
  }, 60_000);

  it("a js error names itself, on desktop and mobile (#2402)", async () => {
    const reason = "js error: TypeError: x is not a function";
    expect(await probeDesktop(browser, `${base}/throws`, "webkit")).toEqual({
      ok: false,
      status: 200,
      threw: false,
      reason,
    });
    const chromiumRun = await probeDesktop(browser, `${base}/throws`, "chromium");
    expect(chromiumRun).toMatchObject({ ok: false, reason, page: { status: 200 } });
    expect(await probeMobile(browser, `${base}/throws`, phone)).toMatchObject({
      ok: false,
      reason,
    });
  }, 60_000);

  it("a page with no <main> that throws while it is waited for names both (#2414)", async () => {
    const reason = "no visible <main>; js error: TypeError: late";
    const url = `${base}/never-then-throws`;
    expect(await probeDesktop(browser, url, "firefox")).toMatchObject({ ok: false, reason });
    expect(await probeMobile(browser, url, phone)).toMatchObject({ ok: false, reason });
  }, 60_000);

  it("a missing page's status is its cause, with no reason beside it (#2402)", async () => {
    expect(await probeDesktop(browser, `${base}/missing`, "firefox")).toEqual({
      ok: false,
      status: 404,
      threw: false,
    });
  }, 60_000);

  it("probeRoutes carries a desktop fail's reason into the summary's line (#2402)", async () => {
    const url = `${base}/throws`;
    const routes = await probeRoutes([url], {
      desktop: [{ engine: "webkit", browser }],
      mobile: [],
    });
    const s = summarizeBrowser(routes, [], { "/": 1 });
    expect(s.desktopFailures).toEqual([
      `${url} [webkit] (js error: TypeError: x is not a function)`,
    ]);
    expect(s.note).toContain(
      `desktop failing: ${url} [webkit] (js error: TypeError: x is not a function)`,
    );
  }, 60_000);
});

describe("a run that sampled no route measured nothing (#1815)", () => {
  it("stores null for both render verdicts, and never passes", () => {
    const s = summarizeBrowser([], [], {});
    expect(s).toMatchObject({ desktopOk: null, mobileOk: null, linksOk: null });
    expect(browserStatus(s)).toBe("warn");
    // Each verdict must be a proven true on its own.
    const good = { desktopOk: true, mobileOk: true, linksOk: true, templateOk: true };
    expect(browserStatus(good)).toBe("pass");
    expect(browserStatus({ ...good, desktopOk: null })).toBe("warn");
    expect(browserStatus({ ...good, mobileOk: null })).toBe("warn");
  });
});

describe("renderFailure (#2402, #2414)", () => {
  it("is null only for a page that showed its <main> and threw nothing", () => {
    expect(renderFailure([], true)).toBeNull();
    expect(renderFailure([], false)).toBe("no visible <main>");
  });

  it("names the first error, on one line, cut to 160 characters", () => {
    expect(renderFailure(["TypeError: a\n    at b.js:1", "second"], true)).toBe(
      "js error: TypeError: a",
    );
    expect(renderFailure(["x".repeat(500)], true)).toBe(`js error: ${"x".repeat(160)}…`);
  });
});

describe("stripHtmlComments (#2413)", () => {
  it.each([
    ["a comment", "a<!-- b -->c", "ac"],
    ["the short comments a parser ends at once", "a<!-->b<!--->c", "abc"],
    ["a comment closed with --!>", "a<!-- b --!>c", "ac"],
    ["a comment that never closes, kept", "a<!-- b", "a<!-- b"],
    ["a comment after a raw element", "<script>x</script><!-- b -->c", "<script>x</script>c"],
    ["a tag named inside a comment", "<!-- <script> -->a<!-- b -->c", "ac"],
    [
      "a tag named inside an attribute",
      `<p title="> <script>">a</p><!-- b -->c`,
      `<p title="> <script>">a</p>c`,
    ],
    [
      "a comment after an svg's self-closed style",
      "<svg><style/></svg><!-- b -->c",
      "<svg><style/></svg>c",
    ],
    [
      "a comment inside an svg's title",
      "<svg><title><!-- b -->Logo</title></svg>",
      "<svg><title>Logo</title></svg>",
    ],
    [
      "a comment after a raw element that follows an svg",
      "<svg></svg><script><!-- x</script><!-- b -->c",
      "<svg></svg><script><!-- x</script>c",
    ],
    [
      "a comment after a self-closed svg and a raw element",
      "<svg/><script><!-- x</script><!-- b -->c<svg></svg>",
      "<svg/><script><!-- x</script>c<svg></svg>",
    ],
    ["a stray quote in a tag", `<p title=it's>a<!-- it's b -->c`, `<p title=it's>ac`],
    ["an element whose name only starts like a raw one", "<scripty><!-- b -->c", "<scripty>c"],
  ])("strips %s", (_what, html, out) => {
    expect(stripHtmlComments(html)).toBe(out);
  });

  it.each(["script", "style", "textarea", "title", "SCRIPT"])(
    "keeps a <!-- that is the text of a <%s>",
    (el) => {
      const html = `<${el} a="b"><!-- x</${el.toLowerCase()} ><p><!--[-->y</p>`;
      expect(stripHtmlComments(html)).toBe(`<${el} a="b"><!-- x</${el.toLowerCase()} ><p>y</p>`);
    },
  );

  it("a raw element that never closes keeps the rest of the page", () => {
    expect(stripHtmlComments("a<script>b<!-- c -->d")).toBe("a<script>b<!-- c -->d");
  });
});
