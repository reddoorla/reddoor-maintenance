import { describe, it, expect } from "vitest";
import {
  autoTickChecklist,
  type AutoTickSignals,
  type EvidenceRecord,
} from "../../src/reports/auto-tick.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";
import { gatingFields, isHealthGateClear } from "../../src/reports/checklist.js";
import type { PageIndexing } from "../../src/reports/search/client.js";

const NOW = new Date("2026-06-18T12:00:00.000Z");
const GOOGLE = "Maint: Google Indexed";
const PASS: EvidenceRecord = { result: "pass", checkedAt: NOW.toISOString(), note: "" };

function signals(over: Partial<AutoTickSignals> = {}): AutoTickSignals {
  return { search: { value: null, softFailed: false, notConfigured: false }, ...over };
}

describe("autoTickChecklist — Google Indexed", () => {
  const measured = (indexing: PageIndexing | undefined, position: number | null = 3) =>
    autoTickChecklist(
      makeWebsiteRow(),
      "Maintenance",
      NOW,
      signals({
        search: {
          value: {
            foundOnPage1: position !== null && position <= 10,
            position,
            propertyFound: true,
            ...(indexing && { indexing }),
          },
          softFailed: false,
          notConfigured: false,
        },
      }),
    ).get(GOOGLE);

  it("passes when Google says the home page is in the index, whatever its rank", () => {
    const indexed = { state: "indexed", detail: "Submitted and indexed" } as const;
    expect(measured(indexed)).toEqual({
      result: "pass",
      checkedAt: NOW.toISOString(),
      note: "Home page is in Google's index (Submitted and indexed); brand search #3",
    });
    expect(measured(indexed, 18)!.result).toBe("pass");
    expect(measured(indexed, null)!.note).toBe(
      "Home page is in Google's index (Submitted and indexed)",
    );
  });

  it("fails when Google left the home page out, even with the brand search on page 1", () => {
    expect(
      measured({ state: "not-indexed", detail: "Duplicate, Google chose different canonical" }),
    ).toEqual({
      result: "fail",
      checkedAt: NOW.toISOString(),
      note: "Home page is not in Google's index: Duplicate, Google chose different canonical",
    });
  });

  it.each<[string, PageIndexing | undefined, string]>([
    ["answered unknown", { state: "unknown", detail: "URL Inspection failed: 403" }, "403"],
    ["was not asked", undefined, "not inspected"],
  ])("is unknown, never a pass, when URL Inspection %s", (_name, indexing, note) => {
    expect(measured(indexing)!.result).toBe("unknown");
    expect(measured(indexing)!.note).toContain(note);
  });

  const errored = (search: Partial<AutoTickSignals["search"]>, property: string | null = null) =>
    autoTickChecklist(
      makeWebsiteRow({ url: "https://acme.com", searchConsoleProperty: property }),
      "Maintenance",
      NOW,
      signals({ search: { value: null, softFailed: true, notConfigured: false, ...search } }),
    ).get(GOOGLE)!.note;

  it("names the way out of every answer a refresh can change (#2456)", () => {
    const again = "press “refresh preview” to ask Google again";
    expect(errored({})).toBe(`Search Console unavailable this run: ${again}`);
    expect(errored({ denied: true })).toBe(
      `The reports account has no access to this site's Search Console property: add it there as a user, then ${again}`,
    );
    expect(measured({ state: "unknown", detail: "URL Inspection failed: 500" })!.note).toBe(
      `URL Inspection failed: 500; ${again}`,
    );
  });

  it("a refused property that would not cover the site says both (#2456)", () => {
    expect(errored({ denied: true }, "https://www.acme.com/")).toBe(
      "The reports account has no access to this site's Search Console property, and https://www.acme.com/ does not cover https://acme.com: set the site's Search Console property to one that does, and add the account to it as a user, then press “refresh preview” to ask Google again",
    );
    expect(errored({ denied: true }, "sc-domain:acme.com")).not.toContain("does not cover");
  });

  it("a fail and an unknown each block a Maintenance send; a pass and an opt-out do not", () => {
    const clears = (google: EvidenceRecord | undefined) =>
      isHealthGateClear({
        reportType: "Maintenance",
        autoEvidence: Object.fromEntries(
          gatingFields("Maintenance").flatMap((f) => {
            const ev = f === GOOGLE ? google : ({ ...PASS } as EvidenceRecord);
            return ev ? [[f, ev]] : [];
          }),
        ),
      });
    expect(clears(measured({ state: "indexed", detail: "x" }))).toBe(true);
    expect(clears(measured({ state: "not-indexed", detail: "x" }))).toBe(false);
    expect(clears(measured({ state: "unknown", detail: "x" }))).toBe(false);
    expect(clears(undefined)).toBe(false);
    const optedOut = autoTickChecklist(
      makeWebsiteRow({ acceptedWatchConditions: ["no search console"] }),
      "Maintenance",
      NOW,
      signals(),
    ).get(GOOGLE);
    expect(optedOut!.result).toBe("n/a");
    expect(clears(optedOut)).toBe(true);
  });

  it("is unknown, not fail, when no Search Console property matched the site (#942)", () => {
    // `propertyFound: false` means every subject resolved ZERO properties, so no query ran and
    // nothing was measured. It used to read "fail: Not on page 1", a client-facing SEO verdict
    // on data the system never saw. On a Testing report it also blocked the send for that
    // false reason.
    for (const reportType of ["Maintenance", "Testing"] as const) {
      const ev = autoTickChecklist(
        makeWebsiteRow(),
        reportType,
        NOW,
        signals({
          search: {
            value: { foundOnPage1: false, position: null, propertyFound: false },
            softFailed: false,
            notConfigured: false,
          },
        }),
      );
      expect(ev.get(GOOGLE), reportType).toEqual({
        result: "unknown",
        checkedAt: NOW.toISOString(),
        note: expect.stringMatching(
          /^No Search Console property matched this site: verify one for https:\/\/\S+ and add the reports account to it as a user, then press “refresh preview”/,
        ),
      });
    }
  });

  it("is unknown (no tick) when the Search Console call soft-failed", () => {
    const ev = autoTickChecklist(
      makeWebsiteRow(),
      "Maintenance",
      NOW,
      signals({ search: { value: null, softFailed: true, notConfigured: false } }),
    );
    expect(ev.get(GOOGLE)!.result).toBe("unknown");
  });

  it("is unknown, and says what to set, when the site is not enrolled", () => {
    const ev = autoTickChecklist(makeWebsiteRow(), "Maintenance", NOW, signals());
    expect(ev.get(GOOGLE)).toMatchObject({ result: "unknown" });
    expect(ev.get(GOOGLE)!.note).toContain("set its Search Console property");
  });

  it("is unknown, and SAYS SO, when the site is enrolled but Search Console is unconfigured here", () => {
    // The silent-skip hole: an enrolled site drafted in an environment with no GA/SC
    // credentials used to emit NO record at all, so the dashboard rendered a bare amber
    // "needs you" pill with no note and nothing to drill into. The environment gap is a
    // real finding — it must name itself.
    const ev = autoTickChecklist(
      makeWebsiteRow(),
      "Maintenance",
      NOW,
      signals({ search: { value: null, softFailed: false, notConfigured: true } }),
    );
    const g = ev.get(GOOGLE)!;
    expect(g.result).toBe("unknown");
    expect(g.checkedAt).toBe(NOW.toISOString());
    expect(g.note).toMatch(/not configured/i);
  });

  it("emits Google evidence for a Testing report too (Testing gates on all 13)", () => {
    const ev = autoTickChecklist(
      makeWebsiteRow(),
      "Testing",
      NOW,
      signals({
        search: {
          value: {
            foundOnPage1: true,
            position: 1,
            propertyFound: true,
            indexing: { state: "indexed", detail: "Submitted and indexed" },
          },
          softFailed: false,
          notConfigured: false,
        },
      }),
    );
    expect(ev.get(GOOGLE)!.result).toBe("pass");
  });

  it("emits nothing for Launch/Announcement (no checklist)", () => {
    const ev = autoTickChecklist(
      makeWebsiteRow(),
      "Launch",
      NOW,
      signals({
        search: {
          value: {
            foundOnPage1: true,
            position: 1,
            propertyFound: true,
            indexing: { state: "indexed", detail: "Submitted and indexed" },
          },
          softFailed: false,
          notConfigured: false,
        },
      }),
    );
    expect(ev.size).toBe(0);
  });
});

