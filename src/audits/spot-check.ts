/// <reference lib="dom" />
/**
 * Look at every page of a site the way a person would, once, on demand (#2308).
 *
 * The nightlies answer narrow questions on a sample of routes. This loads every
 * page at three widths and asks whether a visitor would see something wrong. It
 * found a "This video does not exist" box on 2026-11-25 that every green nightly
 * had passed.
 *
 * It is read-only. It never clicks, and it answers every write to the site, and every
 * form submitted anywhere, itself, so none can be sent (`refuseWrites`).
 *
 * Two kinds of finding: `broken` is a fault, `look` is for a person to judge.
 */
import {
  devices,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
  type Request,
} from "@playwright/test";
import { ANALYTICS_REQUEST } from "../util/analytics-block.js";
import { registrableDomain } from "../util/registrable-domain.js";
import { isPageRoutePath, parseHtmlLinks, parseSitemapUrls } from "./route-discovery.js";

export type Finding = {
  level: "broken" | "look";
  kind: string;
  /** The page it is on. */
  url: string;
  /** The widths it was seen at. Empty for a check that opens no page. */
  widths: string[];
  detail: string;
};

export type SiteReport = {
  name: string;
  url: string;
  pages: string[];
  /** Where the page list came from. */
  source: "sitemap" | "links";
  /** Pages found but not opened, because of the page limit. */
  skipped: number;
  findings: Finding[];
  /** What the browser could not load and a plain request could: not a fault. */
  cleared: string[];
  /** Visits that could not be read, and why. */
  unchecked: string[];
  /** Each form's action and whether it has a submit control. Never sent. */
  forms: { url: string; action: string; submit: boolean }[];
};

/** The widths every browser check here runs at: 1280, 900 and 390. */
export const WIDTHS: Record<string, BrowserContextOptions> = {
  "1280": { viewport: { width: 1280, height: 800 } },
  "900": { viewport: { width: 900, height: 1000 } },
  "390": devices["iPhone 13"],
};

/** A page is photographed down to here. A 30,000px page is no use as a picture. */
const MAX_SHOT_HEIGHT = 8000;
const TIMEOUT = 45_000;

const sameSite = (url: string, site: string): boolean => {
  try {
    const a = new URL(url).hostname;
    const b = new URL(site).hostname;
    // Two sites on netlify.app are two sites.
    if (b.endsWith(".netlify.app")) return a === b;
    return a === b || registrableDomain(a) === registrableDomain(b);
  } catch {
    return false;
  }
};

/** Its frames fail now and then in a headless browser, and say nothing about the site. */
const TURNSTILE = /challenges\.cloudflare\.com/;

/** Console lines that say nothing about the site: Turnstile's, in a headless
 *  browser, and "Failed to load resource", which the network checks report better. */
export const isConsoleNoise = (text: string, source = ""): boolean =>
  /%c%d|Error:? 600010|Failed to load resource/.test(text) || TURNSTILE.test(text + source);

// ---- plain requests ----------------------------------------------------------------

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

async function request(fetchFn: Fetch, url: string, init: RequestInit = {}) {
  // Some hosts refuse a request that names no browser.
  const headers = { "user-agent": "Mozilla/5.0 (compatible; reddoor-spot-check)" };
  const ask = () => fetchFn(url, { headers, signal: AbortSignal.timeout(20_000), ...init });
  // One bad answer is not a finding: a server error, or none at all, is asked again.
  const first = await ask().catch(() => null);
  if (first && first.status < 500) return first;
  await first?.body?.cancel();
  await new Promise((again) => setTimeout(again, 1000));
  return ask();
}

/** What a plain GET gets: its status, null for no answer, and what it is. */
export async function plainAnswer(
  fetchFn: Fetch,
  url: string,
): Promise<{ status: number | null; type: string }> {
  try {
    const res = await request(fetchFn, url);
    await res.body?.cancel();
    return { status: res.status, type: res.headers.get("content-type") ?? "" };
  } catch {
    return { status: null, type: "" };
  }
}

const isOk = (status: number | null) => status !== null && status < 400;

