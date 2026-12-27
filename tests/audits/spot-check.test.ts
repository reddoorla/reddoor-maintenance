import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium, type Browser } from "@playwright/test";
import {
  addressVariants,
  chain,
  checkLinks,
  confirmFailures,
  digest,
  isConsoleNoise,
  listPages,
  merge,
  openPage,
  runControl,
  spotCheckSite,
  summary,
  type Finding,
} from "../../src/audits/spot-check.js";
import { launchBrowser } from "../../src/util/analytics-block.js";
import type { WebsiteRow } from "../../src/fleet/site-row.js";
import { pickSites } from "../../scripts/spot-check.mjs";

/** A 2 by 1 picture. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
  "base64",
);
const GOOD = `<nav><a href="/">Home</a></nav><h1>Fine</h1><img src="/ok.png"><footer>End</footer>`;
const doc = (body: string) =>
  `<!doctype html><html><head><title>t</title><meta name="viewport" content="width=device-width"><link rel="icon" href="data:,"></head><body>${body}</body></html>`;

let server: Server;
let browser: Browser;
let site: string;
/** Each test's own pages, by path. */
type Page = string | ((req: IncomingMessage, res: ServerResponse) => void);
let pages: Record<string, Page> = {};
/** What answers every path instead, for the one test that needs it. */
let everyPath: ((path: string) => Page) | undefined;
let requests: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const path = req.url ?? "";
    const page = everyPath?.(path) ?? new Map(Object.entries(pages)).get(path);
    if (typeof page === "function") return page(req, res);
    if (typeof page === "string") return res.setHeader("content-type", "text/html").end(doc(page));
    if (req.url === "/ok.png") return res.setHeader("content-type", "image/png").end(PNG);
    res.statusCode = 404;
    res.end("no");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await launchBrowser(chromium);
}, 60_000);
afterAll(async () => {
  await browser.close();
  server.close();
});
beforeEach(() => {
  pages = { "/": GOOD };
  everyPath = undefined;
  requests = [];
});

/** The real fetch, with the site's portless addresses answering as a healthy site's do. */
const fetchFn = async (url: string, init?: RequestInit) => {
  if (url === "http://127.0.0.1/")
    return new Response(null, { status: 301, headers: { location: "https://127.0.0.1/" } });
  if (url === "https://127.0.0.1/") return new Response("ok");
  return fetch(url, init);
};
const visit = (body: string, width = "1280") => {
  pages["/"] = body;
  return openPage(browser, `${site}/`, { site, width, settle: 50 });
};
const kinds = (findings: Finding[]) => findings.map((f) => `${f.level} ${f.kind}`);

