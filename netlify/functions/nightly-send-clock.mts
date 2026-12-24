import type { Config } from "@netlify/functions";
import {
  clocksUseApp,
  runClock,
  SEND_INPUTS,
  SEND_WORKFLOW,
} from "../../src/dashboard/nightly-clock.js";
import { alarmClockFailed } from "../../src/dashboard/clock-watch.js";
import { defaultResendClient } from "../../src/reports/send/resend.js";

export const config: Config = {
  schedule: "7 16 * * *",
};

const CENTRAL_REPO = process.env.GITHUB_REPOSITORY?.trim() || "reddoorla/reddoor-maintenance";

export default async (): Promise<Response> => {
  const r = await runClock({
    env: process.env,
    repo: CENTRAL_REPO,
    workflow: SEND_WORKFLOW,
    inputs: { ...SEND_INPUTS },
  });
  if (!r.ok) {
    console.error(`[nightly-send-clock] could not dispatch ${SEND_WORKFLOW}: ${r.error}`);
    try {
      await alarmClockFailed({
        workflow: SEND_WORKFLOW,
        error: r.error,
        usesApp: clocksUseApp(process.env),
        repo: CENTRAL_REPO,
        now: new Date(),
        send: (input) => defaultResendClient().send(input),
      });
    } catch (err) {
      console.error(`[nightly-send-clock] could not email the miss: ${String(err)}`);
    }
    return new Response(JSON.stringify(r), { status: 502 });
  }
  console.log(`[nightly-send-clock] dispatched ${SEND_WORKFLOW} mode=send`);
  return new Response(JSON.stringify(r), { status: 200 });
};
