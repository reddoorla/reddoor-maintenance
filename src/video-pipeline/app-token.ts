// Dispatch credentials from a GitHub App: a JWT signed with the App's private
// key, exchanged for an installation token narrowed to one repo and to
// actions: write. Part of the light `@reddoorla/maintenance/video-pipeline`
// subpath, so it imports only node:crypto and its siblings (the boundary test
// in tests/video-pipeline/imports.test.ts holds it to that).
//
// Nothing here puts the private key, the JWT or a minted token into an error
// message: errors carry only an HTTP status and GitHub's own message.
import { createPrivateKey, createSign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { REPO_NAME } from "./dispatch.js";

/** An App id (digits) or an App client id (`Iv23li…`, or the older `Iv1.…`): GitHub accepts either as the JWT's `iss`. */
export const APP_ID = /^(?:\d+|Iv[A-Za-z0-9.]+)$/;

const GITHUB = "https://api.github.com";

const b64url = (value: string | Buffer): string => Buffer.from(value).toString("base64url");

/**
 * A PEM as Netlify may hand it over: a value pasted on one line keeps its newlines as
 * the two characters `\n`, sometimes with a real newline at the end. No PEM holds a
 * backslash, so every `\n` pair becomes a newline.
 */
export function normalizePrivateKey(pem: string): string {
  return pem.replace(/\\n/g, "\n");
}

/** The key as a KeyObject, or null when it does not parse. Node's parse error is dropped: it is no use to a reader and is not promised to omit key bytes. */
export function parsePrivateKey(pem: string): KeyObject | null {
  try {
    const key = createPrivateKey(normalizePrivateKey(pem));
    return key.asymmetricKeyType === "rsa" ? key : null;
  } catch {
    return null;
  }
}

/**
 * The App's JWT: RS256, `iss` the App id, `iat` back-dated 60 s against clock drift,
 * `exp` 9 minutes on (GitHub refuses more than 10). `now` is in seconds.
 */
export function appJwt(opts: {
  appId: string;
  privateKey: string | KeyObject;
  now?: number | undefined;
}): string {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const key =
    typeof opts.privateKey === "string" ? parsePrivateKey(opts.privateKey) : opts.privateKey;
  if (key === null) throw new Error("GitHub App: the private key is not a valid private key");
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: opts.appId }));
  const signature = createSign("RSA-SHA256").update(`${head}.${body}`).sign(key);
  return `${head}.${body}.${b64url(signature)}`;
}

async function githubMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const msg = (JSON.parse(text) as { message?: unknown }).message;
    if (typeof msg === "string") return msg.slice(0, 200);
  } catch {
    // not JSON
  }
  return text.slice(0, 200);
}

/**
 * An installation token for `repo` (owner/name): look up the App's installation on the
 * repo (`GET /repos/{repo}/installation`), then mint a token on it narrowed to that one
 * repository and to `actions: write` (`POST /app/installations/{id}/access_tokens`). The
 * token lasts an hour; the relay mints one per webhook and does not keep it.
 */
export async function installationToken(opts: {
  repo: string;
  appId: string;
  privateKey: string | KeyObject;
  fetch: typeof fetch;
  now?: number | undefined;
}): Promise<string> {
  const [owner = "", name = ""] = opts.repo.split("/");
  // REPO_NAME alone lets a `.` or `..` segment through, which a URL resolves away.
  if (!REPO_NAME.test(opts.repo) || [owner, name].some((p) => p === "." || p === ".."))
    throw new Error(`GitHub App: bad repo ${JSON.stringify(opts.repo)}`);
  const jwt = appJwt({ appId: opts.appId, privateKey: opts.privateKey, now: opts.now });
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${jwt}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };

  const lookup = await opts.fetch(`${GITHUB}/repos/${opts.repo}/installation`, { headers });
  if (!lookup.ok) {
    throw new Error(
      `GitHub App: not installed on ${opts.repo}, or the App id and key do not match: HTTP ${lookup.status} ${await githubMessage(lookup)}`,
    );
  }
  const id = ((await lookup.json().catch(() => null)) as { id?: unknown } | null)?.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)
    throw new Error(`GitHub App: the installation lookup for ${opts.repo} gave no id`);

  const mint = await opts.fetch(`${GITHUB}/app/installations/${id}/access_tokens`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ repositories: [name], permissions: { actions: "write" } }),
  });
  if (!mint.ok) {
    throw new Error(
      `GitHub App: minting a token for ${opts.repo} failed: HTTP ${mint.status} ${await githubMessage(mint)}`,
    );
  }
  const token = ((await mint.json().catch(() => null)) as { token?: unknown } | null)?.token;
  if (typeof token !== "string" || token === "")
    throw new Error(`GitHub App: the mint for ${opts.repo} answered with no token`);
  return token;
}
