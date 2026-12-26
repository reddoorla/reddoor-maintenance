import type { Browser, BrowserContextOptions, Page } from "@playwright/test";
import type { AuditResult } from "../types.js";
import type { AuditContext } from "./util/inject.js";
import { siteLabel } from "../util/site.js";
import { launchBrowser } from "../util/analytics-block.js";
import {
  discoverRoutes,
  familyCountsOf,
  type DiscoverDeps,
  type DiscoveredRoutes,
} from "./route-discovery.js";

/** One route probed across desktop engines + mobile devices, plus the internal links found on it,
 *  plus the chromium-derived reachability + SEO signals (captured on the page chromium already
 *  opened — no extra navigation). */
export type RouteResult = {
  url: string;
  /** Per desktop engine (chromium/firefox/webkit): loaded with no JS error + a visible main
   *  landmark. `status` = the HTTP status of THAT engine's navigation (null = the nav threw:
   *  timeout/crash); optional because it wasn't always captured — undefined is never excusable.
   *  NOTE: `ok` may be an EXCUSAL, not proof of a render — excuseChallengedEngineChecks flips a
   *  WAF-challenged entry to ok:true on a reachable route (see details.excusedEngineChecks).
   *  `reason` names a failure's measured cause (#2402): the first JS error, no visible main, or
   *  the navigation's own error. Absent when the status says it all. */
  desktop: Array<{ engine: string; ok: boolean; status?: number | null; reason?: string }>;
  /** Per mobile device: loaded with no JS error, a visible main landmark and no horizontal
   *  overflow past the device's width once styles apply (probeMobile). Same `status` semantics as
   *  desktop, and the same excusal caveat on `ok`. `reason` names a failure's measured cause
   *  (e.g. "overflow 441px > 412px"); optional, as older runners never captured it. */
  mobile: Array<{ device: string; ok: boolean; status?: number | null; reason?: string }>;
  /** Same-origin links discovered on the page (absolute URLs), for the Links check. */
  links: string[];
  /** HTTP status of the chromium navigation (2xx/3xx = reachable). null = the nav failed/threw. */
  status: number | null;
  /** The chromium `<title>` (trimmed by the reducer), or null when not captured. */
  title: string | null;
  /** The chromium `meta[name="description"]` content, or null when absent/not captured. */
  metaDescription: string | null;
  /** Unsubstituted SvelteKit template placeholders (e.g. "%sveltekit.body%") the SERVED HTML
   *  carried — a broken app.html (a placeholder token trapped in a comment, a malformed template)
   *  ships these literally. Empty = clean. Optional: a runner that didn't capture it is treated as
   *  clean (undefined ≠ failure), but a token that IS seen is unambiguous corruption. */
  leakedTemplateTokens?: string[];
  /** The served `<html lang>`, or null when absent. Optional: a runner that didn't capture it
   *  leaves it undefined, which exempts nothing from the duplicate-title check (#1872). */
  lang?: string | null;
  /** The served `<link rel="alternate" hreflang>` hrefs, absolute. Optional, same as `lang`. */
  alternates?: string[];
};

export type LinkResult = { url: string; status: number | null };

/** Injected browser IO. The real impl drives Playwright; tests pass a fake. */
export type BrowserRunner = {
  probe: (urls: string[]) => Promise<RouteResult[]>;
  checkLinks: (urls: string[]) => Promise<LinkResult[]>;
  close?: () => Promise<void>;
};

/** What a plain (non-browser) GET of a route observed. `status: null` = network error/timeout. */
export type PageFetch = {
  status: number | null;
  title: string | null;
  metaDescription: string | null;
  /** The served `<html lang>` and hreflang alternates (see extractLocale). Optional so existing
   *  fakes stay valid; absent = not captured. */
  lang?: string | null;
  alternates?: string[];
};

/** What a no-follow GET of the base URL observed: the raw status (null = network error/timeout)
 *  and the raw Location header (null when absent). See canonicalizeBaseUrl. */
export type RedirectFetch = { status: number | null; location: string | null };

/** Injected plain-fetch re-verification IO (see reverifyRoutes). Tests pass a fake. */
export type VerifyDeps = {
  fetchPage: (url: string) => Promise<PageFetch>;
  /** Optional single `redirect:"manual"` GET, for canonicalizeBaseUrl's base-URL preflight.
   *  Optional so existing fakes stay valid; absent → canonicalization is a no-op. */
  fetchRedirect?: (url: string) => Promise<RedirectFetch>;
};

/** True when two hostnames belong to the same site: equal, or one is a subdomain of the other
 *  (apex ↔ www), case-insensitive. Mirrors forms/ingest's hostsMatch — kept local so the audit
 *  layer doesn't grow an import on the forms surface. */
function sameSiteHost(a: string, b: string): boolean {
  const ha = a.toLowerCase();
  const hb = b.toLowerCase();
  return ha === hb || ha.endsWith(`.${hb}`) || hb.endsWith(`.${ha}`);
}

/** canonicalizeBaseUrl's answer. At most one of redirectedFrom / offsiteLocation is set. */
export type CanonicalBase = {
  url: string;
  /** Set when the configured URL 30x'd to its canonical same-site host and we followed it. */
  redirectedFrom?: string;
  /** Set when the configured URL redirects OFF-SITE. Deliberately NOT followed — auto-probing a
   *  foreign host could bless a parked/squatted target with our green verdicts; the operator
   *  should update the site's url instead. */
  offsiteLocation?: string;
};

/**
 * Resolve the audit's effective base URL by following the configured URL's own redirect ONCE.
 * WHY (2026-07-17, Vineyard): an apex-configured site url (vineyardconstruction.com) that
 * 301s to www adds a redirect hop to EVERY probed route; under the audit's own probe burst that
 * hop tipped two heavy gallery pages over the nav timeout → "no response" false alarms on a
 * perfectly healthy site. Probing the canonical host removes the hop at the source, so the class
 * can't recur when a future site is onboarded apex-first. Conservative by design:
 * - ONE hop only — no loop-chasing; the canonical host answering directly is the normal case,
 *   and if IT also redirects, the per-route probes/reverify still follow redirects as before.
 * - Same-site hosts only (apex ↔ www / subdomain); an off-site redirect is surfaced, not followed.
 * - Any error / non-redirect status / missing or unparseable Location / non-http(s) target →
 *   the configured URL stands unchanged (fail-open, like every other audit fetch).
 */