describe("one page", () => {
  it("finds nothing wrong with a good page", async () => {
    const r = await visit(GOOD);
    expect(r.findings).toEqual([]);
    expect([...r.failures]).toEqual([]);
    expect(r.loadedImages).toEqual([`${site}/ok.png`]);
  });

  it.each([
    ["broken placeholder", GOOD + "<p>Lorem ipsum dolor</p>"],
    ["broken overflow", GOOD + `<div style="width:3000px">wide</div>`],
    ["broken script-error", GOOD + "<script>throw new Error('no')</script>"],
    ["look console", GOOD + "<script>console.error('no')</script>"],
    ["look empty-section", GOOD + `<section data-slice-type="x" style="height:80px"></section>`],
    ["look no-nav", `<h1 style="margin-top:300px">Fine</h1><footer>End</footer>`],
    ["look no-footer", `<nav><a href="/">Home</a></nav>`],
    ["look script-error", GOOD + "<script src='http://localhost:PORT/theirs.js'></script>"],
    ["look form", GOOD + "<form><input></form>"],
  ])("%s", async (kind, body) => {
    pages["/theirs.js"] = (_req, res) => res.end("throw new Error('widget')");
    const port = new URL(site).port;
    expect(kinds((await visit(body.replace("PORT", port))).findings)).toEqual([kind]);
  });

  it("sees a page that is too wide on a phone", async () => {
    const r = await visit(GOOD + `<div style="width:640px">wide</div>`, "390");
    expect(kinds(r.findings)).toEqual(["broken overflow"]);
  });

  it("sees it when only the body clips it, because a finger still pans there", async () => {
    const wide = `<style>body{overflow-x:hidden}</style><div style="width:640px">wide</div>`;
    expect(kinds((await visit(GOOD + wide, "390")).findings)).toEqual(["broken overflow"]);
  });

  it("leaves the page's own fetch working", async () => {
    const r = await visit(
      GOOD +
        `<script>
         fetch(new Request("/a", { method: "POST", body: "hi" }));
         fetch(new Request("/b", { method: "POST", body: "hi", keepalive: true }));
         fetch("http://").catch(() => {})</script>`,
    );
    expect(r.findings).toEqual([]);
    expect(requests.filter((q) => !q.startsWith("GET"))).toEqual([]);
  });

  it("reports a forbidden picture a visitor sees, and not one off the page", async () => {
    const strict = (body: string) => (_req: IncomingMessage, res: ServerResponse) => {
      res.setHeader("content-type", "text/html");
      res.setHeader("content-security-policy", "img-src data:");
      res.end(doc(`<h1>A page</h1>${body}`));
    };
    const at = async (body: string) => {
      pages["/strict"] = strict(body);
      return openPage(browser, `${site}/strict`, { site, width: "1280", settle: 50 });
    };
    const off = await at(`<script>new Image().src = "/pixel"</script>`);
    expect(off.failures.size).toBe(0);
    expect(off.findings.filter((f) => f.level === "broken")).toEqual([]);
    const seen = await at(`<img src="/seen" alt="" width="50" height="50">`);
    expect(kinds(seen.findings)).toContain("broken media");
  });

  it("asks again for a page that stalls after its first bytes", async () => {
    let asked = 0;
    pages["/stall"] = (_req, res) => {
      res.setHeader("content-type", "text/html");
      if (asked++ > 0) return res.end(doc(GOOD));
      res.write("<!doctype html><p>half");
      setTimeout(() => res.destroy(), 200);
    };
    const r = await openPage(browser, `${site}/stall`, { site, width: "1280", settle: 50 });
    expect(asked).toBe(2);
    expect(kinds(r.findings)).toEqual([]);
  });

  it("says when a page arrives as a file", async () => {
    pages["/file"] = (_req, res) =>
      res.setHeader("content-type", "application/octet-stream").end("x");
    const r = await openPage(browser, `${site}/file`, { site, width: "1280", settle: 50 });
    expect(kinds(r.findings)).toEqual(["look page"]);
  });

  it.each([
    [
      "overflow the page clips",
      `<style>body{overflow-x:hidden}</style><div style="width:3000px">.</div>`,
    ],
    ["a form field called Company Name", "<label>Company Name</label>"],
    [
      "a hidden tracking pixel",
      `<img src="/empty" style="display:none"><img src="/empty" width="1"><img src="/empty" height="1"><img src="/empty" style="width:1px">`,
    ],
  ])("does not report %s", async (_what, body) => {
    pages["/empty"] = (_req, res) => {
      res.statusCode = 204;
      res.end();
    };
    expect((await visit(GOOD + body)).findings).toEqual([]);
  });

  it("does not blame the site for a script that trips over our empty answer", async () => {
    const r = await visit(
      GOOD + `<script>fetch("/api", { method: "POST" }).then((r) => r.json())</script>`,
    );
    expect(kinds(r.findings)).toEqual(["look script-error"]);
  });

  it("gives up on a page whose script never rests", async () => {
    pages["/"] = GOOD + "<script>setTimeout(() => { for (;;); }, 100)</script>";
    const o = { site, width: "1280", settle: 50, deadline: 1500 };
    await expect(openPage(browser, `${site}/`, o)).rejects.toThrow("not read within 1.5s");
  });

  it("accepts a page with no <nav>, but a link at the top", async () => {
    expect((await visit(`<a href="/x">Menu</a><footer>End</footer>`)).findings).toEqual([]);
  });

  it("does not call an empty section with a background picture empty", async () => {
    const body = `<main><section style="height:80px;background-image:url(/ok.png)"></section></main>`;
    expect((await visit(GOOD + body)).findings).toEqual([]);
  });

  it("does not count a picture the browser never asked for: lazy, or with no address yet", async () => {
    const body = `<div style="display:none"><img loading="lazy" src="/gone.png"></div><img alt="none yet">`;
    const r = await visit(GOOD + body);
    expect([r.findings, [...r.failures]]).toEqual([[], []]);
  });

  it("catches a picture that loads and cannot be shown", async () => {
    pages["/bad.png"] = (_req, res) =>
      res.setHeader("content-type", "image/png").end("not a picture");
    expect(kinds((await visit(GOOD + `<img src="/bad.png">`)).findings)).toEqual(["broken media"]);
  });

  it("catches an embed that answers 404, which is how the dead Vimeo player looked", async () => {
    const r = await visit(GOOD + `<iframe src="/video/not-an-id"></iframe>`);
    expect([...r.failures]).toEqual([[`${site}/video/not-an-id`, "404 document"]]);
  });

  it("reports a page that answers 404", async () => {
    const r = await openPage(browser, `${site}/gone`, { site, width: "1280", settle: 50 });
    expect(r.findings.map((f) => f.detail)).toEqual(["answers 404"]);
  });

  it.each([
    [1, []],
    [2, ["answers 502"]],
  ])("asks again after a server error (%i in a row)", async (errors, details) => {
    let left = errors;
    pages["/flaky"] = (_req, res) => {
      res.statusCode = left-- > 0 ? 502 : 200;
      res.setHeader("content-type", "text/html").end(doc(GOOD));
    };
    const r = await openPage(browser, `${site}/flaky`, { site, width: "1280", settle: 50 });
    expect(r.findings.map((f) => f.detail)).toEqual(details);
  });

  it("sends no form to another company either", async () => {
    const other = site.replace("127.0.0.1", "localhost");
    await visit(
      GOOD +
        `<form method="post" action="${other}/theirs"><button>Send</button></form><script>
         addEventListener("load", () => setTimeout(() => document.forms[0].requestSubmit(), 20))</script>`,
    );
    expect(requests.filter((q) => !q.startsWith("GET"))).toEqual([]);
  });

  it("sends nothing as the page closes, which Playwright cannot see", async () => {
    pages["/"] =
      GOOD +
      `<script>
       addEventListener("pagehide", () => {
         navigator.sendBeacon("/beacon", "x");
         fetch("/keep", { method: "POST", keepalive: true });
       });
       setTimeout(() => (location.href = "/next"), 400)</script>`;
    pages["/next"] = GOOD;
    await openPage(browser, `${site}/`, { site, width: "1280", settle: 1000 });
    expect(requests).toContain("GET /next");
    expect(requests.filter((q) => !q.startsWith("GET"))).toEqual([]);
  });

  it("never sends a form, even when the page's own script does", async () => {
    pages["/send"] = (_req, res) => res.end("sent");
    const r = await visit(
      GOOD +
        `<form method="post" action="/send"><button>Send</button></form>
         <script>fetch("/send", { method: "POST" });
         addEventListener("load", () => setTimeout(() => document.forms[0].requestSubmit(), 20))</script>`,
    );
    expect(requests.filter((q) => !q.startsWith("GET"))).toEqual([]);
    expect(r.forms).toEqual([{ url: `${site}/`, action: "/send", submit: true }]);
  });
});

