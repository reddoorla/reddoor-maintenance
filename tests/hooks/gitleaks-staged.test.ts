// The pre-commit leak guard, run against a throwaway repo. Keys are generated
// here at run time, so no key-shaped string is ever committed.
import { execFileSync, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const hook = resolve(here, "../../scripts/hooks/gitleaks-staged.sh");
const config = resolve(here, "../../.gitleaks.toml");

const pick = (alphabet: string, n: number) =>
  Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join("");
const awsKey = () => "AKIA" + pick("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", 16);
const googleKey = () =>
  "AIza" + pick("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-", 35);

function stage(files: Record<string, string>, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gitleaks-hook-"));
  execFileSync("git", ["init", "-q", dir]);
  copyFileSync(config, join(dir, ".gitleaks.toml"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  const run = spawnSync("sh", [hook], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

// The first case downloads the pinned gitleaks release into ~/.cache.
describe("pre-commit gitleaks hook", { timeout: 120_000 }, () => {
  it("blocks a staged AWS key and never prints it", () => {
    const key = awsKey();
    const run = stage({ "src/lib/aws.ts": `export const id = "${key}";\n` });
    expect(run.status).toBe(1);
    expect(run.output).toContain("aws-access-token");
    expect(run.output).not.toContain(key);
  });

  it("blocks an AWS key even inside an allowlisted page capture", () => {
    const key = awsKey();
    const run = stage({
      "matching/spec/capture/files/example.com/__analytics.js": `var a="${key}";\n`,
    });
    expect(run.status).toBe(1);
    expect(run.output).toContain("gitleaks aws-access-token at matching/spec/capture");
    expect(run.output).not.toContain(key);
  });

  it("lets a known-public Google key in a page capture through", () => {
    const run = stage({
      "matching/spec/capture/files/example.com/__analytics.js": `var k="${googleKey()}";\n`,
    });
    expect(run.status).toBe(0);
  });

  it("blocks the same Google key outside the capture paths", () => {
    const key = googleKey();
    const run = stage({ "src/lib/maps.ts": `export const maps = "${key}";\n` });
    expect(run.status).toBe(1);
    expect(run.output).toContain("gitleaks gcp-api-key at src/lib/maps.ts:1");
    expect(run.output).not.toContain(key);
  });

  it("lets a clean change through", () => {
    const run = stage({ "src/lib/x.ts": "export const x = 1;\n" });
    expect(run.status).toBe(0);
  });

  it("prints nothing from the line around a finding, such as a neighbouring password", () => {
    const password = pick("abcdefghijklmnopqrstuvwxyz", 12);
    const run = stage({ "src/lib/creds.json": `{"id":"${awsKey()}","pw":"${password}"}\n` });
    expect(run.status).toBe(1);
    expect(run.output).not.toContain(password);
    // Only the hook's own lines: no gitleaks Finding/Match context at all.
    const lines = run.output.split("\n").filter((l) => l.trim() !== "");
    expect(lines.every((l) => l.startsWith("pre-commit: "))).toBe(true);
  });

  it("downloads and checks the pinned release into an empty cache, then blocks", () => {
    const cache = mkdtempSync(join(tmpdir(), "gitleaks-cache-"));
    const run = stage(
      { "src/lib/aws.ts": `export const id = "${awsKey()}";\n` },
      { XDG_CACHE_HOME: cache },
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("gitleaks aws-access-token");
    expect(existsSync(join(cache, "reddoor-gitleaks", "8.30.1", "gitleaks"))).toBe(true);
  });

  it("says it did not scan, and drops the binary, when the cached gitleaks is broken", () => {
    const cache = mkdtempSync(join(tmpdir(), "gitleaks-cache-"));
    const bin = join(cache, "reddoor-gitleaks", "8.30.1", "gitleaks");
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, "#!/bin/sh\nexit 139\n", { mode: 0o755 });
    const run = stage({ "src/lib/x.ts": "export const x = 1;\n" }, { XDG_CACHE_HOME: cache });
    expect(run.status).toBe(0);
    expect(run.output).toContain("were not scanned");
    expect(existsSync(bin)).toBe(false);
  });

  it("keeps a working binary when gitleaks fails for another reason, such as a bad config", () => {
    const dir = mkdtempSync(join(tmpdir(), "gitleaks-hook-"));
    execFileSync("git", ["init", "-q", dir]);
    writeFileSync(join(dir, ".gitleaks.toml"), "[[rules]\nbroken\n");
    writeFileSync(join(dir, "x.ts"), "export const x = 1;\n");
    execFileSync("git", ["add", "-A"], { cwd: dir });
    const run = spawnSync("sh", [hook], { cwd: dir, encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(`${run.stdout}${run.stderr}`).toContain("were not scanned");
    const cache = join(
      process.env.XDG_CACHE_HOME || join(process.env.HOME ?? "/tmp", ".cache"),
      "reddoor-gitleaks",
      "8.30.1",
      "gitleaks",
    );
    expect(existsSync(cache)).toBe(true);
  });
});
