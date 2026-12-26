import { describe, it, expect } from "vitest";
import { buildCockpitModel } from "../../../src/dashboard/fleet-cockpit.js";
import { buildSitesView } from "../../src/lib/cockpit/view.js";
import { deployCell } from "../../src/lib/overview/view.js";
import { makeWebsiteRow } from "../../../tests/_helpers/website-row.js";
import type { WebsiteRow } from "../../../src/fleet/site-row.js";

// #2055: a deploy reading the nightly check has not refreshed lately is not a
// green "ready". The Sites table's Deploy badge and the overview's Deploy cell
// must agree on which readings are stale.
const NOW = new Date("2026-06-11T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

function site(over: Partial<WebsiteRow>): WebsiteRow {
  return makeWebsiteRow({ id: "recD", name: "Delta", deployStatus: "ready", ...over });
}

/** The one Sites card the page would draw for this site. */
function cardDeploy(row: WebsiteRow) {
  const model = buildCockpitModel([row], [], {}, "https://dash.example", NOW, [], [], new Map());
  const view = buildSitesView(model, NOW);
  const card = Object.values(view.cards)[0];
  expect(card, "the site has a card").toBeDefined();
  return card!.deploy;
}

describe("the Sites Deploy badge reads a stale check as unknown", () => {
  it("keeps a ready deploy checked a day ago green", () => {
    const d = cardDeploy(site({ deployCheckedAt: ago(1), lastDeployAt: ago(2) }));
    expect(d.kind).not.toBe("unknown");
    expect(d).toMatchObject({ label: expect.stringMatching(/^ready/) });
    expect("cls" in d && d.cls).toBe("deploy ready");
  });

  it("says Not checked lately for a reading older than the window", () => {
    expect(cardDeploy(site({ deployCheckedAt: ago(5), lastDeployAt: ago(6) }))).toEqual({
      kind: "text",
      cls: "deploy unknown",
      label: "Not checked lately",
    });
  });

  it("keeps the link to a stale deploy's log", () => {
    const row = site({
      deployStatus: "error",
      deployCheckedAt: ago(5),
      deployLogUrl: "https://app.netlify.example/deploys/1",
    });
    expect(cardDeploy(row)).toEqual({
      kind: "link",
      cls: "deploy unknown",
      label: "Not checked lately",
      href: "https://app.netlify.example/deploys/1",
    });
  });

  it("says Not checked lately for a status with no check stamp", () => {
    expect(cardDeploy(site({ deployCheckedAt: null, deployStatus: "ready" }))).toEqual({
      kind: "text",
      cls: "deploy unknown",
      label: "Not checked lately",
    });
  });

  it("stays unknown, with no stale text, when there is no deploy status", () => {
    expect(cardDeploy(site({ deployCheckedAt: ago(5), deployStatus: null }))).toEqual({
      kind: "unknown",
    });
    expect(cardDeploy(site({ deployCheckedAt: ago(1), deployStatus: null }))).toEqual({
      kind: "unknown",
    });
  });
});

describe("the Sites badge and the overview's Deploy cell agree on freshness", () => {
  const cases: Array<[string, string | null]> = [
    ["a day ago", ago(1)],
    ["five days ago", ago(5)],
    ["never", null],
  ];
  for (const [name, stamp] of cases) {
    it(`for a check ${name}`, () => {
      const row = site({ deployCheckedAt: stamp, lastDeployAt: ago(2) });
      const cell = deployCell(row, NOW);
      const badge = cardDeploy(row);
      const badgeFresh = !("label" in badge && badge.label === "Not checked lately");
      expect(badgeFresh).toBe(cell.fresh);
    });
  }
});
