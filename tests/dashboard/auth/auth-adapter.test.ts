import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Context } from "@netlify/functions";

// Only the two network-touching functions are stubbed; PKCE, the authorize-URL
// builder and the endpoint constants stay real, so this exercises the actual
// URL the operator would be sent to.
// This project serves an imported stylesheet as an empty string, so the token sheet is stood in.
vi.mock("../../../cockpit/src/lib/tokens.css?inline", () => ({
  default: ":root { --ground: #fefefe; }",
}));
vi.mock("../../../src/dashboard/auth/google.js", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    exchangeCodeForTokens: vi.fn(async () => ({ ok: true, accessToken: "at-1" })),
    fetchVerifiedEmail: vi.fn(async () => ({ ok: true, email: "tim@reddoorla.com" })),
  };
});

import { exchangeCodeForTokens, fetchVerifiedEmail } from "../../../src/dashboard/auth/google.js";
import { mintOAuthState, STATE_COOKIE } from "../../../src/dashboard/auth/oauth-state.js";
import { SESSION_COOKIE, verifySession } from "../../../src/dashboard/auth/session.js";
import authFn from "../../../cockpit/src/lib/server/endpoints/auth.js";

const exchangeMock = vi.mocked(exchangeCodeForTokens);
const emailMock = vi.mocked(fetchVerifiedEmail);

const SECRET = "session-secret";
const ORIGINAL_ENV = { ...process.env };
const ctx = {} as unknown as Context;

function get(url: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { method: "GET", headers });
}

/** Every Set-Cookie on a response, since sign-in sets two at once. */
function cookies(res: Response): string[] {
  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  return getSetCookie ? getSetCookie.call(res.headers) : [res.headers.get("set-cookie") ?? ""];
}

function cookieFor(res: Response, name: string): string | undefined {
  return cookies(res).find((c) => c.startsWith(`${name}=`));
}

function googleConfigured() {
  process.env.DASHBOARD_SESSION_SECRET = SECRET;
  process.env.DASHBOARD_ALLOWED_EMAILS = "tucker@reddoorla.com,tim@reddoorla.com";
  process.env.GOOGLE_OAUTH_CLIENT_ID = "client-123";
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = "client-secret";
  process.env.DASHBOARD_BASE_URL = "https://dash.reddoor.test";
}

beforeEach(() => {
  for (const key of [
    "DASHBOARD_SESSION_SECRET",
    "DASHBOARD_ALLOWED_EMAILS",
    "GOOGLE_OAUTH_CLIENT_ID",
    "GOOGLE_OAUTH_CLIENT_SECRET",
    "DASHBOARD_PASSWORD",
    "DASHBOARD_BASE_URL",
  ]) {
    delete process.env[key];
  }
  exchangeMock.mockResolvedValue({ ok: true, accessToken: "at-1" });
  emailMock.mockResolvedValue({ ok: true, email: "tim@reddoorla.com" });
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.clearAllMocks();
});

describe("GET /auth/login — the page", () => {
  it("renders a Google sign-in link", async () => {
    googleConfigured();
    const res = await authFn(get("https://dash.reddoor.test/auth/login"), ctx);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Sign in with Google");
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
  });

  it("carries the cockpit's token sheet, which every colour on the page reads (#1829)", async () => {
    googleConfigured();
    const body = await (await authFn(get("https://dash.reddoor.test/auth/login"), ctx)).text();
    expect(body).toContain(":root { --ground: #fefefe; }");
  });

  it("is never cached or indexed", async () => {
    googleConfigured();
    const res = await authFn(get("https://dash.reddoor.test/auth/login"), ctx);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toMatch(/noindex/);
  });

  it("offers the shared-password route only when DASHBOARD_PASSWORD is set", async () => {
    googleConfigured();
    expect(
      await (await authFn(get("https://dash.reddoor.test/auth/login"), ctx)).text(),
    ).not.toContain("/auth/basic");

    process.env.DASHBOARD_PASSWORD = "shared";
    expect(await (await authFn(get("https://dash.reddoor.test/auth/login"), ctx)).text()).toContain(
      "/auth/basic",
    );
  });

  it("explains a refusal on ?denied=1 and offers a different account", async () => {
    googleConfigured();
    const body = await (
      await authFn(get("https://dash.reddoor.test/auth/login?denied=1"), ctx)
    ).text();
    expect(body).toContain("not on the cockpit's list");
    expect(body).toContain("switch=1");
  });

  it("maps a known error code to its message", async () => {
    googleConfigured();
    const body = await (
      await authFn(get("https://dash.reddoor.test/auth/login?error=state"), ctx)
    ).text();
    expect(body).toContain("expired or was already used");
  });
});

