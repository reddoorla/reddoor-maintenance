import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve(__dirname, "../../scripts/hooks/install-git-hooks.mjs");
// Every case runs as a fresh developer's install would, with CI unset and no
// global or system git config (a global core.hooksPath would otherwise
// decide the outcome), whatever environment the suite itself runs in.
const { CI: _ci, ...rest } = process.env;
const devEnv = { ...rest, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: devEnv }).trim();
const hooksPath = (cwd: string) => {
  try {
    return git(cwd, "config", "--get", "core.hooksPath");
  } catch {
    return "";
  }
};

describe("install-git-hooks (pnpm prepare)", () => {
  it("points an unconfigured checkout at .githooks", () => {
    const dir = mkdtempSync(join(tmpdir(), "hooks-"));
    git(dir, "init", "-q");
    execFileSync(process.execPath, [script], { cwd: dir, env: devEnv });
    expect(hooksPath(dir)).toBe(".githooks");
  });

  it("leaves a core.hooksPath someone set on purpose alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "hooks-"));
    git(dir, "init", "-q");
    git(dir, "config", "core.hooksPath", "my-hooks");
    execFileSync(process.execPath, [script], { cwd: dir, env: devEnv, stdio: "ignore" });
    expect(hooksPath(dir)).toBe("my-hooks");
  });

  it("does nothing outside a git checkout", () => {
    const dir = mkdtempSync(join(tmpdir(), "hooks-"));
    execFileSync(process.execPath, [script], { cwd: dir, env: devEnv });
    expect(hooksPath(dir)).toBe("");
  });

  it("does nothing in CI, so the release job's version commit runs no hook", () => {
    const dir = mkdtempSync(join(tmpdir(), "hooks-"));
    git(dir, "init", "-q");
    execFileSync(process.execPath, [script], { cwd: dir, env: { ...devEnv, CI: "true" } });
    expect(hooksPath(dir)).toBe("");
  });
});