describe("failures are asked for again without the browser (the %2B trap)", () => {
  /** What the cloud proxy does: the browser's `%2B` gets 403, Node's gets 200. */
  const onlyNode = (req: IncomingMessage, res: ServerResponse) => {
    const node = /spot-check/.test(req.headers["user-agent"] ?? "");
    res.statusCode = node ? 200 : 403;
    res.setHeader("content-type", node ? "image/png" : "text/html").end(node ? PNG : "no");
  };

  it("clears a picture only the browser is refused, and counts one that is gone", async () => {
    pages["/a%2Bb.png"] = onlyNode;
    pages["/"] = GOOD + `<img src="/a%2Bb.png"><img src="/gone.png">`;
    const r = await spotCheckSite("s", site, { browser, settle: 50, fetchFn });
    expect(r.findings).toEqual([
      {
        level: "broken",
        kind: "request",
        url: `${site}/`,
        widths: expect.arrayContaining(["1280", "900", "390"]),
        detail: `${site}/gone.png (404 image, and 404 to a plain request)`,
      },
    ]);
    expect(r.cleared).toEqual([
      `${site}/a%2Bb.png (403 image in the browser, 200 to a plain request)`,
    ]);
  }, 60_000);

  it("does not call a frame broken when its host asks whether we are a robot", async () => {
    pages["/robot"] = (_req, res) => {
      res.statusCode = 401;
      res.setHeader("content-type", "text/html").end("prove it");
    };
    const other = site.replace("127.0.0.1", "localhost");
    pages["/"] =
      GOOD +
      `<iframe src="${other}/robot"></iframe><iframe src="/robot?own"></iframe><img src="${other}/robot?pic">`;
    pages["/robot?own"] = pages["/robot?pic"] = pages["/robot"];
    const r = await spotCheckSite("s", site, { browser, settle: 50, fetchFn });
    const found = r.findings.filter((f) => f.kind === "request");
    expect(found.map((f) => `${f.level} ${f.detail.split(" ")[0]}`).sort()).toEqual([
      `broken ${site}/robot?own`,
      `broken ${other}/robot?pic`,
      `look ${other}/robot`,
    ]);
  }, 60_000);

  it("keeps a page that refuses to be framed, and a picture that is a web page", async () => {
    const html = async () => new Response("x", { headers: { "content-type": "text/html" } });
    const { confirmed } = await confirmFailures(
      html,
      new Map([
        ["https://x.test/embed", "net::ERR_BLOCKED_BY_RESPONSE document"],
        ["https://x.test/a.png", "net::ERR_BLOCKED_BY_ORB image"],
        ["https://x.test/fine", "403 document"],
      ]),
    );
    expect([...confirmed.keys()]).toEqual(["https://x.test/embed", "https://x.test/a.png"]);
  });

  it("clears one that failed once", async () => {
    let first = true;
    const once = async () => {
      const status = first ? 502 : 200;
      first = false;
      return new Response(null, { status });
    };
    const failed = new Map([["https://x.test/a.svg", "502 image"]]);
    expect((await confirmFailures(once, failed)).confirmed.size).toBe(0);
  });

  it("counts a request that gets no answer at all", async () => {
    const none = async () => Promise.reject(new Error("down"));
    const { confirmed, cleared } = await confirmFailures(
      none,
      new Map([["https://x.test/a", "403 image"]]),
    );
    expect([confirmed.size, cleared]).toEqual([1, []]);
  });
});

