import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  checkTurnstileCoverage,
  coverageSummary,
  uncoveredPaths,
  type PageCoverage,
  type TurnstileCoverage,
} from "../../src/audits/turnstile-coverage.js";
import { applyCoverage, formE2eAudit, type FormRunner } from "../../src/audits/form-e2e.js";
import { selectFleetSites } from "../../src/inventory/select.js";

// The 2026-11-03 forms review: reddoorla.com's /contact carried the Turnstile
// widget, so form-e2e scored the site's widget "pass", while the inquiry modal on
// /medtech and /boise rendered none and every submission from it was stored as
// spam. These pages model each shape the coverage pass must tell apart.

const HYDRATED = `<script>document.documentElement.setAttribute("data-hydrated","")</script>`;
const NAV = `<nav><a href="/contact#inquire">Let's talk</a></nav>`;

/** The InquiryModal convention: a document-level capture listener turns any
 *  `#inquire` click into an open dialog holding an email form. */
const modal = (withMount: boolean, hydrated = true) => `
<script>
  document.addEventListener("click", (e) => {
    const t = e.target.closest('[data-inquire], a[href$="#inquire"]');
    if (!t) return;
    e.preventDefault();
    if (document.querySelector(".inquiry")) return;
    const d = document.createElement("div");
    d.className = "inquiry";
    d.setAttribute("role", "dialog");
    d.innerHTML = '<form><input type="email" name="email"><button>Inquire Now</button></form>'
      + ${withMount ? `'<div class="cf-turnstile"></div>'` : "''"};
    document.body.appendChild(d);
  }, true);
  ${hydrated ? `document.documentElement.setAttribute("data-hydrated", "");` : ""}
</script>`;

const page = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>t</title></head><body>${body}</body></html>`;

const nativeDialog = (mountOnOpen: boolean) => `
<button type="button" data-inquire>Start</button>
<dialog><form><input type="email" name="email"></form></dialog>
<script>
  document.querySelector("[data-inquire]").addEventListener("click", () => {
    const d = document.querySelector("dialog");
    d.showModal();
    if (${mountOnOpen}) d.insertAdjacentHTML("beforeend", '<div class="cf-turnstile"></div>');
  });
</script>${HYDRATED}`;

/** One trigger per [key, covered]; `covered: null` = no modal answers that key.
 *  A modal already open ignores further clicks, as a real one under an overlay does. */
const keyed = (modals: [string, boolean | null][]) => `
${modals.map(([k]) => `<button type="button" data-inquire="${k}">Start ${k}</button>`).join("")}
<script>
  const modals = ${JSON.stringify(Object.fromEntries(modals))};
  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-inquire]");
    if (!t || document.querySelector('[role="dialog"]')) return;
    const covered = modals[t.getAttribute("data-inquire")];
    if (covered === null) return;
    document.body.insertAdjacentHTML("beforeend",
      '<div role="dialog"><form><input type="email" name="email">' +
        (covered ? '<div class="cf-turnstile"></div>' : "") + "</form></div>");
  }, true);