/** Follow redirects one at a time. `steps` names each address and its answer. */
export async function chain(fetchFn: Fetch, start: string) {
  const steps: string[] = [];
  let url = start;
  for (let hop = 0; hop < 10; hop++) {
    let res: Response;
    try {
      res = await request(fetchFn, url, { redirect: "manual" });
    } catch {
      return { end: url, status: null, steps: [...steps, `${url} no answer`] };
    }
    await res.body?.cancel();
    steps.push(`${url} ${res.status}`);
    const location = res.headers.get("location");
    if (res.status < 300 || res.status > 399 || !location)
      return { end: url, status: res.status, steps };
    url = new URL(location, url).href;
  }
  return { end: url, status: null, steps: [...steps, "too many redirects"] };
}

/** The addresses a visitor may type for one site: with and without `www`, over
 *  http and https. A site on a subdomain has no `www` of its own. */
export function addressVariants(site: string): string[] {
  const { hostname } = new URL(site);
  const apex = registrableDomain(hostname);
  const hosts =
    hostname === apex || hostname === `www.${apex}` ? [apex, `www.${apex}`] : [hostname];
  return hosts.flatMap((h) => [`http://${h}/`, `https://${h}/`]);
}

async function checkAddresses(fetchFn: Fetch, site: string): Promise<Finding[]> {
  const findings: Finding[] = [];
  const ends = new Set<string>();
  for (const url of addressVariants(site)) {
    const { end, status, steps } = await chain(fetchFn, url);
    const bad = !isOk(status) || !end.startsWith("https:") || !sameSite(end, site);
    if (bad)
      findings.push({
        level: "broken",
        kind: "address",
        url,
        widths: [],
        detail: steps.join(" → "),
      });
    else ends.add(new URL(end).host);
  }
  if (ends.size > 1)
    findings.push({
      level: "look",
      kind: "address",
      url: site,
      widths: [],
      detail: `answers on ${[...ends].join(" and ")} without one redirecting to the other`,
    });
  return findings;
}

/** Every page in the sitemap, or every page the home page links to. */
export async function listPages(
  fetchFn: Fetch,
  site: string,
): Promise<{ pages: string[]; source: SiteReport["source"]; problems: string[] }> {
  /** What the sitemap names and we could not read. */
  const problems: string[] = [];
  const text = async (url: string) => {
    try {
      const res = await request(fetchFn, url);
      return res.ok ? await res.text() : "";
    } catch {
      return "";
    }
  };
  const home = new URL("/", site).href;
  const pagesOf = (urls: string[]) => {
    // Rebuilt on the site's own address: a sitemap may name another host.
    const paths = urls.flatMap((u) => {
      if (URL.canParse(u, home))
        return new URL(u, home).pathname.replace(/^\/+/, "/").replace(/(.)\/+$/, "$1");
      problems.push(`the sitemap names an address that is not one: ${u}`);
      return [];
    });
    return [...new Set(["/", ...paths])].filter(isPageRoutePath).map((p) => new URL(p, home).href);
  };
  const map = await text(new URL("/sitemap.xml", home).href);
  let urls = parseSitemapUrls(map);
  if (/<sitemapindex/i.test(map))
    urls = (
      await Promise.all(
        urls.map(async (child) => {
          const xml = await text(child);
          if (!xml) problems.push(`the sitemap index names ${child}, which cannot be read`);
          return parseSitemapUrls(xml);
        }),
      )
    ).flat();
  if (urls.length > 0) return { pages: pagesOf(urls), source: "sitemap", problems };
  // Paths, so a doubled slash is a slip and not another host.
  const links = parseHtmlLinks(await text(home), home).map((l) => l.replace(/^\/+/, "/"));
  return { pages: pagesOf(links), source: "links", problems };
}

// ---- one page in the browser ---------------------------------------------------------