describe("GET /auth/login on the old netlify.app host (P1-122)", () => {
  // The state cookie is set on the host the flow starts on, and Google returns
  // to the redirect URI on DASHBOARD_BASE_URL's host. Started on the old host,
  // the callback would never see the cookie and fail with error=state, so the
  // login page hops to the canonical host first.
  const LEGACY = "reddoor-maintenance.netlify.app";
  const OLD = `https://${LEGACY}`;

  it("hops to the canonical host, keeping the query, before any cookie is set", async () => {
    googleConfigured();
    process.env.DASHBOARD_BASE_URL = "https://dashboard.reddoorla.com";
    const res = await authFn(get(`${OLD}/auth/login?start=1&returnTo=%2Ffleet`), ctx);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://dashboard.reddoorla.com/auth/login?start=1&returnTo=%2Ffleet",
    );
    expect(cookieFor(res, STATE_COOKIE)).toBeUndefined();
  });

  it("hops the plain login page too", async () => {
    googleConfigured();
    process.env.DASHBOARD_BASE_URL = "https://dashboard.reddoorla.com";
    const res = await authFn(get(`${OLD}/auth/login`), ctx);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://dashboard.reddoorla.com/auth/login");
  });

  it("serves the page in place while the old host is still the canonical one", async () => {
    googleConfigured();
    process.env.DASHBOARD_BASE_URL = OLD;
    const res = await authFn(get(`${OLD}/auth/login`), ctx);
    expect(res.status).toBe(200);
  });

  it("leaves a deploy preview's own host alone (it signs in with the shared password)", async () => {
    googleConfigured();
    process.env.DASHBOARD_BASE_URL = "https://dashboard.reddoorla.com";
    const res = await authFn(
      get("https://deploy-preview-12--reddoor-maintenance.netlify.app/auth/login"),
      ctx,
    );
    expect(res.status).toBe(200);
  });

  it("hops with DASHBOARD_BASE_URL unset, as on production today (the code default)", async () => {
    googleConfigured();
    delete process.env.DASHBOARD_BASE_URL;
    const res = await authFn(get(`${OLD}/auth/login?start=1`), ctx);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://dashboard.reddoorla.com/auth/login?start=1");
  });

  it("hops the other way while the old host is still canonical", async () => {
    googleConfigured();
    process.env.DASHBOARD_BASE_URL = OLD;
    const res = await authFn(get("https://dashboard.reddoorla.com/auth/login?start=1"), ctx);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${OLD}/auth/login?start=1`);
    expect(cookieFor(res, STATE_COOKIE)).toBeUndefined();
  });

  it("hops only when the Host header and req.url agree, so it can never loop", async () => {
    googleConfigured();
    process.env.DASHBOARD_BASE_URL = "https://dashboard.reddoorla.com";
    // Arrived on the custom domain although req.url names the netlify.app host:
    // hopping on either one alone would redirect the canonical host to itself.
    const mixedA = await authFn(get(`${OLD}/auth/login`, { host: "dashboard.reddoorla.com" }), ctx);
    expect(mixedA.status).toBe(200);
    const mixedB = await authFn(
      get("https://dashboard.reddoorla.com/auth/login", { host: LEGACY }),
      ctx,
    );
    expect(mixedB.status).toBe(200);
    // Agreeing, with the port and case a Host header can carry: hop.
    const agreed = await authFn(
      get(`${OLD}/auth/login`, { host: "REDDOOR-MAINTENANCE.NETLIFY.APP:443" }),
      ctx,
    );
    expect(agreed.status).toBe(302);
    expect(agreed.headers.get("location")).toBe("https://dashboard.reddoorla.com/auth/login");
  });

  it("renders the page when DASHBOARD_BASE_URL does not parse, rather than a 502", async () => {
    googleConfigured();
    for (const bad of ["dashboard.reddoorla.com", "dashboard.reddoorla.com:443"]) {
      process.env.DASHBOARD_BASE_URL = bad;
      const res = await authFn(get(`${OLD}/auth/login`), ctx);
      expect(res.status, bad).toBe(200);
    }
  });

  it("never hops to a host outside the cockpit's two", async () => {
    googleConfigured();
    process.env.DASHBOARD_BASE_URL = "https://elsewhere.example.com";
    const res = await authFn(get(`${OLD}/auth/login`), ctx);
    expect(res.status).toBe(200);
  });

  it("does not hop the callback, which must answer where Google sends it", async () => {
    googleConfigured();
    process.env.DASHBOARD_BASE_URL = "https://dashboard.reddoorla.com";
    const res = await authFn(get(`${OLD}/auth/callback?state=x&code=y`), ctx);
    expect(res.headers.get("location")).toBe("/auth/login?error=state");
  });
});

describe("GET /auth/login?start=1 — beginning the flow", () => {
  it("redirects to Google with PKCE and sets the state cookie", async () => {
    googleConfigured();
    const res = await authFn(
      get("https://dash.reddoor.test/auth/login?start=1&returnTo=%2Faudits"),
      ctx,
    );
    expect(res.status).toBe(302);

    const target = new URL(res.headers.get("location")!);
    expect(target.host).toBe("accounts.google.com");
    expect(target.searchParams.get("client_id")).toBe("client-123");
    expect(target.searchParams.get("code_challenge_method")).toBe("S256");
    expect(target.searchParams.get("redirect_uri")).toBe("https://dash.reddoor.test/auth/callback");
    expect(target.searchParams.get("prompt")).toBeNull();

    const state = cookieFor(res, STATE_COOKIE);
    expect(state).toBeDefined();
    expect(state).toContain("Path=/auth");
    expect(state).toContain("HttpOnly");
  });

  it("forces the account chooser only on the switch path", async () => {
    googleConfigured();
    const res = await authFn(get("https://dash.reddoor.test/auth/login?switch=1"), ctx);
    const target = new URL(res.headers.get("location")!);
    expect(target.searchParams.get("prompt")).toBe("select_account");
  });

  it("falls back to the page with ?error=config when Google is not configured", async () => {
    // Preview-shaped deploy: shared password only. Must not 503 — the login
    // page still has to render so the shared-password link is reachable.
    process.env.DASHBOARD_PASSWORD = "shared";
    const res = await authFn(get("https://dash.reddoor.test/auth/login?start=1"), ctx);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/auth/login?error=config");
  });
});

describe("GET /auth/callback", () => {
  function stateCookie(returnTo = "/audits", state = "st4te") {
    const token = mintOAuthState({ state, verifier: "v3rifier", returnTo }, SECRET, new Date());
    return { cookie: `${STATE_COOKIE}=${encodeURIComponent(token)}` };
  }

  it("signs in an allowlisted operator and returns them to where they were going", async () => {
    googleConfigured();
    const res = await authFn(
      get("https://dash.reddoor.test/auth/callback?code=abc&state=st4te", stateCookie()),
      ctx,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/audits");

    const session = cookieFor(res, SESSION_COOKIE);
    expect(session).toBeDefined();
    const token = decodeURIComponent(session!.split(";")[0]!.split("=")[1]!);
    expect(verifySession(token, SECRET, new Date())?.email).toBe("tim@reddoorla.com");

    // The exchange got the verifier out of the signed cookie, not the query.
    expect(exchangeMock).toHaveBeenCalledWith(expect.objectContaining({ verifier: "v3rifier" }));
  });

  it("clears the state cookie on success — it must not outlive its attempt", async () => {
    googleConfigured();
    const res = await authFn(
      get("https://dash.reddoor.test/auth/callback?code=abc&state=st4te", stateCookie()),
      ctx,
    );
    expect(cookieFor(res, STATE_COOKIE)).toContain("Max-Age=0");
  });

  it("refuses a state that does not match the cookie, and issues no session", async () => {
    googleConfigured();
    const res = await authFn(
      get("https://dash.reddoor.test/auth/callback?code=abc&state=WRONG", stateCookie()),
      ctx,
    );
    expect(res.headers.get("location")).toBe("/auth/login?error=state");
    expect(cookieFor(res, SESSION_COOKIE)).toBeUndefined();
    expect(cookieFor(res, STATE_COOKIE)).toContain("Max-Age=0");
    expect(exchangeMock).not.toHaveBeenCalled();
  });

  it("refuses a callback with no state cookie at all", async () => {
    googleConfigured();
    const res = await authFn(
      get("https://dash.reddoor.test/auth/callback?code=abc&state=st4te"),
      ctx,
    );
    expect(res.headers.get("location")).toBe("/auth/login?error=state");
    expect(exchangeMock).not.toHaveBeenCalled();
  });

  it("sends a non-allowlisted address to ?denied=1 without a session", async () => {
    googleConfigured();
    emailMock.mockResolvedValue({ ok: true, email: "attacker@evil.com" });
    const res = await authFn(
      get("https://dash.reddoor.test/auth/callback?code=abc&state=st4te", stateCookie()),
      ctx,
    );
    expect(res.headers.get("location")).toBe("/auth/login?denied=1");
    expect(cookieFor(res, SESSION_COOKIE)).toBeUndefined();
  });

  it("reports an unverified Google address distinctly", async () => {
    googleConfigured();
    emailMock.mockResolvedValue({
      ok: false,
      error: "google reports this address as unverified",
    });
    const res = await authFn(
      get("https://dash.reddoor.test/auth/callback?code=abc&state=st4te", stateCookie()),
      ctx,
    );
    expect(res.headers.get("location")).toBe("/auth/login?error=unverified");
  });

  it("treats a failed exchange as a retryable error, not a sign-in", async () => {
    googleConfigured();
    exchangeMock.mockResolvedValue({ ok: false, error: "token endpoint 400: invalid_grant" });
    const res = await authFn(
      get("https://dash.reddoor.test/auth/callback?code=abc&state=st4te", stateCookie()),
      ctx,
    );
    expect(res.headers.get("location")).toBe("/auth/login?error=exchange");
    expect(cookieFor(res, SESSION_COOKIE)).toBeUndefined();
  });

  it("treats a cancelled sign-in as a plain return to the login page, not an error", async () => {
    googleConfigured();
    const res = await authFn(
      get("https://dash.reddoor.test/auth/callback?error=access_denied", stateCookie()),
      ctx,
    );
    expect(res.headers.get("location")).toBe("/auth/login");
  });

  it("sanitises a returnTo smuggled into the state cookie", async () => {
    googleConfigured();
    const res = await authFn(
      get(
        "https://dash.reddoor.test/auth/callback?code=abc&state=st4te",
        stateCookie("//evil.com"),
      ),
      ctx,
    );
    expect(res.headers.get("location")).toBe("/"); // P1-78g: the sign-in default is the overview again
  });
});

describe("GET /auth/logout", () => {
  it("clears the session and returns to the login page", async () => {
    googleConfigured();
    const res = await authFn(get("https://dash.reddoor.test/auth/logout"), ctx);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/auth/login");
    expect(cookieFor(res, SESSION_COOKIE)).toContain("Max-Age=0");
  });
});

describe("GET /auth/basic", () => {
  it("challenges when no credential is supplied", async () => {
    googleConfigured();
    process.env.DASHBOARD_PASSWORD = "shared";
    const res = await authFn(get("https://dash.reddoor.test/auth/basic"), ctx);
    expect(res.status).toBe(401);
    // The one place a challenge is ever sent — deliberately, so the browser
    // will offer the cached credential to the rest of the site afterwards.
    expect(res.headers.get("www-authenticate")).toMatch(/Basic realm="Reddoor fleet"/);
  });

  it("redirects to a safe returnTo once the password validates", async () => {
    googleConfigured();
    process.env.DASHBOARD_PASSWORD = "shared";
    const authHeader = `Basic ${Buffer.from("op:shared", "utf-8").toString("base64")}`;
    const res = await authFn(
      get("https://dash.reddoor.test/auth/basic?returnTo=%2Fsubmissions", {
        authorization: authHeader,
      }),
      ctx,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/submissions");
  });

  it("refuses an open redirect through returnTo", async () => {
    googleConfigured();
    process.env.DASHBOARD_PASSWORD = "shared";
    const authHeader = `Basic ${Buffer.from("op:shared", "utf-8").toString("base64")}`;
    const res = await authFn(
      get("https://dash.reddoor.test/auth/basic?returnTo=https%3A%2F%2Fevil.com", {
        authorization: authHeader,
      }),
      ctx,
    );
    expect(res.headers.get("location")).toBe("/"); // P1-78g: the sign-in default is the overview again
  });

  it("404s when no shared password is configured, rather than advertising a prompt", async () => {
    googleConfigured();
    const res = await authFn(get("https://dash.reddoor.test/auth/basic"), ctx);
    expect(res.status).toBe(404);
  });
});

describe("method and route gating", () => {
  it("405s a non-GET", async () => {
    googleConfigured();
    const res = await authFn(
      new Request("https://dash.reddoor.test/auth/login", { method: "POST" }),
      ctx,
    );
    expect(res.status).toBe(405);
  });

  it("404s an unknown /auth path", async () => {
    googleConfigured();
    const res = await authFn(get("https://dash.reddoor.test/auth/nope"), ctx);
    expect(res.status).toBe(404);
  });
});