describe("the control", () => {
  it("passes a good page and catches everything it breaks on it", async () => {
    const r = await runControl(browser, `${site}/`, { settle: 50 });
    expect(r).toEqual({
      ok: true,
      lines: [
        `known-good page ${site}/: clean`,
        "the same page, broken on purpose: every fault caught",
      ],
    });
  }, 60_000);

  it("fails on a page that is not good to begin with", async () => {
    pages["/"] = GOOD + "<p>Lorem ipsum</p>";
    expect((await runControl(browser, `${site}/`, { settle: 50 })).ok).toBe(false);
  }, 60_000);

  it("fails when a fault it planted is not caught", async () => {
    // A server that answers everything: the changed address and the missing page both load.
    everyPath = (path) =>
      path.endsWith(".png")
        ? (_req, res) => void res.setHeader("content-type", "image/png").end(PNG)
        : GOOD;
    const r = await runControl(browser, `${site}/`, { settle: 50 });
    expect(r.ok).toBe(false);
    expect(r.lines.at(-1)).toBe(
      "the same page, broken on purpose: MISSED request at 1280, page at 1280, request at 390, page at 390",
    );
  }, 60_000);

  // tsx compiles the code that runs in the page another way than vitest does.
  it("passes as the command the workflow runs", async () => {
    const run = promisify(execFile)("pnpm", [
      ...["tsx", "scripts/spot-check.mts", "--control", `${site}/`],
    ]);
    expect((await run).stdout).toContain("CONTROL PASS");
  }, 60_000);

  it("fails when there is no picture to break", async () => {
    const r = await runControl(browser, `${site}/`, {
      settle: 50,
      breakImage: "nothing-like-this",
    });
    expect([r.ok, r.lines.at(-1)]).toEqual([
      false,
      `no image on it to break ("nothing-like-this")`,
    ]);
  }, 60_000);
});

