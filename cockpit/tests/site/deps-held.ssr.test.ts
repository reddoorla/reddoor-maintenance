/**
 * #1953 (3): the packages the shared preset holds on purpose show on the site page, in the
 * dependency tile, as "Held by the shared preset: a, b". Nothing when none are held.
 */
import { describe, it, expect } from "vitest";
import { buildSiteView } from "../../src/lib/site/view.js";
import { makeWebsiteRow } from "../../../tests/_helpers/website-row.js";

const now = new Date("2026-12-26T12:00:00Z");
const depsTile = (over: Parameters<typeof makeWebsiteRow>[0]) => {
  const site = makeWebsiteRow({
    name: "Zeta",
    status: "maintained",
    depsDrifted: 0,
    depsMajorBehind: 0,
    ...over,
  });
  const view = buildSiteView(site, [], [], null, now, null);
  return view.health!.find((t) => t.label === "Dependency updates")!;
};

describe("the site page's held packages (#1953)", () => {
  it("names the packages the shared preset holds, beside the behind count", () => {
    expect(
      depsTile({ depsMajorBehind: 1, depsHeldPackages: ["typescript@6", "@types/node@24"] }).sub,
    ).toBe("1 major behind; Held by the shared preset: typescript@6, @types/node@24");
  });

  it("shows the held line alone when nothing is behind", () => {
    expect(depsTile({ depsHeldPackages: ["typescript@6"] }).sub).toBe(
      "Held by the shared preset: typescript@6",
    );
  });

  it("shows nothing for an empty or unread held list", () => {
    expect(depsTile({ depsHeldPackages: [] }).sub).toBeNull();
    expect(depsTile({ depsHeldPackages: null }).sub).toBeNull();
  });
});
