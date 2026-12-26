/**
 * Turnstile coverage: on a site whose row has `require_turnstile`, every page that
 * carries a lead form must render the Turnstile widget with that form.
 *
 * Why it exists (workspace reports/2026-11-03-forms-spam-review): reddoorla.com's
 * `/contact` carried the widget, so form-e2e, which probes `/contact`, scored the
 * site's widget `pass`. Its `/medtech` and `/boise` landing pages open an inquiry
 * modal that rendered no widget. Central ingest stores a tokenless submission on a
 * gated site as `spam_auto` (`turnstile-required-absent`) and emails nobody, while
 * the visitor sees success: all 41 inquiries from those pages, 11 from production,
 * were lost that way, under a green verdict. One page with the widget said nothing
 * about the others.
 *
 * The check is conclusive in one direction only. A lead form that a real browser
 * sees with no `.cf-turnstile` mount of its own cannot mint a token, so on a gated
 * site every submission from it is lost: that is a FAIL. A mount that IS present
 * is left to form-e2e's own widget verdict to judge (script loaded, no widget
 * error); this module never manufactures a pass. A page it could not judge (did
 * not load, never confirmed hydration before a trigger had to be clicked, or was
 * cut by the time budget) is named, never failed: a false fail here is an alarm
 * that pages every morning and cannot be muted.
 */

import { HYDRATION_TIMEOUT_MS, waitForHydration } from "./util/hydration-wait.js";
import { launchBrowser } from "../util/analytics-block.js";

/** A lead form: a `<form>` that asks for an email. A search box does not count
 *  (the same rule as findFormPath). */
export const LEAD_FORM = 'form:has(input[type="email"], input[name="email"])';

/**
 * A form that asks for an email but does not post to central ingest (an email
 * preferences page, a third-party newsletter) can carry this attribute to be left
 * out. Ingest gates every form type on a `require_turnstile` site, so the opt-out
 * is for forms that never reach it, and it is explicit so it is never a guess.
 */
export const EXEMPT_ATTR = "data-turnstile-exempt";

/**
 * The inquiry-modal convention (reddoor-website `InquiryModal`): a CTA that opens
 * a form in a dialog instead of navigating. `data-inquire` on any element, or a
 * link whose href ends `#inquire`. Without JS such a link lands on `/contact`, so
 * the form it opens is not in the page's HTML at all, which is how a page-load
 * check missed it.
 */
export const FORM_TRIGGER = '[data-inquire], a[href$="#inquire"]';

/** The mount point a Turnstile widget renders into, on /contact and in the modal. */
export const TURNSTILE_MOUNT = ".cf-turnstile";

/** What the coverage pass saw on one page. */
export type PageCoverage = {
  path: string;
  /** A lead form was in the page as loaded (hand-off and exempt forms excluded). */
  pageForm: boolean;
  /** Every such form had its own mount (inside it, or inside its dialog). */
  pageCovered: boolean;
  /** Clicking an inquiry trigger opened a NEW dialog with a lead form, on this page. */
  modalForm: boolean;
  /** ...and every lead form in it had its own mount. */
  modalCovered: boolean;
  /** Nothing was judged: the page did not load, or threw. */
  unreachable?: boolean;
  /** Something on the page was not judged. `hydration`: a trigger existed but the
   *  page never said it had hydrated, so a click could not be told from a plain
   *  link. `modal`: a trigger was left unclicked for time, or a closed `<dialog>`
   *  holds a form with no mount and no trigger opened it. `deadline`: the pass ran
   *  out of time before reaching the page. */
  unjudged?: "hydration" | "modal" | "deadline";
};

export type TurnstileCoverage = { pages: PageCoverage[] };

/** The paths whose lead form renders with no Turnstile mount. PURE. */
export function uncoveredPaths(coverage: TurnstileCoverage): string[] {
  return coverage.pages
    .filter((p) => (p.pageForm && !p.pageCovered) || (p.modalForm && !p.modalCovered))
    .map((p) => p.path);
}

/** The pages that carried a lead form at all, covered or not. PURE. */
export function formPaths(coverage: TurnstileCoverage): string[] {
  return coverage.pages.filter((p) => p.pageForm || p.modalForm).map((p) => p.path);
}

