import { describe, it, expect } from "vitest";
import { defaultFormRunner, formE2eAudit } from "../../../src/audits/form-e2e.js";
import {
  liveFormServer,
  submit,
  base,
  posts,
  healthReads,
  setFixture,
  clearPosts,
  clearHealthReads,
  useRunner,
  DECLARED,
  FAST,
  FAST_FAIL,
} from "./server.js";

liveFormServer();

describe("form-e2e live runner — positive control", () => {
  it("passes a known-good form whose required set goes beyond name/email/phone/message", async () => {
    const out = await submit({ health: DECLARED, banner: true });
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("delivers the testMode marker with the submission", async () => {
    await submit({ health: DECLARED, banner: true });
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("scores the same audit a pass end to end", async () => {
    setFixture({ health: DECLARED, banner: true });
    clearPosts();
    const r = await formE2eAudit({
      site: { path: "", name: "fixture", deployedUrl: base },
      formRunner: await defaultFormRunner(FAST),
    });
    expect(r.status).toBe("pass");
    expect((r.details as { ok?: string }).ok).toBe("pass");
  }, 90_000);
});

describe("form-e2e live runner — required fields outside the standard fill set (#779)", () => {
  it("picks the first real option of a required select, skipping placeholders and disabled ones", async () => {
    await submit({ health: DECLARED, banner: true });
    expect(posts[0]?.interest).toBe("funds");
  }, 90_000);

  it("fills a required text input, a required checkbox and one radio of a required group", async () => {
    await submit({ health: DECLARED, banner: true });
    expect(typeof posts[0]?.company).toBe("string");
    expect(String(posts[0]?.company).trim()).not.toBe("");
    expect(posts[0]?.consent).toBe(true);
    expect(posts[0]?.contactBy).toBe("email");
  }, 90_000);

  it("leaves optional fields and the honeypot alone", async () => {
    await submit({ health: DECLARED, banner: true });
    expect(posts[0]?.honeypot).toBe("");
    expect(posts[0]).not.toHaveProperty("nickname");
    expect(posts[0]).not.toHaveProperty("budget");
  }, 90_000);

  it("keeps the standard values for the standard fields", async () => {
    await submit({ health: DECLARED, banner: true });
    expect(posts[0]?.email).toBe("monitor+e2e@reddoorla.com");
    expect(posts[0]?.message).toBe("Synthetic end-to-end health check — please ignore.");
  }, 90_000);

  it("names the fields it synthesized, so a pass says what the probe chose", async () => {
    const out = await submit({ health: DECLARED, banner: true });
    expect(out).toMatchObject({ synthesized: ["company", "interest", "consent", "contactBy"] });
    expect(out).not.toHaveProperty("resynthesized");
  }, 90_000);
});

describe("form-e2e live runner — the verdict is the POST, not the banner (#1610)", () => {
  it("fails a POST that returned 500 even though the status region showed", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      postStatus: 500,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but the submission failed — POST 500 \{"error":"ingest failed"\}/,
    );
    // The POST answered before the region showed, so the detail says nothing of "after".
    expect((out as { detail?: string }).detail).not.toMatch(/after the status/);
  });

  it("scores that run as not passing end to end", async () => {
    setFixture({ health: DECLARED, banner: true, postStatus: 500, statusOnError: true });
    clearPosts();
    const runner = useRunner(await defaultFormRunner(FAST));
    const r = await formE2eAudit({
      site: { name: "fixture", path: "/x", deployedUrl: base },
      formRunner: runner,
    });
    expect(r.status).not.toBe("pass");
    expect((r.details as { ok?: string }).ok).toBe("fail");
  });

  it.each([400, 422, 503])("a %i the page reports in the status region fails", async (code) => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      postStatus: code,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toContain(`POST ${code}`);
  });

  it.each(["urlencoded", "multipart", "file"] as const)(
    "a %s action POST is the one read: its 500 behind the status region fails",
    async (encoding) => {
      // The fleet's own encodings: use:enhance posts URL-encoded, a FormData fetch
      // multipart, and an attachment makes Playwright's postData() null.
      const out = await submit({
        health: DECLARED,
        banner: true,
        encoding,
        beaconStatus: 200,
        postStatus: 500,
        statusOnError: true,
      });
      expect(out).toMatchObject({ formPresent: true, success: false });
      expect((out as { detail?: string }).detail).toContain("POST 500");
    },
  );

  it("a URL-encoded SvelteKit fail() inside a 200 fails", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      encoding: "urlencoded",
      kitFailure: true,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
  });

  it("a native form whose action answers 303 to a thanks page passes", async () => {
    // A redirect response has no body to read; that must not turn a pass into a throw.
    const out = await submit({ health: DECLARED, banner: true, native: true });
    expect(out).toMatchObject({ formPresent: true, success: true });
  });

  it("a SvelteKit action's fail() inside a 200 fails", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      kitFailure: true,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but the submission failed — POST 200 \{"type":"failure","status":502/,
    );
  });

  // #1669 (A14). The body is read for every status below 400, not only 200: a 201
  // whose body is a kit failure fails too, and a plain 201 still passes.
  it("a SvelteKit fail() inside a 201 fails", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      postStatus: 201,
      kitFailure: true,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but the submission failed — POST 201 \{"type":"failure","status":502/,
    );
  });

  it("control: a 201 POST with an ordinary body and the thanks banner passes", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      postStatus: 201,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: true });
  });

  it("the region shown before the POST: a 500 that answers 800 ms later still fails", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      statusFirst: true,
      postDelayMs: 800,
      postStatus: 500,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
  });

  it("a POST still pending 10 s after the region showed is waited for, and passes once it answers", async () => {
    // #1668 changed this test's meaning: it pinned a 2 s settle that ended the wait
    // and passed on the region alone. The verdict is now the POST's answer, so the
    // run takes the POST's 10 s, under the 30 s submit cap.
    const started = Date.now();
    const out = await submit({
      health: DECLARED,
      banner: true,
      statusFirst: true,
      postDelayMs: 10_000,
    });
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 30_000);

  it("a same-site beacon that 404s first does not fail a form whose action succeeded", async () => {
    const out = await submit({ health: DECLARED, banner: true, beaconStatus: 404 });
    expect(out).toMatchObject({ formPresent: true, success: true });
  });

  it("a same-site beacon that answers 200 first does not hide the action's 500", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      beaconStatus: 200,
      postStatus: 500,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toContain("POST 500");
  });

  it("control: a 200 POST with the thanks banner still passes", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      postStatus: 200,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: true });
  });
});

