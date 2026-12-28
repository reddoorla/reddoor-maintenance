/// <reference lib="dom" />
/**
 * Waiting for a SvelteKit page to finish hydrating before touching its DOM.
 *
 * A node the server did not render (form-e2e's hidden `testMode` input) that is
 * present when Svelte 5 claims the tree is a hydration mismatch: Svelte clears
 * the tree and mounts it again, wiping whatever was filled. On Mantis
 * (2026-10-04, #1148) injecting before hydration re-mounted the form 5 times
 * out of 5; filling without the injection, 0 out of 19.
 *
 * The signal is the starter's `html[data-hydrated]` (reddoor-starter#184),
 * written in the root layout's `onMount`. It means "the root layout has
 * mounted", which is what matters here: the tree is no longer being claimed.
 * A site that does not write it cannot be told apart from one that has not
 * hydrated yet, so the wait is capped, and on such a site the cap is the settle.
 */

export const HYDRATED_SELECTOR = "html[data-hydrated]";

/** The marker check, always passed to Playwright as a function; a11y's generated spec
 *  carries this function's own source, so there is one copy (#1947). Never pass a string:
 *  Playwright `eval`s a function's source once, inside the protocol call where the CSP does
 *  not apply, and polls the cached function; a string is re-`eval`ed on every poll, and a
 *  CSP without 'unsafe-eval' (the starter's, `csp.mode: "auto"`) refuses it, so the wait
 *  settles at once (#1923; playwright-core 1.64.1, `waitForFunctionExpression`). The CSP
 *  test in hydration-wait.test.ts guards that behaviour across upgrades. */
export const isHydrated = (): boolean => document.documentElement.hasAttribute("data-hydrated");

/** Long enough for a cold SvelteKit bundle on a CI runner to start after `load`;
 *  short enough that a site without the marker pays it once per run. */
export const HYDRATION_TIMEOUT_MS = 5000;

/** How a wait for the marker ended: `"marker"`, the site wrote it; `"settled"`, the cap ran
 *  out; `"refused"`, the page could not answer (a predicate its CSP refused, a page that
 *  closed), which says nothing about whether the site writes it (#1932). */
export type MarkerWait = { wait: "marker" | "settled" | "refused"; ms: number; error?: string };

/** Wait up to `timeoutMs` for `check` to hold. Never throws. Self-contained: a11y emits its
 *  source into the generated spec. */
export async function waitForMarker(
  page: Pick<HydrationWaitPage, "waitForFunction">,
  check: () => boolean,
  timeoutMs: number,
): Promise<MarkerWait> {
  const start = Date.now();
  try {
    await page.waitForFunction(check, null, { timeout: timeoutMs });
    return { wait: "marker", ms: Date.now() - start };
  } catch (e) {
    const ms = Date.now() - start;
    if (e instanceof Error && e.name === "TimeoutError") return { wait: "settled", ms };
    const error = String(e instanceof Error ? e.message : e).split("\n")[0] ?? "";
    return { wait: "refused", ms, error };
  }
}

export type HydrationWaitPage = {
  waitForLoadState: (state: "load", opts: { timeout: number }) => Promise<unknown>;
  waitForFunction: (fn: () => boolean, arg: unknown, opts: { timeout: number }) => Promise<unknown>;
};

/**
 * Wait for `load`, then for `html[data-hydrated]`, both within one `timeoutMs`
 * budget. `"marker"` means the site said it hydrated; `"settled"` means the
 * budget ran out (or the page could not answer) and the caller proceeds anyway.
 * Never throws: a probe that cannot tell must still run.
 */
export async function waitForHydration(
  page: HydrationWaitPage,
  opts: { timeoutMs?: number } = {},
): Promise<"marker" | "settled"> {
  const timeoutMs = opts.timeoutMs ?? HYDRATION_TIMEOUT_MS;
  const start = Date.now();
  await page.waitForLoadState("load", { timeout: timeoutMs }).catch(() => {});
  const left = Math.max(1, timeoutMs - (Date.now() - start));
  return page
    .waitForFunction(isHydrated, null, { timeout: left })
    .then(() => "marker" as const)
    .catch(() => "settled" as const);
}