</script>${HYDRATED}`;

const PAGES: Record<string, string> = {
  // Known-good: the form and its widget are in the page as served.
  "/contact": page(
    `${NAV}<form method="POST"><input type="email" name="email"><div class="cf-turnstile"></div><button>Send</button></form>`,
  ),
  // The defect: the modal opens a form with no widget.
  "/medtech": page(`${NAV}<h1>MedTech</h1>${modal(false)}`),
  // The fix: the same modal with a mount.
  "/fixed": page(`${NAV}<h1>Fixed</h1>${modal(true)}`),
  // No modal on this page: the nav CTA navigates to /contact. Not a form page.
  "/about": page(`${NAV}<h1>About</h1>${HYDRATED}`),
  // A CTA that navigates to ANOTHER page showing a dialog form with no widget:
  // that form is the other page's, judged on its own visit, never this one's.
  "/team": page(`<a href="/landing#inquire">Talk to us</a>${HYDRATED}`),
  "/landing": page(`<div role="dialog"><form><input type="email" name="email"></form></div>`),
  // An offer hero: a hand-off form (action ends #inquire, its button is a trigger)
  // that opens the modal. The hand-off form itself must not read as a bare form.
  "/offer": page(
    `${NAV}<form action="/contact#inquire" method="get"><input type="email" name="email"><button type="submit" data-inquire>Start</button></form>${modal(true)}`,
  ),
  // A search form asks for no email: not a lead form.
  "/search": page(`${NAV}<form><input type="search" name="q"></form>`),
  // A plain lead form with no widget on the page.
  "/newsletter": page(
    `<form method="POST"><input type="email" name="email"><button>Join</button></form>`,
  ),
  // Two lead forms, one widget: the second form has no widget of its own.
  "/two-forms": page(
    `<form method="POST"><input type="email" name="email"><div class="cf-turnstile"></div></form>` +
      `<footer><form method="POST"><input type="email" name="email"><button>Join</button></form></footer>`,
  ),
  // A form that posts somewhere other than ingest, marked so: not judged.
  "/preferences": page(
    `<form method="POST" action="/api/email-preferences" data-turnstile-exempt><input type="email" name="email"></form>`,
  ),
  // A dialog already open before the click, holding a covered form, ahead of an
  // inquiry modal with no widget: only the dialog the click opened is judged, so
  // the popup's widget cannot hide the modal's gap.
  "/popup": page(
    `<div role="dialog" class="popup"><form><input type="email" name="email"><div class="cf-turnstile"></div></form></div>${NAV}${modal(false)}`,
  ),
  // The same modal on a page that never says it hydrated: a click that opens
  // nothing cannot be told from a plain link, so the modal is not judged.
  "/no-marker": page(`<a href="/contact#inquire">Let's talk</a>`),
  // A modal that opens 300 ms after the click (a lazy import, a transition), on a
  // page whose CSP refuses eval, as the starter's does (#1943).
  "/late-modal": page(
    `${NAV}<script>
      document.addEventListener("click", (e) => {
        if (!e.target.closest('a[href$="#inquire"]')) return;
        e.preventDefault();
        setTimeout(() => {
          document.body.insertAdjacentHTML("beforeend",
            '<div role="dialog"><form><input type="email" name="email"></form></div>');
        }, 300);
      }, true);
    </script>${HYDRATED}`,
  ),
  // A native <dialog> in the page from the start, closed, whose widget mounts only
  // once it opens (#1903).
  "/closed-dialog": page(nativeDialog(true)),
  "/closed-dialog-gap": page(nativeDialog(false)),
  // The same closed dialog with nothing on the page that opens it.
  "/closed-dialog-no-trigger": page(
    `<dialog><form><input type="email" name="email"></form></dialog>${HYDRATED}`,
  ),
  // The first trigger names a modal this page does not have; the second opens one
  // with no widget (#1903).
  "/keyed-first": page(
    keyed([
      ["ghost", null],
      ["", false],
    ]),
  ),
  // Two keyed modals: the first is covered, the second is not.
  "/keyed-both": page(
    keyed([
      ["a", true],
      ["b", false],
    ]),
  ),
  // Two keyed modals, both covered.
  "/keyed-covered": page(
    keyed([
      ["a", true],
      ["b", true],
    ]),
  ),
};

Object.assign(PAGES, {
  // A modal that opens 300 ms after the click and mounts its widget 150 ms later.
  "/late-widget": page(
    `${NAV}<script>
      document.addEventListener("click", (e) => {
        if (!e.target.closest('a[href$="#inquire"]')) return;
        e.preventDefault();
        setTimeout(() => {
          document.body.insertAdjacentHTML("beforeend",
            '<div role="dialog"><form><input type="email" name="email"></form></div>');
          setTimeout(() => document.querySelector('[role="dialog"]')
            .insertAdjacentHTML("beforeend", '<div class="cf-turnstile"></div>'), 150);
        }, 300);
      }, true);
    </script>${HYDRATED}`,
  ),
  // The first trigger is gone from every load after the first.
  "/keyed-vanishing": page(
    `${keyed([
      ["once", null],
      ["a", false],
      ["b", true],
    ])}<script>
      if (sessionStorage.getItem("seen")) document.querySelector('[data-inquire="once"]').remove();
      sessionStorage.setItem("seen", "1");
    </script>`,
  ),
  // A covered modal opens; beside it sits a closed dialog with a bare form.
  "/closed-beside-modal": page(
    `${keyed([["a", true]])}<dialog><form><input type="email" name="email"></form></dialog>`,
  ),
  // A closed dialog whose form already has its widget, with nothing that opens it.
  "/closed-dialog-covered": page(
    `<dialog><form><input type="email" name="email"><div class="cf-turnstile"></div></form></dialog>${HYDRATED}`,
  ),
});

