/**
 * The `Server-Timing` metric that says "this response accepted a form
 * submission". The form handlers (`../forms`) set it and the GA4 tag
 * (`../client/analytics.ts`) reads it, so a site needs no code of its own.
 *
 * `Server-Timing` because it is the one response header a page can read for a
 * request it did not make itself: SvelteKit's `use:enhance`, a site's own
 * `fetch`, and a plain form post all show it to a PerformanceObserver.
 */
export const LEAD_TIMING = "reddoor-lead";