const DOMAIN = "Maint: Domain, DNS & SSL";
const FRESH = "2026-06-17T12:00:00.000Z"; // < 3 days before NOW

describe("autoTickChecklist — Domain, DNS & SSL", () => {
  it("passes for a custom domain with a fresh check and a comfortable cert", () => {
    const site = makeWebsiteRow({
      url: "https://acme.com",
      certDaysRemaining: 73,
      domainCheckedAt: FRESH,
    });
    const ev = autoTickChecklist(site, "Maintenance", NOW, signals());
    const d = ev.get(DOMAIN)!;
    expect(d.result).toBe("pass");
    expect(d.note).toMatch(/73d/);
  });

  it("fails (no tick) when the cert is within the 14-day renew window", () => {
    const site = makeWebsiteRow({
      url: "https://acme.com",
      certDaysRemaining: 9,
      domainCheckedAt: FRESH,
    });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(DOMAIN)!.result).toBe("fail");
  });

  it("treats exactly 14 days as fail and 15 days as pass (strict >14 boundary)", () => {
    const at14 = makeWebsiteRow({
      url: "https://acme.com",
      certDaysRemaining: 14,
      domainCheckedAt: FRESH,
    });
    const at15 = makeWebsiteRow({
      url: "https://acme.com",
      certDaysRemaining: 15,
      domainCheckedAt: FRESH,
    });
    expect(autoTickChecklist(at14, "Maintenance", NOW, signals()).get(DOMAIN)!.result).toBe("fail");
    expect(autoTickChecklist(at15, "Maintenance", NOW, signals()).get(DOMAIN)!.result).toBe("pass");
  });

  it("fails when the domain did not resolve / had no cert (certDaysRemaining null)", () => {
    const site = makeWebsiteRow({
      url: "https://acme.com",
      certDaysRemaining: null,
      domainCheckedAt: FRESH,
    });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(DOMAIN)!.result).toBe("fail");
  });

  it("is unknown (no tick) when the domain check is stale", () => {
    const site = makeWebsiteRow({
      url: "https://acme.com",
      certDaysRemaining: 73,
      domainCheckedAt: "2026-06-01T00:00:00.000Z", // >3 days old
    });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(DOMAIN)!.result).toBe(
      "unknown",
    );
  });

  it("omits domain evidence for a *.netlify.app site (no custom domain to verify)", () => {
    const site = makeWebsiteRow({
      url: "https://acme.netlify.app",
      certDaysRemaining: 73,
      domainCheckedAt: FRESH,
    });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(DOMAIN)!.result).toBe(
      "unknown",
    );
  });

  it("omits domain evidence when the domain was never checked", () => {
    const site = makeWebsiteRow({ url: "https://acme.com", domainCheckedAt: null });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(DOMAIN)!.result).toBe(
      "unknown",
    );
  });
});