/** What the page itself can say, read after it was scrolled through. Runs in the page. */
export function inspectPage() {
  const visible = (el: Element) => el.getClientRects().length > 0;
  const text = document.body.innerText;
  const media = "img, picture, video, iframe, svg, canvas, object, form, input";
  const root = document.documentElement;
  // Clipped on either, it cannot be scrolled to: a marquee, or a full-bleed slider.
  // Not on a phone that has widened its window: there a finger still pans to it.
  const clipped =
    window.innerWidth <= root.clientWidth &&
    [root, document.body].some((el) => /hidden|clip/.test(getComputedStyle(el).overflowX));
  const pixel = (i: HTMLImageElement) =>
    [i.getAttribute("width"), i.getAttribute("height")].some((n) => n === "0" || n === "1") ||
    i.style.width === "1px";
  const painted = (el: Element) => getComputedStyle(el).backgroundImage !== "none";
  return {
    images: [...document.images]
      // `currentSrc` is empty on a lazy image the browser never asked for.
      .filter((i) => i.complete && i.naturalWidth === 0 && i.currentSrc)
      // A tracking pixel is not a picture: hidden, or one pixel by its attributes or CSS.
      .filter((i) => visible(i) && !pixel(i))
      .map((i) => i.currentSrc),
    videos: [...document.querySelectorAll("video")]
      .filter((v) => v.error !== null && v.currentSrc)
      .map((v) => v.currentSrc),
    placeholder: [
      ...new Set(
        text.match(
          /lorem ipsum[^\n]{0,30}|dolor sit amet|\[object Object\]|%sveltekit\.\w+%|\{\{[^}\n]{1,40}\}\}|your (?:text|copy|headline) here/gi,
        ) ?? [],
      ),
    ],
    emptySections: [...document.querySelectorAll<HTMLElement>("[data-slice-type], main section")]
      .filter(
        (s) =>
          s.offsetHeight > 40 &&
          visible(s) &&
          !s.innerText.trim() &&
          !s.matches(media) &&
          !s.querySelector(media) &&
          ![s, ...s.querySelectorAll("*")].some(painted),
      )
      .map((s) => `${s.dataset.sliceType ?? s.id ?? "section"}, ${s.offsetHeight}px tall`),
    // Not `innerWidth`: a phone widens that to fit the overflow, and hides it.
    overflow: clipped ? 0 : root.scrollWidth - root.clientWidth,
    nav:
      document.querySelector("nav, header a, header button, [role=navigation]") !== null ||
      // Some sites have no <nav>: a link or button in the top 160px will do.
      [...document.querySelectorAll("a, button")].some((el) => {
        const top = el.getBoundingClientRect().top + window.scrollY;
        return visible(el) && top >= 0 && top < 160;
      }),
    footer: document.querySelector("footer, [role=contentinfo]") !== null,
    forms: [...document.forms].map((f) => ({
      action: f.getAttribute("action") ?? "",
      submit:
        f.querySelector(
          "button:not([type=button]):not([type=reset]), [type=submit], [type=image]",
        ) !== null,
    })),
    links: [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].map((a) => ({
      raw: a.getAttribute("href") ?? "",
      href: a.href,
    })),
  };
}

/** A request that could change something: any write to the site, and any form
 *  sent to anywhere, since a form may post to another company's address. */
const isWrite = (r: Request, site: string): boolean =>
  !["GET", "HEAD", "OPTIONS"].includes(r.method()) &&
  (sameSite(r.url(), site) || r.isNavigationRequest());

/** Playwright cannot see what outlives the page, so nothing may: a beacon is
 *  dropped, and a `keepalive` request becomes an ordinary one. */
const NO_PARTING_WRITES = `(() => {
  Navigator.prototype.sendBeacon = () => true;
  const send = window.fetch;
  window.fetch = function (input, init) {
    return (init?.keepalive ?? input?.keepalive)
      ? send.call(this, input, { ...init, keepalive: false })
      : send.apply(this, arguments);
  };
})()`;

/** Answer every write here, so it never leaves. An empty 204 also keeps the page
 *  where it is when a script submits a form. */
export async function refuseWrites(context: BrowserContext, site: string): Promise<void> {
  await context.addInitScript(NO_PARTING_WRITES);
  await context.route("**/*", (route) =>
    isWrite(route.request(), site) ? route.fulfill({ status: 204 }) : route.fallback(),
  );
}

