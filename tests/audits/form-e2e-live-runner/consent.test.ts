import { describe, it, expect } from "vitest";
import {
  liveFormServer,
  submit,
  posts,
  parsedAt,
  postedAt,
  DECLARED,
  FAST,
  FAST_FAIL,
  FAST_SETTLE_MS,
} from "./server.js";

liveFormServer();

describe("form-e2e live runner — a cookie-consent gate over the form (#1736)", () => {
  it("answers the gate with Reject, so no analytics load, and the submission passes", async () => {
    const out = await submit({ health: DECLARED, banner: true, consent: "both" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: true, consentAnswered: "Reject" });
    // Answered once: the gate fading out, inert, is not a second gate to answer.
    expect(out).not.toHaveProperty("consentUnanswered");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.cookieConsent).toBe("reject");
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("answers Accept when that is the only way past the gate", async () => {
    const out = await submit({ health: DECLARED, banner: true, consent: "acceptOnly" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: true, consentAnswered: "Accept" });
    expect(posts[0]?.cookieConsent).toBe("accept");
  }, 90_000);

  it("a gate no visitor can answer still fails, and the detail names what blocked the click", async () => {
    const out = await submit({ health: DECLARED, banner: true, consent: "none" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(posts).toHaveLength(0);
    const detail = (out as { detail?: string }).detail ?? "";
    expect(detail).toContain(
      "a cookie-consent dialog covered the page and the probe could not answer it",
    );
    expect(detail).toMatch(/intercepts pointer events/);
  }, 90_000);

  it("a gate that lands while the submit click waits is answered, and the click passes", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, lateGate: { afterMs: 1500, reload: false } },
      { ...FAST, submitTimeoutMs: 8000 },
    );
    expect(out).toMatchObject({ formPresent: true, success: true, consentAnswered: "Reject" });
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("a late gate that reloads the page on its answer never lets an unmarked form through", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, lateGate: { afterMs: 1500, reload: true } },
      { ...FAST, submitTimeoutMs: 8000 },
    );
    // The reload emptied the form; it was filled again before the click (#1800).
    expect(out).toMatchObject({ success: true, consentAnswered: "Reject" });
    expect(out).not.toHaveProperty("refilled");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ email: "monitor+e2e@reddoorla.com" });
    // Whatever the click sent after the reload, it carried the marker.
    for (const p of posts) expect(p.testMode).toBe("true");
    expect(posts.length).toBeGreaterThan(0);
  }, 90_000);

  // The gate mounts once the message is typed, so on a slow runner too it is the dry
  // run that meets it, not a fill.
  it("a reload that is still parsing is waited for, then hydration and the settle again (#1800)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        lateGate: { afterMs: 100, onTyped: true, reload: true, slowScriptMs: 1200 },
      },
      { hydrationTimeoutMs: 700, settleMs: 900, submitTimeoutMs: 8000 },
    );
    expect(out).toMatchObject({ success: true, consentAnswered: "Reject" });
    // 700 + 900 after the parse; the fixture writes no hydration marker.
    expect(postedAt - parsedAt).toBeGreaterThan(1550);
  }, 90_000);

  it("a gate already up when the fills start may reload the page: hydration is waited for again (#1800)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        lateGate: { afterMs: 50, reload: true, hydratesAfterMs: 1500 },
      },
      { hydrationTimeoutMs: 8000, settleMs: FAST_SETTLE_MS, submitTimeoutMs: 8000 },
    );
    expect(out).toMatchObject({ success: true, consentAnswered: "Reject" });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ email: "monitor+e2e@reddoorla.com", testMode: "true" });
  }, 90_000);

  it("a gate that reloads and forgets its answer is named, not reported as answered (#1800)", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, lateGate: { afterMs: 300, reload: true, forgets: true } },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ success: false, consentUnanswered: true });
    expect((out as { detail?: string }).detail).toContain("came back after it was answered");
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("does not take the consent form's own POST for the action's (#1800)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        statusFirst: true,
        consent: "form",
        postStatus: 500,
        postDelayMs: 1500,
      },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ success: false, consentAnswered: "Reject" });
    expect((out as { detail?: string }).detail).toContain("POST 500");
  }, 90_000);

  it("marks a form the site submits with form.submit(), which fires no event (#1800)", async () => {
    await submit(
      { health: DECLARED, banner: true, autoSubmit: true, native: true },
      { ...FAST_FAIL, fillTimeoutMs: 300 },
    );
    expect(String(posts[0]?.unparsed)).toContain("testMode=true");
  }, 90_000);

  it("a gate whose buttons arrive after its shell is still answered", async () => {
    const out = await submit({ health: DECLARED, banner: true, consent: "lateButtons" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: true, consentAnswered: "Reject" });
    expect(posts[0]?.cookieConsent).toBe("reject");
  }, 90_000);

  it("presses Reject all, not an accordion toggle whose name mentions necessary cookies", async () => {
    const out = await submit({ health: DECLARED, banner: true, consent: "accordion" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: true, consentAnswered: "Reject all" });
  }, 90_000);

  it("a gate whose buttons refuse the click fails without crashing the run", async () => {
    const t0 = Date.now();
    const out = await submit({ health: DECLARED, banner: true, consent: "covered" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: false, consentUnanswered: true });
    // One 5 s try at the refused button, not one per retry of the click: 9 s
    // measured, 44 s when every retry tried again.
    expect(Date.now() - t0).toBeLessThan(25_000);
    expect(posts).toHaveLength(0);
    expect((out as { detail?: string }).detail).toContain(
      "a cookie-consent dialog covered the page and the probe could not answer it",
    );
  }, 90_000);
});