const SECURITY = "Maint: Security Updates";

describe("autoTickChecklist — Security Updates", () => {
  it("passes when fresh with 0 critical and 0 high vulns", () => {
    const site = makeWebsiteRow({
      securityVulnsCritical: 0,
      securityVulnsHigh: 0,
      lastSecurityAuditAt: FRESH,
    });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(SECURITY)!.result).toBe(
      "pass",
    );
  });

  it("fails (with the count) when there are critical/high vulns", () => {
    const site = makeWebsiteRow({
      securityVulnsCritical: 2,
      securityVulnsHigh: 1,
      lastSecurityAuditAt: FRESH,
    });
    const e = autoTickChecklist(site, "Maintenance", NOW, signals()).get(SECURITY)!;
    expect(e.result).toBe("fail");
    expect(e.note).toMatch(/2 critical \/ 1 high/);
  });

  it("is unknown when the security audit is stale", () => {
    const site = makeWebsiteRow({
      securityVulnsCritical: 0,
      securityVulnsHigh: 0,
      lastSecurityAuditAt: "2026-06-01T00:00:00.000Z",
    });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(SECURITY)!.result).toBe(
      "unknown",
    );
  });

  it("omits when the security audit never ran (null counts / no timestamp)", () => {
    expect(
      autoTickChecklist(makeWebsiteRow(), "Maintenance", NOW, signals()).get(SECURITY)!.result,
    ).toBe("unknown");
  });
});

