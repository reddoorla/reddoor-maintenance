import type { Config } from "@netlify/functions";
// TEMPORARY, never merged: can Netlify read GitHub without a token?
export const config: Config = { path: "/tmp-probe" };
export default async (): Promise<Response> => {
  const r = await fetch(
    "https://api.github.com/repos/reddoorla/reddoor-maintenance/actions/workflows/daily-reports.yml/runs?event=workflow_dispatch&branch=main&per_page=1",
    { headers: { "user-agent": "reddoor-maintenance-clock-watch" } },
  );
  return Response.json({
    status: r.status,
    remaining: r.headers.get("x-ratelimit-remaining"),
    reset: r.headers.get("x-ratelimit-reset"),
    runs: r.ok ? ((await r.json()) as { total_count: number }).total_count : null,
  });
};