/** The one-line evidence for a run's summary. PURE. */
export function coverageSummary(coverage: TurnstileCoverage): string {
  const missing = uncoveredPaths(coverage);
  const withForm = formPaths(coverage);
  const looked = coverage.pages.filter((p) => !p.unreachable && p.unjudged !== "deadline");
  const unreachable = coverage.pages.filter((p) => p.unreachable).map((p) => p.path);
  const unjudged = coverage.pages
    .filter((p) => p.unjudged === "hydration" || p.unjudged === "modal")
    .map((p) => p.path);
  const unreached = coverage.pages.filter((p) => p.unjudged === "deadline").map((p) => p.path);
  const caveats =
    (unreachable.length ? `; did not load: ${unreachable.join(", ")}` : "") +
    (unjudged.length ? `; modal not judged: ${unjudged.join(", ")}` : "") +
    (unreached.length ? `; not reached (time budget): ${unreached.join(", ")}` : "");
  if (missing.length > 0) {
    return `Require Turnstile on, but no widget on ${missing.join(", ")}: every submission from there is stored as spam and emailed to nobody${caveats}`;
  }
  if (looked.length === 0) return `Turnstile coverage not checked: no page loaded${caveats}`;
  return `Turnstile on every form page (${withForm.length ? withForm.join(", ") : "none"} of ${looked.length} pages checked)${caveats}`;
}

const GOTO_TIMEOUT_MS = 15_000;
/** The most one page may take, load and click included. */
const PAGE_TIMEOUT_MS = 45_000;
/** How long a clicked trigger has to open its form. The modal opens on the click;
 *  this is headroom for a cold page, not an animation window. */
const OPEN_TIMEOUT_MS = 5_000;
const OPEN_POLL_MS = 50;
/** How long into a page a further trigger may still be started. Each costs a
 *  reload: a load, the hydration wait and OPEN_TIMEOUT_MS at the worst, 25 s,
 *  which must end inside PAGE_TIMEOUT_MS or the page's verdict is lost with it. */
const TRIGGER_BUDGET_MS = 18_000;
/** The whole pass, so a slow gated site cannot eat the nightly's 30-minute step. */
export const COVERAGE_BUDGET_MS = 180_000;

// The browser-side code below spells each selector out literally rather than
// interpolating the constants above (CodeQL js/bad-code-sanitization flagged the
// JSON.stringify interpolation, 2026-11-03). `turnstile-coverage.test.ts` holds
// the literals and the constants in step.

/** Inside a native `<dialog>` that is not open. Its form is judged when a trigger
 *  opens it, because a component may mount the widget only then (#1903). */
const IN_CLOSED = `((el) => el.closest('dialog:not([open])') !== null)`;

/**
 * Whether every judged lead form inside `root` has its own mount: inside the form,
 * or inside the dialog that holds it. A hand-off form (its action ends `#inquire`,
 * or it holds a trigger) is judged by the modal it opens, a form in a closed
 * `<dialog>` only when `closedToo` is set, and an exempt form not at all. Browser-side, so it is a string: this package does not
 * compile against the DOM lib.
 */
export const JUDGE_FN = `(root, closedToo) => {
  const forms = [...root.querySelectorAll('form:has(input[type="email"], input[name="email"])')].filter(
    (f) =>
      (closedToo || f.closest('dialog:not([open])') === null) &&
      !f.hasAttribute('data-turnstile-exempt') &&
      !(f.getAttribute("action") || "").endsWith("#inquire") &&
      !f.querySelector("[data-inquire]"),
  );
  const own = (f) => {
    if (f.querySelector('.cf-turnstile')) return true;
    const d = f.closest('[role="dialog"], dialog');
    return !!d && d.querySelector('.cf-turnstile') !== null;
  };
  return { form: forms.length > 0, covered: forms.every(own) };
}`;

export const SEEN_ATTR = "data-turnstile-coverage-seen";
const DIALOGS = `[...document.querySelectorAll('[role="dialog"], dialog')]`;

/** The first trigger for each distinct `data-inquire` value, a link without one
 *  counting as unkeyed. The first trigger alone is not enough: its key may name a
 *  modal this page does not have (#1903). */
const TRIGGERS = `(() => {
  const byKey = new Map();
  for (const t of document.querySelectorAll('[data-inquire], a[href$="#inquire"]')) {
    const key = t.getAttribute("data-inquire") || "";
    if (!byKey.has(key)) byKey.set(key, t);
  }
  return [...byKey];
})()`;

/** The page as loaded; also marks every dialog already showing, so a popup that
 *  was there before the click is never mistaken for the one the click opened, and
 *  numbers each closed `<dialog>` whose form has no mount yet. */