const DESKTOP = "Test: Desktop Browsers";
const MOBILE = "Test: Mobile Browsers";
const LINKS = "Test: Links & Navigation";

describe("autoTickChecklist — browser checks (Desktop / Mobile / Links)", () => {
  it("passes Desktop/Mobile/Links when the browser audit verdicts are true and fresh", () => {
    const site = makeWebsiteRow({
      crossbrowserOk: true,
      mobileOk: true,
      linksOk: true,
      brokenLinks: 0,
      browserCheckedAt: FRESH,
    });
    const ev = autoTickChecklist(site, "Testing", NOW, signals());
    expect(ev.get(DESKTOP)!.result).toBe("pass");
    expect(ev.get(MOBILE)!.result).toBe("pass");
    expect(ev.get(LINKS)!.result).toBe("pass");
  });

  it("fails a verdict that's false (with the broken-link count in the Links note)", () => {
    const site = makeWebsiteRow({
      crossbrowserOk: false,
      mobileOk: true,
      linksOk: false,
      brokenLinks: 3,
      browserCheckedAt: FRESH,
    });
    const ev = autoTickChecklist(site, "Testing", NOW, signals());
    expect(ev.get(DESKTOP)!.result).toBe("fail");
    expect(ev.get(MOBILE)!.result).toBe("pass");
    expect(ev.get(LINKS)!.result).toBe("fail");
    expect(ev.get(LINKS)!.note).toMatch(/3 broken/);
  });

  it("is unknown when the browser check is stale", () => {
    const site = makeWebsiteRow({
      crossbrowserOk: true,
      browserCheckedAt: "2026-06-01T00:00:00.000Z",
    });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(DESKTOP)!.result).toBe("unknown");
  });

  it("omits browser evidence entirely when the audit never ran (null verdict / no timestamp)", () => {
    const ev = autoTickChecklist(makeWebsiteRow(), "Testing", NOW, signals());
    expect(ev.get(DESKTOP)!.result).toBe("unknown");
    expect(ev.get(MOBILE)!.result).toBe("unknown");
    expect(ev.get(LINKS)!.result).toBe("unknown");
  });
});

describe("autoTickChecklist — the semantic inversion (a status for every gating item)", () => {
  it("emits 'unknown' for every gating Maintenance field when nothing has been measured", () => {
    const ev = autoTickChecklist(makeWebsiteRow(), "Maintenance", NOW, signals());
    for (const field of gatingFields("Maintenance")) {
      expect(ev.get(field)?.result).toBe("unknown");
    }
  });
  it("emits 'unknown' for every one of the 13 gating Testing fields when nothing has been measured", () => {
    const ev = autoTickChecklist(makeWebsiteRow(), "Testing", NOW, signals());
    for (const field of gatingFields("Testing")) {
      expect(ev.get(field)?.result).toBe("unknown");
    }
  });
  it("emits nothing for Launch/Announcement (no gating fields)", () => {
    expect(autoTickChecklist(makeWebsiteRow(), "Launch", NOW, signals()).size).toBe(0);
  });
});

// --- Dispatch-level integration tests for the 7 new evidence fns (health-gate Plan 4, Task 3) --
//
// Per R4.2, these tests are green only once `autoTickChecklist` dispatches the 7 evidence fns
// (this task). The fns themselves are module-private — exercised ONLY through
// `autoTickChecklist(...).get(FIELD)`, never called directly — so a swapped case body or a
// mistyped field-string literal in the dispatch switch (auto-tick.ts) fails these assertions
// instead of shipping undetected.
const STALE = "2026-06-01T00:00:00.000Z"; // > 3 days before NOW
const DEPLOY = "Maint: Deploy & Function Health";
const CMS = "Maint: CMS Checked";
const PASS_EV = { result: "pass" as const, checkedAt: FRESH, note: "" };
const UPTIME = "Maint: Uptime Checked";
const TITLES = "Test: Page Titles & Meta";
const FORMS = "Test: Form Functionality";
const INTERACTIONS = "Test: Interactions & Animations";
const UPDATES = "Test: Verified After Updates";