describe("form-e2e live runner — the instrument can fail, and the interlock holds", () => {
  it("reports a failure when the success banner never appears", async () => {
    const out = await submit({ health: DECLARED, banner: false, resetSelect: true }, FAST_FAIL);
    expect(out).toMatchObject({
      formPresent: true,
      success: false,
      synthesized: ["company", "interest", "consent", "contactBy"],
      resynthesized: ["interest"],
    });
    // A banner that never showed keeps its own diagnosis, not "the status region showed".
    expect((out as { detail?: string }).detail).toMatch(/^no success banner after submit — /);
  }, 90_000);

  it("submits NOTHING to a site whose /health does not declare forms.testMode", async () => {
    const out = await submit({ health: { ok: true, forms: { turnstile: false } }, banner: true });
    expect(out).toEqual({ testModeUndeclared: true });
    expect(posts).toHaveLength(0);
  }, 90_000);

  // P1-68: an unreadable /health refuses the submit like an undeclared one, but says so.
  it("submits NOTHING when /health answers 503, and names the status", async () => {
    clearHealthReads();
    const out = await submit({ health: DECLARED, healthStatus: 503, banner: true });
    expect(out).toEqual({ testModeUndeclared: true, healthUnreadable: "HTTP 503" });
    expect(healthReads).toBe(2);
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("submits NOTHING when /health declares testMode:false explicitly", async () => {
    const out = await submit({
      health: { ok: true, forms: { testMode: false, turnstile: false } },
      banner: true,
    });
    expect(out).toEqual({ testModeUndeclared: true });
    expect(posts).toHaveLength(0);
  }, 90_000);
});
