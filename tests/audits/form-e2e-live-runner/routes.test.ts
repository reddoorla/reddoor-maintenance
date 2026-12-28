import { describe, it, expect } from "vitest";
import {
  declaredFormMissingDetail,
  leftSiteDetail,
  offSiteRedirectDetail,
  otherDeclaredFormMissingDetail,
  defaultFormRunner,
  formE2eAudit,
  FORM_E2E_TESTMODE_UNDECLARED_SUMMARY,
} from "../../../src/audits/form-e2e.js";
import {
  liveFormServer,
  submit,
  base,
  posts,
  contactLoads,
  typedElsewhere,
  runner,
  setFixture,
  clearPosts,
  useRunner,
  DECLARED,
  FAST,
  type Fixture,
} from "./server.js";

liveFormServer();

describe("form-e2e live runner — a site that declares no form (forms.none)", () => {
  const NONE = { ok: true, forms: { testMode: false, turnstile: false, none: true } };

  it("looks, finds no form, and returns n/a without posting anything", async () => {
    const out = await submit({ health: NONE, banner: true, contactAbsent: true, rootPlain: 200 });
    expect(out).toEqual({
      formPresent: false,
      formsHealth: { testMode: false, turnstile: false, none: true },
      // The look goes on along the sitemap; this fixture has none to offer.
      discoveredLooked: 0,
    });
    expect(contactLoads).toBe(1);
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("does not believe the claim when a sitemap route has a form: uncovered, names it, posts nothing", async () => {
    const out = await submit({
      health: NONE,
      banner: true,
      rootPlain: 200,
      movedTo: "/join-the-team",
      sitemap: ["/", "/contact", "/join-the-team"],
    });
    expect(out).toEqual({
      testModeUndeclared: true,
      declaredNone: { formAt: `${base}join-the-team` },
    });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("does not believe the claim when /contact has a form: uncovered, names it, posts nothing", async () => {
    const out = await submit({ health: NONE, banner: true });
    expect(out).toEqual({ testModeUndeclared: true, declaredNone: { formAt: `${base}contact` } });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("finds a form on / when /contact is gone, so a one-page site cannot claim none", async () => {
    const out = await submit({ health: NONE, banner: true, contactAbsent: true, rootForm: true });
    expect(out).toEqual({ testModeUndeclared: true, declaredNone: { formAt: base } });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("a /contact answering 410 is gone, like a 404: the look goes on and earns n/a (#1991)", async () => {
    const out = await submit({ health: NONE, banner: true, plain: { "/contact": 410, "/": 200 } });
    expect(out).toMatchObject({ formPresent: false, discoveredLooked: 0 });
  }, 90_000);

  it("a sitemap none of whose routes load is unverified, not n/a (#1997)", async () => {
    const out = await submit({
      health: NONE,
      banner: true,
      contactAbsent: true,
      sitemap: ["/", "/join"],
      plain: { "/": 200, "/join": 503 },
    });
    expect(out).toEqual({
      testModeUndeclared: true,
      declaredNone: { unverified: "/join did not load" },
    });
  }, 90_000);

  it("/contact gone and / answering 503 is unverified, not n/a", async () => {
    const out = await submit({ health: NONE, banner: true, contactAbsent: true, rootPlain: 503 });
    expect(out).toEqual({
      testModeUndeclared: true,
      declaredNone: { unverified: `${base} answered 503` },
    });
  }, 90_000);

  it("a 404 on / is unverified: a site always has a home page", async () => {
    const out = await submit({ health: NONE, banner: true, contactAbsent: true, rootPlain: 404 });
    expect(out).toEqual({
      testModeUndeclared: true,
      declaredNone: { unverified: `${base} answered 404` },
    });
  }, 90_000);

  it("a site whose routes answer 503 is unverified, never n/a", async () => {
    const out = await submit({ health: NONE, banner: true, pagesDown: true });
    expect(out).toEqual({
      testModeUndeclared: true,
      declaredNone: { unverified: `${base}contact answered 503` },
    });
  }, 90_000);

  it('reads only a strict true: none:"true" is undeclared and opens no page', async () => {
    const out = await submit({
      health: { ok: true, forms: { testMode: false, turnstile: false, none: "true" } },
      banner: true,
      contactAbsent: true,
    });
    expect(out).toEqual({ testModeUndeclared: true });
    expect(contactLoads).toBe(0);
  }, 90_000);

  it("scores the formless site n/a end to end, and the contradicted one as a self-skip", async () => {
    const audit = async (f: Fixture) => {
      setFixture(f);
      return formE2eAudit({
        site: { path: "", name: "formless", deployedUrl: base },
        formRunner: await defaultFormRunner(FAST),
      });
    };
    clearPosts();
    const na = await audit({ health: NONE, banner: true, contactAbsent: true, rootPlain: 200 });
    // No form, no widget to verify: null, never the "fail" turnstile:false earns a testMode site.
    expect(na).toMatchObject({
      status: "skip",
      notApplicable: true,
      details: { ok: null, turnstileWidget: null },
    });
    expect(na.summary).toMatch(/^no contact form \(n\/a\)/);
    const contradicted = await audit({ health: NONE, banner: true });
    expect(contradicted.status).toBe("skip");
    expect(contradicted.summary.startsWith(FORM_E2E_TESTMODE_UNDECLARED_SUMMARY)).toBe(true);
    expect(contradicted.summary).toContain(`${base}contact has a contact form`);
    expect(posts).toHaveLength(0);
  }, 90_000);
});

describe("form-e2e live runner — a form off /contact: submitted when declared, only found when not", () => {
  const PATHS = {
    ok: true,
    forms: { testMode: true, turnstile: false, paths: ["/join-the-team"] },
  };
  const MOVED = {
    movedTo: "/join-the-team",
    sitemap: ["/", "/contact", "/about", "/join-the-team"],
  };

  it("submits the form at a declared forms.paths route with the marker, and names the route", async () => {
    const out = await submit({ health: PATHS, banner: true, ...MOVED });
    expect(out).toMatchObject({ formPresent: true, success: true, formAt: "/join-the-team" });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ testMode: "true" });
  }, 90_000);

  it("finds an undeclared form by route discovery, names it, and submits nothing", async () => {
    const out = await submit({ health: DECLARED, banner: true, ...MOVED });
    expect(out).toEqual({ undeclaredFormAt: "/join-the-team" });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("control: with no sitemap entry for the route the site stays n/a, and says what it looked at", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      movedTo: "/join-the-team",
      sitemap: ["/", "/contact", "/about"],
      plain: { "/about": 200 },
    });
    expect(out).toEqual({
      formPresent: false,
      formsHealth: { testMode: true, turnstile: false },
      discoveredLooked: 1,
    });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("counts only the discovered routes that loaded, and says how many there were (#1997)", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      movedTo: "/elsewhere",
      sitemap: ["/about", "/gone", "/slow"],
      plain: { "/about": 200, "/": 200, "/slow": 503 },
    });
    expect(out).toMatchObject({ formPresent: false, discoveredLooked: 1, discoveredTotal: 3 });
  }, 90_000);

  it("a sitemap of only stale entries (404) is still n/a", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      movedTo: "/elsewhere",
      sitemap: ["/gone"],
      plain: { "/": 200 },
    });
    expect(out).toMatchObject({ formPresent: false, discoveredLooked: 0, discoveredTotal: 1 });
  }, 90_000);

  it("a contact route or a whole sitemap that did not load is no n/a: it names them (#1997)", async () => {
    const plain = { "/": 200 } as const;
    expect(
      await submit({ health: DECLARED, banner: true, plain: { ...plain, "/contact": 503 } }),
    ).toEqual({ routesUnread: ["/contact"] });
    expect(
      await submit({
        health: DECLARED,
        banner: true,
        contactAbsent: true,
        sitemap: ["/join"],
        plain: { ...plain, "/join": 500 },
      }),
    ).toEqual({ routesUnread: ["/join"] });
  }, 90_000);

  it("stops discovery at its time budget, and calls what it did not reach unread (#2005)", async () => {
    const started = Date.now();
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        contactAbsent: true,
        sitemap: ["/a", "/b", "/c"],
        plain: { "/": 200, "/a": "hang", "/b": "hang", "/c": "hang" },
      },
      { ...FAST, discoveryBudgetMs: 1500 },
    );
    expect(out).toEqual({ routesUnread: ["/a", "/b", "/c"] });
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 90_000);

  it("one route that loaded does not make up for the routes the budget cut off", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        contactAbsent: true,
        sitemap: ["/about", "/b", "/c"],
        plain: { "/": 200, "/about": 200, "/b": "hang", "/c": "hang" },
      },
      { ...FAST, discoveryBudgetMs: 3000 },
    );
    expect(out).toEqual({ routesUnread: ["/b", "/c"] });
  }, 90_000);

  it("looks at a declared route once more before it calls the form lost (#1999)", async () => {
    const out = await submit({ health: PATHS, banner: true, ...MOVED, movedFails: 1 });
    expect(out).toMatchObject({ formPresent: true, success: true, formAt: "/join-the-team" });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("submits a form whose email field is spelled Email with no type (#2000)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        body: `<!doctype html><form><input name="Email" required><button type="submit">Send</button></form>
        <p role="status" hidden>Thanks</p><script>
        document.forms[0].addEventListener("submit", async (e) => {
          e.preventDefault();
          await fetch("/contact", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(e.target))) });
          document.querySelector("[role=status]").hidden = false;
        });</script>`,
      },
      { ...FAST, fillTimeoutMs: 300 },
    );
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(posts[0]).toMatchObject({ Email: "monitor+e2e@reddoorla.com", testMode: "true" });
  }, 90_000);

  it("fills the field spelled email, not an EMAIL newsletter box above it (#2000)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        body: `<!doctype html><form><input name="EMAIL"><input name="email"><button type="submit">Send</button></form>
        <p role="status" hidden>Thanks</p><script>
        document.forms[0].addEventListener("submit", async (e) => {
          e.preventDefault();
          await fetch("/contact", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(e.target))) });
          document.querySelector("[role=status]").hidden = false;
        });</script>`,
      },
      { ...FAST, fillTimeoutMs: 300 },
    );
    expect(out).toMatchObject({ success: true });
    expect(posts[0]).toMatchObject({ EMAIL: "", email: "monitor+e2e@reddoorla.com" });
  }, 90_000);

  it("says a declared route's form has no email field, not that there is no form (#2000)", async () => {
    const out = await submit({
      health: { ok: true, forms: { ...PATHS.forms, paths: ["/contact"] } },
      banner: true,
      body: "<!doctype html><form><input name=q></form>",
    });
    expect(out).toMatchObject({ success: false });
    expect("detail" in out && out.detail).toBe(
      declaredFormMissingDetail(["/contact"], ["/contact"]),
    );
    expect("detail" in out && out.detail).toMatch(/no email field/);
  }, 90_000);

  // localhost serves the known-good form too, so a probe that stayed on the page
  // would fill and post it there.
  it.each([
    ["before the fills", 150, { ...FAST, hydrationTimeoutMs: 2500 }],
    ["during the settle", 1500, { ...FAST, settleMs: 2500 }],
  ])(
    "does not type or click on a page that moved to another host %s (#2001)",
    async (_l, ms, opts) => {
      const out = await submit({ health: DECLARED, banner: true, leaveAfterMs: ms }, opts);
      expect(out).toMatchObject({ formPresent: true, success: false });
      expect("detail" in out && out.detail).toBe(leftSiteDetail(`localhost:${new URL(base).port}`));
      expect(posts).toHaveLength(0);
      expect(typedElsewhere).toEqual([]);
    },
    90_000,
  );

  it("does not click on a page that left during the settle after a reload (#2001)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        lateGate: { afterMs: 100, onTyped: true, reload: true, leavesAfterMs: 1500 },
      },
      { ...FAST, settleMs: 2500 },
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect("detail" in out && out.detail).toBe(leftSiteDetail(`localhost:${new URL(base).port}`));
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("loads the other declared routes when /contact has a form, and submits only /contact (#2002)", async () => {
    const out = await submit({ health: PATHS, banner: true, alsoFormAt: "/join-the-team" });
    expect(out).toMatchObject({ success: true, declaredSeen: ["/join-the-team"] });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("fails when /contact works and another declared route lost its form (#2002)", async () => {
    const out = await submit({ health: PATHS, banner: true });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect("detail" in out && out.detail).toBe(
      otherDeclaredFormMissingDetail("/contact", ["/join-the-team"]),
    );
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("fails, sending nothing, when the declared route has no form (here a 404)", async () => {
    const out = await submit({ health: PATHS, banner: true, movedTo: "/careers" });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect("detail" in out && out.detail).toBe(declaredFormMissingDetail(["/join-the-team"]));
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("refuses a declared route that redirects to another host, and submits nothing there", async () => {
    // The same path on localhost carries the known-good form, so a probe that
    // followed the redirect would find, fill and post it there.
    const out = await submit({
      health: PATHS,
      banner: true,
      ...MOVED,
      redirectAt: "/join-the-team",
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("fails, sending nothing, when /contact redirects to another host: not n/a", async () => {
    // localhost /contact carries the known-good form, so following the redirect
    // would post it; before the guard this was a failure, and it must stay one.
    const out = await submit({ health: DECLARED, banner: true, redirectAt: "/contact" });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect("detail" in out && out.detail).toBe(
      offSiteRedirectDetail(`localhost:${new URL(base).port}`),
    );
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("control: /contact redirecting to a formless page on another host stays n/a, as before the guard", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      movedTo: "/elsewhere",
      redirectAt: "/contact",
    });
    expect(out).toEqual({
      formPresent: false,
      formsHealth: { testMode: true, turnstile: false },
      discoveredLooked: 0,
    });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("still tests a declared route when /contact redirects off the site", async () => {
    const out = await submit({ health: PATHS, banner: true, ...MOVED, redirectAt: "/contact" });
    expect(out).toMatchObject({ formPresent: true, success: true, formAt: "/join-the-team" });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("scores both end to end: the declared form passes, the undeclared one is a skip that writes nothing", async () => {
    const audit = async (f: Fixture) => {
      setFixture(f);
      return formE2eAudit({
        site: { path: "", name: "moved", deployedUrl: base },
        formRunner: useRunner(await defaultFormRunner(FAST)),
      });
    };
    clearPosts();
    const declared = await audit({ health: PATHS, banner: true, ...MOVED });
    expect(declared.status).toBe("pass");
    expect(declared.details).toMatchObject({ ok: "pass", formPresent: true });
    expect(declared.summary).toContain("form at /join-the-team, declared in /health forms.paths");
    await runner?.close?.();
    const undeclared = await audit({ health: DECLARED, banner: true, ...MOVED });
    expect(undeclared.status).toBe("skip");
    expect(undeclared.notApplicable).toBeUndefined();
    expect(Object.keys(undeclared.details ?? {})).toEqual(["checkedAt"]);
    expect(undeclared.summary).toMatch(
      /^form at \/join-the-team is not declared in \/health forms\.paths/,
    );
    expect(posts).toHaveLength(1);
  }, 90_000);
});