export const PAGE_STATE_EXPR = `(() => {
  const judge = ${JUDGE_FN};
  const inClosed = ${IN_CLOSED};
  const closedGaps = [];
  let closedCovered = false;
  ${DIALOGS}.forEach((d, i) => {
    if (!inClosed(d)) {
      d.setAttribute('data-turnstile-coverage-seen', "");
      return;
    }
    const j = judge(d, true);
    if (!j.form) return;
    if (j.covered) {
      closedCovered = true;
      return;
    }
    d.setAttribute('data-turnstile-coverage-closed', String(i));
    closedGaps.push(String(i));
  });
  const judged = judge(document);
  return {
    pageForm: judged.form,
    pageCovered: judged.covered,
    closedGaps,
    closedCovered,
    triggers: ${TRIGGERS}.map(([key]) => key),
  };
})()`;

/** Click the trigger with this key with a real click event, visible or not (the modal
 *  listens on `document` in the capture phase). A function of the key and not of a
 *  position: a reloaded page may no longer have every trigger. */
export const CLICK_TRIGGER_FN = `((key) => {
  const t = new Map(${TRIGGERS}).get(key);
  if (!t) return false;
  t.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  return true;
})`;

/** A dialog the click opened (unmarked) holding a lead form, judged; null while
 *  none has appeared. `opened` names the numbered closed dialogs among them. */
export const DIALOG_STATE_EXPR = `(() => {
  const judge = ${JUDGE_FN};
  const opened = [];
  let found = false;
  let covered = true;
  // judge() skips a form in a dialog that is still closed.
  // Every new dialog with a lead form, not the first: a marked dialog the
  // framework re-created after marking carries no mark, and must not stand in
  // for the modal (a covered copy would hide its gap).
  for (const d of ${DIALOGS}) {
    if (d.hasAttribute('data-turnstile-coverage-seen')) continue;
    const j = judge(d);
    if (j.form) {
      found = true;
      covered = covered && j.covered;
      const id = d.getAttribute('data-turnstile-coverage-closed');
      if (id !== null) opened.push(id);
    }
  }
  return found ? { modalCovered: covered, opened } : null;
})()`;

/** The slice of a Playwright Page this pass uses. */
type CoveragePage = {
  goto: (
    url: string,
    opts: { waitUntil: "domcontentloaded"; timeout: number },
  ) => Promise<{ ok: () => boolean } | null>;
  url: () => string;
  evaluate: <T>(expr: string) => Promise<T>;
  waitForLoadState: (state: "load", opts: { timeout: number }) => Promise<unknown>;
  waitForFunction: (fn: () => boolean, arg: unknown, opts: { timeout: number }) => Promise<unknown>;
};

export type CoverageOpts = {
  hydrationTimeoutMs?: number;
  openTimeoutMs?: number;
  /** Total budget for the pass (default COVERAGE_BUDGET_MS). */
  budgetMs?: number;
  /** How long into a page a further trigger may be started (default TRIGGER_BUDGET_MS). */
  triggerBudgetMs?: number;
};

type PageState = {
  pageForm: boolean;
  pageCovered: boolean;
  closedGaps: string[];
  /** A closed `<dialog>` has a lead form with its widget already in place. */
  closedCovered: boolean;
  triggers: string[];
};
type DialogState = { modalCovered: boolean; opened: string[] };

/**
 * The dialog a click opened, judged, or null when none did within `timeoutMs` or
 * the click left the page. Polled from here and not by `waitForFunction`, which
 * re-`eval`s a string predicate in the page: a CSP without 'unsafe-eval' (the
 * starter's) refuses that, so a modal that opened late passed unjudged (#1943).
 *
 * A covered dialog is final at once. One with no widget is watched to the end of
 * `timeoutMs`, since a component may mount its widget a moment after it opens, and
 * calling it bare at first sight is an alarm nobody can mute (#2465 review).
 */
async function openedDialog(
  page: CoveragePage,
  path: string,
  timeoutMs: number,
): Promise<DialogState | null> {
  const end = Date.now() + timeoutMs;
  let last: DialogState | null = null;
  for (;;) {
    // A navigation destroys the context mid-evaluate; the path check below reads it.
    const state = await page.evaluate<DialogState | null>(DIALOG_STATE_EXPR).catch(() => null);
    // A trigger that navigated (a nav CTA on a page with no modal) opened the
    // form of ANOTHER page; that page is judged on its own visit.
    if (new URL(page.url()).pathname !== path) return null;
    // Kept if the dialog then closes itself: it was seen.
    last = state ?? last;
    if (last?.modalCovered || Date.now() >= end) return last;
    await new Promise((resolve) => setTimeout(resolve, OPEN_POLL_MS));
  }
}

/** Load `url` and report what it carries. Never throws: a page that cannot be
 *  read is `unreachable`, which judges nothing. */
