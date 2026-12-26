import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import SitePage from "../../src/routes/s/[slug]/+page.svelte";
import SitesPage from "../../src/routes/fleet/+page.svelte";
import { buildSitesView } from "../../src/lib/cockpit/view.js";
import { buildFleetTableModel, parseFleetTableQuery } from "../../../src/dashboard/fleet-table.js";
import { buildSiteView } from "../../src/lib/site/view.js";
import { buildSiteAlarmContext } from "../../../src/dashboard/fleet-cockpit.js";
import { renderPage } from "../_helpers/parity.js";
import { built, siteRow, NOW, BASE } from "./fixtures.js";

/**
 * #1583: the six-point score reads "Onboarding". The roster checklist under it
 * keeps its name, "Setup", because it lists the cells still to fill. Both pages
 * are pinned: the score's label and the checklist's own label.
 */

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});

const CLEAN = siteRow({ id: "recC", name: "Clean", url: "https://clean.example.com" });
const GIT_ONLY = siteRow({
  id: "recO",
  name: "Only Git",
  url: "https://o.example.com",
  gitRepo: null,
});
const GAP_SITE = siteRow({ id: "recG", name: "Gappy", ga4PropertyId: null, gitRepo: null });

const sitesPage = (sites: Parameters<typeof built>[0]) =>
  renderPage(SitesPage, {
    data: {
      model: buildFleetTableModel(sites, parseFleetTableQuery(new URLSearchParams())),
      sites: buildSitesView(built(sites), NOW),
    },
  });

const sitePage = (site: typeof GIT_ONLY) => {
  const alarm = buildSiteAlarmContext(site, [], BASE, NOW);
  return renderPage(SitePage, {
    data: { view: buildSiteView(site, [], [], null, NOW, alarm, null) },
  });
};

// Comments and whitespace between the words are Svelte's markers, so they are allowed.
const GAP = "(?:\\s|<!--[^>]*-->)*";

describe("the six-point score is labelled Onboarding", () => {
  it("on Sites, the card's score reads Onboarding and its tooltip says so", () => {
    const html = sitesPage([CLEAN]);
    expect(html).toMatch(
      new RegExp(
        `<span class="setup" title="Onboarding complete">${GAP}Onboarding: <strong>6/6</strong>`,
      ),
    );
    expect(html).not.toMatch(/Setup: <strong>/);
  });

  it("on /s/:slug, the score reads Onboarding and is not called Setup", () => {
    const html = sitePage(CLEAN);
    expect(html).toMatch(
      new RegExp(`Onboarding 6/6 — ${GAP}<span class="setup-ok">complete</span>`),
    );
    expect(html).not.toMatch(/Setup 6\/6/);
  });
});

describe("the roster checklist keeps its name, Setup", () => {
  it("on Sites, a row with a gap lists its checklist as Setup", () => {
    expect(sitesPage([GAP_SITE])).toContain('<ul class="setup-gaps" aria-label="Setup">');
  });

  it("on /s/:slug, a site with a gap lists its checklist as Setup", () => {
    const html = sitePage(GIT_ONLY);
    expect(html).toContain('<ul class="setup-gaps" aria-label="Setup">');
    expect(html).toMatch(new RegExp(`Onboarding 6/6 — ${GAP}<span class="setup-missing">`));
  });
});
