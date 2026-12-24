import type { ResendClient } from "../reports/send/resend.js";
import { REPORT_FROM_ADDRESS } from "../reports/send/addresses.js";
import { isIdempotencyConflict } from "../reports/send/idempotency.js";
import { operatorEmail } from "../util/operator.js";
import { assertHeaderSafe } from "../util/header-safe.js";
// Never from nightly-clock.ts: a load error in the clocks' credential code must not stop
// the watchdog too.
import {
  NIGHTLY_CONDUCTOR_WORKFLOW,
  NIGHTLY_CRON,
  SEND_CRON,
  SEND_WORKFLOW,
} from "./nightly-schedule.js";

/**
 * The alarms on the clocks (O02-06). Both clocks dispatch with one GitHub token,
 * and on 2026-12-15 it ran out: the first sign was GitHub's fallback cron, 7.4 hours
 * after the miss.
 *
 * - `checkTokenExpiry` asks GitHub when the token runs out and emails ahead of it.
 * - `alarmClockFailed` is a clock reporting its own refused dispatch.
 * - `watchClocks` asks whether a clock's run exists. It takes no token and sends none:
 *   this repo is public, so GitHub answers without one. A watchdog that used the clocks'
 *   token would die with them.
 *
 * All email through Resend, never a GitHub issue: opening one needs a GitHub token.
 */

const GITHUB = "https://api.github.com";
const TIMEOUT_MS = 8_000;
const DAY_MS = 24 * 3600_000;
const HOUR_MS = 3600_000;

export type AlarmDeps = {
  repo: string;
  now: Date;
  send: ResendClient["send"];
  fetch?: typeof fetch | undefined;
};

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const PACIFIC = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const pacific = (d: Date) => `${PACIFIC.format(d)} PT`;

/** One email per key: Resend drops a repeat under the same key for 24 hours. */
async function alarm(deps: AlarmDeps, key: string, subject: string, lines: string[]) {
  try {
    await deps.send({
      from: REPORT_FROM_ADDRESS,
      to: [operatorEmail()],
      subject,
      html: lines.map((l) => `<p>${escape(l)}</p>`).join("\n"),
      idempotencyKey: key,
    });
  } catch (err) {
    if (!isIdempotencyConflict(err)) throw err;
  }
}

// ---- When the token runs out ----

export const EXPIRY_HEADER = "github-authentication-token-expiration";

export type TokenExpiry =
  | { state: "ok"; expires: Date; daysLeft: number }
  | { state: "expiring"; expires: Date; daysLeft: number }
  /** GitHub refused the token: it has expired, or was revoked. */
  | { state: "refused" }
  /** GitHub did not say, or said something this cannot read. */
  | { state: "unknown"; error: string };

export const WARN_DAYS = 14;

