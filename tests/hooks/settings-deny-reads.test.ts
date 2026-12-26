import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// #1431: Read, Grep and Glob could copy the repo's `.env` or a container's `/proc/self/environ`
// into an agent's output. This pins the rules; that Claude Code honours them was probed by hand on
// 2026-12-26 (docs/journal/2026-12-26-1731-deny-env-and-proc-reads.md), because a unit test cannot run it.
const SETTINGS = fileURLToPath(new URL("../../.claude/settings.json", import.meta.url));

describe(".claude/settings.json denied reads", () => {
  const deny: string[] = JSON.parse(readFileSync(SETTINGS, "utf8")).permissions.deny;

  it("denies the credential store, the repo's env files and /proc", () => {
    expect(deny).toEqual(
      expect.arrayContaining([
        "Read(~/.config/reddoor-maint/**)",
        "Read(./.env)",
        "Read(./.env.*)",
        "Read(//proc/**)",
      ]),
    );
  });

  // `Read(/proc/**)` means <project>/proc/**: one slash anchors at the project, two at the
  // filesystem root. The probe read /proc/version straight through the one-slash form.
  it("has no single-slash path, which would match inside the project and nowhere else", () => {
    expect(deny.filter((r) => /^(Read|Edit)\(\/(?!\/)/.test(r))).toEqual([]);
  });
});
