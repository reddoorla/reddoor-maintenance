import { generateKeyPairSync } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { READ_PERMISSIONS, mintReadToken } from "../../src/dashboard/read-app-token.js";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const ENV = { DASHBOARD_READ_APP_ID: "123", DASHBOARD_READ_APP_KEY: privateKey };
const NOW = new Date("2026-12-26T18:00:00Z");

function mint(env: Record<string, string | undefined>, ...answers: Response[]) {
  const fetch = vi.fn(async () => answers.shift() ?? new Response("{}", { status: 500 }));
  const result = mintReadToken({
    env,
    org: "reddoorla",
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: NOW,
  });
  return { fetch, result };
}

describe("mintReadToken", () => {
  it("mints a token that can only read, whatever the App was given", async () => {
    const { fetch, result } = mint(
      ENV,
      Response.json({ id: 9 }),
      Response.json({ token: "ghs_x", expires_at: "2026-12-26T19:00:00Z" }),
    );
    expect(await result).toEqual({
      token: "ghs_x",
      expiresAt: Date.parse("2026-12-26T19:00:00Z"),
    });
    const calls = fetch.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map((c) => c[0])).toEqual([
      "https://api.github.com/orgs/reddoorla/installation",
      "https://api.github.com/app/installations/9/access_tokens",
    ]);
    expect(JSON.parse(String(calls[1]![1].body))).toEqual({ permissions: READ_PERMISSIONS });
    expect(new Set(Object.values(READ_PERMISSIONS))).toEqual(new Set(["read"]));
  });

  it("names the variable that is missing, asks GitHub nothing and never mentions GH_TOKEN", async () => {
    const { fetch, result } = mint({ GH_TOKEN: "mine", DASHBOARD_READ_APP_ID: "123" });
    await expect(result).rejects.toThrow(
      "The dashboard's read-only GitHub App is not configured: DASHBOARD_READ_APP_KEY not set in Netlify.",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [[new Response("{}", { status: 401 })], "its ID and key do not match"],
    [[new Response("{}", { status: 404 })], "is not installed on reddoorla"],
    [
      [Response.json({ id: 9 }), new Response("{}", { status: 422 })],
      "lacks a permission the page needs",
    ],
  ])("says what to fix when GitHub refuses (%#)", async (answers, message) => {
    await expect(mint(ENV, ...answers).result).rejects.toThrow(message);
  });

  it("keeps the key out of the error for a key that does not parse", async () => {
    const { result } = mint({ ...ENV, DASHBOARD_READ_APP_KEY: "not-a-key-secret" });
    const err = await result.catch((e: Error) => e);
    expect((err as Error).message).toBe(
      "DASHBOARD_READ_APP_KEY is not a valid private key: paste the whole .pem file the App page downloaded.",
    );
  });

  it.each([
    ["real line breaks", (k: string) => k],
    ["literal \\n", (k: string) => k.replace(/\n/g, "\\n")],
    ["CRLF", (k: string) => k.replace(/\n/g, "\r\n")],
    ["line breaks turned to spaces", (k: string) => k.trim().replace(/\n/g, " ")],
    ["line breaks lost", (k: string) => k.replace(/\n/g, "")],
    ["quotes around it", (k: string) => `"${k.trim()}"`],
    ["quotes and a stray space", (k: string) => `"${k.trim().replace(/\n/g, " ")} "`],
  ])("reads a key pasted with %s", async (_shape, paste) => {
    for (const type of ["pkcs1", "pkcs8"] as const) {
      const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
        type,
        format: "pem",
      }) as string;
      const { result } = mint(
        { ...ENV, DASHBOARD_READ_APP_KEY: paste(key) },
        Response.json({ id: 9 }),
        Response.json({ token: "ghs_x" }),
      );
      expect((await result).token).toBe("ghs_x");
    }
  });
});
