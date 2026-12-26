import { describe, it, expect } from "vitest";
import { chromium } from "@playwright/test";
import {
  defaultFormRunner,
  formE2eAudit,
  SYNTHESIZE_REQUIRED_EXPR,
} from "../../../src/audits/form-e2e.js";
import {
  liveFormServer,
  submit,
  base,
  posts,
  contactLoads,
  setFixture,
  clearPosts,
  DECLARED,
  FAST_FAIL,
  FAST_SETTLE_MS,
  type RunnerOpts,
} from "./server.js";

liveFormServer();

describe("form-e2e live runner — a synthesized value reverted after the fill (#779 review)", () => {
  it("re-synthesizes a select the page reset during the settle, and still passes", async () => {
    const out = await submit({ health: DECLARED, banner: true, resetSelect: true });
    expect(out).toMatchObject({ formPresent: true, success: true, resynthesized: ["interest"] });
    expect(out).not.toHaveProperty("refilled");
    expect(posts[0]?.interest).toBe("funds");
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);
});

describe("form-e2e live runner — the marker is on the form at the click, or nothing is sent (#779 round 3)", () => {
  it("puts the marker back when re-setting a field makes the page drop it", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      resetSelect: true,
      dropMarkerOnChange: true,
    });
    expect(out).toMatchObject({ success: true, resynthesized: ["interest"] });
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("refuses to click when the page keeps removing the marker, so no unmarked probe is sent", async () => {
    const out = await submit({ health: DECLARED, banner: true, dropMarkerAlways: true });
    expect(posts).toHaveLength(0);
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toContain("testMode marker");
  }, 90_000);
});

describe("form-e2e live runner — the probe does not cause the wipe it reports (#1148)", () => {
  const PRE_HYDRATION = { delayMs: 700, marker: false };

  it("control: injecting before hydration makes the page re-mount, and the probe reports refilled", async () => {
    // Default settle on purpose: the re-mount lands ~700 ms in (or 400 ms after
    // the fills), so the settle must outlast it for the re-check to see the wipe.
    const out = await submit(
      { health: DECLARED, banner: true, hydration: PRE_HYDRATION },
      { hydrationTimeoutMs: 0 },
    );
    expect(out).toMatchObject({
      formPresent: true,
      success: true,
      refilled: true,
      hydrationUnconfirmed: true,
    });
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("waits out hydration on a site without the marker, so a page with no real mismatch is not refilled", async () => {
    // The cap must outlast PRE_HYDRATION's 700 ms delay, since this fixture
    // writes no marker: 2500 leaves 1800 ms of margin on a slow runner.
    const out = await submit(
      { health: DECLARED, banner: true, hydration: PRE_HYDRATION },
      { hydrationTimeoutMs: 2500, settleMs: FAST_SETTLE_MS },
    );
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(out).not.toHaveProperty("refilled");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
    expect(posts[0]?.email).toBe("monitor+e2e@reddoorla.com");
  }, 90_000);

  it("waits for html[data-hydrated] on a site that writes it, and no longer than that", async () => {
    const t0 = Date.now();
    const out = await submit(
      { health: DECLARED, banner: true, hydration: { delayMs: 2500, marker: true } },
      { hydrationTimeoutMs: 30_000, settleMs: FAST_SETTLE_MS },
    );
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(out).not.toHaveProperty("refilled");
  }, 90_000);

  it("still reports refilled for a real client re-render after hydration", async () => {
    // All defaults on purpose: the re-render lands 400 ms after the marker, so it
    // must fall inside the settle (the default 1200 ms) for the re-check to see it.
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        hydration: { delayMs: 300, marker: true, rerenderAfterMs: 400 },
      },
      {},
    );
    expect(out).toMatchObject({ formPresent: true, success: true, refilled: true });
    expect(out).not.toHaveProperty("hydrationUnconfirmed");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
    expect(posts[0]?.email).toBe("monitor+e2e@reddoorla.com");
  }, 90_000);
});

describe("SYNTHESIZE_REQUIRED_EXPR — only fields it can actually fill", () => {
  const synthesize = async (html: string) => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`data:text/html,${encodeURIComponent(html)}`);
      const names = (await page.evaluate(SYNTHESIZE_REQUIRED_EXPR)) as string[];
      const values = (await page.evaluate(
        "Object.fromEntries(Array.from(document.forms[0].elements).filter((e) => e.name).map((e) => [e.name, e.value]))",
      )) as Record<string, string>;
      return { names, values };
    } finally {
      await browser.close();
    }
  };

  it("does not claim a field whose type rejects the synthetic value", async () => {
    const { names } = await synthesize(
      `<form><input type="time" name="callback" required><input type="text" name="company" required></form>`,
    );
    expect(names).toEqual(["company"]);
  }, 30_000);

  it("leaves a required control inside a disabled fieldset alone", async () => {
    const { names, values } = await synthesize(
      `<form><fieldset disabled><input type="text" name="later" required></fieldset><input type="text" name="company" required></form>`,
    );
    expect(names).toEqual(["company"]);
    expect(values.later).toBe("");
  }, 30_000);

  it("fills the typed fields with values the browser accepts", async () => {
    const { names, values } = await synthesize(
      `<form><input type="url" name="site" required><input type="number" name="n" min="3" required><input type="date" name="d" required></form>`,
    );
    expect(names).toEqual(["site", "n", "d"]);
    expect(values).toEqual({ site: "https://reddoorla.com", n: "3", d: "2026-01-01" });
  }, 30_000);

  it("uses a date field's min, so a future-only date is accepted", async () => {
    const { names, values } = await synthesize(
      `<form><input type="date" name="d" min="2031-03-01" required></form>`,
    );
    expect(names).toEqual(["d"]);
    expect(values.d).toBe("2031-03-01");
  }, 30_000);

  it("cuts the synthetic text to a field's maxlength", async () => {
    const { values } = await synthesize(
      `<form><input type="text" name="company" maxlength="10" required></form>`,
    );
    expect(values.company).toHaveLength(10);
  }, 30_000);

  it("picks a real option when the selected placeholder is disabled and has no value attribute", async () => {
    const { names, values } = await synthesize(
      `<form><select name="service" required><option disabled selected>Select a service</option><option disabled>Closed</option><option>Implants</option></select></form>`,
    );
    expect(names).toEqual(["service"]);
    expect(values.service).toBe("Implants");
  }, 30_000);

  it("does not claim a field its synthetic value leaves invalid, and leaves it empty", async () => {
    const { names, values } = await synthesize(
      `<form><input type="text" name="zip" pattern="[0-9]{5}" required><input type="number" name="guests" max="0" required><input type="text" name="company" required></form>`,
    );
    expect(names).toEqual(["company"]);
    expect(values.zip).toBe("");
    expect(values.guests).toBe("");
  }, 30_000);
});

