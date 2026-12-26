import { describe, it, expect, vi } from "vitest";
import { ingestSubmission, type IngestDeps } from "../../src/forms/ingest.js";
import type { TurnstileOutcome, TurnstileVerification } from "../../src/forms/turnstile.js";
import type { WebsiteRow } from "../../src/fleet/site-row.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";
import { makeSubmissionRow } from "../_helpers/submission-row.js";

// #2027: reddoorla.com sends a Meta `Lead` once ingest accepts an application, and
// "accepted" said nothing about whether ingest had filed it as spam. The site's
// server now gets the verdict, and only when there is one.

function deps(site: Partial<WebsiteRow> = {}, over: Partial<IngestDeps> = {}): IngestDeps {
  return {
    getWebsiteBySlug: async () =>
      makeWebsiteRow({ url: "https://reddoorla.com", requireTurnstile: true, ...site }),
    createSubmission: async (input) =>
      makeSubmissionRow({ id: "recSUB", status: input.status ?? "new" }),
    notify: vi.fn().mockResolvedValue({ status: "sent", messageId: "m" }),
    stampNotified: vi.fn().mockResolvedValue(undefined),
    now: () => new Date("2026-12-26T17:00:00.000Z"),
    ...over,
  };
}
const BODY = { formType: "contact", name: "Jo", email: "jo@x.com", message: "Hello there" };
const verdict = async (
  turnstile: TurnstileOutcome | TurnstileVerification,
  site?: Partial<WebsiteRow>,
  over?: Partial<IngestDeps>,
  body: Record<string, unknown> = BODY,
) => {
  const r = await ingestSubmission(deps(site, over), "reddoor", body, turnstile);
  expect(r.status).toBe("accepted");
  return r.status === "accepted" ? r.verdict : undefined;
};

describe("ingestSubmission returns its spam and Turnstile verdict (#2027)", () => {
  it.each<[string, TurnstileOutcome | TurnstileVerification, Partial<WebsiteRow>, object]>([
    ["a token that passed", "pass", {}, { spam: false, turnstile: true }],
    [
      "a token solved on the site's own host",
      { outcome: "pass", hostname: "www.reddoorla.com" },
      {},
      { spam: false, turnstile: true },
    ],
    ["a forged token", "fail", {}, { spam: true, turnstile: false }],
    ["no token", "absent", {}, { spam: true, turnstile: false }],
    ["a token nobody could verify", "unverifiable", {}, { spam: false, turnstile: false }],
    [
      "a token solved on another host",
      { outcome: "pass", hostname: "farm.example" },
      {},
      { spam: true, turnstile: false },
    ],
    [
      "a foreign-host token on an ungated site",
      { outcome: "pass", hostname: "farm.example" },
      { requireTurnstile: false },
      { spam: false, turnstile: false },
    ],
  ])("%s", async (_label, turnstile, site, expected) => {
    expect(await verdict(turnstile, site)).toEqual(expected);
  });

  it("says spam when the classifier does, though the token passed", async () => {
    const classifySpam = () => ({ score: 100, reasons: ["links:9"] });
    expect(await verdict("pass", {}, { classifySpam })).toEqual({ spam: true, turnstile: true });
  });

  it("carries the verdict when the tail is deferred, as production runs it", async () => {
    expect(await verdict("pass", {}, { defer: () => {} })).toEqual({
      spam: false,
      turnstile: true,
    });
  });

  it("gives none for a probe or a dead-lettered lead: nothing was judged", async () => {
    expect(await verdict("pass", {}, {}, { ...BODY, testMode: true })).toBeUndefined();
    const down: Partial<IngestDeps> = {
      getWebsiteBySlug: async () => {
        throw new Error("store down");
      },
      deadLetter: async () => ({ id: "dl_1" }),
    };
    expect(await verdict("pass", {}, down)).toBeUndefined();
  });
});