export async function canonicalizeBaseUrl(
  baseUrl: string,
  verify: VerifyDeps,
): Promise<CanonicalBase> {
  if (!verify.fetchRedirect) return { url: baseUrl };
  let origin: URL;
  try {
    origin = new URL(baseUrl);
  } catch {
    return { url: baseUrl };
  }
  const seen = await verify.fetchRedirect(baseUrl);
  const isRedirect =
    seen.status !== null &&
    [301, 302, 307, 308].includes(seen.status) &&
    (seen.location ?? "") !== "";
  if (!isRedirect) return { url: baseUrl };
  let target: URL;
  try {
    // Location may be relative (spec-legal) — resolve against the configured base.
    target = new URL(seen.location!, baseUrl);
  } catch {
    return { url: baseUrl };
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return { url: baseUrl };
  if (!sameSiteHost(origin.hostname, target.hostname)) {
    return { url: baseUrl, offsiteLocation: target.href };
  }
  return { url: target.href, redirectedFrom: baseUrl };
}

export type BrowserSummary = {
  /** null = no route was sampled (not measured, #1815): stored as a fail, it read as Broken. */
  desktopOk: boolean | null;
  /** null = no route was sampled (not measured, #1815). */
  mobileOk: boolean | null;
  /** Every checked internal link resolves. null = no link was checked (not measured, P1-78c). */
  linksOk: boolean | null;
  /** Every sampled route returned a 2xx/3xx status (point-in-time uptime). null = no route was
   *  sampled (not measured, P1-78c): stored as a fail, it read as "site down". */
  reachableOk: boolean | null;
  /** Every sampled route has a non-empty `<title>` + a non-empty meta description, and no two
   *  routes share a title. Title length never fails it: see titleLengthWarnings. null = no route
   *  was sampled (not measured, P1-78c). */
  titleMetaOk: boolean | null;
  /** The confirmed-failing routes behind a reachableOk=false, as "url → status" strings, so the
   *  operator sees WHICH url failed, not just "fail". Empty when reachableOk is true. */
  unreachableUrls: string[];
  /** The per-route findings behind a titleMetaOk=false ("url: missing meta description",
   *  'duplicate title "X": urlA + urlB', …). Empty when titleMetaOk is true. */
  titleMetaProblems: string[];
  /** Routes whose title, less the brand suffix the sampled routes share, is over 70 chars. A
   *  warning only (operator, 2026-09-30): Google truncates by pixel width and has no character
   *  limit, so a long title is cosmetic and never blocks a report. */
  titleLengthWarnings: string[];
  /** No sampled route served an unsubstituted SvelteKit placeholder. False = a broken app.html
   *  shipped a literal "%sveltekit.*%" to the browser (blank/corrupt render — the failure that
   *  can slip past desktop/mobile when the page still renders a `<main>` but leaks the token). */
  templateOk: boolean;
  /** The per-route findings behind templateOk=false ("url: unsubstituted %sveltekit.body%").
   *  Empty when templateOk is true. */
  templateProblems: string[];
  /** Confirmed-failing desktop checks as "url [engine]" (+" → status" when a definite non-2xx/3xx
   *  nav status was captured), or "url: no desktop observations". Empty when desktopOk. */
  desktopFailures: string[];
  /** Same for mobile devices. */
  mobileFailures: string[];
  /** The broken links behind brokenLinks, as "url → status|no response" (mirrors unreachableUrls). */
  brokenLinkUrls: string[];
  brokenLinks: number;
  routesChecked: number;
  note: string;
};

/** A link status counts as broken when it didn't return a 2xx/3xx (null = unreachable). */
function isBroken(status: number | null): boolean {
  return status === null || status >= 400;
}

/** True for a 2xx/3xx observation (the "reachable" bar routes must clear). */
function isOkStatus(status: number | null): status is number {
  return status !== null && status >= 200 && status < 400;
}

/** Decode the handful of HTML entities that show up in real `<title>`s so lengths/duplicate
 *  comparisons match what `page.title()` (which decodes) would have reported. */
function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ");
}

/** Pull `<title>` + `meta[name="description"]` out of raw HTML (SSR truth — what crawlers see).
 *  Tolerant regex parse: attribute order-independent for the meta tag. PURE; exported for tests. */
export function extractTitleMeta(html: string): {
  title: string | null;
  metaDescription: string | null;
} {
  const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = t?.[1] ? decodeEntities(t[1]).trim() || null : null;
  let metaDescription: string | null = null;
  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metaTags) {
    if (!/\bname\s*=\s*["']description["']/i.test(tag)) continue;
    const content = /\bcontent\s*=\s*("([^"]*)"|'([^']*)')/i.exec(tag);
    const raw = content?.[2] ?? content?.[3] ?? "";
    metaDescription = decodeEntities(raw).trim() || null;
    break;
  }
  return { title, metaDescription };
}

/** One attribute's value from a start tag: double-, single- or un-quoted (minifiers drop the
 *  quotes), or null when absent. The name must follow whitespace, so `data-rel` is not `rel`. */
function tagAttr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : null;
}

/** Pull `<html lang>` + the `<link rel="alternate" hreflang>` hrefs out of raw HTML (SSR truth,
 *  what search engines read for hreflang), hrefs resolved against `pageUrl`. Only the `<html>`
 *  tag's lang counts: a `lang` on an inner element says nothing about the page. A tag inside a
 *  comment counts for nothing. PURE; exported for tests. Feeds the
 *  duplicate-title check's translation exemption (#1872). */
export function extractLocale(
  html: string,
  pageUrl: string,
): { lang: string | null; alternates: string[] } {
  // One left-to-right scan: a comment (to its `-->`, or to the end when unterminated, as a
  // browser reads it) is matched and skipped, so a tag inside it never counts. Nothing is
  // stripped or rewritten; the html is only read.
  let htmlTag: string | null = null;
  const linkTags: string[] = [];
  for (const m of html.matchAll(/<!--[\s\S]*?(?:-->|$)|<(html|link)(?=[\s/>])[^>]*>/gi)) {
    const name = m[1]?.toLowerCase();
    if (name === "html") htmlTag ??= m[0];
    else if (name === "link") linkTags.push(m[0]);
  }
  const lang = (tagAttr(htmlTag ?? "", "lang") ?? "").trim() || null;
  const alternates: string[] = [];
  for (const tag of linkTags) {
    const rel = (tagAttr(tag, "rel") ?? "").toLowerCase().split(/\s+/);
    if (!rel.includes("alternate") || tagAttr(tag, "hreflang") === null) continue;
    const raw = decodeEntities(tagAttr(tag, "href") ?? "").trim();
    if (!raw) continue;
    try {
      alternates.push(new URL(raw, pageUrl).href);
    } catch {
      /* skip an unparseable href */
    }
  }
  return { lang, alternates };
}

/** A url as the hreflang comparison sees it: no fragment, no trailing slash past the root. */
function hreflangKey(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    return u.href;
  } catch {
    return url;
  }
}

/** True when two routes are one page in two languages: each lists the other as an hreflang
 *  alternate AND their `<html lang>` primary subtags are both present and differ. Both conditions,
 *  not either: reciprocity alone would excuse a same-language copy, and lang alone would excuse
 *  two unrelated pages that happen to be in different languages (#1872). */
function areTranslations(a: RouteResult, b: RouteResult): boolean {
  const primary = (lang: string | null | undefined) =>
    (lang ?? "").trim().toLowerCase().split(/[-_]/)[0] ?? "";
  const la = primary(a.lang);
  const lb = primary(b.lang);
  if (!la || !lb || la === lb) return false;
  const lists = (from: RouteResult, to: RouteResult) =>
    (from.alternates ?? []).some((h) => hreflangKey(h) === hreflangKey(to.url));
  return lists(a, b) && lists(b, a);
}

/** One plain-fetch re-check of a browser-probed route: what the browser saw vs what a plain GET
 *  (no browser) saw. Kept in the audit details so a WAF-challenged run is visible, not silent. */
export type Reverification = {
  url: string;
  browserStatus: number | null;
  fetchedStatus: number | null;
};

/** Cooldown-retry schedule for the reachability re-check. Live measurement 2026-07-16: right
 *  after the ~75-navigation probe burst, the WAF rate-flags the runner's IP so even the plain
 *  fetch briefly 403s — but a plain fetch ~60s later is 200 again. A fail only persists when the
 *  URL stays bad across these waits (total ~60s). Definitive answers (404/410) skip the retries. */
const REVERIFY_RETRY_DELAYS_MS = [15_000, 45_000];

type SleepFn = (ms: number) => Promise<void>;
const defaultSleep: SleepFn = (ms) => new Promise((r) => setTimeout(r, ms));

/** A status worth a cooldown retry: WAF-challenge/rate-limit shapes (403/408/429), server errors,
 *  and null (timeout / network error) can all be transient. 404/410 are definitive. */
function isRetryableStatus(status: number | null): boolean {
  return status === null || status === 403 || status === 408 || status === 429 || status >= 500;
}

/** One plain fetch per unique url, then cooldown retries (REVERIFY_RETRY_DELAYS_MS) for any
 *  whose answer is still transient-shaped (isRetryableStatus). Definitive answers (2xx/3xx,
 *  404/410, other 4xx) return immediately. Shared by reverifyRoutes + reverifyLinks — the ONE
 *  copy of the WAF-cooldown discipline. */
async function fetchStatusesWithCooldown(
  urls: string[],
  verify: VerifyDeps,
  sleep: SleepFn,
): Promise<Map<string, PageFetch>> {
  const byUrl = new Map<string, PageFetch>();
  for (const url of new Set(urls)) byUrl.set(url, await verify.fetchPage(url));
  for (const delayMs of REVERIFY_RETRY_DELAYS_MS) {
    const pending = [...byUrl.entries()]
      .filter(([, f]) => !isOkStatus(f.status) && isRetryableStatus(f.status))
      .map(([u]) => u);
    if (pending.length === 0) break;
    await sleep(delayMs);
    for (const url of pending) byUrl.set(url, await verify.fetchPage(url));
  }
  return byUrl;
}

