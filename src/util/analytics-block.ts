import type { Browser, BrowserContext, BrowserType, LaunchOptions, Route } from "@playwright/test";

/**
 * Keeps this package's own page loads out of clients' GA4 properties.
 *
 * A headless load is a visitor to GA4. In the 30 days to 2026-12-21 the
 * nightly audits were 56% of the sessions on the fleet's own hosts, and 17% of
 * the "Engaged visits" its reports print (review findings F05-01, F12-01).
 *
 * Every browser in `src/` is opened with {@link launchBrowser}, which
 * `tests/audits/analytics-block.test.ts` holds by scanning for a bare
 * `.launch(`. Lighthouse opens its own Chrome and takes
 * {@link LIGHTHOUSE_BLOCKED_URLS} instead.
 *
 * A blocked request is answered here with an empty success, not aborted: an
 * abort logs "Failed to load resource", and the fleet's smoke specs fail a page
 * on any console error.
 */

/** Google's analytics hosts, each with its subdomains (`region1.google-analytics.com`). */
export const ANALYTICS_HOSTS = [
  "googletagmanager.com",
  "google-analytics.com",
  "analytics.google.com",
  "stats.g.doubleclick.net",
] as const;

const escaped = ANALYTICS_HOSTS.map((h) => h.replaceAll(".", "\\.")).join("|");

/** Requests to {@link ANALYTICS_HOSTS}, and GA4's own collect path on google.com:
 *  a live gtag.js posts each hit there as well (measured 2026-12-24), and that
 *  host also serves reCAPTCHA and Maps, so only the path is refused. */
export const ANALYTICS_REQUEST = new RegExp(
  `^https?://(?:(?:[a-z0-9-]+\\.)*(?:${escaped})(?::\\d+)?(?:[/?#]|$)` +
    `|(?:www\\.)?google\\.[a-z.]+(?::\\d+)?/g/collect)`,
  "i",
);

/** The scripts that load a tag. They count nothing themselves. */
export const TAG_LOADER =
  /^https?:\/\/(?:[a-z0-9-]+\.)*googletagmanager\.com(?::\d+)?\/(?:gtag\/js|gtm\.js)(?:[?#]|$)/i;

/** The same list as Lighthouse's `blockedUrlPatterns`. Its console-error audit
 *  ignores what it blocks, so a site's score does not drop for it. */
export const LIGHTHOUSE_BLOCKED_URLS: string[] = [
  ...ANALYTICS_HOSTS.map((h) => `*${h}/*`),
  "*www.google.com/g/collect*",
];

export type AnalyticsBlockOptions = {
  /** Let the tag's own script load and refuse only the hits it sends. For the
   *  two callers whose question is which tags a page loads. */
  allowLoader?: boolean;
};

/**
 * Answer every request matching `pattern` locally, except one matching
 * `letThrough`. Self-contained: the a11y audit serializes it into its spec.
 *
 * A route registered later runs first, so a caller's own catch-all must end in
 * `route.fallback()`; `route.continue()` would send the request past this one.
 */
export async function refuseRequests(
  context: Pick<BrowserContext, "route">,
  pattern: RegExp,
  letThrough: RegExp | null,
): Promise<void> {
  await context.route(pattern, async (route: Route) => {
    const request = route.request();
    if (letThrough?.test(request.url())) return route.fallback();
    const script = request.resourceType() === "script";
    // No CORS header of our own: Playwright then answers with the page's origin
    // and credentials allowed, where `*` fails a credentialed fetch.
    await route
      .fulfill({
        status: script ? 200 : 204,
        contentType: script ? "text/javascript" : "text/plain",
        body: "",
      })
      // The page may have closed while its last beacon was in flight.
      .catch(() => {});
  });
}

/**
 * Drops a running tag's hits in the page itself. A request sent from `pagehide`
 * is out of `context.route`'s reach (a probe of all three engines, 2026-12-24),
 * and gtag.js sends one there. Only a loader that ran can, so only `allowLoader`
 * needs this. Beacon, fetch and an image's `src` are the three ways gtag.js
 * sends; a hit sent there by `setAttribute`, `srcset` or markup is not dropped.
 */
const DROP_HITS = `(() => {
  const isHit = (url) => {
    try {
      return ${ANALYTICS_REQUEST}.test(new URL(url, document.baseURI).href);
    } catch {
      return false;
    }
  };
  const beacon = Navigator.prototype.sendBeacon;
  Navigator.prototype.sendBeacon = function (url, data) {
    return isHit(url) || beacon.call(this, url, data);
  };
  const send = window.fetch;
  window.fetch = function (input) {
    return isHit(input?.url ?? input)
      ? Promise.resolve(new Response(null, { status: 204 }))
      : send.apply(this, arguments);
  };
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  Object.defineProperty(HTMLImageElement.prototype, "src", {
    ...src,
    set(url) {
      if (!isHit(url)) src.set.call(this, url);
      // What the refused request would have given it.
      else setTimeout(() => this.dispatchEvent(new Event("error")));
    },
  });
})()`;

/** On a guarded browser, its options; on a guarded type, `true`. */
const GUARDED = Symbol.for("reddoor.analytics-block");

/**
 * Make every context `browser` opens refuse analytics, `newPage()`'s included.
 * Once per browser, and the last options win: {@link guardLaunches} may have
 * guarded it already, and a second block under the first would refuse the
 * loader a caller asked to let through.
 */
function guardContexts(browser: Browser, opts: AnalyticsBlockOptions): Browser {
  const guarded = browser as Browser & { [GUARDED]?: AnalyticsBlockOptions };
  const already = guarded[GUARDED] !== undefined;
  guarded[GUARDED] = opts;
  if (already) return browser;
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const context = await newContext(options);
    const allowLoader = guarded[GUARDED]?.allowLoader;
    await refuseRequests(context, ANALYTICS_REQUEST, allowLoader ? TAG_LOADER : null);
    if (allowLoader) await context.addInitScript(DROP_HITS);
    return context;
  };
  return browser;
}

/** `type.launch()`, with analytics refused in every context the browser opens. */
export async function launchBrowser(
  type: Pick<BrowserType, "launch">,
  options?: LaunchOptions,
  block: AnalyticsBlockOptions = {},
): Promise<Browser> {
  return guardContexts(await type.launch(options), block);
}

/**
 * Make `type.launch()` itself refuse analytics, for the shared Playwright config.
 *
 * A Playwright config has no option that intercepts requests, and the specs that
 * use it are the sites' own, with Playwright's own fixtures. The config module is
 * evaluated in every worker before its browser launches, so this is where one
 * package bump reaches every spec. A spec that opens a persistent context of its
 * own is not covered. Idempotent: a worker can load it twice. The
 * CLI loads that module too, through the a11y audit.
 */
export function guardLaunches(types: readonly BrowserType[]): void {
  for (const type of types as readonly (BrowserType & { [GUARDED]?: true })[]) {
    if (type[GUARDED]) continue;
    const launch = type.launch.bind(type);
    type.launch = async (options) => guardContexts(await launch(options), {});
    type[GUARDED] = true;
  }
}