describe("autoTickChecklist — Deploy & Function Health evidence", () => {
  it("passes when the build is ready AND function-health is pass, both fresh", () => {
    const site = makeWebsiteRow({
      deployStatus: "ready",
      deployCheckedAt: FRESH,
      functionHealth: "pass",
      functionHealthCheckedAt: FRESH,
    });
    const e = autoTickChecklist(site, "Maintenance", NOW, signals()).get(DEPLOY)!;
    expect(e.result).toBe("pass");
    expect(e.note).toMatch(/build ready/i);
  });

  it("reads a ready build in any letter case, as the other readers do (#1926)", () => {
    const site = makeWebsiteRow({
      deployStatus: "Ready",
      deployCheckedAt: FRESH,
      functionHealth: "pass",
      functionHealthCheckedAt: FRESH,
    });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(DEPLOY)!.result).toBe("pass");
  });

  it("fails when the build is not ready", () => {
    const site = makeWebsiteRow({
      deployStatus: "error",
      deployCheckedAt: FRESH,
      functionHealth: "pass",
      functionHealthCheckedAt: FRESH,
    });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(DEPLOY)!.result).toBe("fail");
  });

  it("fails when the function is unhealthy", () => {
    const site = makeWebsiteRow({
      deployStatus: "ready",
      deployCheckedAt: FRESH,
      functionHealth: "fail",
      functionHealthCheckedAt: FRESH,
    });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(DEPLOY)!.result).toBe("fail");
  });

  it("is unknown when either freshness stamp is stale", () => {
    const site = makeWebsiteRow({
      deployStatus: "ready",
      deployCheckedAt: FRESH,
      functionHealth: "pass",
      functionHealthCheckedAt: STALE,
    });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(DEPLOY)!.result).toBe(
      "unknown",
    );
  });
});

describe("autoTickChecklist — CMS Checked evidence", () => {
  it("passes when cmsReachable is pass and the function-health stamp is fresh", () => {
    const site = makeWebsiteRow({ cmsReachable: "pass", functionHealthCheckedAt: FRESH });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(CMS)!.result).toBe("pass");
  });

  it("fails when cmsReachable is fail", () => {
    const site = makeWebsiteRow({ cmsReachable: "fail", functionHealthCheckedAt: FRESH });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(CMS)!.result).toBe("fail");
  });

  it("is unknown when the check is stale", () => {
    const site = makeWebsiteRow({ cmsReachable: "pass", functionHealthCheckedAt: STALE });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(CMS)!.result).toBe("unknown");
  });
});

