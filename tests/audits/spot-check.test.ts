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
  `<!doctype html><html><head><title>t</title><link rel="icon" href="data:,"></head><body>${body}</body></html>`;

let server: Server;
let browser: Browser;
let site: string;
/** Each test's own pages, by path. */
let pages: Record<string, string | ((req: IncomingMessage, res: ServerResponse) => void)> = {};
let requests: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const page = pages[req.url ?? ""];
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
    ["look form", GOOD + "<form><input></form>"],
  ])("%s", async (kind, body) => {
    expect(kinds((await visit(body)).findings)).toEqual([kind]);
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
    pages = new Proxy(pages, {
      get: (_t, path) =>
        String(path).endsWith(".png")
          ? (_req: IncomingMessage, res: ServerResponse) =>
              void res.setHeader("content-type", "image/png").end(PNG)
          : GOOD,
    });
    const r = await runControl(browser, `${site}/`, { settle: 50 });
    expect(r.ok).toBe(false);
    expect(r.lines.at(-1)).toBe("the same page, broken on purpose: MISSED request, page");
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
      answer({ "https://a.com/ok": [200] }),
      "https://a.com",
      new Map([
        link("https://a.com/ok"),
        link("https://a.com/opened#x"),
        link("https://a.com/gone"),
        link("tel:"),
        link("tel:+15555550100"),
        link("mailto:"),
        link("mailto:hi@a.com?subject=x"),
        link("https://www.google.com/maps/place/x"),
        link("https://www.linkedin.com/company/x"),
      ]),
      ["https://a.com/opened"],
    );
    expect(f.map((x) => `${x.level} ${x.detail}`).sort()).toEqual([
      "broken https://a.com/gone answers 404",
      "broken mail link with no address: mailto:",
      "broken phone link with no number: tel:",
      "look https://www.google.com/maps/place/x answers 404",
    ]);
  });

  it("reads every sitemap an index names, and leaves files out", async () => {
    const f = async (url: string) =>
      new Response(
        url.endsWith("/sitemap.xml")
          ? "<sitemapindex><sitemap><loc>https://a.com/one.xml</loc></sitemap></sitemapindex>"
          : "<urlset><url><loc>https://a.com/x</loc></url><url><loc>https://a.com/f.pdf</loc></url></urlset>",
      );
    expect(await listPages(f, "https://a.com")).toEqual({
      pages: ["https://a.com/", "https://a.com/x"],
      source: "sitemap",
    });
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
      forms: [],
    };
    expect(digest(r)).toContain("- **k** on u at 1280: ` img # title`");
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
  const rows = [row("a", "maintained"), row("b", "launching"), row("c", "building")];

  it("takes the active sites for all, any named site, and refuses a name it does not know", () => {
    expect(pickSites(rows, "all").map((t) => t.name)).toEqual(["a", "b"]);
    expect(pickSites(rows, "c, a").map((t) => t.name)).toEqual(["a", "c"]);
    expect(() => pickSites(rows, "a,zzz")).toThrow("zzz");
    expect(() => pickSites(rows, "")).toThrow("no site asked for");
  });
});
