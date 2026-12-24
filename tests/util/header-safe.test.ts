import { afterEach, describe, expect, it, vi } from "vitest";
import { makeGitHubRest } from "../../src/github/gh-rest.js";
import { defaultResendClient } from "../../src/reports/send/resend.js";
import { assertHeaderSafe } from "../../src/util/header-safe.js";

/** A secret pasted with a line break is quoted whole by fetch's own error (O02-06's review). */

afterEach(() => vi.unstubAllEnvs());

const said = (f: () => unknown) => {
  try {
    f();
  } catch (err) {
    return String(err);
  }
  return "accepted";
};

describe("a secret no header can carry", () => {
  it.each(["re_SECRET\nx", "re_SECRET\rx", "re_SECRET\0x", "re_SECRET\u2028x"])(
    "%j is refused without being quoted",
    (secret) => {
      const msg = said(() => assertHeaderSafe(secret, "KEY"));
      expect(msg).toContain("KEY holds a line break");
      expect(msg).not.toContain("SECRET");
    },
  );

  it("accepts what fetch accepts, a trailing line break included", () => {
    expect(said(() => assertHeaderSafe("ghp_abc", "KEY"))).toBe("accepted");
    expect(said(() => assertHeaderSafe("ghp_abc\n", "KEY"))).toBe("accepted");
  });

  it("the Resend client names its key, not the value", () => {
    vi.stubEnv("RESEND_API_KEY", "re_SECRET\nx");
    const msg = said(() => defaultResendClient());
    expect(msg).toContain("RESEND_API_KEY holds");
    expect(msg).not.toContain("SECRET");
  });

  it("the GitHub client fails its requests, never its construction, which callers do not guard", async () => {
    const gh = makeGitHubRest({ token: "ghp_SECRET\nx" });
    const err = await gh.defaultBranch("o/r").catch(String);
    expect(err).toContain("the GitHub token holds");
    expect(err).not.toContain("SECRET");
  });
});
