import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock resolveSites so it returns no sites: prepareFleetSites / runRecipeOverSites
// then iterate an empty array (no clone, no git, no network, no recipe run), while
// we assert what the self-updating command PASSED to resolveSites.
vi.mock("../../src/cli/fleet/resolve-sites.js", () => ({ resolveSites: vi.fn() }));

import { resolveSites } from "../../src/cli/fleet/resolve-sites.js";
import { runSelfUpdatingCommand } from "../../src/cli/commands/self-updating.js";

beforeEach(() => {
  vi.mocked(resolveSites).mockReset();
  vi.mocked(resolveSites).mockResolvedValue([]); // empty inventory: no clone/recipe/git
});

describe("self-updating forwards --workdir to resolveSites (--fleet turso)", () => {
  it("passes workdir through so the roster can compute {workdir}/{slug}", async () => {
    await runSelfUpdatingCommand(undefined, { fleet: "turso", workdir: "/tmp/x", dry: true });
    expect(vi.mocked(resolveSites)).toHaveBeenCalledWith(
      expect.objectContaining({ fleet: "turso", workdir: "/tmp/x" }),
    );
  });

  it("omits workdir entirely when --workdir is not supplied (conditional spread)", async () => {
    await runSelfUpdatingCommand(undefined, { fleet: "turso", dry: true });
    const arg = vi.mocked(resolveSites).mock.calls[0]?.[0] ?? {};
    expect(arg).not.toHaveProperty("workdir");
    expect(arg).toMatchObject({ fleet: "turso" });
  });
});