// #911. n/a needs BOTH halves: /health fresh and silent about the CMS (`prismic: "skipped"` →
// null), AND the nightly Prismic sweep's blank verdict under a fresh stamp. Neither is "no CMS"
// alone — /health says "skipped" for a placeholder-repo Prismic site, and the sweep writes the
// same blank for no config AND for a config naming only a placeholder repository
// (`reddoor-wireframer`: data-dynamiq, a real Prismic site). What discriminates a site with a
// CMS is /health's own pass/fail, which is returned first. Each "has a CMS" row below differs
// from the no-CMS row in exactly one field, so the n/a branch cannot pass on a proxy.
describe("autoTickChecklist — CMS Checked on a site with no CMS (#911)", () => {
  /** The sweep's stamp, deliberately NOT `FRESH` (the /health stamp), so an assertion on the
   *  n/a record's `checkedAt` can tell which of the two it carries. */
  const SWEEP_AT = "2026-06-18T05:00:00.000Z";
  /** LAHI's measured shape: /health answered fresh with no CMS verdict (`prismic: "skipped"`
   *  → null), and the drift sweep found no Prismic config in its repository. */
  const noCms = (over: Parameters<typeof makeWebsiteRow>[0] = {}) =>
    makeWebsiteRow({
      functionHealth: "pass",
      functionHealthCheckedAt: FRESH,
      cmsReachable: null,
      prismicModels: null,
      prismicModelsCheckedAt: SWEEP_AT,
      prismicModelsDrift: "not a Prismic site (no repositoryName) — skipped",
      ...over,
    });
  const cms = (site: ReturnType<typeof makeWebsiteRow>) =>
    autoTickChecklist(site, "Maintenance", NOW, signals()).get(CMS)!;
  const gateClear = (site: ReturnType<typeof makeWebsiteRow>) =>
    isHealthGateClear({
      reportType: "Maintenance",
      autoEvidence: {
        ...Object.fromEntries(gatingFields("Maintenance").map((f) => [f, PASS_EV])),
        [CMS]: cms(site),
      },
    });

  it("is n/a, with a note that says why, and does not block the send gate", () => {
    const e = cms(noCms());
    expect(e.result).toBe("n/a");
    expect(e.note).toMatch(/no CMS verdict from \/health/i);
    expect(e.note).toMatch(/no live Prismic config \(none, or only a placeholder\)/i);
    expect(gateClear(noCms())).toBe(true);
  });

  it("carries the SWEEP's stamp as the n/a record's checkedAt (the evidence n/a rests on)", () => {
    expect(cms(noCms()).checkedAt).toBe(SWEEP_AT);
  });

  it("data-dynamiq shape: /health pass + sweep blank-and-fresh (placeholder config) is pass, not n/a", () => {
    // data-dynamiq's slicemachine config names `reddoor-wireframer`, a placeholder by operator
    // ruling, so the sweep writes the same blank verdict it writes for LAHI. Its /health really
    // probes Prismic and answers ok — that verdict must win.
    const e = cms(
      noCms({
        cmsReachable: "pass",
        prismicModelsDrift: "not a Prismic site (no repositoryName) — skipped",
      }),
    );
    expect(e.result).toBe("pass");
    expect(e.checkedAt).toBe(FRESH);
  });

  it("stays unknown (blocked) for a site WITH a CMS whose /health reported no CMS verdict", () => {
    const e = cms(noCms({ prismicModels: "pass", prismicModelsDrift: null }));
    expect(e.result).toBe("unknown");
    expect(gateClear(noCms({ prismicModels: "pass", prismicModelsDrift: null }))).toBe(false);
  });

  it("stays unknown when the model sweep could not read the site (verdict `unknown`)", () => {
    expect(cms(noCms({ prismicModels: "unknown" })).result).toBe("unknown");
  });

  it("stays unknown when the model sweep has never run for the site", () => {
    expect(cms(noCms({ prismicModelsCheckedAt: null })).result).toBe("unknown");
  });

  it("stays unknown when the sweep's 'no Prismic config' is stale (>3d)", () => {
    expect(cms(noCms({ prismicModelsCheckedAt: STALE })).result).toBe("unknown");
  });

  it("stays blocked when /health has never run, even with no Prismic config", () => {
    expect(cms(noCms({ functionHealthCheckedAt: null })).result).toBe("unknown");
    expect(gateClear(noCms({ functionHealthCheckedAt: null }))).toBe(false);
  });

  it("stays unknown when /health is stale, even with no Prismic config", () => {
    expect(cms(noCms({ functionHealthCheckedAt: STALE })).result).toBe("unknown");
  });

  it("still fails a site with a CMS whose probe failed", () => {
    const site = noCms({ cmsReachable: "fail", prismicModels: "pass", prismicModelsDrift: null });
    expect(cms(site).result).toBe("fail");
    expect(gateClear(site)).toBe(false);
  });

  it("a /health CMS failure outranks the sweep's 'no Prismic config'", () => {
    expect(cms(noCms({ cmsReachable: "fail" })).result).toBe("fail");
  });
});

describe("autoTickChecklist — Uptime evidence", () => {
  it("passes when reachableOk is pass and the browser check is fresh", () => {
    const site = makeWebsiteRow({ reachableOk: "pass", browserCheckedAt: FRESH });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(UPTIME)!.result).toBe("pass");
  });

  it("fails when reachableOk is fail", () => {
    const site = makeWebsiteRow({ reachableOk: "fail", browserCheckedAt: FRESH });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(UPTIME)!.result).toBe("fail");
  });

  it("is unknown when the browser check is stale", () => {
    const site = makeWebsiteRow({ reachableOk: "pass", browserCheckedAt: STALE });
    expect(autoTickChecklist(site, "Maintenance", NOW, signals()).get(UPTIME)!.result).toBe(
      "unknown",
    );
  });
});

