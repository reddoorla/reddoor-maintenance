import { describe, it, expect, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { flagValue, isMain, proxyReexecEnv, realOrSelf, sleep } from "../../scripts/lib/cli.mjs";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "../../scripts");
const LIB = join(SCRIPTS, "lib/cli.mjs");
const libUrl = pathToFileURL(LIB).href;
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("isMain", () => {
  it("is true when argv[1] is the module itself, false otherwise", () => {
    expect(isMain(libUrl, LIB)).toBe(true);
    expect(isMain(libUrl, join(SCRIPTS, "land-prs.mjs"))).toBe(false);
    expect(isMain(libUrl, undefined)).toBe(false);
    expect(isMain(libUrl, "")).toBe(false);
  });

  it("sees through a symlink to the module (the reason realpath is there)", () => {
    const d = mkdtempSync(join(tmpdir(), "cli-lib-"));
    dirs.push(d);
    const link = join(d, "link.mjs");
    symlinkSync(LIB, link);
    expect(isMain(libUrl, link)).toBe(true);
  });

  it("falls back to the bare path when argv[1] does not exist", () => {
    expect(isMain(libUrl, "/no/such/file.mjs")).toBe(false);
    expect(realOrSelf("/no/such/file.mjs")).toBe("/no/such/file.mjs");
  });
});

describe("flagValue", () => {
  it("returns the value, and refuses a missing one or the next flag", () => {
    expect(flagValue("x", "--ref")).toBe("x");
    expect(flagValue("-1", "--ref")).toBe("-1");
    expect(() => flagValue(undefined, "--ref")).toThrow("--ref needs a value");
    expect(() => flagValue("--force", "--ref")).toThrow("--ref needs a value");
  });
});

describe("proxyReexecEnv", () => {
  it("re-execs only when a proxy is set and NODE_USE_ENV_PROXY is not already 1", () => {
    expect(proxyReexecEnv({})).toBeNull();
    expect(proxyReexecEnv({ HTTPS_PROXY: "http://p", NODE_USE_ENV_PROXY: "1" })).toBeNull();
    expect(proxyReexecEnv({ https_proxy: "http://p", PATH: "/bin" })).toEqual({
      https_proxy: "http://p",
      PATH: "/bin",
      NODE_USE_ENV_PROXY: "1",
    });
  });
});

describe("sleep", () => {
  it("resolves after the delay", async () => {
    const t = Date.now();
    await sleep(20);
    expect(Date.now() - t).toBeGreaterThanOrEqual(15);
  });
});

