import type { Config } from "@netlify/functions";
import {
  clocksUseApp,
  NIGHTLY_CONDUCTOR_WORKFLOW,
  runClock,
} from "../../src/dashboard/nightly-clock.js";
import { alarmClockFailed, checkTokenExpiry } from "../../src/dashboard/clock-watch.js";
import { defaultResendClient } from "../../src/reports/send/resend.js";

export const config: Config = {
  schedule: "7 6 * * *",
};

const CENTRAL_REPO = process.env.GITHUB_REPOSITORY?.trim() || "reddoorla/reddoor-maintenance";

/** Nightly, and after the dispatch: whatever happens here, the clock has already fired. */
async function checkToken(): Promise<void> {
  try {
    const r = await checkTokenExpiry({
      token: process.env.GH_TOKEN,
      clocksUseIt: !clocksUseApp(process.env),
      repo: CENTRAL_REPO,
      now: new Date(),
      send: (input) => defaultResendClient().send(input),
    });
    const line = `[nightly-clock] GH_TOKEN: ${JSON.stringify(r)}`;
    if (r.state === "ok" || r.state === "no-expiry") console.log(line);
    else console.error(line);
  } catch (err) {
    console.error(`[nightly-clock] GH_TOKEN expiry check failed: ${String(err)}`);
  }
}

export default async (): Promise<Response> => {
  const r = await runClock({
    env: process.env,
    repo: CENTRAL_REPO,
    workflow: NIGHTLY_CONDUCTOR_WORKFLOW,
  });
  await checkToken();
  if (!r.ok) {
    console.error(`[nightly-clock] could not dispatch ${NIGHTLY_CONDUCTOR_WORKFLOW}: ${r.error}`);
    try {
      await alarmClockFailed({
        workflow: NIGHTLY_CONDUCTOR_WORKFLOW,
        error: r.error,
        repo: CENTRAL_REPO,
        now: new Date(),
        send: (input) => defaultResendClient().send(input),
      });
    } catch (err) {
      console.error(`[nightly-clock] could not email the miss: ${String(err)}`);
    }
    return new Response(JSON.stringify(r), { status: 502 });
  }
  console.log(`[nightly-clock] dispatched ${NIGHTLY_CONDUCTOR_WORKFLOW}`);
  return new Response(JSON.stringify(r), { status: 200 });
};