/** Scroll to the end and back, so lazy images load and scroll reveals play. */
async function scrollThrough(page: Page, settle: number): Promise<void> {
  await page.evaluate(
    async ([limit, rest]) => {
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const end = () => Math.min(document.documentElement.scrollHeight, limit);
      for (let y = 0; y < end(); y += 600) {
        window.scrollTo({ top: y, behavior: "instant" });
        await wait(120);
      }
      window.scrollTo({ top: 0, behavior: "instant" });
      await wait(rest);
    },
    [40_000, settle / 2] as const,
  );
}

export type PageResult = {
  findings: Finding[];
  /** Failed requests, still to be checked with a plain one. */
  failures: Map<string, string>;
  forms: SiteReport["forms"];
  links: { raw: string; href: string }[];
  /** The images it loaded, for the control. */
  loadedImages: string[];
};

export type PageOptions = {
  site: string;
  width: string;
  /** How long to let the page settle, in ms. */
  settle?: number;
  /** How long the whole visit may take, in ms. */
  deadline?: number;
  /** Write `<prefix>-top.jpg` and `<prefix>-full.jpg`. */
  shots?: string;
  /** Change the page after it loads: the control breaks it here. */
  after?: (page: Page) => Promise<void>;
};

/** Open one page at one width and say what is wrong with it. Throws when it could
 *  not be read, and after `deadline`: a page whose script never rests answers nothing. */
export async function openPage(browser: Browser, url: string, o: PageOptions): Promise<PageResult> {
  const context = await browser.newContext(WIDTHS[o.width]);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    const ms = o.deadline ?? 180_000;
    timer = setTimeout(() => reject(new Error(`not read within ${ms / 1000}s`)), ms);
  });
  const reading = readPage(context, url, o);
  try {
    return await Promise.race([reading, late]);
  } finally {
    clearTimeout(timer);
    reading.catch(() => {}); // closing the page under it makes it throw
    await context.close();
  }
}