describe("autoTickChecklist — Titles & Meta evidence (Testing)", () => {
  it("passes when titleMetaOk is pass and fresh", () => {
    const site = makeWebsiteRow({ titleMetaOk: "pass", browserCheckedAt: FRESH });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(TITLES)!.result).toBe("pass");
  });

  it("fails when titleMetaOk is fail", () => {
    const site = makeWebsiteRow({ titleMetaOk: "fail", browserCheckedAt: FRESH });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(TITLES)!.result).toBe("fail");
  });

  it("is unknown when the browser check is stale", () => {
    const site = makeWebsiteRow({ titleMetaOk: "pass", browserCheckedAt: STALE });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(TITLES)!.result).toBe("unknown");
  });
});

describe("autoTickChecklist — Form Functionality evidence (Testing)", () => {
  it("passes when formE2eOk is pass and fresh", () => {
    const site = makeWebsiteRow({ formE2eOk: "pass", formE2eCheckedAt: FRESH });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(FORMS)!.result).toBe("pass");
  });

  it("fails when formE2eOk is fail", () => {
    const site = makeWebsiteRow({ formE2eOk: "fail", formE2eCheckedAt: FRESH });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(FORMS)!.result).toBe("fail");
  });

  it("is n/a when the audit ran but the site has no contact form (verdict cleared, stamp set)", () => {
    const site = makeWebsiteRow({ formE2eOk: null, formE2eCheckedAt: FRESH });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(FORMS)!.result).toBe("n/a");
  });

  it("is unknown when the form-e2e check is stale", () => {
    const site = makeWebsiteRow({ formE2eOk: "pass", formE2eCheckedAt: STALE });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(FORMS)!.result).toBe("unknown");
  });
});

describe("autoTickChecklist — Interactions evidence (Testing)", () => {
  it("passes when smokeOk is pass and fresh", () => {
    const site = makeWebsiteRow({ smokeOk: "pass", lastSmokeAt: FRESH });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(INTERACTIONS)!.result).toBe(
      "pass",
    );
  });

  it("fails when smokeOk is fail", () => {
    const site = makeWebsiteRow({ smokeOk: "fail", lastSmokeAt: FRESH });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(INTERACTIONS)!.result).toBe(
      "fail",
    );
  });

  it("is unknown when the smoke suite is stale", () => {
    const site = makeWebsiteRow({ smokeOk: "pass", lastSmokeAt: STALE });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(INTERACTIONS)!.result).toBe(
      "unknown",
    );
  });
});

describe("autoTickChecklist — Tested After Updates evidence (Testing)", () => {
  it("passes when defaultBranchCi is passing and fresh", () => {
    const site = makeWebsiteRow({ defaultBranchCi: "passing", githubSignalsAt: FRESH });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(UPDATES)!.result).toBe("pass");
  });

  it("fails when defaultBranchCi is failing", () => {
    const site = makeWebsiteRow({ defaultBranchCi: "failing", githubSignalsAt: FRESH });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(UPDATES)!.result).toBe("fail");
  });

  it("is n/a when the repo has no CI (defaultBranchCi === 'none'), even if the stamp is stale", () => {
    const site = makeWebsiteRow({ defaultBranchCi: "none", githubSignalsAt: STALE });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(UPDATES)!.result).toBe("n/a");
  });

  it("is unknown when defaultBranchCi is pending", () => {
    const site = makeWebsiteRow({ defaultBranchCi: "pending", githubSignalsAt: FRESH });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(UPDATES)!.result).toBe("unknown");
  });

  it("is unknown when a passing/failing signal is stale", () => {
    const site = makeWebsiteRow({ defaultBranchCi: "passing", githubSignalsAt: STALE });
    expect(autoTickChecklist(site, "Testing", NOW, signals()).get(UPDATES)!.result).toBe("unknown");
  });
});