describe("form-e2e live runner — a refusal to click is retried once on a fresh load (#1737)", () => {
  /** Vida's stall was four fills each waiting out Playwright's 30 s default;
   *  half a second each finds the same nothing. */
  const NO_FIELD: RunnerOpts = { ...FAST_FAIL, fillTimeoutMs: 500 };

  it("a form gone by fill time on the first load only passes on the fresh load, and says so", async () => {
    const out = await submit({ health: DECLARED, banner: true, vanish: "once" }, NO_FIELD);
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(contactLoads).toBe(2);
    const retried = (out as { retried?: string }).retried ?? "";
    expect(retried).toContain("fills landed 0/4");
    expect(retried).toMatch(/page http:\/\/127\.0\.0\.1:\d+\/contact with 0 <form>/);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("a form gone on both loads still fails, sends nothing, and names what both saw", async () => {
    const out = await submit({ health: DECLARED, banner: true, vanish: "always" }, NO_FIELD);
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(contactLoads).toBe(2);
    expect(posts).toHaveLength(0);
    const detail = (out as { detail?: string }).detail ?? "";
    expect(detail).toContain("testMode marker missing");
    expect(detail).toContain("on a fresh load too, the first: fills landed 0/4");
    expect(detail.match(/with 0 <form>/g)).toHaveLength(2);
  }, 90_000);

  it("a fresh load that finds no form at all is a failure, not n/a", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, vanish: "always", failAfterFirstLoad: true },
      NO_FIELD,
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(posts).toHaveLength(0);
    expect((out as { detail?: string }).detail).toContain(
      "on a fresh load no contact form was found at all; the first: fills landed 0/4",
    );
  }, 90_000);

  it("never retries after the page made a same-site POST, so nothing is sent twice", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, autoSubmit: true, dropMarkerAlways: true },
      NO_FIELD,
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    // The site's own submission, which the probe cannot stop, and no second one.
    expect(posts).toHaveLength(1);
    expect(contactLoads).toBe(1);
    expect((out as { detail?: string }).detail).toContain(
      "the page may already have sent the form, so no retry",
    );
  }, 90_000);

  it("still retries when the page's only POST was an analytics beacon (#1803)", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, vanish: "once", loadBeacon: true },
      NO_FIELD,
    );
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(out).toHaveProperty("retried");
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("still retries when the page sent a tracking pixel's form to another host", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, vanish: "once", pixel: true },
      NO_FIELD,
    );
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("names the checks that threw, which a refusal used to swallow", async () => {
    const out = await submit({ health: DECLARED, banner: true, breakAfterMarker: true }, NO_FIELD);
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(posts).toHaveLength(0);
    const detail = (out as { detail?: string }).detail ?? "";
    expect(detail).toContain(
      "wipe check threw: Error: page.evaluate: Error: page script broke querySelector",
    );
    expect(detail).toContain(
      "marker check threw: Error: page.evaluate: Error: page script broke querySelector",
    );
  }, 90_000);

  it("the audit's summary names the retry on a pass", async () => {
    setFixture({ health: DECLARED, banner: true, vanish: "once" });
    clearPosts();
    const r = await formE2eAudit({
      site: { path: "", name: "fixture", deployedUrl: base },
      formRunner: await defaultFormRunner(NO_FIELD),
    });
    expect(r.status).toBe("pass");
    expect(r.summary).toContain("the first load refused to click, nothing sent (fills landed 0/4");
  }, 90_000);

  it("control: a form that stays put is not retried", async () => {
    const out = await submit({ health: DECLARED, banner: true });
    expect(out).toMatchObject({ success: true });
    expect(out).not.toHaveProperty("retried");
    expect(contactLoads).toBe(1);
  }, 90_000);
});

describe("form-e2e live runner — a probe that throws still says what it synthesized", () => {
  it("carries the synthesized names when the submit click itself fails", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        disabledSubmit: true,
        resetSelect: true,
      },
      FAST_FAIL,
    );
    expect(out).toMatchObject({
      formPresent: true,
      success: false,
      synthesized: ["company", "interest", "consent", "contactBy"],
      resynthesized: ["interest"],
    });
    expect(posts).toHaveLength(0);
  }, 90_000);
});