async function readPage(context: BrowserContext, url: string, o: PageOptions): Promise<PageResult> {
  const findings: Finding[] = [];
  const failures = new Map<string, string>();
  const loadedImages: string[] = [];
  const add = (level: Finding["level"], kind: string, detail: string) =>
    findings.push({ level, kind, url, widths: [o.width], detail });
  await refuseWrites(context, o.site);
  // tsx wraps every named function in a `__name` call, and the page has none.
  await context.addInitScript("globalThis.__name ??= (f) => f");
  const page = await context.newPage();
  let wrote = false;
  page.on("request", (r) => (wrote ||= isWrite(r, o.site)));
  page.on("pageerror", (e) => {
    // One that does not name the site's own script may be another company's. The
    // site's own file that does not parse names nothing either, and is a look too.
    const ours = e.stack?.match(/https?:\/\/[^\s)]+/g)?.some((at) => sameSite(at, o.site));
    add(ours ? "broken" : "look", "script-error", e.message.split("\n")[0] ?? "");
  });
  page.on("console", (m) => {
    if (m.type() === "error" && !isConsoleNoise(m.text(), m.location().url))
      add("look", "console", m.text().slice(0, 300));
  });
  /** Media and embeds count from anywhere, the rest only from the site itself. */
  const counts = (type: string, at: string) =>
    /^https?:/.test(at) &&
    !TURNSTILE.test(at) &&
    (type === "image" || type === "media" || type === "document" || sameSite(at, o.site));
  page.on("response", (r) => {
    const type = r.request().resourceType();
    if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) return;
    if (r.status() >= 400 && counts(type, r.url())) failures.set(r.url(), `${r.status()} ${type}`);
    else if (type === "image" && r.ok()) loadedImages.push(r.url());
  });
  page.on("requestfailed", (r) => {
    const why = r.failure()?.errorText ?? "failed";
    if (/ERR_ABORTED/.test(why)) return; // the page dropped it itself
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) return;
    // One the page or its host forbids: the page itself shows whether a visitor sees that.
    if (/^csp|BLOCKED_BY_RESPONSE/.test(why) && r.resourceType() !== "document") return;
    if (counts(r.resourceType(), r.url())) failures.set(r.url(), `${why} ${r.resourceType()}`);
  });

  // No answer, or a server error, gets a second try before it is a finding: on
  // 2026-11-25 two pages timed out and loaded in about 1.2s the next time.
  const go = () => page.goto(url, { waitUntil: "commit", timeout: TIMEOUT });
  const parsed = () => page.waitForLoadState("domcontentloaded", { timeout: TIMEOUT });
  const nothing = () => ({ findings, failures: new Map(), forms: [], links: [], loadedImages });
  let download = false;
  const first = async () => {
    const r = await go();
    await parsed();
    return r;
  };
  let response = await first().catch((e: Error) => {
    download = e.message.includes("Download is starting");
    return null;
  });
  if (download) {
    add("look", "page", "downloads a file instead of showing a page");
    return nothing();
  }
  if (response === null || response.status() >= 500) {
    failures.clear();
    findings.length = 0;
    await page.waitForTimeout(2 * (o.settle ?? 1000));
    response = await go().catch((e: Error) => {
      add("broken", "page", `no answer: ${e.message.split("\n")[0]}`);
      return null;
    });
  }
  // An error page says nothing more about the site.
  if (response && response.status() >= 400) add("broken", "page", `answers ${response.status()}`);
  if (response === null || response.status() >= 400) return nothing();
  await parsed();
  await page.waitForLoadState("load", { timeout: 20_000 }).catch(() => {});
  await o.after?.(page);
  await page.waitForTimeout(o.settle ?? 1000);
  if (o.shots) {
    // An intro or a hero video is still arriving after a second: one home page was black.
    await page.waitForTimeout(3 * (o.settle ?? 1000));
    await page.screenshot({ path: `${o.shots}-top.jpg`, type: "jpeg", quality: 70 });
  }
  await scrollThrough(page, o.settle ?? 1000);
  if (o.shots) {
    const size = await page.evaluate(() => ({
      width: window.innerWidth,
      height: document.documentElement.scrollHeight,
    }));
    await page.screenshot({
      path: `${o.shots}-full.jpg`,
      type: "jpeg",
      quality: 60,
      fullPage: true,
      scale: "css", // at a phone's 3x a long page passes what Chromium can draw
      clip: { x: 0, y: 0, width: size.width, height: Math.min(size.height, MAX_SHOT_HEIGHT) },
    });
  }

  const seen = await page.evaluate(inspectPage);
  // A broken picture whose request failed is reported once, by the request.
  for (const src of new Set([...seen.images, ...seen.videos]))
    if (!failures.has(src) && !src.startsWith("blob:") && !ANALYTICS_REQUEST.test(src))
      add("broken", "media", `loaded but cannot be shown: ${src.slice(0, 200)}`);
  for (const t of seen.placeholder) add("broken", "placeholder", t);
  if (seen.overflow > 1) add("broken", "overflow", `${seen.overflow}px wider than the window`);
  for (const s of seen.emptySections) add("look", "empty-section", s);
  if (!seen.nav) add("look", "no-nav", "no navigation found");
  if (!seen.footer) add("look", "no-footer", "no footer found");
  const forms = seen.forms.map((f) => ({ url, ...f }));
  if (forms.some((f) => !f.submit)) add("look", "form", "a form has no submit control");
  // A script that got our empty answer to its write may trip over it.
  if (wrote) for (const f of findings) if (f.kind === "script-error") f.level = "look";
  return { findings, failures, forms, links: seen.links, loadedImages };
}

// ---- putting it together ---------------------------------------------------------------

/**
 * Ask for each failed request again without the browser, and count only what
 * fails there too. In a cloud container Chromium's `%2B` reaches the origin as a
 * literal `+`, so good images answer 403 to it and 200 to Node; without this
 * three healthy sites read as broken. It also drops an answer that failed once.
 * A plain request sees less than a browser: a
 * frame its host refuses to show, and a picture's address that answers with a web page,
 * are broken however well they answer.
 */
export async function confirmFailures(
  fetchFn: Fetch,
  failures: Map<string, string>,
): Promise<{ confirmed: Map<string, string>; cleared: string[] }> {
  const confirmed = new Map<string, string>();
  const cleared: string[] = [];
  await pool([...failures], AT_ONCE, async ([url, why]) => {
    const { status, type } = await plainAnswer(fetchFn, url);
    const wrong =
      /BLOCKED_BY_RESPONSE document/.test(why) ||
      (/ (?:image|media)$/.test(why) && /^(?:text\/|application\/json)/.test(type));
    if (isOk(status) && !wrong)
      cleared.push(`${url} (${why} in the browser, ${status} to a plain request)`);
    else
      confirmed.set(
        url,
        `${why}, and ${status ?? "no answer"}${wrong ? ` ${type}` : ""} to a plain request`,
      );
  });
  return { confirmed, cleared };
}

