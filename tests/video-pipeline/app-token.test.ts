import { describe, it, expect, vi } from "vitest";
import { generateKeyPairSync, createVerify } from "node:crypto";
import {
  appJwt,
  installationToken,
  normalizePrivateKey,
  APP_ID,
} from "../../src/video-pipeline/app-token.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const PEM8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const NOW = 1_765_000_000; // seconds

const b64urlJson = (part: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

describe("app-token: appJwt", () => {
  it("is an RS256 JWT whose signature verifies with the public half", () => {
    const jwt = appJwt({ appId: "123456", privateKey: PEM, now: NOW });
    const [h, p, s] = jwt.split(".");
    expect(b64urlJson(h!)).toEqual({ alg: "RS256", typ: "JWT" });
    const ok = createVerify("RSA-SHA256")
      .update(`${h}.${p}`)
      .verify(publicKey, Buffer.from(s!, "base64url"));
    expect(ok).toBe(true);
  });

  it("back-dates iat by 60 s and expires within 10 minutes; iss is the app id", () => {
    const jwt = appJwt({ appId: "123456", privateKey: PEM, now: NOW });
    const claims = b64urlJson(jwt.split(".")[1]!);
    expect(claims.iss).toBe("123456");
    expect(claims.iat).toBe(NOW - 60);
    expect(claims.exp as number).toBeGreaterThan(NOW);
    expect((claims.exp as number) - (claims.iat as number)).toBeLessThanOrEqual(600);
  });

  it("accepts a PKCS#8 key and a key whose newlines arrive as literal \\n", () => {
    const flat = PEM8.trim().replace(/\n/g, "\\n");
    const jwt = appJwt({ appId: "1", privateKey: flat, now: NOW });
    const [h, p, s] = jwt.split(".");
    const ok = createVerify("RSA-SHA256")
      .update(`${h}.${p}`)
      .verify(publicKey, Buffer.from(s!, "base64url"));
    expect(ok).toBe(true);
  });

  it("normalizePrivateKey leaves a real PEM alone", () => {
    expect(normalizePrivateKey(PEM)).toBe(PEM);
  });

  it("a flattened key with a real newline at the end still parses", () => {
    const flat = `${PEM.trim().replace(/\n/g, "\\n")}\n`;
    expect(() => appJwt({ appId: "1", privateKey: flat, now: NOW })).not.toThrow();
  });

  it("an older client id with a dot is an App id", () => {
    expect(APP_ID.test("Iv1.8a61f9b3a7aba766")).toBe(true);
    expect(APP_ID.test("Iv23liAbC123")).toBe(true);
    expect(APP_ID.test("123456")).toBe(true);
    expect(APP_ID.test("12 3")).toBe(false);
    expect(APP_ID.test(".")).toBe(false);
    expect(APP_ID.test("1.2")).toBe(false);
  });
});

type Call = { url: string; method: string; auth: string; body?: unknown };

function fakeGitHub(
  over: { lookup?: () => Response; mint?: () => Response; installationId?: number } = {},
) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? "GET",
      auth: headers.get("authorization") ?? "",
      ...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}),
    });
    if (url.endsWith("/installation")) {
      return over.lookup
        ? over.lookup()
        : new Response(JSON.stringify({ id: over.installationId ?? 4242 }), { status: 200 });
    }
    if (url.includes("/access_tokens")) {
      return over.mint
        ? over.mint()
        : new Response(JSON.stringify({ token: "ghs_minted" }), { status: 201 });
    }
    return new Response(null, { status: 404 });
  });
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}

describe("app-token: installationToken", () => {
  it("looks up the repo's installation, then mints a token narrowed to that repo and actions: write", async () => {
    const gh = fakeGitHub({ installationId: 777 });
    const token = await installationToken({
      repo: "reddoorla/reddoor-website",
      appId: "123456",
      privateKey: PEM,
      fetch: gh.fetch,
      now: NOW,
    });
    expect(token).toBe("ghs_minted");
    expect(gh.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://api.github.com/repos/reddoorla/reddoor-website/installation",
      "POST https://api.github.com/app/installations/777/access_tokens",
    ]);
    expect(gh.calls[1]!.body).toEqual({
      repositories: ["reddoor-website"],
      permissions: { actions: "write" },
    });
    // Both calls carry the App's JWT, which verifies with the public half.
    for (const c of gh.calls) {
      const jwt = c.auth.replace(/^Bearer /, "");
      const [h, p, s] = jwt.split(".");
      expect(
        createVerify("RSA-SHA256")
          .update(`${h}.${p}`)
          .verify(publicKey, Buffer.from(s!, "base64url")),
      ).toBe(true);
    }
  });

  it("uses whatever installation id the lookup returns", async () => {
    const gh = fakeGitHub({ installationId: 31337 });
    await installationToken({
      repo: "reddoorla/other-site",
      appId: "1",
      privateKey: PEM,
      fetch: gh.fetch,
      now: NOW,
    });
    expect(gh.calls[1]!.url).toBe("https://api.github.com/app/installations/31337/access_tokens");
    expect(gh.calls[1]!.body).toMatchObject({ repositories: ["other-site"] });
  });

  it("a repo the App is not installed on throws naming the repo, and mints nothing", async () => {
    const gh = fakeGitHub({
      lookup: () => new Response('{"message":"Not Found"}', { status: 404 }),
    });
    await expect(
      installationToken({
        repo: "reddoorla/x",
        appId: "1",
        privateKey: PEM,
        fetch: gh.fetch,
        now: NOW,
      }),
    ).rejects.toThrow(/not installed on reddoorla\/x.*HTTP 404/);
    expect(gh.calls).toHaveLength(1);
  });

  it("a refused mint throws with the status, and never the key or the JWT", async () => {
    const gh = fakeGitHub({
      mint: () => new Response('{"message":"permissions not granted"}', { status: 422 }),
    });
    const err = (await installationToken({
      repo: "reddoorla/x",
      appId: "1",
      privateKey: PEM,
      fetch: gh.fetch,
      now: NOW,
    }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/HTTP 422/);
    const jwt = gh.calls[0]!.auth.replace(/^Bearer /, "");
    expect(err.message).not.toContain(jwt);
    expect(err.message).not.toContain("PRIVATE KEY");
  });

  it("a mint answer with no token throws", async () => {
    const gh = fakeGitHub({ mint: () => new Response("{}", { status: 201 }) });
    await expect(
      installationToken({
        repo: "reddoorla/x",
        appId: "1",
        privateKey: PEM,
        fetch: gh.fetch,
        now: NOW,
      }),
    ).rejects.toThrow(/no token/);
  });

  it("a bad repo name throws before any fetch", async () => {
    const gh = fakeGitHub();
    await expect(
      installationToken({
        repo: "../evil",
        appId: "1",
        privateKey: PEM,
        fetch: gh.fetch,
        now: NOW,
      }),
    ).rejects.toThrow(/bad repo/);
    expect(gh.calls).toHaveLength(0);
  });
});
