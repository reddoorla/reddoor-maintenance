import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";

const resend = vi.hoisted(() => ({ down: false }));
const sent = vi.hoisted(
  () => [] as { subject: string; html: string; to: string[]; key?: string }[],
);
vi.mock("../../src/reports/send/resend.js", () => ({
  defaultResendClient: () => ({
    send: async (i: { subject: string; html: string; to: string[]; idempotencyKey?: string }) => {
      if (resend.down) throw new Error("Resend error: down");
      sent.push({ subject: i.subject, html: i.html, to: i.to, key: i.idempotencyKey! });
      return { messageId: "m" };
    },
  }),
}));

import {
  checkTokenExpiry,
  EXPIRY_HEADER,
  readTokenExpiry,
  WATCHED_CLOCKS,
  watchClocks,
} from "../../src/dashboard/clock-watch.js";
import { runClock, SEND_WORKFLOW } from "../../src/dashboard/nightly-clock.js";
import { CLOCK_WATCH_CRON, NIGHTLY_CRON, SEND_CRON } from "../../src/dashboard/nightly-schedule.js";
import watchdog, { config as watchConfig } from "../../netlify/functions/nightly-clock-watch.mjs";
import nightlyClock from "../../netlify/functions/nightly-clock.mjs";
import nightlySendClock from "../../netlify/functions/nightly-send-clock.mjs";

/** O02-06: both clocks hang on one GitHub token, which ran out on 2026-12-15 with no warning. */

const REPO = "reddoorla/reddoor-maintenance";
const TOKEN = "github_pat_do_not_print_me";
const NOW = new Date("2027-03-01T06:07:03Z");

type Call = { url: string; method: string; auth: string | null; signal?: unknown };
function stubGitHub(answer: (url: string, method: string) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({
      url,
      method,
      auth: new Headers(init?.headers).get("authorization"),
      signal: init?.signal,
    });
    return answer(url, method);
  }) as typeof fetch;
  return { f, calls };
}
const send = async (i: {
  subject: string;
  html: string;
  to: string[];
  idempotencyKey?: string;
}) => {
  sent.push({ subject: i.subject, html: i.html, to: i.to, key: i.idempotencyKey! });
  return { messageId: "m" };
};
const expiring = (header: string | null, status = 200) =>
  stubGitHub(
    () =>
      new Response("{}", { status, headers: header === null ? {} : { [EXPIRY_HEADER]: header } }),
  ).f;
const runs = (...list: { created_at: string; display_title?: string }[]) =>
  Response.json({ workflow_runs: list });