/** One finding per fault, naming every width it was seen at. */
export function merge(findings: Finding[]): Finding[] {
  const by = new Map<string, Finding>();
  for (const f of findings) {
    const key = [f.level, f.kind, f.url, f.detail].join("\n");
    const had = by.get(key);
    if (had) had.widths = [...new Set([...had.widths, ...f.widths])];
    else by.set(key, { ...f });
  }
  return [...by.values()].sort((a, b) => a.level.localeCompare(b.level));
}

/** Pages open at once, and plain requests at once. */
const AT_ONCE = 4;

async function pool<T>(items: T[], size: number, run: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item);
    }),
  );
}

export type SiteOptions = {
  browser: Browser;
  fetchFn?: Fetch;
  maxPages?: number;
  settle?: number;
  /** The folder the home page's pictures go in. */
  shotsDir?: string;
};

export async function spotCheckSite(
  name: string,
  site: string,
  { browser, fetchFn = fetch, maxPages = 150, settle = 1000, shotsDir }: SiteOptions,
): Promise<SiteReport> {
  const findings = await checkAddresses(fetchFn, site);
  const { pages: all, source, problems } = await listPages(fetchFn, site);
  for (const detail of problems)
    findings.push({ level: "look", kind: "sitemap", url: site, widths: [], detail });
  const pages = all.slice(0, maxPages);
  const home = pages[0]!;
  const failures = new Map<string, { why: string; at: Map<string, Set<string>> }>();
  const forms = new Map<string, SiteReport["forms"][number]>();
  const unchecked: string[] = [];
  /** Every link, with the first page it was found on. */
  const links = new Map<string, { raw: string; from: string }>();

  const visits = pages.flatMap((url) => Object.keys(WIDTHS).map((width) => ({ url, width })));
  await pool(visits, AT_ONCE, async ({ url, width }) => {
    const shots = shotsDir && url === home ? `${shotsDir}/home-${width}` : undefined;
    const o = { site, width, settle, ...(shots ? { shots } : {}) };
    const r = await openPage(browser, url, o).catch((e: Error) => {
      // One page must not cost the others their check, and must not read as clean.
      unchecked.push(`${url} at ${width}: ${e.message.split("\n")[0]}`);
      return null;
    });
    if (!r) return;
    findings.push(...r.findings);
    for (const [failed, why] of r.failures) {
      const had = failures.get(failed) ?? { why, at: new Map<string, Set<string>>() };
      had.at.set(url, (had.at.get(url) ?? new Set()).add(width));
      failures.set(failed, had);
    }
    for (const f of r.forms) forms.set(`${f.url} ${f.action}`, f);
    for (const l of r.links) if (!links.has(l.href)) links.set(l.href, { raw: l.raw, from: url });
  });

  const { confirmed, cleared } = await confirmFailures(
    fetchFn,
    new Map([...failures].map(([url, f]) => [url, f.why])),
  );
  for (const [failed, why] of confirmed) {
    // A frame from another company that answers 401 to both, as Vimeo's does to ask a robot
    // to prove it is human, does not say what a visitor sees.
    const robot = why === "401 document, and 401 to a plain request" && !sameSite(failed, site);
    for (const [url, widths] of failures.get(failed)!.at)
      findings.push({
        level: robot ? "look" : "broken",
        kind: "request",
        url,
        widths: [...widths],
        detail: `${failed.slice(0, 200)} (${why})`,
      });
  }

  findings.push(...(await checkLinks(fetchFn, site, links, pages)));
  return {
    name,
    url: site,
    pages,
    source,
    skipped: all.length - pages.length,
    unchecked,
    findings: merge(findings),
    cleared,
    forms: [...forms.values()],
  };
}

/** Links to the site's own other pages, and the phone, mail, map and booking
 *  links a visitor would act on. Everything else is somebody else's page. */