/** Served with a CSP that has no 'unsafe-eval', like the starter's. */
const CSP_PAGES = new Set(["/late-modal", "/late-widget"]);

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const html = PAGES[path];
    if (!html) {
      res.writeHead(404).end("not found");
      return;
    }
    res
      .writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        ...(CSP_PAGES.has(path)
          ? { "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'" }
          : {}),
      })
      .end(html);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const run = (paths: string[], budgetMs?: number) =>
  checkTurnstileCoverage(
    paths.map((p) => base + p),
    {
      hydrationTimeoutMs: 1000,
      openTimeoutMs: 1000,
      ...(budgetMs !== undefined ? { budgetMs } : {}),
    },
  );

describe("turnstile coverage, in a real browser", () => {
  it("passes the known-good page: a form with its widget", async () => {
    const c = await run(["/contact"]);
    expect(c.pages[0]).toMatchObject({ pageForm: true, pageCovered: true });
    expect(uncoveredPaths(c)).toEqual([]);
  });

  it("fails a page whose modal opens a form with no widget", async () => {
    const c = await run(["/contact", "/medtech"]);
    expect(c.pages[1]).toMatchObject({ pageForm: false, modalForm: true, modalCovered: false });
    expect(uncoveredPaths(c)).toEqual(["/medtech"]);
  });

  it("passes the same modal once it carries a mount", async () => {
    expect(uncoveredPaths(await run(["/fixed"]))).toEqual([]);
  });

  it("does not credit a page with another page's form when its CTA navigates", async () => {
    const c = await run(["/about", "/team"]);
    expect(c.pages[0]).toMatchObject({ pageForm: false, modalForm: false });
    expect(c.pages[1]).toMatchObject({ pageForm: false, modalForm: false });
    expect(c.pages.every((p) => p.unjudged === undefined)).toBe(true);
    expect(uncoveredPaths(c)).toEqual([]);
  });

  it("judges an offer hero by the modal it opens, not as a bare form", async () => {
    const c = await run(["/offer"]);
    expect(c.pages[0]).toMatchObject({ pageForm: false, modalForm: true, modalCovered: true });
    expect(uncoveredPaths(c)).toEqual([]);
  });

  it("ignores a form that asks for no email, and fails a plain one with no widget", async () => {
    const c = await run(["/search", "/newsletter"]);
    expect(c.pages[0]?.pageForm).toBe(false);
    expect(uncoveredPaths(c)).toEqual(["/newsletter"]);
  });

  it("fails a second form that has no widget of its own, though the page has one", async () => {
    expect(uncoveredPaths(await run(["/two-forms"]))).toEqual(["/two-forms"]);
  });

  it("leaves out a form marked as not posting to ingest", async () => {
    const c = await run(["/preferences"]);
    expect(c.pages[0]?.pageForm).toBe(false);
  });

  it("judges the dialog the click opened, not a popup that was already open", async () => {
    const c = await run(["/popup"]);
    expect(c.pages[0]).toMatchObject({ pageCovered: true, modalForm: true, modalCovered: false });
    expect(uncoveredPaths(c)).toEqual(["/popup"]);
  });

  it("judges a modal that opens after the click, under a CSP that refuses eval (#1943)", async () => {
    const c = await run(["/late-modal"]);
    expect(c.pages[0]).toMatchObject({ modalForm: true, modalCovered: false });
    expect(uncoveredPaths(c)).toEqual(["/late-modal"]);
  });

  it("judges a closed native dialog as opened, not as part of the page (#1903)", async () => {
    const c = await run(["/closed-dialog", "/closed-dialog-gap"]);
    expect(c.pages[0]).toMatchObject({ pageForm: false, modalForm: true, modalCovered: true });
    expect(c.pages[0]?.unjudged).toBeUndefined();
    expect(c.pages[1]).toMatchObject({ pageForm: false, modalForm: true, modalCovered: false });
    expect(uncoveredPaths(c)).toEqual(["/closed-dialog-gap"]);
  });

  it("names a closed dialog's bare form it could not open, instead of passing it", async () => {
    const c = await run(["/closed-dialog-no-trigger"]);
    expect(c.pages[0]).toMatchObject({ pageForm: false, modalForm: false, unjudged: "modal" });
    expect(uncoveredPaths(c)).toEqual([]);
    expect(coverageSummary(c)).toMatch(/modal not judged: \/closed-dialog-no-trigger/);
  });

  it("clicks one trigger per distinct key, not only the first (#1903)", async () => {
    const c = await run(["/keyed-first", "/keyed-both", "/keyed-covered"]);
    expect(uncoveredPaths(c)).toEqual(["/keyed-first", "/keyed-both"]);
    expect(c.pages[2]).toMatchObject({ modalForm: true, modalCovered: true });
  });

  it("waits for a widget that mounts just after its modal opens (#2465 review)", async () => {
    const c = await run(["/late-widget"]);
    expect(c.pages[0]).toMatchObject({ modalForm: true, modalCovered: true });
    expect(uncoveredPaths(c)).toEqual([]);
  });

  it("clicks each trigger by its key when a reload drops one", async () => {
    expect(uncoveredPaths(await run(["/keyed-vanishing"]))).toEqual(["/keyed-vanishing"]);
  });

  it("does not judge a dialog that stayed closed as the one the click opened", async () => {
    const c = await run(["/closed-beside-modal"]);
    expect(c.pages[0]).toMatchObject({ modalForm: true, modalCovered: true, unjudged: "modal" });
  });

  it("still counts a closed dialog's covered form", async () => {
    const c = await run(["/closed-dialog-covered"]);
    expect(c.pages[0]).toMatchObject({ modalForm: true, modalCovered: true });
    expect(c.pages[0]?.unjudged).toBeUndefined();
  });

  it("names a page whose triggers it had no time to finish", async () => {
    const c = await checkTurnstileCoverage([base + "/keyed-both"], {
      hydrationTimeoutMs: 1000,
      openTimeoutMs: 1000,
      triggerBudgetMs: 0,
    });
    expect(c.pages[0]).toMatchObject({ modalForm: true, modalCovered: true, unjudged: "modal" });
  });

  it("names a page whose hydration it could not confirm instead of passing it", async () => {
    const c = await run(["/no-marker"]);
    expect(c.pages[0]?.unjudged).toBe("hydration");
    expect(coverageSummary(c)).toMatch(/modal not judged: \/no-marker/);
  });

  it("judges nothing on a page that does not load, and says so", async () => {
    const c = await run(["/missing"]);
    expect(c.pages[0]?.unreachable).toBe(true);
    expect(uncoveredPaths(c)).toEqual([]);
    expect(coverageSummary(c)).toMatch(/not checked: no page loaded; did not load: \/missing/);
  });

  it("stops at its time budget and names what it did not reach", async () => {
    const c = await run(["/medtech", "/contact"], 0);
    expect(c.pages.map((p) => p.unjudged)).toEqual(["deadline", "deadline"]);
    expect(uncoveredPaths(c)).toEqual([]);
  });
});

