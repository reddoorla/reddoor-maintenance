import { describe, it, expect } from "vitest";
import { liveFormServer, submit, posts, DECLARED, FAST_FAIL } from "./server.js";

liveFormServer();

describe("form-e2e live runner — a pass needs the marker POST to have answered (#1668)", () => {
  it("the region shown first: a 500 at 2.5 s fails, and says it came after the status showed", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      statusFirst: true,
      postDelayMs: 2_500,
      postStatus: 500,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but the submission failed — POST 500 .*; it answered after the status showed/,
    );
  }, 20_000);

  it("an error in the status region with no POST fails, and says no POST was sent", async () => {
    const out = await submit({ health: DECLARED, banner: true, clientError: true }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(posts).toHaveLength(0);
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but no POST was sent — no same-site POST: the submission never left the page/,
    );
  }, 20_000);

  it("a bodyless same-site keepalive is not taken for the action: an error with no POST still fails", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, clientError: true, beaconStatus: 200 },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but no POST was sent — /,
    );
  }, 20_000);

  it("judges the answer a 308 leads to, not the 308 (#1817)", async () => {
    const good = await submit({ health: DECLARED, banner: true, redirectPost: "same" });
    expect(good).toMatchObject({ success: true });
    const bad = await submit(
      {
        health: DECLARED,
        banner: true,
        statusOnError: true,
        redirectPost: "same",
        postStatus: 500,
      },
      FAST_FAIL,
    );
    expect(bad).toMatchObject({ success: false });
    expect((bad as { detail?: string }).detail).toContain("POST 500");
  }, 90_000);

  // A native form: for a fetch, Chromium drops the refused hop from its events in about
  // four runs of ten, so the host is not always known.
  it("names the host a 308 sent the POST to (#1817)", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, native: true, redirectPost: "other" },
      FAST_FAIL,
    );
    expect((out as { detail?: string }).detail).toMatch(/the marked POST went to localhost:/);
  }, 90_000);

  it("does not say the answer came late when the status region was always showing (#1818)", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, statusVisible: true, postStatus: 500, postDelayMs: 600 },
      FAST_FAIL,
    );
    expect((out as { detail?: string }).detail).toContain("POST 500");
    expect((out as { detail?: string }).detail).not.toContain("answered after the status showed");
  }, 90_000);

  it("a native multipart form with a file field passes (#1819)", async () => {
    const out = await submit({ health: DECLARED, banner: true, native: true, encoding: "file" });
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("no banner and a POST that never answers: says it was sent (#1819)", async () => {
    const out = await submit({ health: DECLARED, banner: false, postDelayMs: 10_000 }, FAST_FAIL);
    expect((out as { detail?: string }).detail).toContain(
      "no success banner after submit — the POST was sent but got no answer",
    );
  }, 90_000);

  it("a file upload beside a form with no file field is not the action (#1820)", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, clientError: true, upload: true },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ success: false });
    expect((out as { detail?: string }).detail).toContain("no POST was sent");
  }, 90_000);

  it("an unanswered POST is not blamed on a copy the page sent to another host", async () => {
    const out = await submit(
      { health: DECLARED, banner: false, postDelayMs: 10_000, copyTo: true },
      FAST_FAIL,
    );
    expect((out as { detail?: string }).detail).toContain("the POST was sent but got no answer");
  }, 90_000);

  it("a marked POST to another host fails, and the detail names that host", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, statusFirst: true, offHost: true },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but its POST went to another host — no same-site POST: the marked POST went to localhost:\d+, not the probed site/,
    );
  }, 20_000);

  it("the region shown first: a 200 at 2.5 s passes once it answers", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      statusFirst: true,
      postDelayMs: 2_500,
    });
    expect(out).toMatchObject({ formPresent: true, success: true });
  }, 20_000);

  it("a marker POST that never answers within the cap fails, and says it got no answer", async () => {
    const started = Date.now();
    const out = await submit(
      { health: DECLARED, banner: true, statusFirst: true, postDelayMs: 10_000 },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but its POST never answered — the POST was sent but got no answer/,
    );
    // Capped by submitTimeoutMs (3 s here), not the 10 s the POST takes; the clock
    // includes the launch and the fills, so the bound leaves room on a loaded runner.
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 20_000);
});