export async function checkLinks(
  fetchFn: Fetch,
  site: string,
  links: Map<string, { raw: string; from: string }>,
  opened: string[],
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const strip = (u: string) => u.replace(/[#?].*$/, "").replace(/\/+$/, "");
  const done = new Set(opened.map(strip));
  const toGet: { href: string; from: string; own: boolean }[] = [];
  for (const [href, { raw, from }] of links) {
    const bad = (detail: string) =>
      findings.push({ level: "broken", kind: "link", url: from, widths: [], detail });
    if (/^tel:/i.test(raw)) {
      if (!/\d/.test(raw)) bad(`phone link with no number: ${raw}`);
    } else if (/^mailto:/i.test(raw)) {
      // With no address but a subject or body, it is a "share by email" link.
      if (!/@|%40/.test(raw) && !raw.includes("?")) bad(`mail link with no address: ${raw}`);
    } else if (/^https?:/.test(href)) {
      const own = sameSite(href, site);
      const useful =
        /google\.[a-z.]+\/maps|maps\.(?:google|apple)|goo\.gl|calendly|acuity|zocdoc|nexhealth|\bbook(?:ing)?\b/i;
      if (own ? done.has(strip(href)) : !useful.test(href)) continue;
      // Asking for one of these may do what it says.
      if (own && /\/(?:log-?out|sign-?out|unsubscribe|delete|api)(?:[/?#]|$)/i.test(href)) continue;
      if (own) done.add(strip(href));
      toGet.push({ href, from, own });
    }
  }
  await pool(toGet, AT_ONCE, async ({ href, from, own }) => {
    const { status } = await plainAnswer(fetchFn, href);
    if (isOk(status)) return;
    // Another company's site, or a login, may refuse a script and serve a person.
    const refused = status !== null && [401, 403, 429].includes(status);
    findings.push({
      level: own && !refused ? "broken" : "look",
      kind: "link",
      url: from,
      widths: [],
      detail: `${href} answers ${status ?? "nothing"}`,
    });
  });
  return findings;
}

// ---- the control -----------------------------------------------------------------------

/** What the control must catch on the page it broke. */
const MUST_CATCH = ["request", "placeholder", "overflow", "page"] as const;

export type ControlResult = { ok: boolean; lines: string[] };

/**
 * Prove the checker before its answers are read: a known-good page must come out
 * clean, and the same page broken on purpose must not. The breakage is one image
 * address changed by a letter, placeholder text, a 3,000px wide element, and an
 * address that does not exist. It goes in after the page has loaded and outside
 * the app, because hydration deletes what it did not write.
 */
export async function runControl(
  browser: Browser,
  url: string,
  {
    fetchFn = fetch,
    breakImage = "",
    settle = 1000,
  }: { fetchFn?: Fetch; breakImage?: string; settle?: number } = {},
): Promise<ControlResult> {
  const lines: string[] = [];
  const brokenIn = async (r: PageResult) => {
    const { confirmed } = await confirmFailures(fetchFn, r.failures);
    return [
      ...r.findings
        .filter((f) => f.level === "broken")
        .map((f) => ({ kind: f.kind, detail: f.detail })),
      ...[...confirmed].map(([at, why]) => ({ kind: "request", detail: `${at} (${why})` })),
    ];
  };

  // At both ends of the widths: a phone measures its window another way.
  const widths = ["1280", "390"];
  const goodFaults: { kind: string; detail: string }[] = [];
  const loaded: string[] = [];
  for (const width of widths) {
    const good = await openPage(browser, url, { site: url, width, settle });
    const faults = await brokenIn(good);
    goodFaults.push(...faults.map((f) => ({ ...f, detail: `${f.detail} at ${width}` })));
    loaded.push(...good.loadedImages);
  }
  lines.push(`known-good page ${url}: ${goodFaults.length === 0 ? "clean" : "NOT CLEAN"}`);
  for (const f of goodFaults) lines.push(`  ${f.kind}: ${f.detail}`);

  const image = loaded.find((i) => i.includes(breakImage) && /^https?:/.test(i));
  if (!image)
    return {
      ok: false,
      lines: [...lines, `no image on it to break${breakImage && ` ("${breakImage}")`}`],
    };
  const wrong = new URL(image);
  wrong.pathname = wrong.pathname.replace(/([^/]+)$/, "x$1");
  const breakIt = (page: Page) =>
    page.evaluate((src) => {
      const add = (el: HTMLElement) => document.documentElement.append(el);
      const img = document.createElement("img");
      img.src = src;
      add(img);
      const p = document.createElement("p");
      p.textContent = "Lorem ipsum dolor sit amet";
      document.body.append(p);
      const wide = document.createElement("div");
      wide.style.cssText = "width: 3000px; height: 10px";
      add(wide);
      // A page that clips its overflow shows none, so the control needs it unclipped.
      for (const el of [document.documentElement, document.body])
        el.style.setProperty("overflow-x", "visible", "important");
    }, wrong.href);

  const missed: string[] = [];
  const gone = new URL("/this-page-does-not-exist-spot-check", url).href;
  for (const width of widths) {
    const o = { site: url, width, settle };
    const caught = [
      ...(await brokenIn(await openPage(browser, url, { ...o, after: breakIt }))),
      ...(await brokenIn(await openPage(browser, gone, o))),
    ].map((f) => f.kind);
    missed.push(
      ...MUST_CATCH.filter((kind) => !caught.includes(kind)).map((kind) => `${kind} at ${width}`),
    );
  }
  lines.push(
    `the same page, broken on purpose: ${missed.length === 0 ? "every fault caught" : `MISSED ${missed.join(", ")}`}`,
  );
  return { ok: goodFaults.length === 0 && missed.length === 0, lines };
}

// ---- the write-up -----------------------------------------------------------------------

/** A finding's text is the site's own, so it must not become markup in ours. */
const plain = (s: string) => s.replace(/[`|<>\r\n]+/g, " ");

export function digest(r: SiteReport): string {
  const list = (level: Finding["level"]) => {
    const found = r.findings.filter((f) => f.level === level);
    if (found.length === 0) return ["- none"];
    return found.map((f) => {
      const at = f.widths.length ? ` at ${f.widths.join(", ")}` : "";
      return `- **${f.kind}** on \`${plain(f.url)}\`${at}: \`${plain(f.detail)}\``;
    });
  };
  return [
    `# ${r.name}`,
    "",
    `${r.url}. ${r.pages.length} pages from ${r.source === "sitemap" ? "the sitemap" : "the home page's links"}, each at ${Object.keys(WIDTHS).join(", ")} wide.${r.skipped ? ` **${r.skipped} more were not opened.**` : ""}`,
    "",
    ...(r.unchecked.length
      ? ["## Not checked", "", ...r.unchecked.map((u) => `- \`${plain(u)}\``), ""]
      : []),
    "## Broken",
    "",
    ...list("broken"),
    "",
    "## Worth a look",
    "",
    ...list("look"),
    "",
    "## Forms, never sent",
    "",
    ...(r.forms.length
      ? r.forms.map(
          (f) => `- \`${plain(f.url)}\`: ${f.submit ? "has" : "**has no**"} submit control`,
        )
      : ["- none"]),
    "",
    `## Cleared: failed in the browser, fine to a plain request`,
    "",
    ...(r.cleared.length ? r.cleared.map((c) => `- \`${plain(c)}\``) : ["- none"]),
    "",
  ].join("\n");
}

export function summary(reports: SiteReport[], failed: { name: string; why: string }[]): string {
  const n = (r: SiteReport, level: Finding["level"]) =>
    r.findings.filter((f) => f.level === level).length;
  return [
    "| Site | Pages | Broken | Worth a look |",
    "| --- | --- | --- | --- |",
    ...reports.map(
      (r) =>
        `| ${r.name} | ${r.pages.length}${r.skipped ? ` of ${r.pages.length + r.skipped}` : ""}${r.unchecked.length ? `, ${r.unchecked.length} visits not checked` : ""} | ${n(r, "broken")} | ${n(r, "look")} |`,
    ),
    ...failed.map((f) => `| ${f.name} | not checked | | ${plain(f.why)} |`),
    "",
  ].join("\n");
}