export async function inspectPage(
  page: CoveragePage,
  url: string,
  opts: CoverageOpts = {},
): Promise<PageCoverage> {
  const path = new URL(url).pathname;
  const none = { pageForm: false, pageCovered: true, modalForm: false, modalCovered: true };
  const startedAt = Date.now();
  /** Load the page, wait for it to hydrate, and read it; null when it did not load. */
  const load = async () => {
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: GOTO_TIMEOUT_MS });
    if (!resp || !resp.ok()) return null;
    // A trigger clicked before hydration is a plain link to /contact, which would
    // read as "no form here": wait for the site to say it hydrated (capped).
    const hydration = await waitForHydration(page, {
      timeoutMs: opts.hydrationTimeoutMs ?? HYDRATION_TIMEOUT_MS,
    });
    return { hydration, state: await page.evaluate<PageState>(PAGE_STATE_EXPR) };
  };
  // Set once the page itself was judged, so a throw after a click (a late
  // navigation destroying the context) keeps what was judged instead of
  // reporting the page as never loaded.
  let result: PageCoverage | undefined;
  try {
    let loaded = await load();
    if (!loaded) return { path, ...none, unreachable: true };
    const { pageForm, pageCovered, closedGaps, closedCovered, triggers } = loaded.state;
    result = { path, ...none, pageForm, pageCovered, modalForm: closedCovered };
    const unopened = new Set(closedGaps);

    for (const [n, key] of triggers.entries()) {
      if (n > 0) {
        // Each further trigger gets a fresh page: an open modal covers the rest,
        // and may answer the next click by doing nothing.
        const spent = Date.now() - startedAt >= (opts.triggerBudgetMs ?? TRIGGER_BUDGET_MS);
        loaded = spent ? null : await load();
        if (!loaded) {
          result.unjudged ??= "modal";
          break;
        }
      }
      const before = new URL(page.url()).pathname;
      if (!(await page.evaluate<boolean>(`${CLICK_TRIGGER_FN}(${JSON.stringify(key)})`))) {
        result.unjudged ??= "modal";
        continue;
      }
      const dialog = await openedDialog(page, before, opts.openTimeoutMs ?? OPEN_TIMEOUT_MS);
      if (dialog) {
        result.modalForm = true;
        result.modalCovered &&= dialog.modalCovered;
        dialog.opened.forEach((id) => unopened.delete(id));
      } else if (loaded.hydration !== "marker") {
        // Unconfirmed hydration means the click may have been a plain link only
        // because the listener was not attached yet: say so rather than pass it.
        result.unjudged = "hydration";
      }
    }
    if (unopened.size > 0) result.unjudged ??= "modal";
    return result;
  } catch {
    return result ? { ...result, unjudged: "hydration" } : { path, ...none, unreachable: true };
  }
}

/** Visit each URL in a fresh page of one browser context and report its coverage,
 *  within one total budget; pages the budget does not reach are `unjudged`. */
export async function checkTurnstileCoverage(
  urls: readonly string[],
  opts: CoverageOpts = {},
): Promise<TurnstileCoverage> {
  const { chromium } = await import("@playwright/test");
  const deadline = Date.now() + (opts.budgetMs ?? COVERAGE_BUDGET_MS);
  const browser = await launchBrowser(chromium);
  try {
    const ctx = await browser.newContext();
    const pages: PageCoverage[] = [];
    for (const url of urls) {
      if (Date.now() >= deadline) {
        pages.push({
          path: new URL(url).pathname,
          pageForm: false,
          pageCovered: true,
          modalForm: false,
          modalCovered: true,
          unjudged: "deadline",
        });
        continue;
      }
      // One retry for a page that did not load: on 2026-11-03 a live run lost
      // /boise to a one-off load failure that two reruns did not repeat.
      let result: PageCoverage | undefined;
      for (let attempt = 0; attempt < 2 && (!result || result.unreachable); attempt++) {
        if (attempt > 0 && Date.now() >= deadline) break;
        const page = await ctx.newPage();
        try {
          // Bounded even if an evaluate hangs on a busy page, so the budget holds.
          result = await Promise.race([
            inspectPage(page as unknown as CoveragePage, url, opts),
            new Promise<PageCoverage>((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    path: new URL(url).pathname,
                    pageForm: false,
                    pageCovered: true,
                    modalForm: false,
                    modalCovered: true,
                    unreachable: true,
                  }),
                PAGE_TIMEOUT_MS,
              ).unref?.(),
            ),
          ]);
        } finally {
          await page.close().catch(() => {});
        }
      }
      if (result) pages.push(result);
    }
    return { pages };
  } finally {
    await browser.close();
  }
}