// #2100: a script's exit waits for its output to flush, and a held handle cannot keep it
// alive past the fallback. Each case is a child process, so the real exit is what is measured.
describe("exitWhenSettled", () => {
  const child = (body: string) =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { writeSync } from "node:fs";\nimport { exitWhenSettled, sleep } from ${JSON.stringify(libUrl)};\nconst t0 = Date.now();\n${body}`,
      ],
      { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024, env: { PATH: process.env.PATH ?? "" } },
    );
  const ON_ERROR = `onError: (e) => process.stderr.write(\`\${e.message}\\n\`)`;

  it("a 200 KB stderr write then a failure delivers every byte and exits 1", () => {
    const r = child(
      `exitWhenSettled((async () => { process.stderr.write("x".repeat(200_000)); throw new Error("boom"); })(), { fallbackMs: 10_000, ${ON_ERROR} });`,
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(`${"x".repeat(200_000)}boom\n`);
  });

  it("a normal run delivers 200 KB of stdout and exits 0 before the fallback", () => {
    const r = child(
      `exitWhenSettled((async () => { await sleep(100); process.stdout.write("y".repeat(200_000)); })(), { fallbackMs: 10_000, ${ON_ERROR} });`,
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toHaveLength(200_000);
  });

  it("a held setInterval exits with the run's code within the fallback plus 1 s", () => {
    const ok = child(
      `process.on("exit", (c) => { writeSync(2, \`EXIT \${c} \${Date.now() - t0}\\n\`); });\nsetInterval(() => {}, 1000);\nexitWhenSettled(Promise.resolve(), { fallbackMs: 300, ${ON_ERROR} });`,
    );
    expect(ok.status).toBe(0);
    const bad = child(
      `process.on("exit", (c) => { writeSync(2, \`EXIT \${c} \${Date.now() - t0}\\n\`); });\nsetInterval(() => {}, 1000);\nexitWhenSettled(Promise.reject(new Error("boom")), { fallbackMs: 300, ${ON_ERROR} });`,
    );
    expect(bad.status).toBe(1);
    const ms = Number(/EXIT 1 (\d+)/.exec(bad.stderr)?.[1]);
    expect(ms).toBeGreaterThanOrEqual(300);
    expect(ms).toBeLessThan(300 + 1000);
  });
});

/** A child whose stderr is read two seconds late: the pipe holds 64 KB, so the rest waits in
 *  the child, and an exit that comes first loses it. The two seconds start at the first byte,
 *  so a slow child start cannot let the reader catch up before the child writes. Resolves with
 *  the bytes the reader got. */
function childWithLateReader(body: string): Promise<{ status: number | null; bytes: number }> {
  const code = `import { exitWhenSettled } from ${JSON.stringify(libUrl)};\n${body}`;
  const p = spawn(process.execPath, ["--input-type=module", "-e", code], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH ?? "" },
  });
  let bytes = 0;
  let held = false;
  p.stderr.on("data", (d: Buffer) => {
    bytes += d.length;
    if (held) return;
    held = true;
    p.stderr.pause();
    setTimeout(() => p.stderr.resume(), 2000);
  });
  return new Promise((resolve) => {
    p.on("close", (status) => resolve({ status, bytes }));
  });
}
const FAILS_AFTER_1MB = `exitWhenSettled((async () => { process.stderr.write("x".repeat(1_000_000)); throw new Error("boom"); })(), { fallbackMs: FALLBACK, onError: (e) => process.stderr.write(e.message + "\\n") });`;

describe("exitWhenSettled's fallback waits for a pipe still being read (#2100)", () => {
  it("a 1 MB stderr write read two seconds late arrives whole, with the fallback at 10 s", async () => {
    const r = await childWithLateReader(FAILS_AFTER_1MB.replace("FALLBACK", "10_000"));
    expect(r.status).toBe(1);
    expect(r.bytes).toBe(1_000_000 + "boom\n".length);
  });

  it("the same write with a 0 ms fallback is cut short, so the fallback must wait", async () => {
    const r = await childWithLateReader(FAILS_AFTER_1MB.replace("FALLBACK", "0"));
    expect(r.bytes).toBeLessThan(1_000_000 + "boom\n".length);
  });

  it("the script's call site uses the 10 s fallback, not a shorter one", () => {
    const src = readFileSync(join(SCRIPTS, "fleet-daily.mts"), "utf-8");
    expect(src).toMatch(/exitWhenSettled\(main\(\), \{\s*fallbackMs: 10_000,/);
  });
});

// Each script that imports the shared guard still runs as `node scripts/x.mjs` (or
// `pnpm tsx scripts/x.mts`). A bad argument makes each one exit before any IO, so the exit
// code and the script's own stderr prefix prove main() ran: if isMain were false, every one
// would exit 0 with no output.
describe("scripts that use the shared isMain still run main() when invoked directly", () => {
  const TSX = ["--import", "tsx"];
  const cases: Array<[string, string[], number, string]> = [
    ["land-prs.mjs", ["--frobnicate"], 2, "land-prs:"],
    ["nightly-conductor.mjs", ["--only"], 1, "nightly-conductor: Error: --only needs a value"],
    ["pm-cockpit.mts", ["--frobnicate"], 2, "pm-cockpit:"],
    ["fleet-daily.mts", [], 1, "fleet-daily: Error: GITHUB_REPOSITORY must be set"],
    ["refresh-disposable-domains.mts", ["--frobnicate"], 1, "refresh-disposable-domains:"],
  ];
  it.each(cases)("%s %j exits %i", (file, args, code, stderr) => {
    const pre = file.endsWith(".mts") ? TSX : [];
    const r = spawnSync(process.execPath, [...pre, join(SCRIPTS, file), ...args], {
      encoding: "utf-8",
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(r.stderr).toContain(stderr);
    expect(r.status).toBe(code);
  });
});
