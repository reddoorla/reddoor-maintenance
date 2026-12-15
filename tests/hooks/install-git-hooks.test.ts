import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve(__dirname, "../../scripts/hooks/install-git-hooks.mjs");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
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
    execFileSync(process.execPath, [script], { cwd: dir });
    expect(hooksPath(dir)).toBe(".githooks");
  });

  it("leaves a core.hooksPath someone set on purpose alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "hooks-"));
    git(dir, "init", "-q");
    git(dir, "config", "core.hooksPath", "my-hooks");
    execFileSync(process.execPath, [script], { cwd: dir, stdio: "ignore" });
    expect(hooksPath(dir)).toBe("my-hooks");
  });

  it("does nothing outside a git checkout", () => {
    const dir = mkdtempSync(join(tmpdir(), "hooks-"));
    execFileSync(process.execPath, [script], { cwd: dir });
    expect(hooksPath(dir)).toBe("");
  });
});