afterEach(() => {
  sent.length = 0;
  resend.down = false;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("when the dashboard's token runs out", () => {
  const read = (header: string | null, status?: number) =>
    readTokenExpiry({ token: TOKEN, repo: REPO, now: NOW, fetch: expiring(header, status) });
  const check = (header: string | null, status?: number, clocksUseIt = true) =>
    checkTokenExpiry({
      token: TOKEN,
      clocksUseIt,
      repo: REPO,
      now: NOW,
      send,
      fetch: expiring(header, status),
    });

  it("a token that expires tomorrow is expiring, and emails the operator the date", async () => {
    const r = await check("2027-03-02 18:47:34 UTC");
    expect(r).toMatchObject({ state: "expiring", daysLeft: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("The dashboard's GitHub token expires in 1 day");
    expect(sent[0]!.html).toContain("Tue, Mar 2, 2027, 10:47 AM PT");
    expect(sent[0]!.html).toContain("both nightly clocks");
  });

  it("emails from 14 days out and is quiet before that", async () => {
    expect(await check("2027-03-16 05:47:34 UTC")).toMatchObject({
      state: "expiring",
      daysLeft: 14,
    });
    expect(sent).toHaveLength(1);
    expect(await check("2027-03-16 18:47:34 UTC")).toMatchObject({ state: "ok", daysLeft: 15 });
    expect(sent).toHaveLength(1);
  });

  it("reads GitHub's date with an offset too", async () => {
    const r = await read("2027-03-16 11:47:34 -0700");
    expect(r).toMatchObject({ state: "ok", expires: new Date("2027-03-16T18:47:34Z") });
  });

  it("a refused token emails; no date, an unreadable date and a failed read are never 'ok'", async () => {
    expect(await check(null, 401)).toEqual({ state: "refused" });
    expect(sent.map((s) => s.subject)).toEqual(["GitHub refused the dashboard's token"]);
    expect(await read(null)).toMatchObject({ state: "unknown" });
    expect(await read("soon")).toMatchObject({ state: "unknown" });
    expect(await read(null, 503)).toMatchObject({ state: "unknown" });
  });

  it("emails when it cannot tell, so a changed header cannot silence the warning", async () => {
    await check("soon");
    await check(null);
    await checkTokenExpiry({ token: " ", clocksUseIt: false, repo: REPO, now: NOW, send });
    expect(sent.map((s) => s.subject)).toEqual(
      Array(3).fill("Could not read when the GitHub token expires"),
    );
  });

  it("says the clocks carry on when they use the App", async () => {
    await check("2027-03-02 18:47:34 UTC", 200, false);
    expect(sent[0]!.html).toContain("the clocks use the GitHub App instead");
  });

  it("the nightly clock checks it after dispatching and never prints it", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    vi.stubEnv("GH_TOKEN", TOKEN);
    vi.stubEnv("CLOCK_APP_ID", "");
    vi.stubEnv("CLOCK_APP_KEY", "");
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s) => void out.push(String(s)));
    vi.spyOn(console, "error").mockImplementation((s) => void out.push(String(s)));
    let dispatched = false;
    const { f, calls } = stubGitHub((_url, method) => {
      if (method === "POST") {
        dispatched = true;
        return new Response(null, { status: 204 });
      }
      return Response.json(
        { default_branch: "main" },
        { headers: { [EXPIRY_HEADER]: "2027-03-02 18:47:34 UTC" } },
      );
    });
    vi.stubGlobal("fetch", f);
    expect((await nightlyClock()).status).toBe(200);
    expect(dispatched).toBe(true);
    expect(sent).toHaveLength(1);
    expect(out.join("\n")).toContain("2027-03-02T18:47:34.000Z");
    expect(out.join("\n") + JSON.stringify(sent)).not.toContain(TOKEN);
    // The check's read, after the clock's own two requests.
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST", "GET"]);

    resend.down = true;
    expect((await nightlyClock()).status).toBe(200);
    expect(out.at(-1)).toContain("expiry check failed: Error: Resend error: down");
  });
});

describe("whether each clock fired", () => {
  const at = (iso: string, answer: () => Response | Promise<Response>) => {
    const { f, calls } = stubGitHub(answer);
    return watchClocks({ repo: REPO, now: new Date(iso), send, fetch: f }).then((seen) => ({
      seen,
      calls,
    }));
  };

  it("runs 30 and 90 minutes after each clock", () => {
    expect(watchConfig).toEqual({ schedule: CLOCK_WATCH_CRON });
    const [min, hours] = CLOCK_WATCH_CRON.split(" ") as [string, string];
    const ticks = hours.split(",").map((h) => Number(h) * 60 + Number(min));
    const due = [NIGHTLY_CRON, SEND_CRON].map((c) => {
      const [m, h] = c.split(" ").map(Number) as [number, number];
      return h * 60 + m;
    });
    expect(ticks).toEqual(due.flatMap((d) => [d + 30, d + 90]));
  });

  it("is quiet when the clock's run exists", async () => {
    const { seen, calls } = await at("2026-12-24T06:37:04Z", () =>
      runs({ created_at: "2026-12-24T06:07:05Z" }),
    );
    expect(seen).toMatchObject([{ clock: "nightly-clock", state: "fired" }]);
    expect(calls[0]!.url).toContain(
      "/actions/workflows/fleet-nightly.yml/runs?event=workflow_dispatch",
    );
    expect(sent).toEqual([]);
  });

  it("emails when there is none, and the second look sends the same key and body", async () => {
    // Yesterday's run, in case GitHub ignores the date filter.
    const old = () => runs({ created_at: "2026-12-15T06:07:05Z" });
    await at("2026-12-16T06:37:04Z", old);
    await at("2026-12-16T07:37:04Z", old);
    expect(sent[0]!.subject).toBe("nightly-clock did not fire");
    expect(sent[0]!.html).toContain("Tue, Dec 15, 2026, 10:07 PM PT");
    expect(sent[1]).toEqual(sent[0]);
  });

  it("a draft or preview run does not stand in for the send clock's", async () => {
    const draft = { created_at: "2026-12-24T16:20:00Z", display_title: "daily-reports draft" };
    const mine = { created_at: "2026-12-24T16:07:05Z", display_title: "daily-reports send" };
    expect((await at("2026-12-24T16:37:04Z", () => runs(draft))).seen).toMatchObject([
      { clock: "nightly-send-clock", state: "missed" },
    ]);
    expect((await at("2026-12-24T16:37:04Z", () => runs(draft, mine))).seen).toMatchObject([
      { state: "fired" },
    ]);
  });

  it("the send clock's title is the one daily-reports.yml gives a mode=send run", () => {
    const yml = readFileSync(`.github/workflows/${SEND_WORKFLOW}`, "utf8");
    expect(yml).toContain("format('daily-reports {0}', inputs.mode || 'send')");
    expect(WATCHED_CLOCKS.find((c) => c.workflow === SEND_WORKFLOW)!.title).toBe(
      "daily-reports send",
    );
  });

  it("an answer it cannot read is logged once, then emailed as unchecked, never as fired", async () => {
    const refused = () => new Response("rate limited", { status: 403 });
    expect((await at("2026-12-24T06:37:04Z", refused)).seen).toMatchObject([{ state: "unknown" }]);
    expect(sent).toEqual([]);
    await at("2026-12-24T07:37:04Z", refused);
    expect(sent.map((s) => s.subject)).toEqual(["Could not check whether nightly-clock fired"]);
  });

  it("a second send Resend refuses for its key is not a failure", async () => {
    const { f } = stubGitHub(() => runs());
    const seen = await watchClocks({
      repo: REPO,
      now: new Date("2026-12-24T06:37:04Z"),
      fetch: f,
      send: async () => {
        throw new Error("Resend error: This idempotency key has been used with a different body");
      },
    });
    expect(seen).toMatchObject([{ state: "missed" }]);
  });

  it.each([["dead"], [undefined]])(
    "does not depend on the clocks' credentials (GH_TOKEN %s): no request carries one, and the alarm still goes out",
    async (token) => {
      vi.useFakeTimers({ now: new Date("2026-12-16T06:37:04Z"), toFake: ["Date"] });
      vi.stubEnv("GH_TOKEN", token);
      vi.stubEnv("CLOCK_APP_ID", token);
      vi.stubEnv("CLOCK_APP_KEY", token);
      vi.spyOn(console, "error").mockImplementation(() => {});
      // As GitHub does: a bad credential is refused, even on a public repo.
      const calls: Call[] = [];
      vi.stubGlobal("fetch", (async (url: string, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization");
        calls.push({ url, method: "GET", auth });
        return auth ? new Response("{}", { status: 401 }) : runs();
      }) as typeof fetch);
      expect((await watchdog()).status).toBe(502);
      expect(calls.map((c) => c.auth)).toEqual([null]);
      expect(sent.map((s) => s.subject)).toEqual(["nightly-clock did not fire"]);
    },
  );
});

describe("a clock whose dispatch is refused", () => {
  it("a token pasted with a line break is never printed, by either check or the clock", async () => {
    // The real fetch: it is what quotes the whole header in its error. It throws before any request.
    vi.stubEnv("GH_TOKEN", `${TOKEN}\nx`);
    vi.stubEnv("CLOCK_APP_ID", "");
    vi.stubEnv("CLOCK_APP_KEY", "");
    const out: string[] = [];
    vi.spyOn(console, "error").mockImplementation((s) => void out.push(String(s)));
    const res = await nightlyClock();
    const seen = await checkTokenExpiry({
      token: `${TOKEN}\nx`,
      clocksUseIt: true,
      repo: REPO,
      now: NOW,
      send,
    });
    const all = out.join() + (await res.text()) + JSON.stringify([seen, sent]);
    expect(all).toContain("line break");
    expect(all).not.toContain(TOKEN);
    expect(sent).toHaveLength(3);
  });

  it("on the App, the email points at the App and GH_TOKEN is still checked", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    vi.stubEnv("GH_TOKEN", TOKEN);
    vi.stubEnv("CLOCK_APP_ID", "12");
    vi.stubEnv("CLOCK_APP_KEY", "");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", expiring("2027-03-02 18:47:34 UTC"));
    await nightlyClock();
    expect(sent.map((s) => s.subject)).toEqual([
      "nightly-clock hit an error starting its run",
      "The dashboard's GitHub token expires in 1 day",
    ]);
    expect(sent[0]!.html).toContain("CLOCK_APP_KEY is not configured");
    expect(sent[0]!.html).toContain("App is still installed");
    expect(sent[0]!.html).not.toContain("Personal access tokens");
    expect(sent[1]!.html).toContain("the clocks use the GitHub App instead");
    await nightlySendClock();
    expect(sent[2]!.html).toContain("App is still installed");
  });

  it.each([
    ["nightly-clock", nightlyClock, "2026-12-16T06:07:03Z"],
    ["nightly-send-clock", nightlySendClock, "2026-12-16T16:07:03Z"],
  ])("%s emails the error itself, under the watchdog's key", async (name, clock, iso) => {
    vi.useFakeTimers({ now: new Date(iso), toFake: ["Date"] });
    vi.stubEnv("GH_TOKEN", TOKEN);
    vi.stubEnv("CLOCK_APP_ID", "");
    vi.stubEnv("CLOCK_APP_KEY", "");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      stubGitHub(() => Response.json({ message: "Bad credentials" }, { status: 401 })).f,
    );
    expect((await clock()).status).toBe(502);
    const mine = sent[0]!;
    expect(mine.subject).toBe(`${name} hit an error starting its run`);
    expect(mine.html).toContain("401");
    // The night clock also checks the token, and says it was refused.
    expect(sent).toHaveLength(name === "nightly-clock" ? 2 : 1);
    expect(JSON.stringify(sent)).not.toContain(TOKEN);

    vi.setSystemTime(new Date(new Date(iso).getTime() + 30 * 60_000));
    vi.stubGlobal("fetch", stubGitHub(() => runs()).f);
    await watchdog();
    expect(sent.at(-1)).toMatchObject({ subject: `${name} did not fire`, key: mine.key });
  });
});

