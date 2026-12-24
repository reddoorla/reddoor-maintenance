import type { Config } from "@netlify/functions";
import { watchClocks } from "../../src/dashboard/clock-watch.js";
import { defaultResendClient } from "../../src/reports/send/resend.js";

export const config: Config = {
  schedule: "37 6,7,16,17 * * *",
};

const CENTRAL_REPO = process.env.GITHUB_REPOSITORY?.trim() || "reddoorla/reddoor-maintenance";

// No GitHub token here, on purpose: see src/dashboard/clock-watch.ts.
export default async (): Promise<Response> => {
  try {
    const seen = await watchClocks({
      repo: CENTRAL_REPO,
      now: new Date(),
      send: (input) => defaultResendClient().send(input),
    });
    const ok = seen.every((c) => c.state === "fired");
    (ok ? console.log : console.error)(`[nightly-clock-watch] ${JSON.stringify(seen)}`);
    return new Response(JSON.stringify(seen), { status: ok ? 200 : 502 });
  } catch (err) {
    console.error(`[nightly-clock-watch] failed: ${String(err)}`);
    return new Response("failed", { status: 500 });
  }
};
