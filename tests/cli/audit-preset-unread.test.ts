/**
 * #1953: a run whose org preset was unread says so once in the audit command's output, where
 * fleet-security.yml reads it, and never in `--json` output, which stays an array.
 */
import { describe, it, expect, vi } from "vitest";
import type { AuditResult, Site } from "../../src/types.js";

let presetUnread = true;
vi.mock("../../src/audits/index.js", async (original) => ({
  ...(await original<typeof import("../../src/audits/index.js")>()),
  runOneAudit: async (_site: Site, audit: string): Promise<AuditResult> =>
    ({
      audit,
      site: "acme",
      status: "pass",
      summary: "ok",
      details: {
        entries: [],
        outdated: {
          outdated: 1,
          major: 1,
          behind: ["typescript@6"],
          held: [],
          ...(presetUnread ? { presetUnread: true } : {}),
        },
      },
    }) as never,
}));

const { runAuditCommand } = await import("../../src/cli/commands/audit.js");
const lines = (output: string) =>
  output.split("\n").filter((l) => l.startsWith("DEPS_PRESET_UNREAD "));

describe("the audit command and an unread org preset (#1953)", () => {
  it("prints one line at the start of a line, and none when the preset was read", async () => {
    presetUnread = true;
    expect(lines((await runAuditCommand(".", { only: "deps" })).output)).toHaveLength(1);
    presetUnread = false;
    expect(lines((await runAuditCommand(".", { only: "deps" })).output)).toEqual([]);
  });

  it("keeps --json output an array", async () => {
    presetUnread = true;
    const { output } = await runAuditCommand(".", { only: "deps", json: true });
    expect(JSON.parse(output)).toHaveLength(1);
  });
});
