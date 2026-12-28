/** #1931: the words of a `report --test-…` command, through bin.ts's real cac command,
 *  since cac decides which of them reach `runReportCommand` and how. Every case is
 *  refused before a store opens; the child has no credentials to open one with. */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../..");

function report(...args: string[]) {
  const r = spawnSync(
    join(repoRoot, "node_modules/.bin/tsx"),
    [join(repoRoot, "src/cli/bin.ts"), "report", ...args],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: join(tmpdir(), "no-such-home") },
    },
  );
  return { code: r.status, text: r.stdout + r.stderr };
}

describe("report --test-verdict and --test-streak refuse words they would drop", () => {
  it.each([
    ["unquoted words", ["ts_b", "clean", "except", "the", "footer"], "clean except the footer"],
    [
      "words after --",
      ["ts_b", "clean", "--", "except", "the", "footer"],
      "clean except the footer",
    ],
    ["the verdict itself after --", ["ts_b", "--", "clean"], "got 1 word (clean)"],
  ])("a verdict with %s", (_name, words, named) => {
    const r = report("--test-verdict", ...words);
    expect(r.text).toContain(named);
    expect(r.text).toContain("quote a verdict and leave out any bare --");
    expect(r.code).toBe(2);
  });

  it("a word after --test-streak", () => {
    const r = report("--test-streak", "extra");
    expect(r.text).toContain("--test-streak takes no argument");
    expect(r.code).toBe(2);
  });
});