/**
 * Re-verify browser observations with a plain fetch BEFORE any fail verdict can persist.
 * WHY (2026-07-16): hosts' bot protection (Netlify WAF et al.) intermittently serves 403
 * challenge interstitials to the headless-browser probe burst — status 403, `<title>` = the bare
 * domain, no meta — while the site is perfectly up for real visitors (plain fetch → 200). That
 * poisoned Uptime-Reachable AND Titles-&-Meta on most of the fleet. So:
 * - a route whose browser status was non-2xx/3xx (or null) is re-fetched plainly, with cooldown
 *   retries for transient shapes; only a CONFIRMED non-2xx/timeout keeps the bad status. A
 *   confirmed-ok route also takes its title/meta from the served HTML (the browser DOM was a
 *   challenge page — worthless).
 * - a route that loaded fine but is missing title/meta (capture flake / challenge variants)
 *   gets the missing fields re-read from the served HTML; a genuinely absent meta stays absent.
 * Never mutates its input; returns fresh RouteResults + the reachability re-checks performed.
 */
export async function reverifyRoutes(
  routes: RouteResult[],
  verify: VerifyDeps,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<{ routes: RouteResult[]; reverified: Reverification[] }> {
  const statusIdx: number[] = [];
  const titleMetaIdx: number[] = [];
  routes.forEach((r, i) => {
    if (!isOkStatus(r.status)) statusIdx.push(i);
    else if (!(r.title ?? "").trim() || !(r.metaDescription ?? "").trim()) titleMetaIdx.push(i);
  });

  // Reachability re-checks get the shared cooldown discipline (the IP may still be WAF-flagged
  // from the probe burst itself); route urls are unique by construction (discoverRoutes dedupes).
  const statusFetches = await fetchStatusesWithCooldown(
    statusIdx.map((i) => routes[i]!.url),
    verify,
    sleep,
  );
  // Title/meta recovery stays a single un-retried fetch — the route already answered ok, so
  // there's nothing transient to wait out.
  const fetchedByIdx = new Map<number, PageFetch>();
  for (const i of titleMetaIdx) fetchedByIdx.set(i, await verify.fetchPage(routes[i]!.url));

  const out = [...routes];
  const reverified: Reverification[] = [];
  for (const i of statusIdx) {
    const r = routes[i]!;
    const fetched = statusFetches.get(r.url)!;
    reverified.push({ url: r.url, browserStatus: r.status, fetchedStatus: fetched.status });
    // The plain fetch is the reachability truth. When it's ok, the challenge-page title/meta
    // the browser captured are discarded for the served HTML's; when the fail is CONFIRMED,
    // title/meta go null (a dead route has no page — don't let a 404 page's "Not found" title
    // masquerade as content).
    const ok = isOkStatus(fetched.status);
    out[i] = {
      ...r,
      status: fetched.status,
      title: ok ? fetched.title : null,
      metaDescription: ok ? fetched.metaDescription : null,
      // The challenge page's locale is as worthless as its title: take the served HTML's, and
      // drop it on a confirmed fail (an omitted locale exempts nothing).
      lang: ok ? (fetched.lang ?? null) : null,
      alternates: ok ? (fetched.alternates ?? []) : [],
    };
  }
  for (const i of titleMetaIdx) {
    const r = routes[i]!;
    const fetched = fetchedByIdx.get(i)!;
    // Browser loaded the page but captured no title/meta: trust the served HTML for the
    // MISSING fields only (never overwrite what the browser did capture). A failed plain
    // fetch changes nothing — the browser observation stands.
    if (!isOkStatus(fetched.status)) continue;
    out[i] = {
      ...r,
      title: (r.title ?? "").trim() ? r.title : fetched.title,
      metaDescription: (r.metaDescription ?? "").trim()
        ? r.metaDescription
        : fetched.metaDescription,
      // The same missing capture usually lost the locale too (#1872): fill it the same way.
      lang: (r.lang ?? "").trim() ? (r.lang ?? null) : (fetched.lang ?? null),
      alternates:
        r.alternates && r.alternates.length > 0 ? r.alternates : (fetched.alternates ?? []),
    };
  }
  return { routes: out, reverified };
}

/** After reverifyRoutes has settled each route's TRUE reachability (plain-fetch verified), void
 *  the desktop/mobile observations that failed only because the engine was served a WAF
 *  challenge / transient rejection. Behind a challenge interstitial the engine never saw the
 *  real page, so its JS-error/landmark/overflow signals measured the WAF page — worthless for
 *  the crossbrowser/mobile verdicts (server status is owned by reachableOk). The headline
 *  2026-07-16 case: chromium+firefox+webkit+both mobiles all 403-challenged mid-burst — #428
 *  cleared reachableOk via plain fetch while desktopOk/mobileOk still false-alarmed on the very
 *  same challenge. What still stands: fails on a LOADED page (2xx/3xx entry status = genuine
 *  rendering breakage); null/undefined entry status (a hung/crashed nav can be a genuine
 *  engine-specific problem, and undefined means the status was never captured); definitive
 *  404/410; and every entry on a route whose unreachability was CONFIRMED. The route-level
 *  `status` here is already the plain-fetch-verified truth (chromium's own 2xx or reverifyRoutes'
 *  cooled-down fetch), so no additional fetches are needed — this function is PURE and reuses
 *  reverifyRoutes' output rather than forking its retry logic. Never mutates its input.
 *  KNOWN BLIND SPOT: unlike reverifyLinks (which re-fetches and only clears a 403 that turns
 *  2xx), this applies NO persistence test — a challenge-shaped engine status is excused every
 *  run. So a genuinely engine-specific 403 (e.g. an edge rule that blocks only one UA while the
 *  route stays reachable to plain fetch + other engines) is silently excused nightly, visible
 *  only as an excusedEngineChecks note. Accepted because it's undecidable with today's signals:
 *  a headless re-probe of that engine would just be re-challenged by the same WAF. */
export function excuseChallengedEngineChecks(routes: RouteResult[]): {
  routes: RouteResult[];
  excused: string[];
} {
  const excused: string[] = [];
  // Excusable: failed, with a captured numeric status that is challenge-shaped. The
  // isRetryableStatus gate deliberately excludes 404/410 (an engine that got a definitive dead
  // answer on an otherwise-reachable route stays a named failure) and the typeof-number gate
  // deliberately excludes null (nav timeout) and undefined (status never captured), so genuine
  // detection is never weakened.
  const excusable = (e: { ok: boolean; status?: number | null }): boolean =>
    !e.ok && typeof e.status === "number" && !isOkStatus(e.status) && isRetryableStatus(e.status);
  const out = routes.map((route) => {
    // Confirmed-dead route: everything fails honestly, consistent with reachableOk.
    if (!isOkStatus(route.status)) return route;
    const desktop = route.desktop.map((d) => {
      if (!excusable(d)) return d;
      excused.push(
        `${route.url} [${d.engine}]: browser saw ${d.status}, route re-verified reachable (${route.status})`,
      );
      return { ...d, ok: true };
    });
    const mobile = route.mobile.map((m) => {
      if (!excusable(m)) return m;
      excused.push(
        `${route.url} [${m.device}]: browser saw ${m.status}, route re-verified reachable (${route.status})`,
      );
      return { ...m, ok: true };
    });
    return { ...route, desktop, mobile };
  });
  return { routes: out, excused };
}

/** One re-check of a link the first pass called broken with a transient-shaped status. */
export type LinkReverification = {
  url: string;
  firstStatus: number | null;
  fetchedStatus: number | null;
};

/**
 * Re-check any link whose first result was challenge-shaped (403/408/429/5xx/null) with a plain
 * GET plus the shared cooldown schedule BEFORE it can count broken — the probe burst itself
 * rate-flags the runner's IP for ~60s, so checkLinks' plain fetches 403 right after it.
 * Definitive answers (404/410, other 4xx incl. 401) NEVER re-verify: one observation stands.
 * Every link checked here is SAME-ORIGIN by construction (probe() filters on the deployed
 * origin), so any 403 is from our own fleet host — where a challenge of our own probe burst is
 * the overwhelmingly likely cause and a plain re-fetch after cooldown is the truth. A 403 that
 * SURVIVES the cooldown counts broken: on our own host that means real visitors can hit it
 * (password-protected/preview leakage is a genuine content problem). If external third-party
 * link checking is ever added, a confirmed 403 from a foreign host must downgrade to a warn —
 * many sites legitimately 403 non-browser clients — while 404/410 stay broken.
 * Incidental fix: fetchPage is a GET, so hosts that reject HEAD with 403 (checkLinks probes
 * HEAD-first) get an honest second look too. Reusing VerifyDeps.fetchPage means the ok-path
 * reads the body to parse title/meta we discard — accepted (small N, one injected dep).
 * Returns the ORIGINAL array shape (same length/order — the linksOk "zero links checked = not
 * proven" fail-safe depends on it) + every re-check performed, cleared or confirmed.
 */
export async function reverifyLinks(
  links: LinkResult[],
  verify: VerifyDeps,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<{ links: LinkResult[]; reverified: LinkReverification[] }> {
  const suspects = links.filter((l) => isBroken(l.status) && isRetryableStatus(l.status));
  if (suspects.length === 0) return { links, reverified: [] };
  const fetched = await fetchStatusesWithCooldown(
    suspects.map((l) => l.url),
    verify,
    sleep,
  );
  const suspectUrls = new Set(suspects.map((l) => l.url));
  const reverified: LinkReverification[] = [];
  const out = links.map((l) => {
    if (!suspectUrls.has(l.url)) return l;
    const finalStatus = fetched.get(l.url)!.status;
    reverified.push({ url: l.url, firstStatus: l.status, fetchedStatus: finalStatus });
    return { url: l.url, status: finalStatus };
  });
  return { links: out, reverified };
}

/** " → status" suffix for a failing desktop/mobile entry, only when a definite non-2xx/3xx nav
 *  status was captured (2xx/3xx = the page loaded, the failure was rendering; undefined = the
 *  status was never captured — neither adds signal to the offender string). */
const fmtEntryStatus = (s?: number | null): string =>
  typeof s === "number" && !isOkStatus(s) ? ` → ${s}` : "";

const fmtReason = (reason?: string): string => (reason ? ` (${reason})` : "");

const REASON_MAX = 160;

/** An error as one short line of a fail's reason: its first line, without Playwright's prefix. */
function errorLine(e: unknown): string {
  const text = e instanceof Error ? e.message || e.name : String(e);
  const line = (text.trim().split(/[\r\n]/)[0] ?? "").replace(/^page\.\w+: /, "").trim();
  return line.length > REASON_MAX ? `${line.slice(0, REASON_MAX)}…` : line;
}

/**
 * Why a page that answered did not render, or null when it did. PURE. Both causes are named
 * when both hold (#2414): the errors are read once the wait for `<main>` ends, so a page that
 * never shows one collects errors for the whole wait, and an error alone would hide that. An
 * error thrown while an intro still holds `<main>` hidden is a real one, so it counts.
 */
export function renderFailure(errors: string[], hasMain: boolean): string | null {
  const causes = [
    ...(hasMain ? [] : ["no visible <main>"]),
    ...(errors.length > 0 ? [`js error: ${errorLine(errors[0])}`] : []),
  ];
  return causes.length > 0 ? causes.join("; ") : null;
}

const TITLE_WARN_MAX = 70;
const TITLE_SEPARATORS = [" | ", " — ", " – ", " - ", " · ", " :: "];

/** The "<separator><brand>" tail to leave out of a title's length (e.g. " | Gallery Sonder"), or
 *  null. A tail counts once per title that ends with it, plus once more when a page is titled with
 *  the bare brand (a home page titled "Gallery Sonder" backs " | Gallery Sonder"); it needs a count
 *  of two. A brand-backed tail wins, then the higher count, then the SHORTER tail, so a section
 *  name every sampled page shares (" - Blog | Brand") is never stripped as if it were the brand.
 *  With no tail shared, the whole title is counted. */
export function sharedTitleSuffix(titles: string[]): string | null {
  const bare = new Set(titles);
  const counts = new Map<string, number>();
  for (const t of titles) {
    const tails = new Set<string>();
    for (const sep of TITLE_SEPARATORS) {
      for (let at = t.indexOf(sep); at !== -1; at = t.indexOf(sep, at + 1)) {
        if (at > 0) tails.add(t.slice(at));
      }
    }
    for (const tail of tails) counts.set(tail, (counts.get(tail) ?? 0) + 1);
  }
  const backed = (tail: string) =>
    TITLE_SEPARATORS.some((sep) => tail.startsWith(sep) && bare.has(tail.slice(sep.length)));
  let best: { tail: string; backed: boolean; count: number } | null = null;
  for (const [tail, n] of counts) {
    const b = backed(tail);
    const count = n + (b ? 1 : 0);
    if (count < 2) continue;
    const better =
      best === null ||
      (b && !best.backed) ||
      (b === best.backed &&
        (count > best.count || (count === best.count && tail.length < best.tail.length)));
    if (better) best = { tail, backed: b, count };
  }
  return best?.tail ?? null;
}

/**
 * Reduce raw per-route observations to the three checklist verdicts. PURE.
 * - desktopOk: EVERY route loaded cleanly in EVERY desktop engine (a WAF-challenged entry
 *   excused by excuseChallengedEngineChecks counts as clean — see its caveat below).
 * - mobileOk: EVERY route loaded cleanly (no overflow / error) on EVERY mobile device.
 * - linksOk: NO internal link is broken.
 * A route with no observations (a probe that produced nothing) → not ok (fail-safe: prove, don't
 * assume). No route at all → null, not measured, which is never a pass either.
 * Every fail names its offenders (desktopFailures/mobileFailures/brokenLinkUrls, mirroring
 * unreachableUrls) so a red box is actionable, never a bare "fail".
 */
/** The browser audit's status: a pass needs every verdict proven. Links checked on no
 *  page (`linksOk` null, P1-78c) are not proven, so the run is a warn, never a pass. */
export function browserStatus(
  summary: Pick<BrowserSummary, "desktopOk" | "mobileOk" | "linksOk" | "templateOk">,
): AuditResult["status"] {
  return summary.desktopOk === true &&
    summary.mobileOk === true &&
    summary.linksOk === true &&
    summary.templateOk
    ? "pass"
    : "warn";
}

export function summarizeBrowser(
  routes: RouteResult[],
  links: LinkResult[],
  familyCounts: Record<string, number>,
): BrowserSummary {
  const desktopChecks = routes.flatMap((r) => r.desktop);
  const mobileChecks = routes.flatMap((r) => r.mobile);
  // Per-route completeness: EVERY route must carry observations AND every observation must be ok.
  // (Guarding only the flattened array would excuse a route that produced no observations at all —
  // a false green.) A route with an empty desktop[]/mobile[] (never rendered) → not ok.
  // No route sampled at all → null, not measured (#1815), as linksOk and reachableOk below:
  // stored as a fail it would read as "pages fail to render", a Broken alarm.
  const desktopOk =
    routes.length === 0
      ? null
      : routes.every((r) => r.desktop.length > 0 && r.desktop.every((d) => d.ok));
  const mobileOk =
    routes.length === 0
      ? null
      : routes.every((r) => r.mobile.length > 0 && r.mobile.every((m) => m.ok));
  // The named offenders behind desktopOk/mobileOk=false, one string per failing engine/device
  // check (or per observation-less route — the fail-safe above already failed it).
  const desktopFailures = routes.flatMap((r) =>
    r.desktop.length === 0
      ? [`${r.url}: no desktop observations`]
      : r.desktop
          .filter((d) => !d.ok)
          .map((d) => `${r.url} [${d.engine}]${fmtEntryStatus(d.status)}${fmtReason(d.reason)}`),
  );
  const mobileFailures = routes.flatMap((r) =>
    r.mobile.length === 0
      ? [`${r.url}: no mobile observations`]
      : r.mobile
          .filter((m) => !m.ok)
          .map((m) => `${r.url} [${m.device}]${fmtEntryStatus(m.status)}${fmtReason(m.reason)}`),
  );
  const brokenLinkUrls = links
    .filter((l) => isBroken(l.status))
    .map((l) => `${l.url} → ${l.status ?? "no response"}`);
  const brokenLinks = brokenLinkUrls.length;
  // linksOk requires links to have ACTUALLY been checked — zero links checked is "not proven",
  // never a pass (e.g. a JS-rendered page whose hrefs weren't in the DOM, or a chromium evaluate
  // that threw → []). Otherwise the box would assert "all links resolve" having checked nothing.
  // P1-78c: nor is it a fail. It is null, "not measured", so the broken-links alarm never fires
  // on a site that checked no link (LA Homelessness ×2 on 2026-10-26).
  const linksOk = links.length === 0 ? null : brokenLinks === 0;

  // reachableOk: every sampled route returned 2xx/3xx. No route sampled → null, not measured
  // (P1-78c): stored as a fail it would read as "site down", a Broken alarm.
  // The failing routes are NAMED (url → status) so a fail is actionable, never a bare "fail".
  const unreachableUrls = routes
    .filter((r) => !isOkStatus(r.status))
    .map((r) => `${r.url} → ${r.status ?? "no response"}`);
  const reachableOk = routes.length === 0 ? null : unreachableUrls.length === 0;

  // titleMetaOk (chromium-only signals): every route has a non-empty title + a non-empty meta
  // description, AND no two routes share a title. No route sampled → null, not measured (P1-78c).
  // Each violated sub-check is recorded per-URL; duplicate detection runs on NON-empty titles only
  // (an empty title is already its own finding — two blank routes aren't a "duplicate" insight).
  // A pair that is one page in two languages (areTranslations) is not a duplicate (#1872); a
  // route still counts when it duplicates ANY other route in its title group.
  const titleMetaProblems: string[] = [];
  for (const r of routes) {
    const t = (r.title ?? "").trim();
    const desc = (r.metaDescription ?? "").trim();
    if (t.length === 0) titleMetaProblems.push(`${r.url}: empty title`);
    if (desc.length === 0) titleMetaProblems.push(`${r.url}: missing meta description`);
  }
  const byTitle = new Map<string, RouteResult[]>();
  for (const r of routes) {
    const t = (r.title ?? "").trim();
    if (t.length === 0) continue;
    byTitle.set(t, [...(byTitle.get(t) ?? []), r]);
  }
  for (const [t, group] of byTitle) {
    const dupes = group.filter((r) => group.some((o) => o !== r && !areTranslations(r, o)));
    if (dupes.length > 1) {
      titleMetaProblems.push(`duplicate title "${t}": ${dupes.map((r) => r.url).join(" + ")}`);
    }
  }
  const titleMetaOk = routes.length === 0 ? null : titleMetaProblems.length === 0;

  const titles = routes.map((r) => (r.title ?? "").trim()).filter((t) => t.length > 0);
  const suffix = sharedTitleSuffix(titles);
  const titleLengthWarnings: string[] = [];
  for (const r of routes) {
    const t = (r.title ?? "").trim();
    const stripped = suffix !== null && t.endsWith(suffix);
    const length = stripped ? t.length - suffix.length : t.length;
    if (length <= TITLE_WARN_MAX) continue;
    titleLengthWarnings.push(
      stripped
        ? `${r.url}: title ${length} chars without the "${suffix}" suffix (over ${TITLE_WARN_MAX})`
        : `${r.url}: title ${length} chars (over ${TITLE_WARN_MAX})`,
    );
  }

  // templateOk: no route served an unsubstituted SvelteKit placeholder. A literal "%sveltekit.*%"
  // in shipped HTML is always corruption (a token trapped in an app.html comment, a malformed
  // template) and never a transient WAF challenge, so — unlike desktop/mobile — it needs no excusal
  // path: a single hit is a definite warn. This catches the failure mode where the page still
  // renders a `<main>` (desktop/mobile pass) but leaks the token as visible text.
  const templateProblems = routes.flatMap((r) =>
    (r.leakedTemplateTokens ?? []).map((t) => `${r.url}: unsubstituted ${t}`),
  );
  const templateOk = templateProblems.length === 0;

  const engines = [...new Set(desktopChecks.map((d) => d.engine))];
  const devices = [...new Set(mobileChecks.map((m) => m.device))];
  const families = Object.entries(familyCounts)
    .map(([f, n]) => (f === "/" ? "/" : `${f} ×${n}`))
    .join(", ");
  // Surface the first offenders right in the note (full lists ride in details/unreachableUrls +
  // details/titleMetaProblems) so the evidence line answers "which url?" without a JSON dig.
  const firstOf = (xs: string[], n: number) =>
    xs.slice(0, n).join("; ") + (xs.length > n ? ` (+${xs.length - n} more)` : "");
  const note =
    `${routes.length} routes (${families}); ` +
    `desktop ${engines.join("/") || "—"}; mobile ${devices.join("/") || "—"}; ` +
    `${links.length} links, ${brokenLinks} broken` +
    (unreachableUrls.length > 0 ? `; unreachable: ${firstOf(unreachableUrls, 3)}` : "") +
    (titleMetaProblems.length > 0 ? `; title/meta: ${firstOf(titleMetaProblems, 3)}` : "") +
    (titleLengthWarnings.length > 0
      ? `; long titles (warn): ${firstOf(titleLengthWarnings, 3)}`
      : "") +
    (templateProblems.length > 0 ? `; template: ${firstOf(templateProblems, 3)}` : "") +
    (desktopFailures.length > 0 ? `; desktop failing: ${firstOf(desktopFailures, 3)}` : "") +
    (mobileFailures.length > 0 ? `; mobile failing: ${firstOf(mobileFailures, 3)}` : "") +
    (brokenLinkUrls.length > 0 ? `; broken: ${firstOf(brokenLinkUrls, 3)}` : "");

  return {
    desktopOk,
    mobileOk,
    linksOk,
    reachableOk,
    titleMetaOk,
    templateOk,
    unreachableUrls,
    titleMetaProblems,
    titleLengthWarnings,
    templateProblems,
    desktopFailures,
    mobileFailures,
    brokenLinkUrls,
    brokenLinks,
    routesChecked: routes.length,
    note,
  };
}

/**
 * Deployed-URL browser audit: discovers a representative route set (incl. CMS templates), probes
 * each across desktop engines + mobile devices, and checks internal links — all against the LIVE
 * url (checkout-free). Skips a site with no deployed URL. Produces ONE AuditResult whose details
 * carry the three verdicts (Crossbrowser / Mobile / Links); the write-back fans them out and
 * the auto-tick rule gates each on freshness.
 */
export async function browserAudit(ctx: AuditContext): Promise<AuditResult> {
  const { site } = ctx;
  const label = siteLabel(site);
  if (!site.deployedUrl) {
    return {
      audit: "browser",
      site: label,
      status: "skip",
      summary: "no deployed URL",
      notApplicable: true,
    };
  }
  const now = ctx.now ?? new Date();
  const discoverDeps = ctx.discoverDeps ?? defaultDiscoverDeps();
  const verifyDeps = ctx.verifyDeps ?? defaultVerifyDeps();
  const runner = ctx.browserRunner ?? (await defaultBrowserRunner());
  try {
    // Probe the CANONICAL host: follow the configured URL's own redirect once (apex → www) so
    // every route doesn't pay a redirect hop that can tip a heavy page over the nav timeout
    // under the probe burst (the 2026-07-17 Vineyard false-alarm class) — see canonicalizeBaseUrl.
    const canonical = await canonicalizeBaseUrl(site.deployedUrl, verifyDeps);
    const discovered: DiscoveredRoutes = await discoverRoutes(canonical.url, discoverDeps);
    const probed = await runner.probe(discovered.routes);
    // Plain-fetch re-verification BEFORE any verdict: a browser-side 4xx/timeout (WAF challenge,
    // engine flake) must not persist a fail the site doesn't deserve — see reverifyRoutes.
    const { routes: reverifiedRoutes, reverified } = await reverifyRoutes(probed, verifyDeps);
    // Engine/device checks poisoned by the same challenge are voided AGAINST the verified
    // reachability — reuses reverifyRoutes' output, no second copy of the retry logic.
    const { routes: routeResults, excused } = excuseChallengedEngineChecks(reverifiedRoutes);
    const internalLinks = [...new Set(routeResults.flatMap((r) => r.links))];
    const rawLinks = await runner.checkLinks(internalLinks);
    // A link the burst-flagged IP saw as 403 gets a plain-fetch cooldown re-check before it can
    // count broken (the probe burst itself rate-flags the runner for ~60s — see reverifyLinks).
    const { links: linkResults, reverified: linkReverified } = await reverifyLinks(
      rawLinks,
      verifyDeps,
    );
    const summary = summarizeBrowser(
      routeResults,
      linkResults,
      discovered.familyCounts ?? familyCountsOf(discovered.routes),
    );
    // Cleared re-checks are surfaced (note + details) so a challenge-heavy run is visible even
    // when every verdict lands green; confirmed fails are already named in unreachableUrls.
    const cleared = reverified.filter((v) => isOkStatus(v.fetchedStatus));
    const reverifiedUrls = cleared.map(
      (v) =>
        `${v.url}: browser saw ${v.browserStatus ?? "no response"}, plain fetch ${v.fetchedStatus}`,
    );
    const clearedLinks = linkReverified.filter((v) => isOkStatus(v.fetchedStatus));
    const linkReverifiedUrls = clearedLinks.map(
      (v) =>
        `${v.url}: first check saw ${v.firstStatus ?? "no response"}, plain re-fetch ${v.fetchedStatus}`,
    );
    const note =
      summary.note +
      (cleared.length > 0
        ? `; ${cleared.length} route(s) re-verified reachable by plain fetch after a browser-side challenge/flake`
        : "") +
      (excused.length > 0
        ? `; ${excused.length} engine/device check(s) excused (challenge on a re-verified-reachable route)`
        : "") +
      (clearedLinks.length > 0
        ? `; ${clearedLinks.length} link(s) re-verified ok by plain fetch after cooldown`
        : "") +
      (canonical.redirectedFrom
        ? `; base url redirects to its canonical host — probed ${canonical.url}`
        : "") +
      (canonical.offsiteLocation
        ? `; base url redirects OFF-SITE to ${canonical.offsiteLocation} — not followed; update the site's url`
        : "");
    const status = browserStatus(summary);
    return {
      audit: "browser",
      site: label,
      status,
      summary: note,
      details: {
        ...summary,
        note,
        reverifiedUrls,
        excusedEngineChecks: excused,
        linkReverifiedUrls,
        // Canonicalization evidence (spread-conditional — exactOptionalPropertyTypes idiom):
        // which base was actually probed, and any off-site redirect the operator must act on.
        ...(canonical.redirectedFrom
          ? { canonicalBaseUrl: canonical.url, canonicalizedFrom: canonical.redirectedFrom }
          : {}),
        ...(canonical.offsiteLocation ? { offsiteRedirect: canonical.offsiteLocation } : {}),
        checkedAt: now.toISOString(),
      },
    };
  } finally {
    await runner.close?.();
  }
}

/** Bound the plain fetch()es (route-discovery GET + link HEAD/GET) so a host that hangs
 *  WITHOUT erroring can't stall the sequential fleet audit indefinitely. Playwright's
 *  page.goto already has PAGE_TIMEOUT_MS; these fetches had no ceiling. On abort the existing
 *  catch path treats it exactly like a network error (→ null), so a slow host degrades, never throws. */
const FETCH_TIMEOUT_MS = 10_000;

/** Real route-discovery fetch: GET text, null on any non-2xx / error / timeout. */
export function defaultDiscoverDeps(): DiscoverDeps {
  return {
    fetchText: async (url) => {
      try {
        const res = await fetch(url, {
          redirect: "follow",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        return await res.text();
      } catch {
        return null;
      }
    },
  };
}

/** Real re-verification fetch: one plain GET (no browser — precisely the point: WAFs that
 *  challenge headless browsers leave a plain fetch alone). Parses title/meta out of the served
 *  HTML when the response is ok + HTML; any error/timeout degrades to a null status (= the fail
 *  is CONFIRMED without a browser to blame). */
export function defaultVerifyDeps(): VerifyDeps {
  return {
    fetchPage: async (url) => {
      try {
        const res = await fetch(url, {
          redirect: "follow",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        const isHtml = (res.headers.get("content-type") ?? "").includes("html");
        if (!res.ok || !isHtml) {
          return { status: res.status, title: null, metaDescription: null };
        }
        const html = await res.text();
        return {
          status: res.status,
          ...extractTitleMeta(html),
          ...extractLocale(html, res.url || url),
        };
      } catch {
        return { status: null, title: null, metaDescription: null };
      }
    },
    // Base-URL preflight for canonicalizeBaseUrl: one no-follow GET so the redirect target is
    // observable (redirect:"follow" would hide it). Errors degrade to null = "no redirect seen".
    fetchRedirect: async (url) => {
      try {
        const res = await fetch(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        return { status: res.status, location: res.headers.get("location") };
      } catch {
        return { status: null, location: null };
      }
    },
  };
}

const DESKTOP_VIEWPORT = { width: 1366, height: 900 };
const PAGE_TIMEOUT_MS = 30_000;
/** How long the mobile probe waits for `load` and web fonts before measuring anyway. */
const STYLE_SETTLE_MS = 10_000;
/** Sub-pixel layouts round scrollWidth up by a pixel; past this many pixels it is real overflow. */
const OVERFLOW_TOLERANCE_PX = 2;
/**
 * How long a probe waits for the main landmark to become visible. A first-visit intro may hold
 * `<main>` hidden for a few seconds (juliajohnson.biz: hidden at 1.2 s; each patched probe passed
 * its / in 2.0 to 3.4 s, P1-164).
 */
const MAIN_VISIBLE_TIMEOUT_MS = 5_000;
const MAIN_VISIBLE_POLL_MS = 100;

/** True once the first `main, [role=main]` is visible, checked until MAIN_VISIBLE_TIMEOUT_MS has passed. */
async function waitForVisibleMain(page: Page): Promise<boolean> {
  const main = page.locator("main, [role=main]").first();
  const deadline = Date.now() + MAIN_VISIBLE_TIMEOUT_MS;
  for (;;) {
    if (await main.isVisible().catch(() => false)) return true;
    if (Date.now() >= deadline) return false;
    const ticked = await page
      .waitForTimeout(MAIN_VISIBLE_POLL_MS)
      .then(() => true)
      .catch(() => false);
    if (!ticked) return false;
  }
}

/** Elements whose content a parser reads as text, so a `<!--` inside opens no comment. */
const RAW_TEXT_ELEMENT = /^<(script|style|textarea|title)$/i;
/** The next `<!--`, or the next whole start tag. A value quoted after `=` may hold anything. */
const COMMENT_OR_TAG = /<!--|(<[a-z][^\s/>]*)(?:=(?:\s*"[^"]*"|\s*'[^']*'|(?!\s*["']))|[^>=])*>/gi;

/**
 * The served HTML with its comments removed, as a browser's parser would end each one. A `<!--`
 * inside a script, style, textarea or title is that element's text, not a comment (#2413):
 * read as one, a never-closed `<script><!--` ran on to the next hydration comment's `-->` and
 * took a leaked placeholder with it. Inside an `<svg>` those names are ordinary elements, which
 * hold comments and may close themselves.
 */
export function stripHtmlComments(html: string): string {
  let kept = "";
  let at = 0;
  let svgEnd = -1;
  const next = new RegExp(COMMENT_OR_TAG);
  for (;;) {
    next.lastIndex = at;
    const found = next.exec(html);
    if (!found) return kept + html.slice(at);
    const body = found.index + found[0].length;
    if (found[1] !== undefined) {
      if (/^<svg$/i.test(found[1]) && !found[0].endsWith("/>") && found.index > svgEnd) {
        svgEnd = body + html.slice(body).search(/<\/svg[\s/>]/i);
      }
      const raw = found.index < svgEnd ? null : RAW_TEXT_ELEMENT.exec(found[1]);
      const end = raw ? html.slice(body).search(new RegExp(`</${raw[1]}[\\s/>]`, "i")) : 0;
      if (end === -1) return kept + html.slice(at);
      kept += html.slice(at, body + end);
      at = body + end;
      continue;
    }
    kept += html.slice(at, found.index);
    if (html.startsWith(">", body)) {
      at = body + 1;
      continue;
    }
    if (html.startsWith("->", body)) {
      at = body + 2;
      continue;
    }
    const close = /--!?>/g;
    close.lastIndex = body;
    const end = close.exec(html);
    if (!end) return kept + html.slice(found.index);
    at = end.index + end[0].length;
  }
}

export type MobileTarget = {
  device: string;
  descriptor: BrowserContextOptions & { viewport: { width: number; height: number } };
};

/**
 * Loads one route in a mobile-emulated context and checks it renders: a 2xx/3xx, no JS error, a
 * visible main landmark (a blank render must not pass on status + no-overflow alone, which is how
 * a broken app.html once slipped past mobile while desktop caught it), and no horizontal overflow.
 *
 * Overflow is read only after `load` and `document.fonts.ready` (STYLE_SETTLE_MS each, the font
 * wait only once `load` has fired), and against the DEVICE's width, not window.innerWidth
 * (#1871). At domcontentloaded a slow stylesheet
 * may not have applied yet, so images sit at their natural widths (a false fail). And Chromium's
 * mobile emulation widens the layout viewport with the page, up to 4x the device width, so
 * innerWidth grew with scrollWidth and a 600px page read as fitting (a false pass).
 */
export async function probeMobile(
  browser: Browser,
  url: string,
  target: MobileTarget,
  budget?: RetryBudget,
): Promise<RouteResult["mobile"][number]> {
  const first = await probeMobileOnce(browser, url, target);
  // A navigation that threw (no answer, a dropped connection, a 30 s timeout) is one
  // observation of the network, not of the page: reddoorla.com/brand-friction-audit read
  // "load failed" on Pixel 7 on 2026-11-03 while iPhone 14 (the same Chromium), all three
  // desktop engines and the plain-fetch re-check loaded it, and it fit on every later
  // probe. That one throw put Reddoor at Broken. It gets one fresh context, with a
  // shorter navigation cap, while the site's retry budget lasts (SITE_RETRY_BUDGET,
  // shared with probeDesktop): a route that hangs again costs RETRY_PAGE_TIMEOUT_MS more,
  // at most 30 s for a site whose 15 routes all hang (P1-107b); one that loads slowly on
  // the retry can add its load and font waits too (STYLE_SETTLE_MS each). Once the budget
  // is spent, a throw stands as the "load failed" it returned. A route that fails to load
  // twice stands, as does every fail on a page that did load. A browser that has crashed
  // still throws, so the audit names the crash instead of failing every route as
  // "load failed": at the retry's newContext while the budget lasts, otherwise at that
  // browser's next probe (on a site's last route, a crash after the budget is spent reads
  // as "load failed").
  if (first.reason === "load failed" && !spendRetry(budget)) return first;
  return first.reason === "load failed"
    ? probeMobileOnce(browser, url, target, RETRY_PAGE_TIMEOUT_MS)
    : first;
}

/** The retry's navigation cap: shorter than the first try's, to bound what it costs. */
const RETRY_PAGE_TIMEOUT_MS = 10_000;

/**
 * Retries one site may spend, across desktop and mobile together (P1-107b). A retry that hangs
 * costs RETRY_PAGE_TIMEOUT_MS (a mobile retry that loads can add its load and font waits), so a
 * site whose every route hangs costs at most 30 s more than with no retries, where one retry per
 * probe cost 15 routes × 5 probes × 10 s, 12.5 minutes, and pushed fleet-lighthouse's 75-minute
 * audit step past its cap (measured: workspace decisions/2026-11-10-2048-p1-107-desktop-retry-budget.md). Both false Brokens on record
 * (2026-11-03 mobile, 2026-11-10 desktop) were a single throw on a single route.
 */
export const SITE_RETRY_BUDGET = 3;

/** A site's remaining retries; probeRoutes makes one per call, so no site spends another's. */
export type RetryBudget = { left: number };

/**
 * Whether a probe whose first try threw may retry, spending one retry if so. With no budget
 * (a direct call outside probeRoutes) every throw gets its one retry, as before P1-107b.
 */
function spendRetry(budget: RetryBudget | undefined): boolean {
  if (!budget) return true;
  if (budget.left <= 0) return false;
  budget.left -= 1;
  return true;
}

async function probeMobileOnce(
  browser: Browser,
  url: string,
  { device, descriptor }: MobileTarget,
  gotoTimeoutMs: number = PAGE_TIMEOUT_MS,
): Promise<RouteResult["mobile"][number]> {
  const ctx = await browser.newContext({ ...descriptor });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  let status: number | null = null;
  try {
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: gotoTimeoutMs });
    status = resp ? resp.status() : null;
    if (!resp || !resp.ok()) return { device, ok: false, status };
    // One cap, not two: a page whose `load` never fires is measured as it stands, with no font wait.
    const loaded = await page
      .waitForLoadState("load", { timeout: STYLE_SETTLE_MS })
      .then(() => true)
      .catch(() => false);
    if (loaded) {
      let fontsCap: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        page.evaluate("document.fonts ? document.fonts.ready.then(() => 0) : 0").catch(() => 0),
        new Promise((r) => (fontsCap = setTimeout(r, STYLE_SETTLE_MS))),
      ]);
      clearTimeout(fontsCap);
    }
    const hasMain = await waitForVisibleMain(page);
    const scrollWidth = (await page
      .evaluate("document.documentElement.scrollWidth")
      .catch(() => null)) as number | null;
    const width = descriptor.viewport.width;
    const reason =
      renderFailure(errors, hasMain) ??
      (scrollWidth === null
        ? "width not measured"
        : scrollWidth > width + OVERFLOW_TOLERANCE_PX
          ? `overflow ${scrollWidth}px > ${width}px`
          : null);
    return reason ? { device, ok: false, status, reason } : { device, ok: true, status };
  } catch {
    return { device, ok: false, status, reason: "load failed" };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** What chromium's desktop load reads off the page for the route-level checks. */
type DesktopPageFacts = {
  status: number | null;
  title: string | null;
  metaDescription: string | null;
  links: string[];
  leakedTemplateTokens: string[];
  lang: string | null;
  alternates: string[];
};

export type DesktopProbe = {
  ok: boolean;
  /** The navigation's HTTP status; null when it threw (timeout, dropped connection). */
  status: number | null;
  /** True when the navigation threw: the only case probeDesktop retries. */
  threw: boolean;
  /** Why it failed, when the status does not say (#2402). */
  reason?: string;
  /** Read on chromium only, and only from a load that did not throw. */
  page?: DesktopPageFacts;
};

/**
 * Loads one route on one desktop engine: a 2xx/3xx, no JS error and a visible main landmark.
 *
 * A navigation that threw gets one retry in a fresh context, capped at RETRY_PAGE_TIMEOUT_MS, as
 * probeMobile's does (P1-107). The 2026-11-10 nightly read reddoorla.com/ as failing on Firefox
 * with no status, which put Reddoor at Broken ("pages fail to render on desktop"), while Firefox
 * and Chromium each loaded it twice that morning: 200, no errors. The retry is spent from the
 * site's budget (SITE_RETRY_BUDGET, shared with probeMobile), so a site whose 15 routes all hang
 * pays at most 30 s for retries (P1-107b); once the budget is spent, a throw stands as the
 * `{ ok: false, status: null }` it returned. A route that throws twice stands, as does every fail
 * on a page that loaded. A browser that has crashed still throws; if it dies during the first
 * navigation, the retry's newContext throws on that same route while the budget lasts, and that
 * browser's next probe throws once it is spent (on a site's last route, such a crash reads as a
 * fail with no status).
 */
export async function probeDesktop(
  browser: Browser,
  url: string,
  engine: string,
  budget?: RetryBudget,
): Promise<DesktopProbe> {
  const first = await probeDesktopOnce(browser, url, engine);
  if (first.threw && !spendRetry(budget)) return first;
  return first.threw ? probeDesktopOnce(browser, url, engine, RETRY_PAGE_TIMEOUT_MS) : first;
}

async function probeDesktopOnce(
  browser: Browser,
  url: string,
  engine: string,
  gotoTimeoutMs: number = PAGE_TIMEOUT_MS,
): Promise<DesktopProbe> {
  const ctx = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  let navStatus: number | null = null;
  let navigated = false;
  try {
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: gotoTimeoutMs });
    navigated = true;
    navStatus = resp ? resp.status() : null;
    const hasMain = await waitForVisibleMain(page);
    // An answer that is not ok is its own cause, printed as the status.
    const answered = !!resp && resp.ok();
    const reason = answered ? renderFailure(errors, hasMain) : null;
    const ok = answered && reason === null;
    const verdict = { ok, status: navStatus, threw: false, ...(reason ? { reason } : {}) };
    if (engine !== "chromium") return verdict;
    const title = ((await page.title().catch(() => "")) as string).trim() || null;
    const metaDescription =
      (
        ((await page
          .evaluate(
            "document.querySelector('meta[name=\"description\"]')?.getAttribute('content') || ''",
          )
          .catch(() => "")) as string) || ""
      ).trim() || null;
    // Link discovery runs on chromium only (cost). Links coverage therefore depends on
    // chromium loading this route + the evaluate succeeding; if it yields nothing, the
    // Links verdict is "not proven" (links.length===0 ⇒ linksOk null), never a pass.
    // String-form evaluate so the browser-context code isn't type-checked against the
    // Node lib (no DOM globals in this project's tsconfig). Returns absolute hrefs.
    const hrefs = (await page
      .evaluate("Array.from(document.querySelectorAll('a[href]')).map((a) => a.href)")
      .catch(() => [])) as string[];
    const origin = new URL(url).origin;
    const links = new Set<string>();
    for (const h of hrefs) {
      try {
        if (new URL(h).origin === origin) links.add(new URL(h).href);
      } catch {
        /* skip */
      }
    }
    // Detect a broken app.html that shipped an unsubstituted SvelteKit placeholder
    // (e.g. a "%sveltekit.body%" named in a comment BEFORE the real one, so the naive
    // first-match template substitution fills the comment and leaves the real token
    // literal). One outside a comment is corruption the rendered checks can miss (the page
    // may still show a <main>). Read the RAW response body, not the parsed DOM, so the
    // literal is still caught where it sits. Comments are stripped first: app.html notes
    // that name a placeholder after the real one survive substitution as harmless text,
    // and on juliajohnson.biz they read as a broken template on every route (P1-164).
    const html = resp ? await resp.text().catch(() => "") : "";
    const leakedTemplateTokens = [
      ...new Set(stripHtmlComments(html).match(/%sveltekit\.[a-zA-Z0-9_.]+%/g) ?? []),
    ];
    // The same served HTML carries the page's locale: `<html lang>` and its hreflang
    // alternates, for the duplicate-title check's translation exemption (#1872).
    const { lang, alternates } = extractLocale(html, resp?.url() || url);
    return {
      ...verdict,
      page: {
        status: navStatus,
        title,
        metaDescription,
        links: [...links],
        leakedTemplateTokens,
        lang,
        alternates,
      },
    };
  } catch (e) {
    // Only a navigation that threw is retried; anything after a load stands as a fail.
    const reason = `${navigated ? "probe failed" : "load failed"}: ${errorLine(e)}`;
    return { ok: false, status: navStatus, threw: !navigated, reason };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** One site's launched browsers: the desktop engines in order, then the mobile devices. */
export type SiteBrowsers = {
  desktop: { engine: string; browser: Browser }[];
  mobile: { target: MobileTarget; browser: Browser }[];
};

/**
 * Probes one site's routes, each on every desktop engine and then every mobile device, with
 * one retry budget for the whole site (P1-107b). The budget is made here, once per call, so
 * one site can never spend the next site's retries.
 */
export async function probeRoutes(urls: string[], site: SiteBrowsers): Promise<RouteResult[]> {
  const budget: RetryBudget = { left: SITE_RETRY_BUDGET };
  const results: RouteResult[] = [];
  for (const url of urls) {
    const desktop: RouteResult["desktop"] = [];
    const linkSet = new Set<string>();
    let status: number | null = null;
    let title: string | null = null;
    let metaDescription: string | null = null;
    let leakedTemplateTokens: string[] = [];
    let lang: string | null = null;
    let alternates: string[] = [];
    for (const { engine, browser } of site.desktop) {
      const r = await probeDesktop(browser, url, engine, budget);
      desktop.push({
        engine,
        ok: r.ok,
        status: r.status,
        ...(r.reason ? { reason: r.reason } : {}),
      });
      if (r.page) {
        status = r.page.status;
        title = r.page.title;
        metaDescription = r.page.metaDescription;
        for (const l of r.page.links) linkSet.add(l);
        leakedTemplateTokens = r.page.leakedTemplateTokens;
        lang = r.page.lang;
        alternates = r.page.alternates;
      }
    }

    const mobile: RouteResult["mobile"] = [];
    for (const { target, browser } of site.mobile) {
      mobile.push(await probeMobile(browser, url, target, budget));
    }

    results.push({
      url,
      desktop,
      mobile,
      links: [...linkSet],
      status,
      title,
      metaDescription,
      leakedTemplateTokens,
      lang,
      alternates,
    });
  }
  return results;
}

/**
 * Real Playwright runner. Launches chromium/firefox/webkit (desktop) + mobile-emulated chromium &
 * webkit, probes each route, and HEAD/GET-checks internal links. A failing page degrades to a
 * `false`/`null`, so a flaky run yields a non-pass (→ the box stays manual) rather than a false
 * green; a crashed browser throws, so the audit names the crash (probeMobile, probeDesktop). Imported lazily so unit tests (which inject a fake runner)
 * never load Playwright.
 */
export async function defaultBrowserRunner(): Promise<BrowserRunner> {
  const { chromium, firefox, webkit, devices } = await import("@playwright/test");
  const desktopEngines = [
    { engine: "chromium", type: chromium },
    { engine: "firefox", type: firefox },
    { engine: "webkit", type: webkit },
  ];
  const mobileTargets: MobileTarget[] = [
    { device: "Pixel 7", descriptor: devices["Pixel 7"]! },
    { device: "iPhone 14", descriptor: devices["iPhone 14"]! },
  ];

  return {
    async probe(urls) {
      const browsers = await Promise.all(desktopEngines.map((e) => launchBrowser(e.type)));
      const mobileBrowsers = await Promise.all(mobileTargets.map(() => launchBrowser(chromium)));
      try {
        return await probeRoutes(urls, {
          desktop: desktopEngines.map((e, i) => ({ engine: e.engine, browser: browsers[i]! })),
          mobile: mobileTargets.map((target, i) => ({ target, browser: mobileBrowsers[i]! })),
        });
      } finally {
        await Promise.all([...browsers, ...mobileBrowsers].map((b) => b.close().catch(() => {})));
      }
    },

    async checkLinks(urls) {
      const out: LinkResult[] = [];
      for (const url of urls) {
        let status: number | null;
        try {
          let res = await fetch(url, {
            method: "HEAD",
            redirect: "follow",
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          });
          // Some servers reject HEAD (405/501) — retry GET before declaring it broken.
          if (res.status === 405 || res.status === 501) {
            res = await fetch(url, {
              method: "GET",
              redirect: "follow",
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            });
          }
          status = res.status;
        } catch {
          status = null;
        }
        out.push({ url, status });
      }
      return out;
    },
  };
}