describe("the whole site", () => {
  it("opens every page at three widths and photographs the home page", async () => {
    pages["/sitemap.xml"] = (_req, res) =>
      void res.end(`<urlset><url><loc>https://elsewhere.test/a/</loc></url></urlset>`);
    pages["/a"] = GOOD;
    const shotsDir = mkdtempSync(join(tmpdir(), "spot-"));
    try {
      const r = await spotCheckSite("s", site, { browser, settle: 50, fetchFn, shotsDir });
      expect(r).toMatchObject({
        pages: [`${site}/`, `${site}/a`],
        source: "sitemap",
        findings: [],
      });
      for (const w of ["1280", "900", "390"])
        for (const shot of ["top", "full"])
          expect(existsSync(join(shotsDir, `home-${w}-${shot}.jpg`)), `${w} ${shot}`).toBe(true);
      expect(requests.filter((q) => q === "GET /a")).toHaveLength(3);
    } finally {
      rmSync(shotsDir, { recursive: true });
    }
  }, 60_000);

  it("checks the other pages when one cannot be read, and says which", async () => {
    pages["/"] = GOOD + `<a href="/moved">a</a><a href="/b">b</a>`;
    // It leaves while it is being read.
    pages["/moved"] =
      GOOD +
      `<div style="height:4000px"></div><script>onscroll = () => (location.href = "/b")</script>`;
    pages["/b"] = GOOD;
    const r = await spotCheckSite("s", site, { browser, fetchFn, settle: 200 });
    expect(r.unchecked).toHaveLength(3);
    expect(r.unchecked[0]).toContain(`${site}/moved at`);
    expect(r.pages).toContain(`${site}/b`);
    expect(digest(r)).toContain("## Not checked");
    expect(summary([r], [])).toContain("3 visits not checked");
  }, 60_000);

  it("says how many pages the limit left out", async () => {
    pages["/"] = GOOD + `<a href="/a">a</a><a href="/b">b</a>`;
    pages["/a"] = pages["/b"] = GOOD;
    const r = await spotCheckSite("s", site, { browser, settle: 50, fetchFn, maxPages: 2 });
    expect([r.pages.length, r.skipped, r.source]).toEqual([2, 1, "links"]);
    expect(digest(r)).toContain("1 more were not opened");
  }, 60_000);
});