const p = (path: string, over: Partial<PageCoverage> = {}): PageCoverage => ({
  path,
  pageForm: false,
  pageCovered: true,
  modalForm: false,
  modalCovered: true,
  ...over,
});
const covered: TurnstileCoverage = { pages: [p("/contact", { pageForm: true })] };
const gap: TurnstileCoverage = {
  pages: [...covered.pages, p("/medtech", { modalForm: true, modalCovered: false })],
};

describe("folding coverage into the widget verdict", () => {
  it("a page with no widget fails the verdict whatever /contact earned", () => {
    expect(applyCoverage("pass", gap)).toBe("fail");
    expect(applyCoverage(null, gap)).toBe("fail");
  });

  it("full coverage changes nothing: a mount is not proof the widget works", () => {
    expect(applyCoverage("pass", covered)).toBe("pass");
    expect(applyCoverage(null, covered)).toBe(null);
    expect(applyCoverage(null, undefined)).toBe(null);
  });

  it("names the uncovered pages in the summary", () => {
    expect(coverageSummary(gap)).toMatch(/no widget on \/medtech/);
    expect(coverageSummary(covered)).toMatch(/Turnstile on every form page \(\/contact of 1/);
  });
});

describe("form-e2e runs the coverage pass only on a gated site", () => {
  const NOW = new Date("2026-11-03T00:00:00.000Z");
  const discoverDeps = { fetchText: async () => null };
  const gated = {
    path: "/tmp/r",
    name: "reddoor",
    deployedUrl: "https://r.example",
    requireTurnstile: true,
  };
  const passingSubmit = async () => ({
    formPresent: true as const,
    success: true,
    formsHealth: { testMode: true, turnstile: true },
    turnstile: {
      containerPresent: true,
      scriptLoaded: true,
      hostnameRejected: false,
      initFailed: false,
      widgetError: false,
    },
  });
  const runnerWith = (coverage: TurnstileCoverage, seen: string[][]): FormRunner => ({
    submit: passingSubmit,
    coverage: async (urls) => {
      seen.push([...urls]);
      return coverage;
    },
  });
  const verdict = (r: { details?: unknown }) =>
    (r.details as { turnstileWidget: unknown }).turnstileWidget;

  it("turns a passing widget verdict to fail when a form page has no widget", async () => {
    const seen: string[][] = [];
    const r = await formE2eAudit({
      site: gated,
      now: NOW,
      discoverDeps,
      formRunner: runnerWith(gap, seen),
    });
    expect(verdict(r)).toBe("fail");
    expect(r.status).toBe("warn");
    expect(r.summary).toMatch(/no widget on \/medtech/);
    expect(seen[0]).toContain("https://r.example/contact");
  });

  it("keeps the pass when every form page has the widget", async () => {
    const r = await formE2eAudit({
      site: gated,
      now: NOW,
      discoverDeps,
      formRunner: runnerWith(covered, []),
    });
    expect(verdict(r)).toBe("pass");
    expect(r.status).toBe("pass");
  });

  it("does not run it on a site that does not require Turnstile", async () => {
    const seen: string[][] = [];
    const r = await formE2eAudit({
      site: { path: "/tmp/a", name: "acme", deployedUrl: "https://a.example" },
      now: NOW,
      discoverDeps,
      formRunner: runnerWith(gap, seen),
    });
    expect(seen).toEqual([]);
    expect(verdict(r)).toBe("pass");
  });

  it("warns a gated site with no CONTACT form when a landing page lacks the widget", async () => {
    const r = await formE2eAudit({
      site: gated,
      now: NOW,
      discoverDeps,
      formRunner: {
        submit: async () => ({
          formPresent: false,
          formsHealth: { testMode: true, turnstile: true },
        }),
        coverage: async () => gap,
      },
    });
    expect(r.status).toBe("warn");
    expect(verdict(r)).toBe("fail");
  });

  it("never runs it when the site refused the probe (testMode undeclared)", async () => {
    const seen: string[][] = [];
    await formE2eAudit({
      site: gated,
      now: NOW,
      discoverDeps,
      formRunner: {
        submit: async () => ({ testModeUndeclared: true }),
        coverage: async (u) => (seen.push([...u]), gap),
      },
    });
    expect(seen).toEqual([]);
  });

  it("keeps the submit's result when the coverage pass itself throws", async () => {
    const r = await formE2eAudit({
      site: gated,
      now: NOW,
      discoverDeps,
      formRunner: {
        submit: passingSubmit,
        coverage: async () => {
          throw new Error("browserType.launch: boom");
        },
      },
    });
    expect(verdict(r)).toBe("pass");
    expect(r.summary).toMatch(
      /Turnstile coverage could not run: (Error: )?browserType\.launch: boom/,
    );
  });
});

describe("the fleet row carries Require Turnstile to the audit", () => {
  it("sets requireTurnstile on the Site only when the row has it", () => {
    const row = (name: string, requireTurnstile: boolean) =>
      ({
        name,
        url: `https://${name}.example`,
        status: "maintained",
        acceptedWatchConditions: [],
        requireTurnstile,
      }) as never;
    const sites = selectFleetSites([row("gated", true), row("open", false)], "/tmp/w");
    expect(sites.find((s) => s.name === "gated")?.requireTurnstile).toBe(true);
    expect(sites.find((s) => s.name === "open")?.requireTurnstile).toBeUndefined();
  });
});

describe("the browser-side code spells the selectors exactly as the constants do", () => {
  it("every constant appears verbatim in the code that uses it", async () => {
    const m = await import("../../src/audits/turnstile-coverage.js");
    const q = (v: string) => `'${v}'`;
    expect(m.JUDGE_FN).toContain(q(m.LEAD_FORM));
    expect(m.JUDGE_FN).toContain(q(m.EXEMPT_ATTR));
    expect(m.JUDGE_FN).toContain(q(m.TURNSTILE_MOUNT));
    expect(m.PAGE_STATE_EXPR).toContain(q(m.SEEN_ATTR));
    expect(m.PAGE_STATE_EXPR).toContain(q(m.FORM_TRIGGER));
    expect(m.CLICK_TRIGGER_FN).toContain(q(m.FORM_TRIGGER));
    expect(m.DIALOG_STATE_EXPR).toContain(q(m.SEEN_ATTR));
  });
});
