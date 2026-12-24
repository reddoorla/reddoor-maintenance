import { makeGitHubRest } from "../github/gh-rest.js";
import { installationToken } from "../video-pipeline/app-token.js";

export { NIGHTLY_CONDUCTOR_WORKFLOW, SEND_WORKFLOW } from "./nightly-schedule.js";
export const SEND_INPUTS: Readonly<Record<string, string>> = { mode: "send" };

export async function fireWorkflow(deps: {
  token: string | undefined;
  repo: string;
  workflow: string;
  inputs?: Record<string, string>;
  fetch?: typeof fetch;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const token = deps.token?.trim();
  if (!token) return { ok: false, error: "GH_TOKEN is not configured" };
  try {
    const gh = makeGitHubRest(deps.fetch ? { token, fetch: deps.fetch } : { token });
    const ref = await gh.defaultBranch(deps.repo);
    await gh.dispatchWorkflow(deps.repo, deps.workflow, ref, deps.inputs);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

type ClockEnv = Readonly<Record<string, string | undefined>>;

/** Whether the clocks dispatch with a GitHub App instead of the dashboard's token. */
export const clocksUseApp = (env: ClockEnv): boolean =>
  Boolean(env.CLOCK_APP_ID?.trim() || env.CLOCK_APP_KEY?.trim());

/**
 * What a clock's Netlify function does. With `CLOCK_APP_ID` and `CLOCK_APP_KEY` set it
 * mints a one-hour token from that GitHub App, so nothing expires; with neither, it uses
 * `GH_TOKEN`. An App that fails is reported and never falls back to `GH_TOKEN`: the
 * fallback would hide a broken App until that token ran out too.
 */
export async function runClock(deps: {
  env: ClockEnv;
  repo: string;
  workflow: string;
  inputs?: Record<string, string>;
  fetch?: typeof fetch;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  // One limit for every request, so a hung one leaves the function time to email.
  const signal = AbortSignal.timeout(15_000);
  const doFetch = deps.fetch ?? fetch;
  const rest = {
    ...deps,
    fetch: ((url: string, init?: RequestInit) => doFetch(url, { ...init, signal })) as typeof fetch,
  };
  const { env } = deps;
  if (!clocksUseApp(env)) return fireWorkflow({ ...rest, token: env.GH_TOKEN });
  const appId = env.CLOCK_APP_ID?.trim();
  const privateKey = env.CLOCK_APP_KEY?.trim();
  if (!appId || !privateKey)
    return { ok: false, error: `${appId ? "CLOCK_APP_KEY" : "CLOCK_APP_ID"} is not configured` };
  try {
    const token = await installationToken({
      repo: deps.repo,
      appId,
      privateKey,
      fetch: rest.fetch,
    });
    return await fireWorkflow({ ...rest, token });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