describe("addresses, links and the page list", () => {
  const answer = (map: Record<string, [number, string?]>) => async (url: string) => {
    const [status, location] = map[url] ?? [404];
    return new Response(null, { status, ...(location ? { headers: { location } } : {}) });
  };

  it("tries www and http for a domain, and only itself for a subdomain", () => {
    expect(addressVariants("https://www.acme.com")).toEqual([
      "http://acme.com/",
      "https://acme.com/",
      "http://www.acme.com/",
      "https://www.acme.com/",
    ]);
    expect(addressVariants("https://acme.netlify.app")).toEqual([
      "http://acme.netlify.app/",
      "https://acme.netlify.app/",
    ]);
  });

  it("follows redirects, and stops at a loop", async () => {
    const f = answer({ "http://a.com/": [301, "https://a.com/"], "https://a.com/": [200] });
    expect(await chain(f, "http://a.com/")).toMatchObject({ end: "https://a.com/", status: 200 });
    const loop = answer({ "http://a.com/": [301, "/"] });
    expect(await chain(loop, "http://a.com/")).toMatchObject({ status: null });
  });

  it("checks the site's other pages, and phone, mail and map links", async () => {
    const link = (raw: string, href = raw) => [href, { raw, from: "p" }] as const;
    const f = await checkLinks(
      answer({ "https://a.com/ok": [200], "https://portal.a.com/login": [403] }),
      "https://a.com",
      new Map([
        link("https://a.com/ok"),
        link("https://a.com/opened#x"),
        link("https://a.com/gone"),
        link("tel:"),
        link("tel:+15555550100"),
        link("mailto:"),
        link("mailto:hi@a.com?subject=x"),
        link("mailto:?subject=x&body=https://a.com"),
        link("mailto:a%40b.com"),
        link("tel:911"),
        link("tel:1-800-FLOWERS"),
        link("https://portal.a.com/login"),
        link("https://a.com/logout"),
        link("https://a.com/blog/how-to-delete-x"),
        link("https://www.facebook.com/acme"),
        link("https://www.google.com/maps/place/x"),
        link("https://www.linkedin.com/company/x"),
      ]),
      ["https://a.com/opened"],
    );
    expect(f.map((x) => `${x.level} ${x.detail}`).sort()).toEqual([
      "broken https://a.com/blog/how-to-delete-x answers 404",
      "broken https://a.com/gone answers 404",
      "broken mail link with no address: mailto:",
      "broken phone link with no number: tel:",
      "look https://portal.a.com/login answers 403",
      "look https://www.google.com/maps/place/x answers 404",
    ]);
  });

  it("reads every sitemap an index names, and leaves files out", async () => {
    const f = async (url: string) =>
      new Response(
        url.endsWith("/sitemap.xml")
          ? "<sitemapindex><sitemap><loc>https://a.com/one.xml</loc></sitemap></sitemapindex>"
          : "<urlset><url><loc>https://a.com/x</loc></url><url><loc>https://a.com//x</loc></url><url><loc>https://a.com/f.pdf</loc></url></urlset>",
      );
    expect(await listPages(f, "https://a.com")).toEqual({
      pages: ["https://a.com/", "https://a.com/x"],
      source: "sitemap",
      problems: [],
    });
  });

  it("says what a sitemap names and nobody can read", async () => {
    const xml: Record<string, string> = {
      "https://a.com/sitemap.xml":
        "<sitemapindex><sitemap><loc>https://a.com/one.xml</loc></sitemap><sitemap><loc>https://a.com/two.xml</loc></sitemap></sitemapindex>",
      "https://a.com/one.xml":
        "<urlset><url><loc>https://a.com/x</loc></url><url><loc>http://</loc></url></urlset>",
    };
    const f = async (url: string) => new Response(xml[url] ?? "", { status: xml[url] ? 200 : 404 });
    const { pages, problems } = await listPages(f, "https://a.com");
    expect(pages).toEqual(["https://a.com/", "https://a.com/x"]);
    expect(problems.join()).toMatch(/two\.xml.*cannot be read.*not one: http:\/\//);
  });
});

describe("the write-up", () => {
  const f = (over: Partial<Finding>): Finding => ({
    level: "broken",
    kind: "k",
    url: "u",
    widths: ["1280"],
    detail: "d",
    ...over,
  });

  it("joins one fault seen at two widths, and puts what is broken first", () => {
    expect(merge([f({ level: "look" }), f({}), f({ widths: ["390"] })])).toEqual([
      f({ widths: ["1280", "390"] }),
      f({ level: "look" }),
    ]);
  });

  it("keeps a site's own text from becoming markup", () => {
    const r = {
      name: "s",
      url: "https://a.com",
      pages: ["https://a.com/"],
      source: "links" as const,
      skipped: 0,
      findings: [f({ detail: "`<img>`\n# title" })],
      cleared: [],
      unchecked: [],
      forms: [],
    };
    expect(digest(r)).toContain("- **k** on `u` at 1280: ` img # title`");
  });

  it("shows a site that could not be checked as not checked", () => {
    expect(summary([], [{ name: "s", why: "no browser" }])).toContain(
      "| s | not checked | | no browser |",
    );
  });

  it("knows Turnstile's console lines", () => {
    expect(isConsoleNoise("%c%d font-size:0")).toBe(true);
    expect(isConsoleNoise("Refused", "https://challenges.cloudflare.com/x")).toBe(true);
    expect(isConsoleNoise("Uncaught TypeError")).toBe(false);
  });
});

describe("the sites to check", () => {
  const row = (name: string, status: string) =>
    ({ name, slug: name, status, url: `https://${name}.com` }) as unknown as WebsiteRow;
  const rows = [row("a", "maintained"), row("b", "launching"), row("d", "archived")];

  it("takes the launched sites for all, any other by name, and refuses one it does not know", () => {
    expect(pickSites(rows, "all").map((t) => t.name)).toEqual(["a"]);
    expect(pickSites(rows, "b, a").map((t) => t.name)).toEqual(["a", "b"]);
    expect(() => pickSites(rows, "d")).toThrow("d");
    expect(() => pickSites(rows, "a,zzz")).toThrow("zzz");
    expect(() => pickSites(rows, "")).toThrow("no site asked for");
  });
});
