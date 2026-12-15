import { isPrismicFileUrl, relayRefusal, SITE_NAME, videoKey } from "./key.js";
import { dispatchEncode } from "./dispatch.js";
import { APP_ID, installationToken, parsePrivateKey } from "./app-token.js";
import { findVideos, mergeFound } from "./classify.js";
import type { DocLike, VideoRules } from "./classify.js";
import { needsEncode, resolveVideo } from "./manifest.js";
import type { Renditions } from "./manifest.js";
import type { KeyObject } from "node:crypto";
import { parsePrismicWebhook, verifyPrismicSecret } from "./webhook.js";

export type RelayConfig = {
  secret: string | undefined;
  site: string;
  repo: string;
  /** A token with Actions: write on `repo` (a fine-grained PAT): VIDEO_DISPATCH_TOKEN. Used only when `app` is unset. */
  dispatchToken: string | undefined;
  /**
   * A GitHub App installed on `repo` with Actions: write (VIDEO_DISPATCH_APP_ID and
   * VIDEO_DISPATCH_APP_KEY). When either half is set, the App is used and the PAT is not;
   * a half-set App is a 500 naming the missing variable.
   */
  app?: { appId: string | undefined; privateKey: string | undefined } | undefined;
  /** The git ref the workflow runs on. Defaults to "main" in dispatchEncode. */
  ref?: string | undefined;
  /** The workflow file to dispatch. Defaults to video-encode.yml in dispatchEncode. */
  workflow?: string | undefined;
  mediaBase: string | undefined;
  rules: VideoRules;
  getDocuments: (ids: string[]) => Promise<DocLike[]>;
  fetch: typeof fetch;
};
export type RelayResult = { status: number; body: string };

const json = (status: number, value: unknown): RelayResult => ({
  status,
  body: JSON.stringify(value),
});

/** Which credential dispatches, or the 500 body that says what is missing. Never echoes a value. */
function dispatchCredential(
  cfg: RelayConfig,
): { app: { appId: string; key: KeyObject } } | { token: string } | { fault: string } {
  const appId = cfg.app?.appId;
  const pem = cfg.app?.privateKey;
  if (appId || pem) {
    if (!appId) return { fault: "VIDEO_DISPATCH_APP_ID is not set" };
    if (!pem) return { fault: "VIDEO_DISPATCH_APP_KEY is not set" };
    if (!APP_ID.test(appId)) return { fault: "VIDEO_DISPATCH_APP_ID is not an App id" };
    const key = parsePrivateKey(pem);
    if (key === null) return { fault: "VIDEO_DISPATCH_APP_KEY is not a valid private key" };
    return { app: { appId, key } };
  }
  if (cfg.dispatchToken) return { token: cfg.dispatchToken };
  return {
    fault: "VIDEO_DISPATCH_TOKEN is not set, nor VIDEO_DISPATCH_APP_ID and VIDEO_DISPATCH_APP_KEY",
  };
}

/** Order: method, JSON, secret, dispatch credential, media base, site name, then the webhook's type and documents, then dispatch. */
export async function handlePrismicWebhook(
  req: { method: string; body: string },
  cfg: RelayConfig,
): Promise<RelayResult> {
  if (req.method !== "POST") return { status: 405, body: "method not allowed" };
  let body: unknown;
  try {
    body = JSON.parse(req.body);
  } catch {
    return { status: 400, body: "bad json" };
  }
  // An unset secret is a deployment fault (500), not a wrong secret (401): nothing is compared against an empty string.
  if (!cfg.secret) return { status: 500, body: "PRISMIC_WEBHOOK_SECRET is not set" };
  if (!verifyPrismicSecret(body, cfg.secret)) return { status: 401, body: "bad secret" };
  const credential = dispatchCredential(cfg);
  if ("fault" in credential) return { status: 500, body: credential.fault };
  if (!cfg.mediaBase) return { status: 500, body: "VIDEO_MEDIA_BASE is not set" };
  if (!SITE_NAME.test(cfg.site)) return { status: 500, body: "site is not a site name" };

  const hook = parsePrismicWebhook(body);
  if (hook.type !== "api-update" || hook.documents.length === 0) {
    return json(200, { ignored: hook.type });
  }

  const docs = await cfg.getDocuments(hook.documents);
  const found = mergeFound(docs.flatMap((d) => findVideos(d, cfg.rules)));
  const cache = new Map<string, Promise<Renditions>>();
  // The App's token is minted once, on the first video that needs a dispatch, and shared.
  let minted: Promise<string> | undefined;
  const token = (): Promise<string> => {
    if ("token" in credential) return Promise.resolve(credential.token);
    minted ??= installationToken({
      repo: cfg.repo,
      appId: credential.app.appId,
      privateKey: credential.app.key,
      fetch: cfg.fetch,
    });
    return minted;
  };
  const dispatched: string[] = [];
  const skipped: string[] = [];
  const refused: string[] = [];
  const failed: string[] = [];
  for (const video of found) {
    if (!isPrismicFileUrl(video.url)) {
      refused.push(video.url);
      continue;
    }
    if (relayRefusal(video.url) !== null) {
      refused.push(video.url);
      continue;
    }
    const href = new URL(video.url).href;
    const key = videoKey(cfg.site, href);
    if (key === null) {
      refused.push(video.url);
      continue;
    }
    const r = await resolveVideo(href, {
      site: cfg.site,
      mediaBase: cfg.mediaBase,
      fetch: cfg.fetch,
      cache,
    });
    if (!needsEncode(video, r)) {
      skipped.push(key);
      continue;
    }
    try {
      await dispatchEncode(
        { url: href, class: video.class, key },
        {
          repo: cfg.repo,
          token: await token(),
          fetch: cfg.fetch,
          ref: cfg.ref,
          workflow: cfg.workflow,
        },
      );
      dispatched.push(key);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // dispatchEncode's errors name the key already; a failed App mint does not.
      failed.push(message.startsWith(`dispatch ${key}:`) ? message : `${key}: ${message}`);
    }
  }
  if (failed.length > 0) return json(502, { dispatched, skipped, refused, failed });
  return json(200, { dispatched, skipped, refused });
}