describe("which credential the clocks dispatch with", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const github = (mint = 201) =>
    stubGitHub((url, method) => {
      if (url.endsWith("/installation")) return Response.json({ id: 7 });
      if (url.endsWith("/access_tokens"))
        return Response.json({ token: "app-token" }, { status: mint });
      if (method === "POST") return new Response(null, { status: 204 });
      return Response.json({ default_branch: "main" });
    });
  const run = (env: Record<string, string>, f: typeof fetch) =>
    runClock({ env, repo: REPO, workflow: SEND_WORKFLOW, fetch: f });
  const dispatch = (calls: Call[]) => calls.find((c) => c.url.endsWith("/dispatches"));

  it("GH_TOKEN when no App is set", async () => {
    const { f, calls } = github();
    expect(await run({ GH_TOKEN: "pat" }, f)).toEqual({ ok: true });
    expect(dispatch(calls)!.auth).toBe("Bearer pat");
  });

  it("the App's own token when both App variables are set", async () => {
    const { f, calls } = github();
    expect(await run({ GH_TOKEN: "pat", CLOCK_APP_ID: "12", CLOCK_APP_KEY: pem }, f)).toEqual({
      ok: true,
    });
    expect(dispatch(calls)!.auth).toBe("Bearer app-token");
    // One time limit across all four requests.
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(new Set(calls.map((c) => c.signal)).size).toBe(1);
  });

  it("half an App, or one GitHub refuses, fails the clock and never falls back to GH_TOKEN", async () => {
    const half = github();
    expect(await run({ GH_TOKEN: "pat", CLOCK_APP_ID: "12" }, half.f)).toEqual({
      ok: false,
      error: "CLOCK_APP_KEY is not configured",
    });
    const refused = github(403);
    expect(
      await run({ GH_TOKEN: "pat", CLOCK_APP_ID: "12", CLOCK_APP_KEY: pem }, refused.f),
    ).toMatchObject({ ok: false });
    expect(dispatch([...half.calls, ...refused.calls])).toBeUndefined();
  });
});