/** The expiry GitHub reports for `token` on any request made with it. */
export async function readTokenExpiry(deps: {
  token: string;
  repo: string;
  now: Date;
  fetch?: typeof fetch | undefined;
}): Promise<TokenExpiry> {
  let res: Response;
  try {
    assertHeaderSafe(deps.token, "GH_TOKEN");
    res = await (deps.fetch ?? fetch)(`${GITHUB}/repos/${deps.repo}`, {
      headers: {
        authorization: `Bearer ${deps.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "reddoor-maintenance-dashboard",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    return { state: "unknown", error: err instanceof Error ? err.message : String(err) };
  }
  if (res.status === 401) return { state: "refused" };
  const raw = res.headers.get(EXPIRY_HEADER);
  // Never read as healthy: a renamed header would look the same as a token with no end date.
  if (raw === null)
    return { state: "unknown", error: `GitHub answered ${res.status} and named no expiry` };
  // "2027-03-16 18:47:34 UTC", or with an offset ("2027-03-16 11:47:34 -0700").
  const expires = new Date(raw);
  if (Number.isNaN(expires.getTime()))
    return { state: "unknown", error: `cannot read GitHub's expiry date ${JSON.stringify(raw)}` };
  const daysLeft = Math.floor((expires.getTime() - deps.now.getTime()) / DAY_MS);
  return { state: daysLeft <= WARN_DAYS ? "expiring" : "ok", expires, daysLeft };
}

const ROTATE =
  "To fix it: in GitHub, open Settings, Developer settings, Personal access tokens and regenerate the dashboard's token. Then set it as GH_TOKEN on the reddoor-maintenance site in Netlify and trigger a deploy.";

/** What a dead GH_TOKEN stops: the cockpit always uses it, the clocks only without an App. */
const stops = (clocksUseIt: boolean) =>
  clocksUseIt
    ? "the cockpit's GitHub buttons and both nightly clocks"
    : "the cockpit's GitHub buttons (the clocks use the GitHub App instead)";

/** Read `token`'s expiry and email every night it is refused, unreadable, or {@link WARN_DAYS} days or less from expiring. */
export async function checkTokenExpiry(
  deps: AlarmDeps & { token: string | undefined; clocksUseIt: boolean },
): Promise<TokenExpiry> {
  const token = deps.token?.trim();
  const r: TokenExpiry = token
    ? await readTokenExpiry({ token, repo: deps.repo, now: deps.now, fetch: deps.fetch })
    : { state: "unknown", error: "GH_TOKEN is not configured" };
  const day = deps.now.toISOString().slice(0, 10);
  if (r.state === "refused") {
    await alarm(deps, `gh-token-refused-${day}`, "GitHub refused the dashboard's token", [
      `GitHub refused the dashboard's GH_TOKEN (401), so it has expired or been revoked. That stops ${stops(deps.clocksUseIt)}.`,
      ROTATE,
    ]);
  } else if (r.state === "unknown") {
    await alarm(deps, `gh-token-unknown-${day}`, "Could not read when the GitHub token expires", [
      `The nightly check could not read when GH_TOKEN expires: ${r.error}. One night of this can be GitHub's fault. Every night means nobody will be warned before it runs out.`,
      `If the reason is the token itself: ${ROTATE}`,
    ]);
  } else if (r.state === "expiring") {
    const left =
      r.daysLeft < 1 ? "within a day" : `in ${r.daysLeft} day${r.daysLeft === 1 ? "" : "s"}`;
    await alarm(deps, `gh-token-expiring-${day}`, `The dashboard's GitHub token expires ${left}`, [
      `GH_TOKEN on the maintenance site expires ${pacific(r.expires)}. That stops ${stops(deps.clocksUseIt)}.`,
      ROTATE,
    ]);
  }
  return r;
}

// ---- Whether a clock fired ----

type Clock = {
  name: string;
  cron: string;
  workflow: string;
  /** The run title a clock's own dispatch gets, where another dispatch of the same workflow gets a different one. */
  title?: string;
  missed: string;
};

export const WATCHED_CLOCKS: readonly Clock[] = [
  {
    name: "nightly-clock",
    cron: NIGHTLY_CRON,
    workflow: NIGHTLY_CONDUCTOR_WORKFLOW,
    missed: "Tonight's nightlies have not started.",
  },
  {
    name: "nightly-send-clock",
    cron: SEND_CRON,
    workflow: SEND_WORKFLOW,
    title: "daily-reports send",
    missed: "Today's approved reports have not been sent.",
  },
];

/** A daily UTC cron's newest firing at or before `now`. */
function lastFiring(cron: string, now: Date): Date {
  const [m, h] = cron.split(" ").map(Number) as [number, number];
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, m));
  return at.getTime() <= now.getTime() ? at : new Date(at.getTime() - DAY_MS);
}

const missedKey = (clock: Clock, due: Date) =>
  `clock-missed-${clock.name}-${due.toISOString().slice(0, 10)}`;

const runNow = (clock: Clock, repo: string) =>
  `To run it now, open https://github.com/${repo}/actions/workflows/${clock.workflow} and choose Run workflow${clock.title ? ", mode send" : ""}. GitHub's own fallback runs it some hours late.`;

/**
 * A clock that ran but could not dispatch says so itself, with the error, without waiting
 * for the watchdog. It shares the watchdog's key, so one miss is one email.
 */
export async function alarmClockFailed(
  deps: AlarmDeps & { workflow: string; error: string; usesApp: boolean },
): Promise<void> {
  const clock = WATCHED_CLOCKS.find((c) => c.workflow === deps.workflow);
  if (!clock) throw new Error(`no clock starts ${deps.workflow}`);
  await alarm(
    deps,
    missedKey(clock, lastFiring(clock.cron, deps.now)),
    `${clock.name} hit an error starting its run`,
    [
      `${clock.name} hit an error starting ${clock.workflow}: ${deps.error}. Unless the run list below shows a run anyway: ${clock.missed}`,
      deps.usesApp
        ? "The clocks use the GitHub App. Check CLOCK_APP_ID and CLOCK_APP_KEY on the reddoor-maintenance site in Netlify, and that the App is still installed on the repo with Actions: write."
        : `If the error is a 401 or names the token, GH_TOKEN has expired, been revoked or was pasted wrong. ${ROTATE}`,
      runNow(clock, deps.repo),
    ],
  );
}

export type ClockWatch = {
  clock: string;
  due: Date;
  state: "fired" | "missed" | "unknown";
  error?: string;
};

/** Whether `clock` started its run at or after `due`, asked with no credential. */
async function clockFired(clock: Clock, due: Date, deps: AlarmDeps): Promise<boolean> {
  const qs = new URLSearchParams({
    event: "workflow_dispatch",
    branch: "main",
    created: `>=${due.toISOString().replace(/\.\d{3}Z$/, "Z")}`,
    per_page: "50",
  });
  const res = await (deps.fetch ?? fetch)(
    `${GITHUB}/repos/${deps.repo}/actions/workflows/${clock.workflow}/runs?${qs}`,
    {
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "reddoor-maintenance-clock-watch",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const runs = ((await res.json()) as { workflow_runs?: unknown }).workflow_runs;
  if (!Array.isArray(runs)) throw new Error("GitHub's answer listed no workflow_runs");
  return (runs as { created_at?: string; display_title?: string }[]).some(
    (r) =>
      Date.parse(r.created_at ?? "") >= due.getTime() &&
      (clock.title === undefined || r.display_title === clock.title),
  );
}

/**
 * Check each clock that was due in the last two hours. The watchdog runs 30 and 90
 * minutes after each. A miss is emailed at once. An answer GitHub would not give (its
 * limit on requests without a token is per address, and Netlify's are shared) is only
 * logged the first time and emailed the second, so one refusal is not an alarm.
 */
export async function watchClocks(deps: AlarmDeps): Promise<ClockWatch[]> {
  const out: ClockWatch[] = [];
  for (const clock of WATCHED_CLOCKS) {
    const due = lastFiring(clock.cron, deps.now);
    const late = deps.now.getTime() - due.getTime();
    if (late >= 2 * HOUR_MS) continue;
    const day = due.toISOString().slice(0, 10);
    const link = `https://github.com/${deps.repo}/actions/workflows/${clock.workflow}`;
    let fired: boolean;
    try {
      fired = await clockFired(clock, due, deps);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      out.push({ clock: clock.name, due, state: "unknown", error });
      if (late >= HOUR_MS)
        await alarm(
          deps,
          `clock-unknown-${clock.name}-${day}`,
          `Could not check whether ${clock.name} fired`,
          [
            `${clock.name} was due ${pacific(due)}, and the watchdog could not read GitHub's run list to see whether it fired (${error}).`,
            `Look here: ${link}`,
          ],
        );
      continue;
    }
    out.push({ clock: clock.name, due, state: fired ? "fired" : "missed" });
    if (!fired)
      await alarm(deps, missedKey(clock, due), `${clock.name} did not fire`, [
        `${clock.name} was due ${pacific(due)} and has started no ${clock.workflow} run. ${clock.missed}`,
        `First suspect: the credential the clocks use, which is GH_TOKEN, or the GitHub App when CLOCK_APP_ID is set. The function's log in Netlify (Logs, Functions, ${clock.name}) names the error. If it is GH_TOKEN: ${ROTATE}`,
        runNow(clock, deps.repo),
      ]);
  }
  return out;
}
