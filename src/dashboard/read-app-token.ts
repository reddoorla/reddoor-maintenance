import { appJwt } from "../video-pipeline/app-token.js";

/**
 * A token from the dashboard's read-only GitHub App (`DASHBOARD_READ_APP_ID`,
 * `DASHBOARD_READ_APP_KEY`; the operator, 2026-12-26). It never falls back to
 * `GH_TOKEN`, which is the operator's own and may not read checks.
 *
 * The mint names its permissions, so an App given more than these still hands
 * out a token that can only read. No error here carries the key, the JWT or a
 * token.
 */
export type ReadAppEnv = Readonly<Record<string, string | undefined>>;

const GITHUB = "https://api.github.com";
export const READ_PERMISSIONS = {
  metadata: "read",
  contents: "read",
  pull_requests: "read",
  checks: "read",
  statuses: "read",
} as const;

/** Why the page cannot read GitHub, in words the operator can act on. */
export class ReadAppError extends Error {}

/** The key as pasted, with the quotes or lost line breaks a paste into one field can leave put right. */
function pem(raw: string): string {
  const key = raw
    .trim()
    .replace(/^(["'])([\s\S]*)\1$/, "$2")
    .trim();
  const flat = /^(-----BEGIN [A-Z ]+-----)([A-Za-z0-9+/= \t]+)(-----END [A-Z ]+-----)$/.exec(key);
  if (flat === null) return key;
  const body = flat[2]!.replace(/[ \t]/g, "").replace(/(.{64})(?=.)/g, "$1\n");
  return `${flat[1]}\n${body}\n${flat[3]}\n`;
}

export async function mintReadToken(deps: {
  env: ReadAppEnv;
  org: string;
  fetch: typeof fetch;
  now: Date;
}): Promise<{ token: string; expiresAt: number }> {
  const appId = deps.env.DASHBOARD_READ_APP_ID?.trim();
  const privateKey = pem(deps.env.DASHBOARD_READ_APP_KEY ?? "");
  if (!appId || !privateKey) {
    const missing = [
      ...(appId ? [] : ["DASHBOARD_READ_APP_ID"]),
      ...(privateKey ? [] : ["DASHBOARD_READ_APP_KEY"]),
    ];
    throw new ReadAppError(
      `The dashboard's read-only GitHub App is not configured: ${missing.join(" and ")} not set in Netlify.`,
    );
  }
  let jwt: string;
  try {
    jwt = appJwt({ appId, privateKey, now: Math.floor(deps.now.getTime() / 1000) });
  } catch {
    throw new ReadAppError(
      "DASHBOARD_READ_APP_KEY is not a valid private key: paste the whole .pem file the App page downloaded.",
    );
  }
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${jwt}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": "reddoor-maintenance-dashboard",
  };
  const lookup = await deps.fetch(`${GITHUB}/orgs/${deps.org}/installation`, { headers });
  if (!lookup.ok) {
    throw new ReadAppError(
      lookup.status === 401
        ? "GitHub refused the read-only App (401): its ID and key do not match."
        : lookup.status === 404
          ? `The read-only App is not installed on ${deps.org} (404).`
          : `GitHub answered ${lookup.status} looking up the read-only App.`,
    );
  }
  const id = ((await lookup.json()) as { id?: unknown }).id;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) {
    throw new ReadAppError("GitHub's answer about the read-only App had no installation id.");
  }
  const mint = await deps.fetch(`${GITHUB}/app/installations/${id}/access_tokens`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ permissions: READ_PERMISSIONS }),
  });
  if (!mint.ok) {
    throw new ReadAppError(
      mint.status === 422
        ? "The read-only App lacks a permission the page needs (422): Pull requests, Checks, Commit statuses and Contents, all Read-only."
        : `GitHub answered ${mint.status} making a token for the read-only App.`,
    );
  }
  const body = (await mint.json()) as { token?: unknown; expires_at?: unknown };
  if (typeof body.token !== "string" || body.token === "") {
    throw new ReadAppError("GitHub made no token for the read-only App.");
  }
  const expires = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : Number.NaN;
  return {
    token: body.token,
    expiresAt: Number.isNaN(expires) ? deps.now.getTime() : expires,
  };
}
