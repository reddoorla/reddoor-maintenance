/**
 * #1814: a run that scanned no route (0 of 0) is not a measurement. Its Sites row and its
 * site page read the same dash a site never scanned reads, and so does the alarm.
 */
import { describe, it, expect } from "vitest";
import { buildSitesView } from "../../src/lib/cockpit/view.js";
import { buildSiteView } from "../../src/lib/site/view.js";
import { buildCockpitModel } from "../../../src/dashboard/fleet-cockpit.js";
import { makeWebsiteRow } from "../../../tests/_helpers/website-row.js";
import type { WebsiteRow } from "../../../src/fleet/site-row.js";

const BASE = "https://reddoor-maintenance.netlify.app";
const now = new Date("2026-12-26T12:00:00Z");
const FRESH = now.toISOString();
const DASH = "—";

const zeta = (over: Partial<WebsiteRow> = {}): WebsiteRow =>
  makeWebsiteRow({
    id: "recZeta",
    name: "Zeta",
    status: "maintained",
    url: "https://zeta.example.com",
    a11yCheckedAt: FRESH,
    ...over,
  });

/** The Sites row's a11y cell, and the site page's health block for one site. */
function views(site: WebsiteRow): {
  cell: string;
  health: Array<{ label: string; display: string; sub: string | null }> | null;
} {
  const model = buildCockpitModel([site], [], {}, BASE, now);
  const cell = buildSitesView(model, now).cards["zeta"]!.a11y;
  const health = buildSiteView(site, [], [], null, now, null, null).health;
  return { cell, health };
}

const a11yTile = (health: ReturnType<typeof views>["health"]) =>
  health?.find((t) => t.label === "Accessibility issues") ?? null;

describe("a run that scanned no route reads as never scanned (#1814)", () => {
  it("shows the dash on the Sites row and the site page, as a site never scanned does", () => {
    // A dependency reading keeps the site page's health block, so the tile is checked too.
    const noRoute = views(
      zeta({ a11yViolations: 0, a11yRoutesScanned: 0, a11yRoutesTotal: 0, depsDrifted: 0 }),
    );
    const never = views(
      zeta({
        a11yViolations: null,
        a11yRoutesScanned: null,
        a11yRoutesTotal: null,
        a11yCheckedAt: null,
        depsDrifted: 0,
      }),
    );
    expect(noRoute.cell).toBe(DASH);
    expect(a11yTile(noRoute.health)).toEqual({
      label: "Accessibility issues",
      display: DASH,
      sub: null,
    });
    expect(noRoute).toEqual(never);
  });

  it("keeps the dash, and names what was skipped, when every route is a declared skip", () => {
    const { cell, health } = views(
      zeta({
        a11yViolations: 0,
        a11yRoutesScanned: 0,
        a11yRoutesTotal: 0,
        a11yRoutesSkipped: [{ route: "Contact form", reason: "declared absent" }],
        depsDrifted: 0,
      }),
    );
    expect(cell).toBe(DASH);
    expect(a11yTile(health)!.display).toBe(DASH);
    expect(a11yTile(health)!.sub).toContain("Contact form");
  });

  it("still shows a measured run's count and coverage", () => {
    const measured = views(zeta({ a11yViolations: 2, a11yRoutesScanned: 5, a11yRoutesTotal: 5 }));
    expect(measured.cell).toBe("2");
    expect(a11yTile(measured.health)).toEqual({
      label: "Accessibility issues",
      display: "2",
      sub: "5 of 5 routes scanned",
    });
  });
});
