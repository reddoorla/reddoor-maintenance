import { describe, it, expect } from "vitest";
import { UNATTENDED_BY } from "../../../src/reports/report-row.js";
import {
  overviewFromSnapshot,
  CHECK_PROOF,
  CHECK_SLUGS,
  checkNameForSlug,
  checkVerdicts,
  checkVerdictsFromSnapshot,
  FORM_TEST_FAILED,
  HEALTH_CHECK_NAMES,
  HOW_WE_COUNT,
  LADDER_LINES,
  NIGHTLY_STEPS,
  NOT_YET,
  latelyView,
  UNREADABLE,
  expectedNight,
  launchingClauses,
  liveCell,
  outcomeText,
  pacificMonthStart,
  numbersView,
  sparkGeometry,
  stepNumber,
  urlStatusText,
  windowed,
} from "../../src/lib/overview/view.js";
import type { OverviewNight } from "../../../src/fleet-daily/read.js";
import type { WebsiteRow } from "../../../src/fleet/site-row.js";
import { NIGHTLIES } from "../../../scripts/nightly-conductor.mjs";
import { DEFAULT_COPY } from "../../../src/reports/copy.js";
import { makeSubmissionRow } from "../../../tests/_helpers/submission-row.js";
import { A11Y_STALE_DAYS, PRODUCTION_STALE_DAYS } from "../../../src/alerts/production-signals.js";

/**
 * P1-78g: the overview's model (workspace briefs/2026-10-26-p1-78g-overview.md).
 * Every number it shows is pinned here against fixture rows.
 */

import {
  NOW,
  FRESH,
  STALE,
  datesFrom,
  event,
  healthy,
  night,
  report,
  snapshot,
  spread,
  trafficBlock,
} from "./fixtures.js";
import { trafficWindows } from "../../../src/fleet-daily/traffic.js";
import {
  cockpitModelFromSnapshot,
  deploysToShow,
  type CockpitSnapshot,
} from "../../../src/dashboard/snapshot-views.js";

describe("section 1: the one-line status", () => {
  it("counts the sites in our care and says all are live", () => {
    const v = overviewFromSnapshot(snapshot(), NOW);
    // Dated: a nightly reading, never "now" (FRESH is 06:30Z, 11:30pm PT the night before).
    expect(v.status.line).toBe(
      "2 sites in our care. All live. Nothing needs attention. Checked Oct 26, 11:30pm PT.",
    );
    expect(v.status.broken).toEqual([]);
  });

  it("names a Broken site, in plain words, with its age", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "recA", name: "Acme" }),
          healthy({ id: "recB", name: "Bravo", reachableOk: "fail" }),
        ],
        digest: { "uptime:recB": { metric: 1, firstFlaggedAt: "2026-10-25" } },
      }),
      NOW,
    );
    expect(v.status.cls).toBe("broken");
    expect(v.status.line).toBe(
      "2 sites in our care. 1 not live at the last check. 1 live. 1 site broken. Checked Oct 26, 11:30pm PT.",
    );
    // In plain words, not the triage title ("a sampled page did not answer 2xx or 3xx").
    expect(v.status.broken).toEqual([
      {
        key: "recB",
        siteName: "Bravo",
        url: "/s/bravo",
        reasons: "a page on the site did not answer at the last check",
        age: "first flagged 2 days ago",
      },
    ]);
    expect(v.status.parts.find((p) => p.text === "1 site broken.")?.href).toBe("/triage#broken");
  });

  it.each([
    [1, "a lead came in but the email about it failed, so nobody may know"],
    [2, "2 leads came in but the emails about them failed, so nobody may know"],
  ])("does not call %i failed lead email(s) a bounce", (n, words) => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        rollup: {
          spamTotals: { honeypot: 0, tooFast: 0, markedSpam: 0 },
          notifyBounces: {
            recA: { total: 0, permanent: 0, failed: { n, latest: "2026-11-10T21:47:05.419Z" } },
          },
          windowDays: { screenOuts: 30, bounces: 14 },
          computedAt: NOW.toISOString(),
        },
      }),
      NOW,
    );
    expect(v.status.broken.map((b) => b.reasons)).toEqual([words]);
  });
});

describe("section 2: is every site live?", () => {
  it("one row per maintained site, launching ones left out", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "recA", name: "Acme" }),
          healthy({ id: "recL", name: "Launchy", status: "launching" }),
        ],
      }),
      NOW,
    );
    expect(v.live.map((r) => r.siteName)).toEqual(["Acme"]);
    expect(v.live[0]!.live).toEqual({
      ok: true,
      text: "Live",
      at: "Oct 26, 11:30pm PT",
      atIso: FRESH,
      unsampled: false,
    });
    expect(v.live[0]!.domain.text).toBe("60 days left");
  });

  it("Live names a fresh uptime fail even when the address resolves", () => {
    const v = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme", reachableOk: "fail" })] }),
      NOW,
    );
    expect(v.live[0]!.live).toMatchObject({ ok: false, text: "A page not answering" });
    expect(v.status.line).toContain("1 not live at the last check.");
  });

  it("Live names an address that does not resolve", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme", urlResolves: "fail", urlStatus: "404" })],
      }),
      NOW,
    );
    expect(v.live[0]!.live).toMatchObject({
      ok: false,
      text: "Address not answering (page not found, 404)",
    });
  });

  it("a stale form-test pass reads 'not tested lately', never working", () => {
    const v = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme", formE2eCheckedAt: STALE })] }),
      NOW,
    );
    expect(v.live[0]!.forms).toEqual({
      ok: null,
      text: "Not tested lately",
      fresh: false,
      testFailed: false,
    });
  });

  it("names the newest real lead, not spam", () => {
    const v = overviewFromSnapshot(
      snapshot({
        submissions: [
          makeSubmissionRow({
            id: "s1",
            siteId: "recA",
            status: "spam_auto",
            submittedAt: "2026-10-27T17:00:00.000Z",
          }),
          makeSubmissionRow({
            id: "s2",
            siteId: "recA",
            status: "read",
            submittedAt: "2026-10-27T13:00:00.000Z",
          }),
        ],
      }),
      NOW,
    );
    expect(v.live.find((r) => r.siteName === "Acme")!.lastLead).toBe("last real lead 5 hours ago");
  });
});

describe("section 2: a stale URL probe beside a fresh page failure (#1846)", () => {
  it("names the fresh page failure, dated by the browser check, and not the stale probe", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({
            id: "recA",
            name: "Acme",
            urlCheckedAt: STALE,
            urlResolves: "fail",
            browserCheckedAt: FRESH,
            reachableOk: "fail",
          }),
        ],
      }),
      NOW,
    );
    expect(v.live[0]!.live).toEqual({
      ok: false,
      text: "A page not answering",
      at: "Oct 26, 11:30pm PT",
      atIso: FRESH,
      unsampled: false,
    });
  });
});

describe("section 3: leads", () => {
  const subs = [
    ...Array.from({ length: 3 }, (_, i) =>
      makeSubmissionRow({
        id: `r${i}`,
        siteId: "recR",
        formType: "rsvp",
        status: "read",
        notifyStatus: "sent",
        submittedAt: "2026-10-10T12:00:00.000Z",
      }),
    ),
    makeSubmissionRow({
      id: "a1",
      siteId: "recA",
      status: "new",
      notifyStatus: "sent",
      submittedAt: "2026-09-10T12:00:00.000Z",
    }),
    makeSubmissionRow({
      id: "a2",
      siteId: "recA",
      status: "archived",
      notifyStatus: "failed",
      submittedAt: "2026-06-15T12:00:00.000Z",
    }),
    makeSubmissionRow({
      id: "a3",
      siteId: "recA",
      status: "spam_auto",
      submittedAt: "2026-10-02T12:00:00.000Z",
    }),
    makeSubmissionRow({
      id: "a4",
      siteId: "recA",
      status: "spam",
      submittedAt: "2026-10-03T12:00:00.000Z",
    }),
  ];

  it("splits the screening, all time and this month", () => {
    const v = overviewFromSnapshot(
      snapshot({
        submissions: subs,
        screenOuts: [
          { siteId: "recA", date: "2026-10-05", honeypot: 4, tooFast: 1 },
          { siteId: "recA", date: "2026-09-30", honeypot: 9, tooFast: 0 },
        ],
        nights: [night("2026-10-26")],
      }),
      NOW,
    );
    expect(v.leads.allTime).toEqual({
      submissions: 7,
      accepted: 5,
      notified: 4,
      screened: 1,
      byHand: 1,
    });
    expect(v.leads.thisMonth).toEqual({
      submissions: 5,
      accepted: 3,
      notified: 3,
      screened: 1,
      byHand: 1,
    });
    expect(v.leads.since).toBe("Jun 15, 2026");
    // Stopped before storage stands alone: 248, never 248 + 1 screened.
    expect(v.leads.stoppedAllTime).toBe("248");
    expect(v.leads.stoppedAsOf).toBe("Oct 26");
    expect(v.leads.stoppedThisMonth).toBe("5");
  });

  it("keeps the RSVP site in the per-site table beside the total", () => {
    const v = overviewFromSnapshot(snapshot({ submissions: subs }), NOW);
    expect(
      v.leads.perSite.map((s) => [
        s.siteName,
        s.submissions,
        s.accepted,
        s.notified,
        s.screened,
        s.byHand,
      ]),
    ).toEqual([
      ["Acme", 4, 2, 1, 1, 1],
      ["Rsvp Site", 3, 3, 3, 0, 0],
    ]);
    // The headline names the biggest site and its share: 4 of the 7.
    expect(v.leads.biggest).toEqual({
      siteName: "Acme",
      submissions: 4,
      share: 57,
      formKind: "a contact form",
      accepted: 2,
    });
  });

  it("with no fleet_daily night, stopped before storage is not yet collected", () => {
    const v = overviewFromSnapshot(snapshot({ nights: [] }), NOW);
    expect(v.leads.stoppedAllTime).toBe(NOT_YET);
  });
});

describe("section 4: client reports", () => {
  it("does not count a report the send run approved itself as approved by one of us (R19)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        reports: [report({ id: "r1" }), report({ id: "u1", approvedBy: UNATTENDED_BY })],
      }),
      NOW,
    );
    expect(v.reports.sent).toEqual({ real: 2, approvedFirst: 1, aroundGate: 1, testSends: 0 });
  });

  it("counts real sends: the test sends are left out", () => {
    const v = overviewFromSnapshot(
      snapshot({
        reports: [
          report({ id: "r1" }),
          report({ id: "r2", approvedBy: null }),
          report({ id: "t1", approvedBy: "test send via Claude" }),
          report({ id: "t2", approvedBy: "Test Send via Claude (preview)" }),
          report({ id: "g1", approvedAt: null }),
          report({ id: "d1", sentAt: null, approvedToSend: false }),
        ],
      }),
      NOW,
    );
    expect(v.reports.sent).toEqual({ real: 3, approvedFirst: 2, aroundGate: 1, testSends: 2 });
  });

  it("counts a bounced report apart, never as sent (#1852)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        reports: [
          report({ id: "r1" }),
          report({ id: "b1", deliveryStatus: "bounced" }),
          report({ id: "t1", approvedBy: "test send via Claude", deliveryStatus: "bounced" }),
        ],
      }),
      NOW,
    );
    expect(v.reports.sent).toEqual({ real: 1, approvedFirst: 1, aroundGate: 0, testSends: 1 });
    expect(v.reports.bounced).toBe(1);
  });

  it("says a bounced report bounced in the Lately feed, and a delivered one sent (#1852)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        reports: [
          report({
            id: "b1",
            reportId: "REP-B",
            sentAt: "2026-10-27T07:00:00.000Z",
            deliveryStatus: "bounced",
          }),
          report({ id: "s1", reportId: "REP-S", sentAt: "2026-10-27T08:00:00.000Z" }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.text)).toEqual([
      "Maintenance report sent",
      "Maintenance report bounced",
    ]);
  });

  it("pins the clause each new How-we-count sentence carries (#1852, #1853, #1861)", () => {
    const text = (term: string) => HOW_WE_COUNT.find((x) => x.term === term)!.text;
    expect(text("Reports sent")).toContain(
      "those are counted apart as bounced, since they never reached the client",
    );
    expect(text("Next report due")).toContain(
      "A report past its due day reads as overdue, with how many days it has waited",
    );
    expect(text("Lighthouse")).toContain('the middle reads "not checked lately"');
    expect(text("The nightly audit bar")).toContain(
      "A run that starts late is timed from when it really began, once that is recorded; until then, or if it could not be recorded, its usual start time stands in.",
    );
    expect(text("The nightly audit bar")).toContain(
      "Five hours after the run started, with no record for its night, the bar says the run was not recorded, unless the next start comes first.",
    );
  });

  it("names the six checks a report carries, each with the job that proves it", () => {
    const v = overviewFromSnapshot(snapshot(), NOW);
    expect(v.reports.checks.map((c) => c.name)).toEqual(DEFAULT_COPY.maintenanceChecks);
    for (const c of v.reports.checks) expect(c.proof).toMatch(/^Step \d/);
  });

  it("shows each site's waiting drafts", () => {
    const v = overviewFromSnapshot(
      snapshot({
        reports: [report({ id: "p1", approvedToSend: false, sentAt: null, approvedAt: null })],
      }),
      NOW,
    );
    expect(v.reports.perSite.find((r) => r.siteName === "Acme")!.waiting).toBe("1");
  });
});

describe("section 5: what runs every night", () => {
  it("derives the times from the cron, before daylight saving ends", () => {
    const v = overviewFromSnapshot(snapshot(), NOW);
    expect(v.nightly.startsAt).toBe("11:07pm PT");
    expect(v.nightly.sendsAt).toBe("9:07am PT");
  });

  it("and after it ends on Nov 1", () => {
    const v = overviewFromSnapshot(snapshot(), new Date("2026-11-05T18:00:00.000Z"));
    expect(v.nightly.startsAt).toBe("10:07pm PT");
    expect(v.nightly.sendsAt).toBe("8:07am PT");
  });

  it("lists the conductor's eight steps in its own order", () => {
    expect(NIGHTLY_STEPS.map((s) => s.file)).toEqual(
      NIGHTLIES.map((n: { file: string }) => n.file),
    );
  });

  it("reads scale and reliability from fleet_daily", () => {
    const failed = night("2026-10-25");
    failed.counts.steps["fleet-smoke.yml"] = {
      outcome: "completed",
      runId: 2,
      conclusion: "failure",
    };
    const v = overviewFromSnapshot(snapshot({ nights: [night("2026-10-26"), failed] }), NOW);
    // Kinds of check that ran, and the most sites one reached; never "checks on each".
    expect(v.nightly.scale).toBe(
      "3 kinds of check ran on the night of Oct 26, reaching up to 2 sites",
    );
    expect(v.nightly.reliability).toBe(
      "15 of 16 nightly steps ran to the end over the last 2 nights",
    );
    expect(v.nightly.steps[6]!.sites).toBe("1 site that night");
    expect(v.nightly.steps[0]!.sites).toBe("the whole database, every site's records in one copy");
    expect(v.nightly.steps[7]!.sites).toBe("sites with a report due");
  });

  it("with no fleet_daily row, every count says not yet collected, never 0", () => {
    const v = overviewFromSnapshot(snapshot({ nights: [] }), NOW);
    expect(v.nightly.scale).toBe(NOT_YET);
    expect(v.nightly.reliability).toBe(NOT_YET);
    // The /how step cells read blank here, the page says once why (#1855).
    expect(v.nightly.steps.map((s) => s.outcome)).toEqual(Array(8).fill(""));
    expect(v.upkeep.automerged).toBe(NOT_YET);
    expect(v.upkeep.vulnsCleared).toBe(NOT_YET);
    expect(v.upkeep.depsBehind).toBe(NOT_YET);
    expect(v.prsMerged).toBe(NOT_YET);
  });
});

describe("sections 6 and 7: windows over fleet_daily", () => {
  it("one night alone has nothing to subtract", () => {
    const v = overviewFromSnapshot(snapshot({ nights: [night("2026-10-26")] }), NOW);
    // Review round 3 (O4): it says when counting started, never 0, and agrees with
    // How we count's one night.
    expect(v.upkeep.automerged).toBe(
      "counting started on the night of Oct 26; the first figure comes after a second night",
    );
    // Review round 3 (O5): dated, and how many sites the sum covers.
    expect(v.upkeep.depsBehind).toBe(
      "5, added up across the 2 sites read on the night of Oct 26 (one package behind on three sites counts three times)",
    );
  });

  it("subtracts the oldest night inside 30 from the newest", () => {
    const nights = [
      night("2026-10-26", {
        events: { value: { pr_automerged: 168, vuln_cleared: 36 } },
        prsMerged: { value: 662 },
      }),
      night("2026-10-25", {
        events: { reason: "read failed", value: null },
        prsMerged: { reason: "x", value: null },
      }),
      night("2026-10-20"),
      night("2026-09-20", {
        events: { value: { pr_automerged: 1, vuln_cleared: 1 } },
        prsMerged: { value: 1 },
      }),
    ];
    const v = overviewFromSnapshot(snapshot({ nights }), NOW);
    expect(v.upkeep.automerged).toBe("68 over the last 6 nights");
    expect(v.upkeep.vulnsCleared).toBe("26 over the last 6 nights");
    expect(v.prsMerged).toBe("62 over the last 6 nights");
  });

  it("windowed skips an unmeasured night rather than reading it as 0", () => {
    const w = windowed(
      [night("2026-10-26"), night("2026-10-25", { prsMerged: { reason: "x", value: null } })],
      (c) => c.prsMerged.value,
    );
    expect(w).toBeNull();
  });

  it("names open vulnerabilities with what is fixing them", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({
            id: "recA",
            name: "Acme",
            securityVulnsHigh: 2,
            lastSecurityAuditAt: FRESH,
            securityAdvisories: [],
          }),
        ],
      }),
      NOW,
    );
    expect(v.upkeep.open).toEqual([
      {
        siteId: "recA",
        siteName: "Acme",
        text: expect.stringMatching(/^has 2 critical or high vulnerabilities; /),
      },
    ]);
  });
});

describe("review round 1: the counts behind every shown number", () => {
  const draft = (id: string, siteId: string) =>
    report({ id, siteId, approvedToSend: false, sentAt: null, approvedAt: null });

  it("counts every draft waiting for a yes, on any site (C1)", () => {
    // Two drafts on one site and one on an Attention site: 3.
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "recA", name: "Acme" }),
          healthy({ id: "recB", name: "Bravo", pScore: 50 }),
          healthy({ id: "recW", name: "Wren", pScore: 80 }),
        ],
        reports: [draft("p1", "recA"), draft("p2", "recA"), draft("p3", "recB")],
      }),
      NOW,
    );
    // Acme's drafts cannot be approved yet (no recipients), which puts Acme in
    // Attention too: the feed's approval group, which holds only sites with nothing
    // worse, would count 0 here.
    expect(v.status.counts).toEqual({
      broken: 0,
      fleetBroken: 0,
      attention: 2,
      fleetAttention: 0,
      watch: 1,
      approval: 3,
      // No launching or misspelt site among these: nothing off the bar (review round 2, D).
      offCare: {
        broken: { launching: 0, other: 0 },
        attention: { launching: 0, other: 0 },
        watch: { launching: 0, other: 0 },
      },
    });
    expect(v.status.parts.map((p) => [p.text, p.href])).toEqual([
      ["3 sites in our care.", undefined],
      ["All live.", undefined],
      ["2 sites need attention this week.", "/triage#attention"],
      ["1 site to watch.", "/triage#watch"],
      // Every draft is on an Attention site, so the Triage page has no approval
      // group: the count opens this page's own table (review round 2, C4).
      ["3 reports wait for your yes.", "#ov-reports"],
      ["Checked Oct 26, 11:30pm PT.", undefined],
    ]);
    expect(v.reports.perSite.map((r) => [r.siteName, r.waiting])).toEqual([
      ["Acme", "2"],
      ["Bravo", "1"],
      ["Wren", "0"],
    ]);
  });

  it("a key missing from a measured running total is 0, not unmeasured (C2)", () => {
    const nights = [
      night("2026-10-26", { events: { value: { pr_automerged: 5 } } }),
      night("2026-10-25", { events: { value: { pr_automerged: 2, vuln_cleared: 1 } } }),
      night("2026-10-24", { events: { value: {} } }),
    ];
    const v = overviewFromSnapshot(snapshot({ nights }), NOW);
    // vuln_cleared: 0 (missing on the newest) less 0 (missing on the base).
    expect(v.upkeep.vulnsCleared).toBe("0 over the last 2 nights");
    expect(v.upkeep.automerged).toBe("5 over the last 2 nights");
  });

  it("Deploy reads a stale check as unknown, never a green 'published' (C3)", () => {
    const at = (over: Partial<WebsiteRow>) =>
      overviewFromSnapshot(
        snapshot({ sites: [healthy({ id: "recA", name: "Acme", ...over })] }),
        NOW,
      ).live[0]!.deploy;
    expect(at({})).toEqual({ ok: true, text: "Published 2 days ago", fresh: true });
    expect(at({ deployCheckedAt: STALE })).toEqual({
      ok: null,
      text: "Not checked lately",
      fresh: false,
    });
    expect(at({ deployStatus: "error" })).toEqual({
      ok: false,
      text: "Latest deploy failed",
      fresh: true,
    });
    // No raw Netlify status in the cell.
    expect(at({ deployStatus: "building" })).toEqual({
      ok: null,
      text: "A deploy was in progress",
      fresh: true,
    });
  });

  it("a stored status the code does not know is no kind of lead (C4)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        submissions: [
          makeSubmissionRow({ id: "x1", siteId: "recA", status: "new", submittedAt: FRESH }),
        ],
        rawSubmissionEnums: new Map([["x1", { status: "quarantined", formType: "contact" }]]),
      }),
      NOW,
    );
    expect(v.leads.allTime).toEqual({
      submissions: 1,
      accepted: 0,
      notified: 0,
      screened: 0,
      byHand: 0,
    });
    expect(v.live.find((r) => r.siteName === "Acme")!.lastLead).toBe("no real lead yet");
  });

  it("approved first compares instants, not strings (C5)", () => {
    // Same moment, two spellings: "…00Z" sorts after "…00.000Z" as text.
    const v = overviewFromSnapshot(
      snapshot({
        reports: [
          report({
            id: "s1",
            approvedAt: "2026-09-02T16:07:00Z",
            sentAt: "2026-09-02T16:07:00.000Z",
          }),
        ],
      }),
      NOW,
    );
    expect(v.reports.sent).toEqual({ real: 1, approvedFirst: 1, aroundGate: 0, testSends: 0 });
  });

  it("a failed fleet_daily read says not readable, never not yet collected (C6)", () => {
    const v = overviewFromSnapshot(snapshot({ nights: null }), NOW);
    expect(v.nightly.scale).toBe(UNREADABLE);
    expect(v.nightly.reliability).toBe(UNREADABLE);
    expect(v.nightly.steps.map((s) => s.outcome)).toEqual(Array(8).fill(UNREADABLE));
    expect(v.upkeep.automerged).toBe(UNREADABLE);
    expect(v.upkeep.depsBehind).toBe(UNREADABLE);
    expect(v.prsMerged).toBe(UNREADABLE);
    expect(v.leads.stoppedAllTime).toBe(UNREADABLE);
    expect(v.nightsCollected).toBeNull();
  });

  it("names the Lighthouse medians, each area on its own (T4, O7)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({
            id: "a",
            name: "A",
            pScore: 90,
            rScore: 100,
            bpScore: 70,
            seoScore: null,
            lastLighthouseAuditAt: FRESH,
          }),
          healthy({
            id: "b",
            name: "B",
            pScore: 60,
            rScore: 80,
            bpScore: 90,
            seoScore: 91,
            lastLighthouseAuditAt: FRESH,
          }),
          healthy({
            id: "c",
            name: "C",
            pScore: 70,
            rScore: 90,
            bpScore: 80,
            seoScore: 99,
            lastLighthouseAuditAt: FRESH,
          }),
        ],
      }),
      NOW,
    );
    expect(v.reports.lighthouse).toEqual([
      { label: "Performance", median: "70", measured: true },
      { label: "Accessibility", median: "90", measured: true },
      { label: "Best practices", median: "80", measured: true },
      { label: "SEO", median: "95", measured: true },
    ]);
  });

  it("leaves a score out of the medians when its audit is stale (#1844)", () => {
    const mixed = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "a", name: "A", pScore: 90, lastLighthouseAuditAt: FRESH }),
          healthy({ id: "b", name: "B", pScore: 10, lastLighthouseAuditAt: STALE }),
        ],
      }),
      NOW,
    );
    expect(mixed.reports.lighthouse[0]).toEqual({
      label: "Performance",
      median: "90",
      measured: true,
    });
    expect(mixed.reports.lighthouseAsOf).toBe("Oct 26");
  });

  it("reads the median as not checked lately when every score is stale (#1844)", () => {
    const stale = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "b", name: "B", pScore: 10, lastLighthouseAuditAt: STALE })],
      }),
      NOW,
    );
    expect(stale.reports.lighthouse[0]).toEqual({
      label: "Performance",
      median: "Not checked lately",
      measured: false,
    });
    expect(stale.reports.lighthouseAsOf).toBeNull();
  });

  it("keeps not yet collected when no site has a score at all (#1844)", () => {
    const none = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "c", name: "C", pScore: null })] }),
      NOW,
    );
    expect(none.reports.lighthouse[0]).toEqual({
      label: "Performance",
      median: NOT_YET,
      measured: false,
    });
  });

  it("names each site's next report due (T4)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "recA", name: "Acme", maintenanceFreq: "Monthly" }),
          healthy({ id: "recR", name: "Rsvp Site" }),
        ],
        reports: [report({ id: "m1", siteId: "recA", sentAt: "2026-10-02T16:07:00.000Z" })],
      }),
      NOW,
    );
    expect(v.reports.perSite.map((r) => [r.siteName, r.nextDue])).toEqual([
      ["Acme", "Maintenance, Nov 2"],
      ["Rsvp Site", "none scheduled"],
    ]);
  });

  it("says an overdue report is overdue, and one due today is due today (#1853)", () => {
    const overdue = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme", maintenanceFreq: "Monthly" })],
        reports: [report({ id: "m1", siteId: "recA", sentAt: "2026-09-20T16:07:00.000Z" })],
      }),
      NOW,
    );
    expect(overdue.reports.perSite[0]!.nextDue).toBe("Maintenance, overdue since Oct 20 (7 days)");
    const today = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme", maintenanceFreq: "Monthly" })],
        reports: [report({ id: "m1", siteId: "recA", sentAt: "2026-09-27T16:07:00.000Z" })],
      }),
      NOW,
    );
    expect(today.reports.perSite[0]!.nextDue).toBe("Maintenance, due today");
  });

  it("a site with no base date reads due today at every hour, Pacific or UTC (#1853)", () => {
    // No maintenance day and no send: the next report is due now, whatever the hour.
    const at = (iso: string) =>
      overviewFromSnapshot(
        snapshot({
          sites: [healthy({ id: "recA", name: "Acme", maintenanceFreq: "Monthly" })],
          reports: [],
        }),
        new Date(iso),
      ).reports.perSite[0]!.nextDue;
    // 00:30 UTC on the 27th is still the 26th in Los Angeles.
    expect(at("2026-10-26T20:00:00.000Z")).toBe("Maintenance, due today");
    expect(at("2026-10-27T00:30:00.000Z")).toBe("Maintenance, due today");
  });

  it("a type with no base date still reads due today when the other is dated the same evening (#1853)", () => {
    // Maintenance is based (Sep 27, so due Oct 27 UTC); Testing has no day and no send, so
    // it is due today. At 20:00 UTC on the 26th, and at 00:30 UTC on the 27th (still the
    // 26th in Los Angeles), Testing is the one due today, not Maintenance a day later.
    const at = (iso: string) =>
      overviewFromSnapshot(
        snapshot({
          sites: [
            healthy({
              id: "recA",
              name: "Acme",
              maintenanceFreq: "Monthly",
              maintenanceDay: "2026-09-27",
              testingFreq: "Monthly",
            }),
          ],
          reports: [],
        }),
        new Date(iso),
      ).reports.perSite[0]!.nextDue;
    expect(at("2026-10-26T20:00:00.000Z")).toBe("Testing, due today");
    expect(at("2026-10-27T00:30:00.000Z")).toBe("Testing, due today");
  });

  it("a site with a base date still reads by the Pacific day (#1853)", () => {
    // Sent Sep 27, so due Oct 27 (stored as that UTC day). At 00:30 UTC on the 27th it is
    // the 26th in Los Angeles, so the report is still upcoming, not due today.
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme", maintenanceFreq: "Monthly" })],
        reports: [report({ id: "m1", siteId: "recA", sentAt: "2026-09-27T16:07:00.000Z" })],
      }),
      new Date("2026-10-27T00:30:00.000Z"),
    );
    expect(v.reports.perSite[0]!.nextDue).toBe("Maintenance, Oct 27");
  });

  it("with no night recorded yet, says so and leaves the step cells blank (#1855)", () => {
    const none = overviewFromSnapshot(snapshot({ nights: [] }), NOW);
    expect(none.nightly.noNight).toBe(true);
    for (const st of none.nightly.steps) {
      expect(st.outcome).toBe("");
      expect(st.lastFinished).not.toBe(NOT_YET);
      expect(st.sites).not.toBe(NOT_YET);
    }
    const some = overviewFromSnapshot(snapshot({ nights: [night("2026-10-26")] }), NOW);
    expect(some.nightly.noNight).toBe(false);
    expect(some.nightly.steps.map((st) => st.outcome)).not.toContain("");
    // Nights not read at all stay unreadable, never "no night yet".
    const unread = overviewFromSnapshot(snapshot({ nights: null }), NOW);
    expect(unread.nightly.noNight).toBe(false);
    expect(unread.nightly.steps[0]!.outcome).toBe(UNREADABLE);
  });

  it("with both report types due, names the earlier and the type that is due first (#1845)", () => {
    const sentMaintenanceFirst = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({
            id: "recA",
            name: "Acme",
            maintenanceFreq: "Monthly",
            testingFreq: "Quarterly",
          }),
        ],
        reports: [
          report({
            id: "m1",
            siteId: "recA",
            reportType: "Maintenance",
            sentAt: "2026-10-02T16:07:00.000Z",
          }),
          report({
            id: "t1",
            siteId: "recA",
            reportType: "Testing",
            sentAt: "2026-08-15T16:07:00.000Z",
          }),
        ],
      }),
      NOW,
    );
    // Maintenance is due Nov 2, Testing Nov 15: the earlier one is named.
    expect(sentMaintenanceFirst.reports.perSite[0]!.nextDue).toBe("Maintenance, Nov 2");
    const swapped = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({
            id: "recA",
            name: "Acme",
            maintenanceFreq: "Quarterly",
            testingFreq: "Monthly",
          }),
        ],
        reports: [
          report({
            id: "m1",
            siteId: "recA",
            reportType: "Maintenance",
            sentAt: "2026-08-20T16:07:00.000Z",
          }),
          report({
            id: "t1",
            siteId: "recA",
            reportType: "Testing",
            sentAt: "2026-10-10T16:07:00.000Z",
          }),
        ],
      }),
      NOW,
    );
    // Now Testing is due Nov 10, Maintenance Nov 20: the type follows the dates.
    expect(swapped.reports.perSite[0]!.nextDue).toBe("Testing, Nov 10");
  });

  it("names each step's result and when it last finished, with data present (T4, O5, O13)", () => {
    const newest = night("2026-10-26");
    newest.counts.steps["fleet-smoke.yml"] = {
      outcome: "completed",
      runId: 2,
      conclusion: "timed_out",
    };
    newest.counts.steps["fleet-prismic-sync.yml"] = {
      outcome: "running",
      runId: 2,
      conclusion: null,
    };
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "recA", name: "Acme", lastSecurityAuditAt: "2026-10-27T06:40:00.000Z" }),
          healthy({ id: "recR", name: "Rsvp Site", lastSecurityAuditAt: STALE }),
        ],
        nights: [newest, night("2026-10-25")],
      }),
      NOW,
    );
    const step = (file: string) => v.nightly.steps[stepNumber(file) - 1]!;
    expect(step("fleet-security.yml")).toMatchObject({
      outcome: "ran to the end",
      lastFinished: "Oct 26, 11:40pm PT",
    });
    // GitHub's own words never show raw.
    expect(step("fleet-smoke.yml").outcome).toBe("ran out of time");
    // A step that stamps no site: the run it last finished in, and how.
    expect(step("fleet-db-backup.yml").lastFinished).toBe(
      "in the run that started Oct 26, 11:07pm PT",
    );
    // Still running on the newest night, so the night before is its last finish.
    expect(step("fleet-prismic-sync.yml")).toMatchObject({
      outcome: "still running when the night was written",
      lastFinished: "in the run that started Oct 25, 11:07pm PT",
    });
    // A stamping step no site has stamped.
    expect(step("fleet-smoke.yml").lastFinished).toBe("no site stamped yet");
  });

  it("outcomeText words every GitHub conclusion, and an unknown one plainly (O13)", () => {
    expect(outcomeText({ outcome: "completed", runId: 1, conclusion: "failure" })).toBe("failed");
    expect(outcomeText({ outcome: "completed", runId: 1, conclusion: "weird_new" })).toBe(
      "did not succeed",
    );
    expect(
      outcomeText({ outcome: "failed", runId: null, conclusion: "dispatch-failed", error: "x" }),
    ).toBe("could not start");
    expect(outcomeText(null)).toBe("not recorded");
  });

  it("counts the nights collected (T4)", () => {
    expect(overviewFromSnapshot(snapshot({ nights: [] }), NOW).nightsCollected).toBe("0 nights");
    expect(
      overviewFromSnapshot(snapshot({ nights: [night("2026-10-26"), night("2026-10-24")] }), NOW)
        .nightsCollected,
    ).toBe("2 nights");
  });

  it("reliability counts calendar nights and says which were not recorded (O14)", () => {
    const v = overviewFromSnapshot(
      snapshot({ nights: [night("2026-10-26"), night("2026-10-24")] }),
      NOW,
    );
    expect(v.nightly.reliability).toBe(
      "16 of 16 nightly steps ran to the end over the last 3 nights (the night of Oct 25 not recorded)",
    );
  });

  // 20 since 2026-11-03: renewal runs at about 30 days left, so 21 to 30 is its usual lag.
  it("the domain cell flags 20 days or fewer (O8), not a cert inside its renewal window", () => {
    const cell = (d: number) =>
      overviewFromSnapshot(
        snapshot({ sites: [healthy({ id: "recA", name: "Acme", certDaysRemaining: d })] }),
        NOW,
      ).live[0]!.domain;
    expect(cell(30)).toEqual({ ok: true, text: "30 days left" });
    expect(cell(21)).toEqual({ ok: true, text: "21 days left" });
    expect(cell(20)).toEqual({ ok: false, text: "20 days left" });
  });

  it("a fresh stamp with no verdict says the test may have skipped it (O17)", () => {
    const v = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme", formE2eOk: null })] }),
      NOW,
    );
    expect(v.live[0]!.forms).toEqual({
      ok: null,
      text: "No result (no form, or the test skipped it)",
      fresh: true,
      testFailed: false,
    });
  });

  it("fleet-wide items are counted apart from sites (O15)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme", urlCheckedAt: STALE, urlResolves: "pass" })],
      }),
      NOW,
    );
    // The probe falling behind is fleet-wide (url-probe-stale), not a site.
    expect(v.status.counts.attention).toBe(0);
    expect(v.status.counts.fleetAttention).toBe(1);
    expect(v.status.parts.map((p) => [p.text, p.href])).toContainEqual([
      "1 item not tied to one site needs attention too.",
      "/triage#cardless",
    ]);
    // Not checked lately reads as such, never "The rest live;".
    expect(v.status.line).toContain("1 not checked lately.");
  });
});

describe("review round 1: open vulnerabilities name the one wait that applies (O6)", () => {
  const vulnSite = (over: Partial<WebsiteRow> = {}) =>
    healthy({
      id: "recA",
      name: "Acme",
      securityVulnsHigh: 2,
      lastSecurityAuditAt: FRESH,
      ...over,
    });
  const open = (site: WebsiteRow, firstFlaggedAt: string) =>
    overviewFromSnapshot(
      snapshot({
        sites: [site],
        digest: { "vuln:recA": { metric: 2, firstFlaggedAt } },
      }),
      NOW,
    ).upkeep.open;

  it("a direct one inside its wait: the automatic update, and the date it comes to us", () => {
    // First seen Oct 26; a direct vuln waits 4 days: Oct 30 00:00Z, Oct 29 in Pacific time.
    expect(open(vulnSite(), "2026-10-26")).toEqual([
      {
        siteId: "recA",
        siteName: "Acme",
        text: "has 2 critical or high vulnerabilities; we are waiting until Oct 29 for an automatic update to fix them; if they are still open then, they come to us",
      },
    ]);
  });

  it("a transitive one inside its wait: Monday's refresh, and its own date", () => {
    const transitive = vulnSite({
      securityAdvisories: [
        {
          module: "x",
          severity: "high",
          title: "t",
          cves: [],
          url: null,
          relationship: "transitive",
        },
      ],
    });
    // The Monday after Oct 26 closes Nov 2 18:00Z; two days on is Nov 4.
    expect(open(transitive, "2026-10-26")[0]!.text).toBe(
      "has 2 critical or high vulnerabilities; they sit deeper in the site's packages, so they wait for Monday's weekly package refresh and 2 days after it, until Nov 4; if they are still open then, they move to Watch",
    );
  });

  // The operator, 2026-10-29: "transitives should be watch not attention".
  const deepSite = () =>
    vulnSite({
      securityAdvisories: [
        {
          module: "x",
          severity: "high",
          title: "t",
          cves: [],
          url: null,
          relationship: "transitive",
        },
      ],
    });

  it("a transitive one past its window: on Watch, with the date it ran out", () => {
    // First seen Oct 1: the Monday after closes Oct 5 18:00Z; two days on is Oct 7.
    expect(open(deepSite(), "2026-10-01")[0]!.text).toBe(
      "has 2 critical or high vulnerabilities; Monday's weekly package refresh did not clear them by Oct 7, so they are on Watch; the weekly refresh keeps trying",
    );
  });

  // The operator, 2026-11-03: still present after 4 lockfile windows, ours again.
  it("a transitive one still present after 4 windows: ours this week, with the date", () => {
    // First seen Aug 20: its fourth window closes Sep 14 18:00Z; two days on is Sep 16.
    expect(open(deepSite(), "2026-08-20")[0]!.text).toBe(
      "has 2 critical or high vulnerabilities; 4 weekly package refreshes have not cleared them by Sep 16, so they are ours to fix this week",
    );
  });

  // One vulnerability: the singular forms of the Watch wording (#1907).
  it("a transitive one past its window, one vuln: on Watch, in the singular", () => {
    expect(open({ ...deepSite(), securityVulnsHigh: 1 }, "2026-10-01")[0]!.text).toBe(
      "has 1 critical or high vulnerability; Monday's weekly package refresh did not clear it by Oct 7, so it is on Watch; the weekly refresh keeps trying",
    );
  });

  it("a transitive one with no first sighting, one vuln: on Watch, in the singular (#1907)", () => {
    const v = overviewFromSnapshot(
      snapshot({ sites: [{ ...deepSite(), securityVulnsHigh: 1 }] }),
      NOW,
    );
    expect(v.upkeep.open[0]!.text).toBe(
      "has 1 critical or high vulnerability; we could not confirm when it was first seen, so it is on Watch",
    );
  });

  it("a transitive one with no first sighting to read: on Watch, and it says so", () => {
    const v = overviewFromSnapshot(snapshot({ sites: [deepSite()] }), NOW);
    expect(v.upkeep.open[0]!.text).toBe(
      "has 2 critical or high vulnerabilities; we could not confirm when they were first seen, so they are on Watch",
    );
  });

  it("past its wait: ours this week, with the date it ran out", () => {
    expect(open(vulnSite(), "2026-10-20")[0]!.text).toBe(
      "has 2 critical or high vulnerabilities; the automatic update did not clear them by Oct 23, so they are ours to fix this week",
    );
  });

  it("the automatic fix gave up: ours by hand", () => {
    expect(open(vulnSite({ securityAutoFixAttempts: 3 }), "2026-10-26")[0]!.text).toBe(
      "has 2 critical or high vulnerabilities; the automatic update tried and gave up, so they are ours to fix by hand",
    );
  });

  it("with no first sighting to read, nothing waits, and it says so", () => {
    const v = overviewFromSnapshot(snapshot({ sites: [vulnSite()] }), NOW);
    expect(v.upkeep.open[0]!.text).toBe(
      "has 2 critical or high vulnerabilities; we could not confirm when they were first seen, so they are ours to look at this week",
    );
  });
});

describe("review round 1: boundaries (T6)", () => {
  const H = 3_600_000;
  const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

  it("freshness holds at 3 days less an hour, and lapses at 3 days and an hour", () => {
    const cell = (at: string) =>
      liveCell(healthy({ urlCheckedAt: FRESH, browserCheckedAt: at }), NOW);
    expect(cell(ago(72 * H - H)).ok).toBe(true);
    expect(cell(ago(72 * H + H)).ok).toBeNull();
  });

  it("a window reaches back 30 nights, and not 31", () => {
    const pick = (c: OverviewNight["counts"]) => c.prsMerged.value;
    const at30 = windowed(
      [
        night("2026-10-26", { prsMerged: { value: 9 } }),
        night("2026-09-26", { prsMerged: { value: 2 } }),
      ],
      pick,
    );
    expect(at30).toEqual({ value: 7, nights: 30 });
    const at31 = windowed(
      [
        night("2026-10-26", { prsMerged: { value: 9 } }),
        night("2026-09-25", { prsMerged: { value: 2 } }),
      ],
      pick,
    );
    expect(at31).toBeNull();
  });

  it("reliability counts 30 calendar nights, and not a 31st", () => {
    const v = overviewFromSnapshot(
      snapshot({ nights: [night("2026-10-26"), night("2026-09-27"), night("2026-09-26")] }),
      NOW,
    );
    expect(v.nightly.reliability).toBe(
      "16 of 16 nightly steps ran to the end over the last 30 nights (28 nights not recorded)",
    );
  });

  it("this month is the Pacific calendar month", () => {
    // Nov 1 00:00 PT is 07:00Z (still daylight time that night).
    expect(pacificMonthStart(new Date("2026-11-05T18:00:00.000Z"))).toEqual({
      at: Date.parse("2026-11-01T07:00:00.000Z"),
      day: "2026-11-01",
    });
    // Dec 1 00:00 PT is 08:00Z (standard time).
    expect(pacificMonthStart(new Date("2026-12-01T07:30:00.000Z")).day).toBe("2026-11-01");
    const v = overviewFromSnapshot(
      snapshot({
        submissions: [
          makeSubmissionRow({ id: "o", siteId: "recA", submittedAt: "2026-11-01T06:30:00.000Z" }),
          makeSubmissionRow({ id: "n", siteId: "recA", submittedAt: "2026-11-01T07:30:00.000Z" }),
        ],
      }),
      new Date("2026-11-05T18:00:00.000Z"),
    );
    // 06:30Z on Nov 1 is still Oct 31 in Pacific time.
    expect(v.leads.thisMonth?.submissions).toBe(1);
  });
});

describe("review round 1: the check proofs are numbered from the nightly (T3)", () => {
  it("each proof names its step by the step's place in NIGHTLY_STEPS", () => {
    const v = overviewFromSnapshot(snapshot(), NOW);
    const proof = (name: string) => v.reports.checks.find((c) => c.name === name)!.proof;
    expect(proof("Google Indexed")).toMatch(/^Step 8 /);
    expect(proof("Security Updates")).toMatch(/^Step 4 /);
    expect(proof("CMS Checked")).toMatch(/^Step 5 .*; step 2 /);
    // Renumbered with the order: a stub numbering moves every proof with it.
    expect(CHECK_PROOF["Google Indexed"]!(() => 42)).toMatch(/^Step 42 /);
    expect(stepNumber("daily-reports.yml")).toBe(NIGHTLY_STEPS.length);
    expect(() => stepNumber("no-such.yml")).toThrow();
  });

  it("no proof promises more than the nightly does (O12)", () => {
    const v = overviewFromSnapshot(snapshot(), NOW);
    const proof = (name: string) => v.reports.checks.find((c) => c.name === name)!.proof;
    expect(proof("Uptime Checked")).toContain("once a night");
    expect(proof("Security Updates")).not.toContain("fix them");
  });
});

describe("review round 1: How we count", () => {
  it("says the engaged visits include our own nightly (#2449)", () => {
    const text = HOW_WE_COUNT.find((h) => h.term === "Engaged visits")!.text;
    expect(text).toContain("Our own nightly's visits are included.");
  });

  it("says the per-site tables count all time (#1857)", () => {
    const text = HOW_WE_COUNT.find((h) => h.term === "Submissions")!.text;
    expect(text).toContain("The tables by site count all time.");
    expect(text).toContain("This month counts from the 1st, Pacific time.");
  });

  it("names the leads' share and the schedule in plain words (#1854)", () => {
    const terms = HOW_WE_COUNT.map((h) => h.term);
    expect(terms).toContain("Site with the most submissions");
    expect(terms).toContain("When the nightly runs");
    expect(terms).not.toContain("Biggest share");
    expect(terms).not.toContain("Times");
    const biggest = HOW_WE_COUNT.find((h) => h.term === "Site with the most submissions")!;
    expect(biggest.text).toContain("all submissions, all time");
  });

  it("builds its freshness window from PRODUCTION_STALE_DAYS, not a typed 3", () => {
    const live = HOW_WE_COUNT.find((h) => h.term === "Live")!.text;
    expect(live).toContain(`more than ${PRODUCTION_STALE_DAYS} days old`);
  });
});

describe("review round 2", () => {
  const draft = (id: string, siteId: string) =>
    report({ id, siteId, approvedToSend: false, sentAt: null, approvedAt: null });

  it("with no reports read, each site's next due and waiting read not readable (C1)", () => {
    const v = overviewFromSnapshot(snapshot({ reports: null }), NOW);
    expect(v.reports.sent).toBeNull();
    expect(v.reports.perSite.map((r) => [r.nextDue, r.waiting])).toEqual([
      [UNREADABLE, UNREADABLE],
      [UNREADABLE, UNREADABLE],
    ]);
  });

  it("at the reader's 33 rows, the nights counted are a floor (C2)", () => {
    const days = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        night(new Date(Date.UTC(2026, 9, 26) - i * 86_400_000).toISOString().slice(0, 10)),
      );
    expect(overviewFromSnapshot(snapshot({ nights: days(32) }), NOW).nightsCollected).toBe(
      "32 nights",
    );
    expect(overviewFromSnapshot(snapshot({ nights: days(33) }), NOW).nightsCollected).toBe(
      "at least 33 nights",
    );
    expect(
      overviewFromSnapshot(snapshot({ nights: [night("2026-10-26")] }), NOW).nightsCollected,
    ).toBe("1 night");
  });

  it("an older night's coverage is dated as that night, never the newest (C3, O5)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        nights: [
          night("2026-10-26", { coverage: { value: null, reason: "read failed" } }),
          night("2026-10-25"),
        ],
      }),
      NOW,
    );
    expect(v.nightly.nightOf).toBe("Night of Oct 26");
    expect(v.nightly.scale).toBe(
      "3 kinds of check ran on the night of Oct 25, reaching up to 2 sites",
    );
    expect(v.nightly.steps[stepNumber("fleet-form-e2e.yml") - 1]!.sites).toBe(
      "1 site on the night of Oct 25",
    );
    // With no night at all, nothing claims a night.
    expect(overviewFromSnapshot(snapshot({ nights: [] }), NOW).nightly.nightOf).toBe(
      "Newest night",
    );
  });

  it("links the approval count to the Triage group only when it is there (C4)", () => {
    // Every draft on an Attention site (no recipients): no approval group there.
    const v = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme" })], reports: [draft("p1", "recA")] }),
      NOW,
    );
    expect(v.status.parts.find((p) => p.text === "1 report waits for your yes.")?.href).toBe(
      "#ov-reports",
    );
  });

  it("counts a fleet-wide Broken item on its own and names it (C5, T4)", () => {
    const v = overviewFromSnapshot(snapshot({ deadLetters: new Map([["ghost-site", 2]]) }), NOW);
    expect(v.status.cls).toBe("broken");
    expect(v.status.counts).toMatchObject({ broken: 0, fleetBroken: 1 });
    expect(v.status.parts.map((p) => [p.text, p.href])).toContainEqual([
      "1 item not tied to one site is broken.",
      "/triage#cardless",
    ]);
    expect(v.status.line).not.toContain("site broken");
    expect(v.status.broken).toEqual([
      {
        key: "deadletter:ghost-site",
        siteName: "(unknown site: ghost-site)",
        url: "/triage#cardless",
        reasons: "leads are stuck and have not reached the client",
        age: "first flagged today",
      },
    ]);
  });

  it("says this month's screen-outs are kept in UTC days (C6)", () => {
    const stopped = HOW_WE_COUNT.find((h) => h.term === "Stopped before storage")!.text;
    expect(stopped).toContain("whole days by UTC time, not Pacific");
  });

  it("a fresh check that sampled no page is neither live nor unchecked (C7)", () => {
    const v = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme", reachableOk: null })] }),
      NOW,
    );
    expect(v.live[0]!.live).toEqual({
      ok: null,
      text: "Address answers; no page sampled",
      at: "Oct 26, 11:30pm PT",
      atIso: FRESH,
      unsampled: true,
    });
    expect(v.status.line).toBe(
      "1 site in our care. 1 answers at its address, but no page was sampled. Nothing needs attention.",
    );
    expect(v.status.line).not.toContain("not checked lately");
  });

  it("a night with no run says its night instead (C8)", () => {
    const older = night("2026-10-25", { run: null });
    const newest = night("2026-10-26");
    newest.counts.steps["fleet-db-backup.yml"] = { outcome: "running", runId: 2, conclusion: null };
    const v = overviewFromSnapshot(snapshot({ nights: [newest, older] }), NOW);
    expect(v.nightly.steps[stepNumber("fleet-db-backup.yml") - 1]!.lastFinished).toBe(
      "on the night of Oct 25",
    );
  });

  it.each(["not a date", ""])(
    "a run start of %j says its night, and does not throw (#2089)",
    (startedAt) => {
      const n = night("2026-10-26");
      n.counts.run!.startedAt = startedAt;
      const v = overviewFromSnapshot(snapshot({ nights: [n] }), NOW);
      expect(v.nightly.steps.find((s) => s.label.includes("Backup"))!.lastFinished).toBe(
        "on the night of Oct 26",
      );
    },
  );

  it("a failed deploy whose check time cannot be read says so, and does not throw (#2089)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({
            id: "recA",
            name: "Acme",
            deployStatus: "error",
            deployCheckedAt: "not a date",
          }),
        ],
      }),
      NOW,
    );
    expect(v.status.broken.map((b) => b.reasons)).toEqual([
      "the latest deploy had failed when last checked (date not recorded, no check since)",
    ]);
  });

  it("a schedule date that cannot be read is none scheduled, and does not throw (#2089)", () => {
    const site = healthy({
      id: "recA",
      name: "Acme",
      maintenanceFreq: "Monthly",
      maintenanceDay: "not a date",
    });
    const v = overviewFromSnapshot(snapshot({ sites: [site] }), NOW);
    expect(v.reports.perSite.map((r) => r.nextDue)).toEqual(["none scheduled"]);
  });

  it("a vulnerability count from a stale audit is not open now (C9)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "recA", name: "Acme", securityVulnsHigh: 2, lastSecurityAuditAt: STALE }),
        ],
      }),
      NOW,
    );
    expect(v.upkeep.open).toEqual([
      {
        siteId: "recA",
        siteName: "Acme",
        text: "had 2 critical or high vulnerabilities at the last security check, Oct 19; not checked lately, so we cannot say what is open now",
      },
    ]);
  });

  it("one vulnerability reads in the singular (minor)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "recA", name: "Acme", securityVulnsHigh: 1, lastSecurityAuditAt: FRESH }),
        ],
        digest: { "vuln:recA": { metric: 1, firstFlaggedAt: "2026-10-20" } },
      }),
      NOW,
    );
    expect(v.upkeep.open[0]!.text).toBe(
      "has 1 critical or high vulnerability; the automatic update did not clear it by Oct 23, so it is ours to fix this week",
    );
  });

  it("with no fleet_daily row, each step's reach and last finish are blank when no night is recorded (T3, #1855)", () => {
    const v = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme" })], nights: [] }),
      NOW,
    );
    expect(v.nightly.steps.map((s) => [s.sites, s.lastFinished])).toEqual([
      ["the whole database, every site's records in one copy", ""],
      ["", "no site stamped yet"],
      ["sites on Prismic, with a pull request only where something changed", ""],
      ["", "Oct 26, 11:30pm PT"],
      ["", "Oct 26, 11:30pm PT"],
      ["", "no site stamped yet"],
      ["", "Oct 26, 11:30pm PT"],
      ["sites with a report due", ""],
    ]);
  });

  it("a failed screen-out read says not readable this month, never 0 (T5)", () => {
    const v = overviewFromSnapshot(snapshot({ screenOuts: null }), NOW);
    expect(v.leads.stoppedThisMonth).toBe(UNREADABLE);
  });

  it("names the biggest site's form and how many of the accepted are its (O3)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        submissions: [
          ...["r1", "r2", "r3"].map((id) =>
            makeSubmissionRow({ id, siteId: "recR", formType: "rsvp", status: "read" }),
          ),
          makeSubmissionRow({ id: "a1", siteId: "recA", status: "new" }),
        ],
      }),
      NOW,
    );
    expect(v.leads.biggest).toEqual({
      siteName: "Rsvp Site",
      submissions: 3,
      share: 75,
      formKind: "an RSVP form",
      accepted: 3,
    });
  });

  it("an RSVP site's last real entry is a submission, not a lead (nit)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        submissions: [
          makeSubmissionRow({
            id: "r1",
            siteId: "recR",
            formType: "rsvp",
            status: "read",
            submittedAt: "2026-10-27T13:00:00.000Z",
          }),
        ],
      }),
      NOW,
    );
    expect(v.live.find((r) => r.siteName === "Rsvp Site")!.lastLead).toBe(
      "last real submission 5 hours ago",
    );
  });

  it("a Broken item flagged today says so (nit)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recB", name: "Bravo", reachableOk: "fail" })],
        digest: { "uptime:recB": { metric: 1, firstFlaggedAt: "2026-10-27" } },
      }),
      NOW,
    );
    expect(v.status.broken[0]!.age).toBe("first flagged today");
  });

  it("dates the Lighthouse medians by the oldest audit behind them (minor)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "a", name: "A", pScore: 90, lastLighthouseAuditAt: FRESH }),
          healthy({ id: "b", name: "B", pScore: 70, lastLighthouseAuditAt: STALE }),
          healthy({ id: "c", name: "C", lastLighthouseAuditAt: "2026-09-01T00:00:00.000Z" }),
        ],
      }),
      NOW,
    );
    // C has no score, so its older stamp is not behind any median. B's audit is stale, so
    // its score is not behind one either (#1844): the oldest fresh audit is A's.
    expect(v.reports.lighthouseAsOf).toBe("Oct 26");
  });

  it("puts the URL probe's status in plain words (minor)", () => {
    expect(urlStatusText("error: ENOTFOUND")).toBe("no such address");
    expect(urlStatusText("503")).toBe("server error 503");
    expect(urlStatusText("404")).toBe("page not found, 404");
    expect(urlStatusText("404 netlify-site-not-found")).toBe("our host serves no site there");
    expect(urlStatusText("error: EWEIRD")).toBe("a network error, code EWEIRD");
  });

  it("says one night as the one night counted so far (minor)", () => {
    const v = overviewFromSnapshot(snapshot({ nights: [night("2026-10-26")] }), NOW);
    expect(v.nightly.reliability).toBe(
      "8 of 8 nightly steps ran to the end on the 1 night counted so far",
    );
  });

  it("the ladder's OK says nothing open, not every check passed (O4)", () => {
    // Review round 3 (O3): nothing for us to act on, since a vulnerability waiting
    // on an automatic update leaves a site at OK and is listed under Open now.
    expect(LADDER_LINES.at(-1)).toBe(
      'OK: nothing for us to act on at the last checks. A vulnerability waiting on an automatic update is listed on the overview under Open now, and a cell that reads "not checked lately" says what we could not confirm.',
    );
  });
});

describe("review round 3", () => {
  const draft = (id: string, siteId: string) =>
    report({ id, siteId, approvedToSend: false, sentAt: null, approvedAt: null });
  const days = (from: string, n: number) =>
    Array.from({ length: n }, (_, i) =>
      night(new Date(Date.parse(`${from}T00:00:00Z`) - i * 86_400_000).toISOString().slice(0, 10)),
    );

  it("expects last night's row from 6am Pacific, by the writer's own rule (C1)", () => {
    // 13:00Z on Oct 27 is 6am PDT: the night of Oct 26 should be written by now.
    expect(expectedNight(new Date("2026-10-27T13:00:00.000Z"))).toBe("2026-10-26");
    expect(expectedNight(new Date("2026-10-27T12:59:00.000Z"))).toBe("2026-10-25");
    expect(expectedNight(NOW)).toBe("2026-10-26");
  });

  it("a nightly that stopped writing dates every window and counts the nights since (C1)", () => {
    // NOW is Oct 27; the newest row is Oct 14, so 12 nights have no row.
    const nights = [
      night("2026-10-14", {
        events: { value: { pr_automerged: 168, vuln_cleared: 36 } },
        prsMerged: { value: 662 },
      }),
      night("2026-10-08"),
    ];
    const v = overviewFromSnapshot(snapshot({ nights }), NOW);
    expect(v.upkeep.automerged).toBe(
      "68 over the 6 nights to the night of Oct 14; no count in the 12 nights since",
    );
    expect(v.upkeep.vulnsCleared).toBe(
      "26 over the 6 nights to the night of Oct 14; no count in the 12 nights since",
    );
    expect(v.prsMerged).toBe(
      "62 over the 6 nights to the night of Oct 14; no count in the 12 nights since",
    );
    expect(v.nightly.reliability).toBe(
      "16 of 16 nightly steps ran to the end over the last 19 nights (17 nights not recorded, none since the night of Oct 14)",
    );
    expect(v.nightly.nightOf).toBe("Night of Oct 14");
    expect(v.upkeep.depsBehind).toContain("read on the night of Oct 14");
    // The reviewer's case: 30 nights of rows ending Oct 14. Never "240 of 240 over
    // the last 30 nights" with nothing said about the 12 since.
    const month = overviewFromSnapshot(snapshot({ nights: days("2026-10-14", 30) }), NOW);
    expect(month.nightly.reliability).toBe(
      "144 of 144 nightly steps ran to the end over the last 30 nights (12 nights not recorded, none since the night of Oct 14)",
    );
    // A single stale night says when counting started, and the nights since.
    const one = overviewFromSnapshot(snapshot({ nights: [night("2026-10-14")] }), NOW);
    expect(one.prsMerged).toBe(
      "counting started on the night of Oct 14; the first figure comes after a second night; no count in the 12 nights since",
    );
    // Rows all older than the window: said, never "not yet collected".
    const old = overviewFromSnapshot(snapshot({ nights: [night("2026-09-01")] }), NOW);
    expect(old.nightly.reliability).toBe(
      "no night recorded in the last 30; the newest recorded was the night of Sep 1",
    );
    // Control: with last night's row in, the windows read as before.
    const current = overviewFromSnapshot(
      snapshot({
        nights: [night("2026-10-26", { prsMerged: { value: 662 } }), night("2026-10-20")],
      }),
      NOW,
    );
    expect(current.prsMerged).toBe("62 over the last 6 nights");
    expect(current.nightly.reliability).toBe(
      "16 of 16 nightly steps ran to the end over the last 7 nights (5 nights not recorded)",
    );
  });

  it("counts the drafts waiting over the sites in our care, as the table does (C3)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "recA", name: "Acme" }),
          healthy({ id: "recL", name: "Launchy", status: "launching" }),
        ],
        reports: [draft("p1", "recA"), draft("p2", "recL"), draft("p3", "recL")],
      }),
      NOW,
    );
    expect(v.status.counts.approval).toBe(1);
    expect(v.status.line).toContain("1 report waits for your yes.");
    const waiting = v.reports.perSite.reduce((t, r) => t + Number(r.waiting), 0);
    expect(waiting).toBe(v.status.counts.approval);
    expect(HOW_WE_COUNT.find((h) => h.term === "Waiting for your yes")!.text).toContain(
      "on a site in our care",
    );
  });

  it("a failed form test is shown, but not as a verdict, and the level is unchanged (O1)", () => {
    const v = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme", formE2eOk: "fail" })] }),
      NOW,
    );
    expect(v.live[0]!.forms).toEqual({
      ok: null,
      text: FORM_TEST_FAILED,
      fresh: true,
      testFailed: true,
    });
    expect(FORM_TEST_FAILED).toBe(
      "Test failed, but the test itself is being fixed, so this is not yet a verdict",
    );
    // The ladder is settled: the form test places no site (collectFormTestAlerts is
    // not registered), so the level stays OK and the status line says nothing.
    expect(v.live[0]!.level).toEqual({ tier: "healthy", text: "OK" });
    expect(v.status.line).toBe(
      "1 site in our care. It was live. Nothing needs attention. Checked Oct 26, 11:30pm PT.",
    );
    expect(HOW_WE_COUNT.find((h) => h.term === "Forms")!.text).toContain(
      "does not change the site's level",
    );
    // The ladder's Broken example is one that can happen today.
    expect(LADDER_LINES[0]).toBe(
      "Broken: a visitor or a client is affected now, such as a site that does not answer, or leads not reaching the client.",
    );
    expect(LADDER_LINES[0]).not.toMatch(/form/);
  });

  it("How we count agrees with the ladder and names one check one way (C2, O2, O9)", () => {
    const line = (t: string) => HOW_WE_COUNT.find((h) => h.term === t)!.text;
    expect(line("Broken, attention, watch")).toContain("These are the Triage page's counts");
    expect(line("Certificate")).toContain(
      "20 days or fewer is shown in bold and puts the site at Attention",
    );
    expect(line("Certificate")).not.toContain("only matters");
    expect(line("Live")).not.toContain("uptime check");
    const tier = (d: number) =>
      overviewFromSnapshot(
        snapshot({ sites: [healthy({ id: "recA", name: "Acme", certDaysRemaining: d })] }),
        NOW,
      ).live[0]!.level.tier;
    expect(tier(18)).toBe("attention");
    // Inside the renewal window: not yet due, no alarm.
    expect(tier(28)).toBe("healthy");
  });

  it("glosses Prismic where the steps name it (O6)", () => {
    const labels = NIGHTLY_STEPS.map((s) => s.label).filter((l) => l.startsWith("Prismic"));
    expect(labels).toHaveLength(2);
    for (const l of labels) expect(l).toMatch(/^Prismic \(the CMS/);
  });
});

describe("review round 4", () => {
  const sites = (...xs: WebsiteRow[]) => overviewFromSnapshot(snapshot({ sites: xs }), NOW);

  it("a fresh domain check with no certificate days is Broken in the cell too (C1a)", () => {
    const v = sites(healthy({ id: "recA", name: "Acme", certDaysRemaining: null }));
    // The ladder names it Broken (collectDomainAlerts); the cell agrees, in plain words.
    expect(v.status.broken.map((b) => [b.siteName, b.reasons])).toEqual([
      ["Acme", "the domain does not answer, or has no working security certificate"],
    ]);
    expect(v.live[0]!.domain).toEqual({
      ok: false,
      text: "Domain does not answer, or no working certificate",
    });
    // A stale check with no days is still unknown, never Broken.
    expect(
      sites(healthy({ id: "recA", name: "Acme", certDaysRemaining: null, domainCheckedAt: STALE }))
        .live[0]!.domain,
    ).toEqual({ ok: null, text: "Not checked lately" });
  });

  it("the cell counts the days down from the check, as the ladder does (C1b)", () => {
    // 9 days stored 2.5 days ago: 2 whole days used, so 7 now, which is Broken.
    const v = sites(
      healthy({
        id: "recB",
        name: "Bravo",
        certDaysRemaining: 9,
        domainCheckedAt: "2026-10-25T06:00:00.000Z",
      }),
    );
    expect(v.live[0]!.domain).toEqual({ ok: false, text: "7 days left" });
    expect(v.live[0]!.level.tier).toBe("broken");
    expect(HOW_WE_COUNT.find((h) => h.term === "Certificate")!.text).toContain(
      "less the whole days since",
    );
  });

  it("0 days left is not yet expired; below 0 is (T5)", () => {
    const cell = (d: number, at = FRESH) =>
      sites(healthy({ id: "recA", name: "Acme", certDaysRemaining: d, domainCheckedAt: at }))
        .live[0]!.domain;
    expect(cell(0)).toEqual({ ok: false, text: "0 days left" });
    expect(cell(-1)).toEqual({ ok: false, text: "Certificate expired" });
    // Aged to 0: 2 stored, 2.5 days ago.
    expect(cell(2, "2026-10-25T06:00:00.000Z")).toEqual({ ok: false, text: "0 days left" });
    expect(cell(1, "2026-10-25T06:00:00.000Z")).toEqual({
      ok: false,
      text: "Certificate expired",
    });
  });

  it("Open now checks freshness first: a site with no fresh audit is listed, whatever its count (C2)", () => {
    const v = sites(
      healthy({
        id: "recA",
        name: "Acme",
        lastSecurityAuditAt: null,
        securityVulnsCritical: null,
        securityVulnsHigh: null,
      }),
      healthy({ id: "recB", name: "Bravo", lastSecurityAuditAt: STALE }),
      healthy({ id: "recD", name: "Delta" }),
    );
    expect(v.upkeep.open).toEqual([
      {
        siteId: "recA",
        siteName: "Acme",
        text: "has no security check on record, so we cannot say what is open now",
      },
      {
        siteId: "recB",
        siteName: "Bravo",
        text: "had no critical or high vulnerability at the last security check, Oct 19; not checked lately, so we cannot say what is open now",
      },
    ]);
    // Every site freshly audited with none open: the list is empty, and the page's
    // "none open" sentence may stand.
    expect(sites(healthy({ id: "recD", name: "Delta" })).upkeep.open).toEqual([]);
  });

  it("a ready deploy with no date says the date was not recorded (C3, O8)", () => {
    expect(
      sites(healthy({ id: "recA", name: "Acme", lastDeployAt: null })).live[0]!.deploy,
    ).toEqual({ ok: true, text: "Published (date not recorded)", fresh: true });
  });

  it("reliability counts only the steps that finished (T2)", () => {
    const n = night("2026-10-26");
    n.counts.steps["fleet-prismic-sync.yml"] = { outcome: "running", runId: 1, conclusion: null };
    n.counts.steps["fleet-smoke.yml"] = { outcome: "skipped", runId: null, conclusion: null };
    n.counts.steps["fleet-form-e2e.yml"] = {
      outcome: "completed",
      runId: 1,
      conclusion: "failure",
    };
    n.counts.steps["daily-reports.yml"] = {
      outcome: "failed",
      runId: null,
      conclusion: "dispatch-failed",
      error: "x",
    };
    const v = overviewFromSnapshot(snapshot({ nights: [n] }), NOW);
    // 8 steps: 4 ran to the end, 1 failed, 1 could not start, 1 running, 1 skipped.
    expect(v.nightly.reliability).toBe(
      "4 of 6 nightly steps ran to the end on the 1 night counted so far",
    );
  });

  it("a step's Reached is the most sites any of its checks stamped (T3)", () => {
    const n = night("2026-10-26", {
      coverage: { value: { lighthouse_at: { value: 17 }, browser_checked_at: { value: 15 } } },
    });
    const v = overviewFromSnapshot(snapshot({ nights: [n] }), NOW);
    expect(v.nightly.steps[stepNumber("fleet-lighthouse.yml") - 1]!.sites).toBe(
      "17 sites that night",
    );
  });

  it("the biggest share rounds to the nearest whole percent (T6)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        submissions: [
          makeSubmissionRow({ id: "r1", siteId: "recR", formType: "rsvp", status: "read" }),
          makeSubmissionRow({ id: "r2", siteId: "recR", formType: "rsvp", status: "read" }),
          makeSubmissionRow({ id: "a1", siteId: "recA", status: "new" }),
        ],
      }),
      NOW,
    );
    expect(v.leads.biggest!.share).toBe(67);
  });

  it("a step that succeeded ran to the end, and says no more than that (O1)", () => {
    const v = overviewFromSnapshot(snapshot({ nights: [night("2026-10-26")] }), NOW);
    expect(v.nightly.steps.map((s) => s.outcome)).toEqual(Array(8).fill("ran to the end"));
    expect(v.nightly.reliability).toBe(
      "8 of 8 nightly steps ran to the end on the 1 night counted so far",
    );
    const line = (t: string) => HOW_WE_COUNT.find((h) => h.term === t)!.text;
    const caveat =
      "A step that runs to the end can still find problems; what it found is in the overview's tables.";
    expect(line("Steps")).toContain(caveat);
    expect(line("Runs completed")).toContain(caveat);
    expect(HOW_WE_COUNT.map((h) => h.term)).not.toContain("Runs green");
    expect(JSON.stringify(v)).not.toMatch(/green/);
  });

  it("an open vulnerability's wait reads right for one and for several (O2, O3)", () => {
    const open = (over: Partial<WebsiteRow>) =>
      overviewFromSnapshot(
        snapshot({
          sites: [healthy({ id: "recA", name: "Acme", lastSecurityAuditAt: FRESH, ...over })],
          digest: { "vuln:recA": { metric: 1, firstFlaggedAt: "2026-10-26" } },
        }),
        NOW,
      ).upkeep.open[0]!.text;
    expect(open({ securityVulnsHigh: 1 })).toBe(
      "has 1 critical or high vulnerability; we are waiting until Oct 29 for an automatic update to fix it; if it is still open then, it comes to us",
    );
    const deep = [
      {
        module: "x",
        severity: "high" as const,
        title: "t",
        cves: [],
        url: null,
        relationship: "transitive" as const,
      },
    ];
    expect(open({ securityVulnsHigh: 1, securityAdvisories: deep })).toBe(
      "has 1 critical or high vulnerability; it sits deeper in the site's packages, so it waits for Monday's weekly package refresh and 2 days after it, until Nov 4; if it is still open then, it moves to Watch",
    );
  });

  it("the copy says what each count is, in plain words (O4-O7, O9-O11)", () => {
    const line = (t: string) => HOW_WE_COUNT.find((h) => h.term === t)!.text;
    expect(line("Certificate")).toContain("at Attention renewal is late, and we find out why.");
    expect(line("Accepted as real")).toBe(
      "Leads, signups and RSVPs kept as real: new, read or archived. Only contact, inquiry and reservation forms bring leads; a newsletter signup or an RSVP is not one.",
    );
    expect(line("Broken, attention, watch")).toContain(
      "each count opens that group on the Triage page.",
    );
    const down = sites(
      healthy({ id: "recA", name: "Acme" }),
      healthy({ id: "recB", name: "Bravo", reachableOk: "fail" }),
    );
    expect(down.status.line).toContain("1 not live at the last check.");
    expect(NIGHTLY_STEPS[stepNumber("fleet-lighthouse.yml") - 1]!.label).toContain(
      "browsers (each site opened in a real browser)",
    );
    expect(CHECK_PROOF["Google Indexed"]!(stepNumber)).toContain(
      "Google Search Console (Google's report on which pages it has indexed)",
    );
    // Relative times in words, never "1w ago".
    const lead = (submittedAt: string) =>
      overviewFromSnapshot(
        snapshot({
          submissions: [
            makeSubmissionRow({ id: "a1", siteId: "recA", status: "new", submittedAt }),
          ],
        }),
        NOW,
      ).live[0]!.lastLead;
    expect(lead("2026-10-20T12:00:00.000Z")).toBe("last real lead 1 week ago");
    expect(lead("2026-10-27T13:00:00.000Z")).toBe("last real lead 5 hours ago");
    expect(lead("2026-09-27T12:00:00.000Z")).toBe("last real lead 1 month ago");
    expect(lead("2026-10-27T17:59:30.000Z")).toBe("last real lead just now");
  });
});

describe("review round 5", () => {
  const sites = (...xs: WebsiteRow[]) => overviewFromSnapshot(snapshot({ sites: xs }), NOW);
  const reasonsOf = (v: ReturnType<typeof sites>) =>
    v.status.broken.map((b) => [b.siteName, b.reasons]);

  it("an expired certificate reads as expired in section 1, as its cell does (R5-1)", () => {
    const v = sites(healthy({ id: "recA", name: "Acme", certDaysRemaining: -2 }));
    expect(reasonsOf(v)).toEqual([["Acme", "its security certificate has expired"]]);
    expect(v.live[0]!.domain).toEqual({ ok: false, text: "Certificate expired" });
    // Not yet expired, but within 7 days: the other words.
    expect(reasonsOf(sites(healthy({ id: "recA", name: "Acme", certDaysRemaining: 3 })))).toEqual([
      ["Acme", "its security certificate runs out within 7 days"],
    ]);
  });

  it("a domain with no usable certificate is said in both halves, beside a live site (R5-2)", () => {
    const v = sites(healthy({ id: "recA", name: "Acme", certDaysRemaining: null }));
    expect(reasonsOf(v)).toEqual([
      ["Acme", "the domain does not answer, or has no working security certificate"],
    ]);
    expect(v.live[0]!.domain).toEqual({
      ok: false,
      text: "Domain does not answer, or no working certificate",
    });
  });

  it("a failed reports read is said in the status line, never 'Nothing needs attention' (R5-3)", () => {
    const v = overviewFromSnapshot(snapshot({ reports: null, gaps: ["reports"] }), NOW);
    expect(v.status.line).toBe(
      "2 sites in our care. All live. Reports waiting for your yes: not readable. Checked Oct 26, 11:30pm PT.",
    );
    expect(v.status.line).not.toContain("Nothing needs attention");
    // With the read there and nothing waiting, the line is unchanged.
    expect(overviewFromSnapshot(snapshot(), NOW).status.line).toContain("Nothing needs attention.");
  });

  it("a stale failed deploy in section 1 is dated as an old reading, as its cell says (R5-4)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "recA", name: "Acme" }),
          healthy({ id: "recB", name: "Bravo", deployStatus: "error", deployCheckedAt: STALE }),
        ],
        digest: { "deploy:recB": { metric: 1, firstFlaggedAt: "2026-10-19" } },
      }),
      NOW,
    );
    expect(reasonsOf(v)).toEqual([
      [
        "Bravo",
        "the latest deploy had failed when last checked (Oct 19, 11:30pm PT, no check since)",
      ],
    ]);
    expect(v.live.find((r) => r.siteName === "Bravo")!.deploy.text).toBe("Not checked lately");
    // A fresh failed deploy keeps the plain words.
    const fresh = sites(healthy({ id: "recB", name: "Bravo", deployStatus: "error" }));
    expect(reasonsOf(fresh)).toEqual([["Bravo", "the latest deploy failed"]]);
  });

  it("a night with no step results never reads '0 of 0' (R5-5; round 6, R6-1)", () => {
    // No step results at all (no block, or every step null) was never collected: it
    // is not a night of steps that did not finish.
    const lone = overviewFromSnapshot(
      snapshot({ nights: [night("2026-10-26", { steps: {} })] }),
      NOW,
    );
    expect(lone.nightly.reliability).toBe(NOT_YET);
    const nulls = Object.fromEntries(NIGHTLIES.map((n: { file: string }) => [n.file, null]));
    expect(
      overviewFromSnapshot(snapshot({ nights: [night("2026-10-26", { steps: nulls })] }), NOW)
        .nightly.reliability,
    ).toBe(NOT_YET);
    // Beside a full night, it is a night not recorded, never counted as measured.
    const two = overviewFromSnapshot(
      snapshot({ nights: [night("2026-10-26", { steps: {} }), night("2026-10-25")] }),
      NOW,
    );
    expect(two.nightly.reliability).toBe(
      `${NIGHTLIES.length} of ${NIGHTLIES.length} nightly steps ran to the end over the last 2 nights (the night of Oct 26 not recorded, none since the night of Oct 25)`,
    );
    // Steps written while still running are results: none had finished.
    const running = Object.fromEntries(
      NIGHTLIES.map((n: { file: string }) => [
        n.file,
        { outcome: "running" as const, runId: 1, conclusion: null },
      ]),
    );
    expect(
      overviewFromSnapshot(snapshot({ nights: [night("2026-10-26", { steps: running })] }), NOW)
        .nightly.reliability,
    ).toBe("no nightly step had finished on the 1 night counted so far");
  });

  it("last night is expected from 6am Pacific by the clock, on the days the clock changes (R5-6)", () => {
    // Nov 1 (PDT ends at 2am): 5:30am PST is 13:30Z, before 6am, so the night of Oct 30.
    expect(expectedNight(new Date("2026-11-01T13:30:00Z"))).toBe("2026-10-30");
    expect(expectedNight(new Date("2026-11-01T14:00:00Z"))).toBe("2026-10-31");
    expect(expectedNight(new Date("2026-11-02T13:30:00Z"))).toBe("2026-10-31");
    expect(expectedNight(new Date("2026-11-02T14:00:00Z"))).toBe("2026-11-01");
    expect(expectedNight(new Date("2026-11-05T13:59:00Z"))).toBe("2026-11-03");
    expect(expectedNight(new Date("2026-11-05T14:00:00Z"))).toBe("2026-11-04");
    // Mar 8 (PDT starts at 2am): 6:30am PDT is 13:30Z, after 6am, so the night of Mar 7.
    expect(expectedNight(new Date("2026-03-08T13:30:00Z"))).toBe("2026-03-07");
    expect(expectedNight(new Date("2026-03-09T13:30:00Z"))).toBe("2026-03-08");
    expect(expectedNight(new Date("2026-03-09T12:59:00Z"))).toBe("2026-03-07");
  });
});

describe("review round 6 (on the round-5 fix)", () => {
  const sites = (...xs: WebsiteRow[]) => overviewFromSnapshot(snapshot({ sites: xs }), NOW);
  const reasonsOf = (v: ReturnType<typeof sites>) =>
    v.status.broken.map((b) => [b.siteName, b.reasons, b.age]);

  it("a stale failed deploy is one clause, and the age says it is the flag's (R6-2)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({
            id: "recB",
            name: "Bravo",
            deployStatus: "error",
            deployCheckedAt: "2026-10-23T06:30:00.000Z",
          }),
        ],
        digest: { "deploy:recB": { metric: 1, firstFlaggedAt: "2026-10-01" } },
      }),
      NOW,
    );
    expect(reasonsOf(v)).toEqual([
      [
        "Bravo",
        "the latest deploy had failed when last checked (Oct 22, 11:30pm PT, no check since)",
        "first flagged 26 days ago",
      ],
    ]);
    expect(v.status.broken[0]!.reasons).not.toContain(";");
    // With no check date recorded.
    const undated = sites(
      healthy({ id: "recB", name: "Bravo", deployStatus: "error", deployCheckedAt: null }),
    );
    expect(undated.status.broken[0]!.reasons).toBe(
      "the latest deploy had failed when last checked (date not recorded, no check since)",
    );
    // Just past the cell's freshness window, the words agree with the cell.
    const past = new Date(NOW.getTime() - (PRODUCTION_STALE_DAYS + 0.5) * 86_400_000).toISOString();
    const justStale = sites(
      healthy({ id: "recB", name: "Bravo", deployStatus: "error", deployCheckedAt: past }),
    );
    expect(justStale.status.broken[0]!.reasons).toMatch(
      /^the latest deploy had failed when last checked/,
    );
    expect(justStale.live[0]!.deploy.text).toBe("Not checked lately");
  });

  it("an aged certificate past its last day reads expired in section 1 (R6, R5-1's gap)", () => {
    // 1 day stored, checked 2.5 days ago: 2 whole days used, so -1 now.
    const v = sites(
      healthy({
        id: "recA",
        name: "Acme",
        certDaysRemaining: 1,
        domainCheckedAt: "2026-10-25T06:30:00.000Z",
      }),
    );
    expect(v.status.broken.map((b) => b.reasons)).toEqual(["its security certificate has expired"]);
    expect(v.live[0]!.domain.text).toBe("Certificate expired");
  });

  it("a failed reports read is said beside a Broken site too (R6, R5-3's gap)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recB", name: "Bravo", reachableOk: "fail" })],
        reports: null,
        gaps: ["reports"],
      }),
      NOW,
    );
    expect(v.status.line).toContain("1 site broken.");
    expect(v.status.line).toContain("Reports waiting for your yes: not readable.");
    // The class comes from the Broken site alone, so pin the line, which changes with the read (#1860).
    const readOk = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recB", name: "Bravo", reachableOk: "fail" })] }),
      NOW,
    );
    expect(v.status.line).not.toBe(readOk.status.line);
    // Alone, the level is still worked out from the sites read, which are all fine.
    expect(overviewFromSnapshot(snapshot({ reports: null }), NOW).status.cls).toBe("ok");
  });

  it("a failed submissions read reads 'last lead not readable' in the Forms cell", () => {
    const v = overviewFromSnapshot(snapshot({ submissions: null, gaps: ["submissions"] }), NOW);
    expect(v.live.map((r) => r.lastLead)).toEqual([
      "last lead not readable",
      "last lead not readable",
    ]);
  });

  it("a one-night window after a stop says the night, not '1 night'", () => {
    const nights = [
      night("2026-10-14", { prsMerged: { value: 610 } }),
      night("2026-10-13", { prsMerged: { value: 600 } }),
    ];
    const v = overviewFromSnapshot(snapshot({ nights }), NOW);
    expect(v.prsMerged).toMatch(/^10 over the night of Oct 14; no count in the 12 nights since$/);
  });
});

describe("review round 7 (on the round-6 fix)", () => {
  // One idea of a recorded night: a row with at least one step result. The lag, the
  // "none since" night and the empty case all come from it (round 7, R7-1, R7-2).
  const reliability = (nights: OverviewNight[]) =>
    overviewFromSnapshot(snapshot({ nights }), NOW).nightly.reliability;
  const all = `${NIGHTLIES.length} of ${NIGHTLIES.length} nightly steps ran to the end`;
  const nightsFrom = (from: string, n: number, over: Partial<OverviewNight["counts"]> = {}) =>
    Array.from({ length: n }, (_, i) => {
      const d = new Date(`${from}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - i);
      return night(d.toISOString().slice(0, 10), over);
    });
  const running = Object.fromEntries(
    NIGHTLIES.map((n: { file: string }) => [
      n.file,
      { outcome: "running" as const, runId: 1, conclusion: null },
    ]),
  );

  it.each<[string, OverviewNight[], string]>([
    [
      "a stepless newest row is not the night 'none since' names (R7-1)",
      [night("2026-10-20", { steps: {} }), night("2026-10-19")],
      `${all} over the last 8 nights (7 nights not recorded, none since the night of Oct 19)`,
    ],
    [
      "rows still written without step results keep the stop signal (R7-1)",
      [...nightsFrom("2026-10-26", 13, { steps: {} }), ...nightsFrom("2026-10-13", 13)],
      `${13 * NIGHTLIES.length} of ${13 * NIGHTLIES.length} nightly steps ran to the end over the last 26 nights (13 nights not recorded, none since the night of Oct 13)`,
    ],
    [
      "an all-stepless window with older history is a stopped nightly, not a new one (R7-2)",
      [night("2026-10-10", { steps: {} }), night("2026-09-20")],
      "no night recorded in the last 30; the newest recorded was the night of Sep 20",
    ],
    [
      "a newest row with no step results beside old history (R7-2)",
      [night("2026-10-26", { steps: {} }), night("2026-09-01")],
      "no night recorded in the last 30; the newest recorded was the night of Sep 1",
    ],
    [
      "an old stepless row alone is dated, never 'not yet collected' (R7-2)",
      [night("2026-10-14", { steps: {} })],
      "no night has recorded how its steps went; the nightly last wrote on the night of Oct 14, and nothing since",
    ],
    [
      "a night whose steps were all still running is said, not counted as measured (R7-4)",
      [night("2026-10-26", { steps: running }), night("2026-10-25")],
      `${all} over the last 2 nights (1 night still running when written)`,
    ],
    [
      "a missing night and a still-running one are both said, joined (#1862)",
      [night("2026-10-26", { steps: running }), night("2026-10-24")],
      `${all} over the last 3 nights (the night of Oct 25 not recorded; 1 night still running when written)`,
    ],
    [
      "two stepless nights beside a full one, plural (R7 minor)",
      [night("2026-10-26", { steps: {} }), night("2026-10-25", { steps: {} }), night("2026-10-24")],
      `${all} over the last 3 nights (2 nights not recorded, none since the night of Oct 24)`,
    ],
  ])("%s", (_name, nights, want) => {
    expect(reliability(nights)).toBe(want);
  });

  it("a fresh stepless row alone is still 'not yet collected' (R6-1 kept)", () => {
    expect(reliability([night("2026-10-26", { steps: {} })])).toBe(NOT_YET);
  });

  it("a Broken site's age is the site's, said before its reasons (R7-3)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({
            id: "recB",
            name: "Bravo",
            reachableOk: "fail",
            deployStatus: "error",
            deployCheckedAt: "2026-10-23T06:30:00.000Z",
          }),
        ],
        digest: {
          "uptime:recB": { metric: 1, firstFlaggedAt: "2026-10-01" },
          "deploy:recB": { metric: 1, firstFlaggedAt: "2026-10-26" },
        },
      }),
      NOW,
    );
    expect(v.status.broken[0]!.age).toBe("first flagged 26 days ago");
    const one = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recB", name: "Bravo", reachableOk: "fail" })],
        digest: { "uptime:recB": { metric: 1, firstFlaggedAt: "2026-10-26" } },
      }),
      NOW,
    );
    expect(one.status.broken[0]!.age).toBe("first flagged 1 day ago");
  });

  it("counts a Broken site's age in Pacific days, a bare date as stored (#1850)", () => {
    // Flagged at 10am Pacific on Oct 26; at 5:30pm Pacific that same day it is today,
    // not "1 day ago" as a UTC count (the new UTC day starts at 5pm Pacific) would say.
    const evening = new Date("2026-10-27T00:30:00.000Z");
    const flaggedToday = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recB", name: "Bravo", reachableOk: "fail" })],
        digest: { "uptime:recB": { metric: 1, firstFlaggedAt: "2026-10-26T17:00:00.000Z" } },
      }),
      evening,
    );
    expect(flaggedToday.status.broken[0]!.age).toBe("first flagged today");
    const bareDate = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recB", name: "Bravo", reachableOk: "fail" })],
        digest: { "uptime:recB": { metric: 1, firstFlaggedAt: "2026-10-25" } },
      }),
      NOW,
    );
    expect(bareDate.status.broken[0]!.age).toBe("first flagged 2 days ago");
    // A stamp after today reads as today, never a negative count.
    const future = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recB", name: "Bravo", reachableOk: "fail" })],
        digest: { "uptime:recB": { metric: 1, firstFlaggedAt: "2026-10-28" } },
      }),
      NOW,
    );
    expect(future.status.broken[0]!.age).toBe("first flagged today");
  });

  it("the deploy gate holds at exactly its window (R7 minor)", () => {
    const at = new Date(NOW.getTime() - PRODUCTION_STALE_DAYS * 86_400_000).toISOString();
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recB", name: "Bravo", deployStatus: "error", deployCheckedAt: at })],
      }),
      NOW,
    );
    expect(v.status.broken[0]!.reasons).toBe("the latest deploy failed");
  });
});

/**
 * P1-87 PR 3: the first screen's model. Every fixture value is chosen so that a
 * mutant swapping one count for another gives a different number (3, 2, 1 and 4, 2,
 * 1, never equal), and the sites a mutant could wrongly count are present: a launching
 * site that would fail every check, a maintained site with no form test, one with a
 * stale security audit and one with a stale accessibility scan, and a broken site.
 */
describe("health and numbers (P1-87 PR 3)", () => {
  const TRANSITIVE = [
    {
      module: "x",
      severity: "high" as const,
      title: "t",
      cves: [],
      url: null,
      relationship: "transitive" as const,
    },
  ];
  const FIRST = { healthy: FRESH, stale: STALE };
  const fleet = () =>
    snapshot({
      sites: [
        // Acme: every check passes but accessibility, whose scan reached 2 of its 10
        // routes: a partial scan is unknown, however clean (round 1, fix 5).
        healthy({
          id: "recA",
          name: "Acme",
          smokeOk: "pass",
          lastSmokeAt: FRESH,
          a11yViolations: 0,
          a11yRoutesScanned: 2,
          a11yRoutesTotal: 10,
          a11yCheckedAt: FRESH,
        }),
        // Bravo: Broken (its pages do not answer), its build and tests fail, no accessibility scan.
        healthy({
          id: "recB",
          name: "Bravo",
          reachableOk: "fail",
          smokeOk: "fail",
          lastSmokeAt: FRESH,
        }),
        // Charlie: Attention (certificate 18 days), no form test, a stale security audit,
        // three accessibility violations freshly scanned.
        healthy({
          id: "recC",
          name: "Charlie",
          certDaysRemaining: 18,
          formE2eOk: null,
          formE2eCheckedAt: null,
          lastSecurityAuditAt: FIRST.stale,
          a11yViolations: 3,
          a11yRoutesScanned: 10,
          a11yRoutesTotal: 10,
          a11yCheckedAt: FRESH,
          smokeOk: "pass",
          lastSmokeAt: FRESH,
        }),
        // Delta and Foxtrot: Watch (a transitive high vulnerability, past its window).
        healthy({
          id: "recD",
          name: "Delta",
          securityVulnsHigh: 2,
          securityAdvisories: TRANSITIVE,
          // An accessibility scan older than its 8-day window, with none found: unknown.
          a11yViolations: 0,
          a11yRoutesScanned: 10,
          a11yRoutesTotal: 10,
          a11yCheckedAt: "2026-10-10T06:30:00.000Z",
          smokeOk: "pass",
          lastSmokeAt: FIRST.stale,
        }),
        healthy({
          id: "recF",
          name: "Foxtrot",
          securityVulnsHigh: 2,
          securityAdvisories: TRANSITIVE,
          a11yViolations: 0,
          a11yRoutesScanned: 10,
          a11yRoutesTotal: 10,
          a11yCheckedAt: FRESH,
          smokeOk: "pass",
          lastSmokeAt: FIRST.stale,
        }),
        // Echo is launching: it would fail every check, and none of it may count.
        healthy({
          id: "recE",
          name: "Echo",
          status: "launching",
          urlResolves: "fail",
          urlCheckedAt: FRESH,
          deployStatus: "error",
          deployCheckedAt: FRESH,
          formE2eOk: "fail",
          smokeOk: "fail",
          lastSmokeAt: FRESH,
          lastSecurityAuditAt: STALE,
        }),
      ],
      digest: {
        "uptime:recB": { metric: 1, firstFlaggedAt: "2026-10-25" },
        "vuln:recD": { metric: 2, firstFlaggedAt: "2026-10-01" },
        "vuln:recF": { metric: 2, firstFlaggedAt: "2026-10-01" },
      },
    });
  const HEALTH = overviewFromSnapshot(fleet(), NOW).health;
  const check = (name: string) => HEALTH.checks.find((c) => c.name === name)!;

  it("counts maintained sites only, and tiers them as the model does", () => {
    expect(HEALTH.sites).toBe(5);
    // Acme's partial accessibility scan (2 of 10 routes) raises the alarm's coverage
    // item, so Acme is Attention, not OK (round 1, fix 5).
    expect(HEALTH.tiers).toEqual({ ok: 0, watch: 2, attention: 2, broken: 1 });
    expect(
      HEALTH.tiers.ok + HEALTH.tiers.watch + HEALTH.tiers.attention + HEALTH.tiers.broken,
    ).toBe(HEALTH.sites);
  });

  it("a launching site a real alarm pierces is said beside the bar, never counted in it", () => {
    // Echo, launching, fails its checks and its form, so the alarm re-tiers it Broken:
    // the status line counts it, the bar (maintained sites only) does not.
    expect(HEALTH.launching).toEqual([{ level: "broken", count: 1, kind: "launching" }]);
    // Golf, launching, holds a critical vulnerability its auto-fix gave up on (99 tries):
    // Attention on the status line as well.
    const golf = overviewFromSnapshot(
      snapshot({
        ...fleet(),
        sites: [
          ...fleet().sites!,
          healthy({
            id: "recG",
            name: "Golf",
            status: "launching",
            securityVulnsCritical: 1,
            securityAutoFixAttempts: 99,
            lastSecurityAuditAt: FRESH,
            securityAdvisories: [],
          }),
        ],
        digest: { ...fleet().digest, "vuln:recG": { metric: 1, firstFlaggedAt: "2026-10-25" } },
      }),
      NOW,
    ).health;
    expect(golf.launching).toEqual([
      { level: "broken", count: 1, kind: "launching" },
      { level: "attention", count: 1, kind: "launching" },
    ]);
    expect(golf.tiers).toEqual(HEALTH.tiers);
  });

  it("lists the seven checks in the sketch's order", () => {
    expect(HEALTH.checks.map((c) => c.name)).toEqual([
      "Live",
      "Certificate",
      "Deploy",
      "Contact form",
      "Security",
      "Accessibility",
      "Build + tests",
    ]);
  });

  it("gives each check its pass, fail and unknown counts, a site's unknown never a pass", () => {
    // Each unknown is one of three kinds: notChecked (stale or never stamped),
    // testFailed (the Contact form test ran fresh and failed), noVerdict (checked fresh,
    // no verdict). `unknown` is their sum (review round 2, group A).
    const kinds = (c: Partial<Record<"notChecked" | "testFailed" | "noVerdict", number>>) => ({
      notChecked: c.notChecked ?? 0,
      testFailed: c.testFailed ?? 0,
      noVerdict: c.noVerdict ?? 0,
    });
    expect(check("Live")).toEqual({
      name: "Live",
      pass: 4,
      fail: 1,
      unknown: 0,
      total: 5,
      ...kinds({}),
    });
    expect(check("Certificate")).toEqual({
      name: "Certificate",
      pass: 4,
      fail: 1,
      unknown: 0,
      total: 5,
      ...kinds({}),
    });
    expect(check("Deploy")).toEqual({
      name: "Deploy",
      pass: 5,
      fail: 0,
      unknown: 0,
      total: 5,
      ...kinds({}),
    });
    // Charlie has no form test stamp: not checked, and not a pass.
    expect(check("Contact form")).toEqual({
      name: "Contact form",
      pass: 4,
      fail: 0,
      unknown: 1,
      total: 5,
      ...kinds({ notChecked: 1 }),
    });
    // Charlie's security audit is stale: unknown. Delta and Foxtrot each hold a high one.
    expect(check("Security")).toEqual({
      name: "Security",
      pass: 2,
      fail: 2,
      unknown: 1,
      total: 5,
      ...kinds({ notChecked: 1 }),
    });
    // Stale, absent or partial scans are unknown (Acme, 2 of 10 routes; Bravo, none;
    // Delta, stale); Charlie's three violations on a complete scan are a fail, and
    // Foxtrot's complete clean scan is the one pass. Acme's partial scan was checked
    // fresh, so it has no verdict; Bravo's and Delta's are not checked.
    expect(check("Accessibility")).toEqual({
      name: "Accessibility",
      pass: 1,
      fail: 1,
      unknown: 3,
      total: 5,
      ...kinds({ notChecked: 2, noVerdict: 1 }),
    });
    expect(check("Build + tests")).toEqual({
      name: "Build + tests",
      pass: 2,
      fail: 1,
      unknown: 2,
      total: 5,
      ...kinds({ notChecked: 2 }),
    });
  });

  it("names a failed Contact form test apart from one not checked, and a fresh check with no verdict", () => {
    const H = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "recA", name: "Acme" }),
          healthy({ id: "recB", name: "Bravo", formE2eOk: "fail", formE2eCheckedAt: FRESH }),
          healthy({ id: "recC", name: "Charlie", formE2eOk: null, formE2eCheckedAt: FRESH }),
          healthy({ id: "recD", name: "Delta", formE2eOk: "fail", formE2eCheckedAt: STALE }),
        ],
      }),
      NOW,
    ).health;
    const form = H.checks.find((c) => c.name === "Contact form")!;
    // Bravo's fresh failed test is "test failed"; Charlie's fresh stamp with no result is
    // no verdict; Delta's stale result is not checked, whatever it says.
    expect(form).toEqual({
      name: "Contact form",
      pass: 1,
      fail: 0,
      unknown: 3,
      total: 4,
      notChecked: 1,
      testFailed: 1,
      noVerdict: 1,
    });
  });

  it("is an instrument that can fail: a stale security audit is not a pass", () => {
    // Control: with a fresh audit Charlie passes Security, so the stale one changed the count.
    const fresh = overviewFromSnapshot(
      snapshot({
        sites: fleet().sites!.map((x) =>
          x.id === "recC" ? { ...x, lastSecurityAuditAt: FIRST.healthy } : x,
        ),
        digest: fleet().digest,
      }),
      NOW,
    ).health;
    expect(fresh.checks.find((c) => c.name === "Security")!.pass).toBe(3);
  });

  it("the tile numbers for the nightly-driven and lead counts, from their own fields", () => {
    const N = overviewFromSnapshot(numbersFleet(), NOW).numbers;
    // PR 7a: the two traffic tiles come first.
    expect(N.map((t) => t.key)).toEqual([
      "visits",
      "search",
      "leads",
      "spam",
      "checks",
      "deps",
      "reports",
      "shipped",
    ]);
    const tile = (k: string) => N.find((t) => t.key === k)!;
    expect(tile("leads")).toMatchObject({
      value: "3",
      measured: true,
      label: "leads sent to clients this month",
      context: "4 since Jul 2, 2026",
    });
    expect(tile("spam")).toMatchObject({
      value: "248",
      measured: true,
      label: "spam submissions stopped before storage, all time",
      context: "as of Oct 26; 2 more screened after arriving",
      spark: null,
    });
    expect(tile("checks")).toMatchObject({
      value: "15",
      measured: true,
      // Calendar nights (round 1, fix 2): 14 nights from Oct 13 to Oct 26, the night
      // with no count (Oct 16, index 3) is said, and the 13 counted nights sum to 114.
      context: "114 over the last 14 nights; 1 with no count",
    });
    expect(tile("deps")).toMatchObject({
      value: "22",
      measured: true,
      context: "over the last 11 nights",
      spark: null,
    });
    expect(tile("reports")).toMatchObject({
      value: "3",
      measured: true,
      context: "2 approved by one of us first",
    });
    expect(tile("shipped")).toMatchObject({
      value: "39",
      measured: true,
      context: "over the last 13 nights",
    });
  });

  it("the sparklines: one point a night, oldest first, and a missing night is a gap", () => {
    const N = overviewFromSnapshot(numbersFleet(), NOW).numbers;
    const tile = (k: string) => N.find((t) => t.key === k)!;
    // The leads tile has no sparkline (round 1, fix 6: the Client notified series counts RSVPs).
    expect(tile("leads").spark).toBeNull();
    expect(tile("checks").spark).toEqual([2, 3, 4, null, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(tile("checks").spark!.filter((x) => x === 0)).toEqual([]);
  });

  it("an unmeasured tile reads the model's words, never 0", () => {
    const nothing = overviewFromSnapshot(
      snapshot({ sites: fleet().sites, submissions: null, nights: null, reports: null }),
      NOW,
    ).numbers;
    for (const t of nothing) {
      expect(t.measured, t.key).toBe(false);
      expect(t.value, t.key).not.toBe("0");
    }
    expect(nothing.find((t) => t.key === "leads")!.value).toBe(UNREADABLE);
    expect(nothing.find((t) => t.key === "checks")!.value).toBe(UNREADABLE);
    const empty = overviewFromSnapshot(
      snapshot({ sites: fleet().sites, submissions: [], nights: [], reports: [] }),
      NOW,
    ).numbers;
    expect(empty.find((t) => t.key === "checks")!.value).toBe(NOT_YET);
    expect(empty.find((t) => t.key === "shipped")!.value).toBe(NOT_YET);
    expect(empty.find((t) => t.key === "deps")!.value).toBe(NOT_YET);
    expect(empty.find((t) => t.key === "spam")!.value).toBe(NOT_YET);
  });
});

/** The numbers fixture: a 14-night window (one night with no leads count, one with no
 *  coverage, cumulative totals that climb), this month's and older submissions, and a
 *  test send beside three real reports, two of them approved first. */
function numbersFleet() {
  const dates = Array.from({ length: 14 }, (_, i) =>
    new Date(Date.parse("2026-10-13T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10),
  );
  const nights = dates
    .map((d, i) =>
      night(d, {
        leads:
          i === 5
            ? { value: null, reason: "not read" }
            : { value: { new: 0, read: 0, archived: 0, spamAuto: 0, spam: 0, notified: i } },
        coverage: {
          value: {
            a: i === 3 ? { value: null, reason: "not read" } : { value: i },
            b: { value: 2 },
          },
        },
        // The two oldest nights have no merge count, so deps' window is 11 nights and
        // shipped's is 13 (round 1 test: a swapped window must show).
        events:
          i < 2
            ? { value: null, reason: "not read" }
            : { value: { pr_automerged: 100 + 2 * i, vuln_cleared: 10 } },
        prsMerged: { value: 600 + 3 * i },
      }),
    )
    .reverse();
  return snapshot({
    sites: [healthy({ id: "recA", name: "Acme" })],
    submissions: [
      makeSubmissionRow({
        id: "m1",
        siteId: "recA",
        status: "read",
        notifyStatus: "sent",
        submittedAt: "2026-10-10T12:00:00.000Z",
      }),
      makeSubmissionRow({
        id: "m2",
        siteId: "recA",
        status: "read",
        notifyStatus: "sent",
        submittedAt: "2026-10-12T12:00:00.000Z",
      }),
      makeSubmissionRow({
        id: "m3",
        siteId: "recA",
        status: "read",
        notifyStatus: "sent",
        submittedAt: "2026-10-20T12:00:00.000Z",
      }),
      // Accepted but not notified (the client was not told): not a lead sent (review round 2, G).
      makeSubmissionRow({
        id: "m4",
        siteId: "recA",
        status: "read",
        notifyStatus: "failed",
        submittedAt: "2026-10-21T12:00:00.000Z",
      }),
      makeSubmissionRow({
        id: "o1",
        siteId: "recA",
        status: "read",
        notifyStatus: "sent",
        submittedAt: "2026-07-02T12:00:00.000Z",
      }),
      makeSubmissionRow({
        id: "s1",
        siteId: "recA",
        status: "spam_auto",
        submittedAt: "2026-07-03T12:00:00.000Z",
      }),
      makeSubmissionRow({
        id: "s2",
        siteId: "recA",
        status: "spam_auto",
        submittedAt: "2026-07-04T12:00:00.000Z",
      }),
    ],
    reports: [
      report({
        id: "r1",
        sentAt: "2026-09-02T16:07:00.000Z",
        approvedAt: "2026-09-01T20:00:00.000Z",
      }),
      report({
        id: "r2",
        sentAt: "2026-09-03T16:07:00.000Z",
        approvedAt: "2026-09-04T20:00:00.000Z",
      }),
      report({
        id: "r3",
        sentAt: "2026-09-06T16:07:00.000Z",
        approvedAt: "2026-09-05T20:00:00.000Z",
      }),
      report({
        id: "r4",
        sentAt: "2026-09-07T16:07:00.000Z",
        approvedAt: "2026-09-06T20:00:00.000Z",
        approvedBy: "test send via Claude",
      }),
    ],
    nights,
  });
}

// P1-87 PR 3, review round 1: the first screen's checks and leads tiles and the
// stale-nightly lag. Each fixture shows the bug the fix removes.
describe("round 1 fixes (P1-87 PR 3)", () => {
  const countedNight = (date: string, value: number) =>
    night(date, { coverage: { value: { a: { value } } } });
  const tileOf = (s: CockpitSnapshot, key: string) =>
    overviewFromSnapshot(s, NOW).numbers.find((t) => t.key === key)!;

  it("fix 1: checks run last night is never an older night's count", () => {
    // Expected night is Oct 26; the newest count is Oct 21, five nights older.
    const older = snapshot({
      nights: [countedNight("2026-10-21", 15), countedNight("2026-10-20", 9)],
    });
    expect(tileOf(older, "checks")).toMatchObject({
      value: "no count for last night",
      measured: false,
      context: "15 on the night of Oct 21",
    });
  });

  it("fix 1: a last night whose count is unread says the same words, not the older night", () => {
    const unread = snapshot({
      nights: [
        night("2026-10-26", { coverage: { value: { a: { value: null, reason: "not read" } } } }),
        countedNight("2026-10-25", 12),
      ],
    });
    expect(tileOf(unread, "checks")).toMatchObject({
      value: "no count for last night",
      measured: false,
      context: "12 on the night of Oct 25",
    });
  });

  it("fix 2: the checks context counts calendar nights and says the missing ones", () => {
    // Counted: Oct 26, Oct 25 and Oct 22 (10 each); Oct 23 and Oct 24 have no count.
    const gappy = snapshot({
      nights: [
        countedNight("2026-10-26", 10),
        countedNight("2026-10-25", 10),
        countedNight("2026-10-22", 10),
      ],
    });
    expect(tileOf(gappy, "checks")).toMatchObject({
      value: "10",
      measured: true,
      context: "30 over the last 5 nights; 2 with no count",
    });
  });

  it("fix 2: one night with no gap has no context: it would only repeat the value (review round 2, n1)", () => {
    const one = snapshot({ nights: [countedNight("2026-10-26", 10)] });
    expect(tileOf(one, "checks")).toMatchObject({ value: "10", context: null });
  });

  it("fix 2: one night with a gap still says its window, never '1 nights'", () => {
    const gap = snapshot({
      nights: [countedNight("2026-10-26", 10), countedNight("2026-10-24", 10)],
    });
    expect(tileOf(gap, "checks")).toMatchObject({
      value: "10",
      context: "20 over the last 3 nights; 1 with no count",
    });
  });

  it("fix 3: a dependency window dated by its newest night, with the nights since", () => {
    // Newest count Oct 20, six nights before the expected Oct 26.
    const stale = snapshot({
      nights: Array.from({ length: 11 }, (_, i) => {
        const d = new Date(Date.parse("2026-10-10T00:00:00Z") + i * 86_400_000)
          .toISOString()
          .slice(0, 10);
        return night(d, { events: { value: { pr_automerged: i } } });
      }).reverse(),
    });
    expect(tileOf(stale, "deps")).toMatchObject({
      value: "10",
      measured: true,
      context: "over the 10 nights to the night of Oct 20; no count in the 6 nights since",
    });
  });

  it("fix 6: the leads tile counts notified lead forms only, not RSVPs or signups", () => {
    const leadRow = (
      id: string,
      formType: "contact" | "rsvp" | "newsletter",
      submittedAt: string,
    ) =>
      makeSubmissionRow({
        id,
        siteId: "recA",
        formType,
        status: "read",
        notifyStatus: "sent",
        submittedAt,
      });
    const mixed = snapshot({
      submissions: [
        leadRow("a", "contact", "2026-10-20T12:00:00.000Z"),
        leadRow("b", "rsvp", "2026-10-21T12:00:00.000Z"),
        leadRow("c", "newsletter", "2026-10-22T12:00:00.000Z"),
        leadRow("d", "contact", "2026-07-02T12:00:00.000Z"),
      ],
    });
    expect(tileOf(mixed, "leads")).toMatchObject({
      value: "1",
      measured: true,
      context: "2 since Jul 2, 2026",
      spark: null,
    });
  });
});

describe("round 1: the remaining model fixes (P1-87 PR 3)", () => {
  it("fix 5: an accessibility scan 5 days old, complete and clean, passes (inside the 8-day window)", () => {
    const fiveDays = new Date(NOW.getTime() - 5 * 86_400_000).toISOString();
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({
            id: "aged",
            name: "Aged",
            a11yViolations: 0,
            a11yRoutesScanned: 10,
            a11yRoutesTotal: 10,
            a11yCheckedAt: fiveDays,
          }),
        ],
      }),
      NOW,
    );
    expect(v.health.checks.find((c) => c.name === "Accessibility")).toMatchObject({
      pass: 1,
      fail: 0,
      unknown: 0,
    });
  });

  it("fix 17: a fresh audit with only a critical vulnerability fails Security", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({
            id: "crit",
            name: "Crit",
            securityVulnsCritical: 1,
            securityVulnsHigh: 0,
            lastSecurityAuditAt: FRESH,
          }),
        ],
      }),
      NOW,
    );
    expect(v.health.checks.find((c) => c.name === "Security")).toMatchObject({
      pass: 0,
      fail: 1,
      unknown: 0,
    });
  });

  it("the sparkline's geometry: the oldest night on the left, a larger value higher", () => {
    const g = sparkGeometry([1, null, 4], 120, 24);
    // Two runs of one night each: two dots, the first at x 0 (oldest), the last at x 120.
    expect(g.lines).toEqual([]);
    expect(g.dots.map((d) => d.x)).toEqual([0, 120]);
    // The value 4 is the top of the scale (y 0); 1 is a quarter of the way down.
    expect(g.dots.map((d) => d.y)).toEqual([18, 0]);
    const line = sparkGeometry([1, 2, 4], 120, 24);
    expect(line.lines).toEqual(["0,18 60,12 120,0"]);
  });
});

describe("review round 2: the checks tile's window (group B)", () => {
  const countedNight = (date: string, value: number) =>
    night(date, { coverage: { value: { a: { value } } } });
  const tileOf = (s: CockpitSnapshot, key: string, now: Date = NOW) =>
    overviewFromSnapshot(s, now).numbers.find((t) => t.key === key)!;
  // Before 6am Pacific on Oct 27 the nightly has written Oct 27's row, but last night is Oct 25.
  const BEFORE_6AM = new Date("2026-10-27T12:00:00Z");

  it("before 6am Pacific a night newer than last night is not summed into the window", () => {
    const s = snapshot({
      nights: [
        countedNight("2026-10-26", 7),
        countedNight("2026-10-25", 10),
        countedNight("2026-10-24", 10),
      ],
    });
    expect(tileOf(s, "checks", BEFORE_6AM)).toMatchObject({
      value: "10",
      measured: true,
      context: "20 over the last 2 nights",
    });
  });

  it("the window is 30 calendar nights: a 31st night back is left out", () => {
    // 31 contiguous nights of 1, ending at the expected night (Oct 26): Sep 26 is the 31st.
    const nights = Array.from({ length: 31 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 9, 26 - i));
      return countedNight(d.toISOString().slice(0, 10), 1);
    });
    expect(tileOf(snapshot({ nights }), "checks")).toMatchObject({
      value: "1",
      context: "30 over the last 30 nights",
    });
  });
});

describe("review round 3: each unknown kind is named on its own check (group C, tests minor 3, nit)", () => {
  const healthOf = (over: Partial<WebsiteRow>) =>
    overviewFromSnapshot(snapshot({ sites: [healthy({ id: "recX", name: "Xan", ...over })] }), NOW)
      .health.checks;
  const kinds = (checks: ReturnType<typeof healthOf>, name: string) => {
    const c = checks.find((x) => x.name === name)!;
    return { noVerdict: c.noVerdict, notChecked: c.notChecked };
  };

  it("an unsampled Live, a fresh deploy with no verdict, a fresh smoke and a fresh audit with no counts are no verdict", () => {
    const checks = healthOf({
      reachableOk: null,
      deployStatus: "building",
      deployCheckedAt: FRESH,
      lastSmokeAt: FRESH,
      smokeOk: null,
      lastSecurityAuditAt: FRESH,
      securityVulnsCritical: null,
      securityVulnsHigh: null,
    });
    for (const name of ["Live", "Deploy", "Build + tests", "Security"]) {
      expect(kinds(checks, name)).toEqual({ noVerdict: 1, notChecked: 0 });
    }
  });

  it("a stale deploy reading is not checked, and a fresh one with no deploy recorded is no verdict (tests minors 2, 3)", () => {
    expect(kinds(healthOf({ deployCheckedAt: STALE }), "Deploy")).toEqual({
      noVerdict: 0,
      notChecked: 1,
    });
    expect(kinds(healthOf({ deployStatus: null, deployCheckedAt: FRESH }), "Deploy")).toEqual({
      noVerdict: 1,
      notChecked: 0,
    });
  });

  it("a fresh audit with no critical and a null high count is a pass when critical is 0 (tests minor 4)", () => {
    const security = healthOf({
      securityVulnsCritical: 0,
      securityVulnsHigh: null,
      lastSecurityAuditAt: FRESH,
    }).find((x) => x.name === "Security")!;
    expect(security).toMatchObject({ pass: 1, fail: 0, unknown: 0 });
  });
});

describe("review round 3: the words the first screen prints are defined (group G, H)", () => {
  const terms = () => new Set(HOW_WE_COUNT.map((h) => h.term));

  it("pluralises an off-care clause by its count (H)", () => {
    expect(launchingClauses([{ level: "watch", count: 2, kind: "other" }])[0]!.text).toBe(
      "2 sites not marked maintained at Watch",
    );
    expect(launchingClauses([{ level: "watch", count: 1, kind: "other" }])[0]!.text).toBe(
      "1 site not marked maintained at Watch",
    );
  });

  it("every status part the status view can produce has a How-we-count entry (G)", () => {
    // One fixture per kind of part: a fleet-wide attention item, a Broken site, reports
    // not read (a waiting part), and a quiet fleet with every site live.
    // Review round 4 (tests minor 5): also the watch, approval and unsampled branches, and
    // a fleet-wide Broken item, each of which the fixtures above never reach.
    const draftFor = (id: string, siteId: string) =>
      report({ id, siteId, approvedToSend: false, sentAt: null, approvedAt: null });
    const fixtures = [
      snapshot({ sites: [healthy({ id: "recA", name: "Acme", urlCheckedAt: STALE })] }),
      snapshot({ sites: [healthy({ id: "recB", name: "Bravo", reachableOk: "fail" })] }),
      snapshot({ reports: null }),
      snapshot({ sites: [healthy({ id: "recC", name: "Cal" })] }),
      // A watch site, and a draft waiting for a yes.
      snapshot({
        sites: [
          healthy({ id: "recA", name: "Acme" }),
          healthy({ id: "recW", name: "Wren", pScore: 80 }),
        ],
        reports: [draftFor("p1", "recA")],
      }),
      // A fresh check that sampled no page.
      snapshot({ sites: [healthy({ id: "recA", name: "Acme", reachableOk: null })] }),
      snapshot({ deadLetters: new Map([["ghost-site", 2]]) }),
    ];
    const seen = new Set<string>();
    for (const f of fixtures)
      for (const p of overviewFromSnapshot(f, NOW).status.parts) {
        seen.add(p.term);
        expect([...terms()]).toContain(p.term);
      }
    expect(seen).toContain("Broken, attention, watch");
    expect(seen).toContain("Waiting for your yes");
    expect(seen).toContain("Live");
    expect(seen).toContain("Sites in our care");
  });

  it("defines the check words and the note under the bar", () => {
    for (const t of [
      "Sites passing each check",
      "Failing",
      "Test failed, not yet a verdict",
      "No verdict",
      "Not checked",
      "Launching sites",
      "Sites not marked maintained",
    ])
      expect(terms()).toContain(t);
  });
});

describe("review round 3: one set of nights for every tile (group A, correctness M1)", () => {
  const BEFORE_6AM = new Date("2026-10-27T12:00:00Z"); // 5am PDT: last night is Oct 25
  const counted = (date: string, checks: number, merged: number) =>
    night(date, {
      coverage: { value: { a: { value: checks } } },
      events: { value: { pr_automerged: merged } },
      prsMerged: { value: merged },
    });
  const tileOf = (s: CockpitSnapshot, key: string, now: Date = BEFORE_6AM) =>
    overviewFromSnapshot(s, now).numbers.find((t) => t.key === key)!;

  it("no tile reads the night of Oct 26 before 6am: checks sums two nights, deps and shipped take one difference", () => {
    // Oct 26 is written before 6am but is not last night, so no tile may count it.
    const s = snapshot({
      nights: [
        counted("2026-10-26", 7, 130),
        counted("2026-10-25", 10, 110),
        counted("2026-10-24", 10, 100),
      ],
    });
    expect(tileOf(s, "checks")).toMatchObject({
      value: "10",
      context: "20 over the last 2 nights",
      // Ends at last night, not at the newest row (review round 3, tests minor 5).
      spark: expect.any(Array),
    });
    expect(tileOf(s, "checks").spark).toHaveLength(14);
    expect(tileOf(s, "checks").spark![13]).toBe(10);
    expect(tileOf(s, "checks").spark![12]).toBe(10);
    expect(tileOf(s, "deps")).toMatchObject({ value: "10", context: "over the last night" });
    expect(tileOf(s, "shipped")).toMatchObject({ value: "10", context: "over the last night" });
  });

  it("fixture B: last night is unread, so the checks tile never cites the newer night's 7", () => {
    // No row for Oct 25: last night has no count, and the newest counted night is Oct 24.
    const s = snapshot({
      nights: [counted("2026-10-26", 7, 130), counted("2026-10-24", 10, 100)],
    });
    expect(tileOf(s, "checks")).toMatchObject({
      value: "no count for last night",
      measured: false,
      context: "10 on the night of Oct 24",
    });
    expect(JSON.stringify(tileOf(s, "checks"))).not.toContain("7");
  });
});

describe("review round 4: the night bound belongs to the first screen's tiles (group A, correctness M1, M2)", () => {
  const BEFORE_6AM = new Date("2026-10-27T12:00:00Z"); // 5am PDT: tonight's row is written
  const DAY = 86_400_000;
  const counted = (date: string, checks: number, merged: number) =>
    night(date, {
      coverage: { value: { a: { value: checks } } },
      events: { value: { pr_automerged: merged, vuln_cleared: merged } },
      prsMerged: { value: merged },
    });
  // The reader's rows, newest first, from Oct 26 back `n` nights: 10 checks a night,
  // and running totals of 1000 - 10 * i (correctness round 4, M1).
  const readerRows = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      counted(
        new Date(Date.UTC(2026, 9, 26) - i * DAY).toISOString().slice(0, 10),
        10,
        1000 - 10 * i,
      ),
    );
  const tiles = (s: CockpitSnapshot) => {
    const v = overviewFromSnapshot(s, BEFORE_6AM);
    const tile = (key: string) => v.numbers.find((t) => t.key === key)!;
    return {
      checks: tile("checks"),
      deps: tile("deps"),
      shipped: tile("shipped"),
      how: { ...v.upkeep, prsMerged: v.prsMerged },
    };
  };

  it("at 5am with the reader's 32 rows, checks, deps and shipped all say over the last 30 nights", () => {
    const t = tiles(snapshot({ nights: readerRows(32) }));
    expect(t.checks).toMatchObject({ value: "10", context: "300 over the last 30 nights" });
    expect(t.deps).toMatchObject({ value: "300", context: "over the last 30 nights" });
    expect(t.shipped).toMatchObject({ value: "300", context: "over the last 30 nights" });
  });

  it("at 5am with only 31 rows, the tiles say what the rows cover: checks 30 nights, deps and shipped 29", () => {
    const t = tiles(snapshot({ nights: readerRows(31) }));
    expect(t.checks).toMatchObject({ value: "10", context: "300 over the last 30 nights" });
    expect(t.deps).toMatchObject({ value: "290", context: "over the last 29 nights" });
    expect(t.shipped).toMatchObject({ value: "290", context: "over the last 29 nights" });
  });

  // #2066 pick (a), 2026-12-26: everything waits for 6am Pacific, so tonight's night is not
  // counted at 5am. 31 nights without it are 30, which make 29 night-over-night counts.
  it("at 5am, /how's windows leave tonight's night out", () => {
    const t = tiles(snapshot({ nights: readerRows(31) }));
    expect(t.how.automerged).toBe("290 over the last 29 nights");
    expect(t.how.vulnsCleared).toBe("290 over the last 29 nights");
    expect(t.how.prsMerged).toBe("290 over the last 29 nights");
  });

  it("at 5am, a missing last night is said by the deps and shipped tiles over one night", () => {
    // Oct 25 is missing: the newest counted night is Oct 24, and Oct 23 is its base.
    const t = tiles(
      snapshot({
        nights: [
          counted("2026-10-26", 7, 130),
          counted("2026-10-24", 10, 100),
          counted("2026-10-23", 10, 90),
        ],
      }),
    );
    expect(t.deps).toMatchObject({
      value: "10",
      context: "over the night of Oct 24; no count in the 1 night since",
    });
    expect(t.shipped).toMatchObject({
      value: "10",
      context: "over the night of Oct 24; no count in the 1 night since",
    });
  });
});

describe("review round 4: How we count names both windows and keeps the column's order (group D)", () => {
  it("'Not checked' names the accessibility scan's window as well as the 3-day one (correctness n2)", () => {
    const text = HOW_WE_COUNT.find((h) => h.term === "Not checked")!.text;
    expect(text).toContain(`${PRODUCTION_STALE_DAYS} days for most checks`);
    expect(text).toContain(`${A11Y_STALE_DAYS} days for the accessibility scan`);
  });

  it("describes the bar's parts by position and strength, not tone, so it reads right in dark mode (a11y minor 2)", () => {
    const text = HOW_WE_COUNT.find((h) => h.term === "Sites passing each check")!.text;
    expect(text).not.toContain("dark part");
    expect(text).toContain("The solid part, from the left, is the sites that pass.");
    expect(text).toContain("The grey part after it");
    expect(text).not.toContain("paler");
  });

  it("says every count stops at the night expected by 6am, and the bar does not (#2066)", () => {
    const text = HOW_WE_COUNT.find((h) => h.term === "Runs completed")!.text;
    expect(text).toContain(
      'Every count ends on the night expected by now, so before 6am Pacific last night\'s row is left out even if it is already written; the nightly audit\'s bar, "Nights counted", and "Last finished" for a step that stamps sites include that run before then.',
    );
  });

  it("the seven status-kind entries follow Level, so the /fleet column's entries stay together (correctness n3)", () => {
    const terms = HOW_WE_COUNT.map((h) => h.term);
    const at = terms.indexOf("Level");
    expect(at).toBeGreaterThan(terms.indexOf("Forms"));
    expect(terms.slice(at + 1, at + 8)).toEqual([
      "Sites passing each check",
      "Failing",
      "Test failed, not yet a verdict",
      "No verdict",
      "Not checked",
      "Launching sites",
      "Sites not marked maintained",
    ]);
    expect(terms[at + 8]).toBe("Submissions");
  });
});

describe("review round 2: the checks sparkline and its geometry (group C)", () => {
  const countedNight = (date: string, value: number) =>
    night(date, { coverage: { value: { a: { value } } } });

  it("pins a flat sparkline at the middle, and the default width of 120", () => {
    // A flat series reads as an underline at the top, so it sits at the middle (y = 12).
    expect(sparkGeometry([0, 0, 0]).lines).toEqual(["0,12 60,12 120,12"]);
    expect(sparkGeometry([3, 3]).lines).toEqual(["0,12 120,12"]);
    // The default width is the page's viewBox width, 120.
    expect(sparkGeometry([1, 2]).lines).toEqual(["0,12 120,0"]);
  });

  it("builds the checks sparkline from the nights, so one missing night is a gap, not no line", () => {
    // Oct 13 to Oct 26 is 14 calendar nights; Oct 20 (index 7) has no row.
    const days = Array.from({ length: 14 }, (_, i) => `2026-10-${String(13 + i).padStart(2, "0")}`);
    const nights = days.filter((d) => d !== "2026-10-20").map((d) => countedNight(d, 5));
    const tile = overviewFromSnapshot(snapshot({ nights }), NOW).numbers.find(
      (t) => t.key === "checks",
    )!;
    expect(tile.spark).toHaveLength(14);
    expect(tile.spark!.filter((v) => v === null)).toHaveLength(1);
    expect(tile.spark![7]).toBeNull();
    expect(sparkGeometry(tile.spark!).lines).toHaveLength(2);
  });
});

describe("review round 2: the launching note names what it counts (group D)", () => {
  it("a site with a misspelt status is not named launching, whatever its alarm", () => {
    const H = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "a", name: "Acme" }),
          healthy({
            id: "t",
            name: "Typo",
            // A status outside the four the schema allows: the fixture is typed loosely here.
            status: "Maintaned" as unknown as "maintained",
            urlResolves: "fail",
            urlCheckedAt: FRESH,
          }),
        ],
      }),
      NOW,
    );
    // An unrecognised status is surfaced as Watch (HOW_WE_COUNT), and the bar does not count it.
    expect(H.health.launching).toEqual([{ level: "watch", count: 1, kind: "other" }]);
    const clauses = launchingClauses(H.health.launching).map((c) => c.text);
    expect(clauses).toEqual(["1 site not marked maintained at Watch"]);
    expect(clauses[0]).not.toContain("launching");
  });

  it("gives each level its own clause and pluralises each count", () => {
    expect(
      launchingClauses([
        { level: "broken", count: 2, kind: "launching" },
        { level: "attention", count: 1, kind: "launching" },
      ]).map((c) => c.text),
    ).toEqual(["2 launching sites at Broken", "1 launching site at Attention"]);
    expect(launchingClauses([])).toEqual([]);
  });
});

describe("review round 2: the leads tile, the tier bar and the security count (group G)", () => {
  it("the leads tile counts only the leads notified to the client", () => {
    // m4 is accepted but its notification failed: the value and context stay as they were.
    const N = overviewFromSnapshot(numbersFleet(), NOW).numbers;
    expect(N.find((t) => t.key === "leads")).toMatchObject({
      value: "3",
      context: "4 since Jul 2, 2026",
    });
  });

  it("a fresh security audit with only a critical count fails, and is not unknown", () => {
    const h = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({
            id: "recA",
            name: "Acme",
            securityVulnsCritical: 1,
            securityVulnsHigh: null,
            lastSecurityAuditAt: FRESH,
          }),
        ],
      }),
      NOW,
    ).health;
    expect(h.checks.find((c) => c.name === "Security")).toMatchObject({
      pass: 0,
      fail: 1,
      unknown: 0,
    });
  });
});

describe("review round 2: the spam tile's context when the stopped count is unmeasured (group J)", () => {
  it("drops 'more screened' when there is no stopped count to add to", () => {
    const spam = overviewFromSnapshot(
      snapshot({ ...numbersFleet(), nights: null }),
      NOW,
    ).numbers.find((t) => t.key === "spam")!;
    expect(spam.measured).toBe(false);
    expect(spam.context ?? "").not.toContain("more screened");
  });
});

/** P1-87 PR 4: the Lately feed, first version (plan pr4-lately-feed-plan.md). */
describe("the Lately feed (P1-87 PR 4)", () => {
  it("makes one line from each source, in Pacific time, naming the site", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        feedEvents: [
          event({ ts: "2026-10-27T10:00:00.000Z", type: "pr_automerged", siteName: "Acme" }),
        ],
        reports: [
          report({
            id: "r1",
            reportId: "REP-1",
            reportType: "Maintenance",
            siteId: "recA",
            sentAt: "2026-10-26T20:00:00.000Z",
            approvedBy: "op@example.com",
          }),
        ],
        submissions: [
          makeSubmissionRow({
            siteId: "recA",
            formType: "contact",
            status: "new",
            notifyStatus: "sent",
            submittedAt: "2026-10-26T18:00:00.000Z",
          }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => [l.when, l.text, l.site])).toEqual([
      ["Tue 3:00am", "Dependency update merged", "Acme"],
      ["Mon 1:00pm", "Maintenance report sent", "Acme"],
      ["Mon 11:00am", "Lead delivered", "Acme"],
    ]);
    expect(v.lately.lines[0]!.atIso).toBe("2026-10-27T10:00:00.000Z");
  });

  it("never carries a lead's name, email, phone, message, extra fields, source or utm", () => {
    const sub = makeSubmissionRow({
      siteId: "recA",
      formType: "contact",
      status: "new",
      notifyStatus: "sent",
      submittedAt: FRESH,
      name: "SENTINEL-NAME-Q",
      email: "SENTINEL-EMAIL-Q@example.test",
      phone: "SENTINEL-PHONE-Q",
      message: "SENTINEL-MESSAGE-Q",
      extraFields: '{"k":"SENTINEL-EXTRA-Q"}',
      sourceUrl: "https://SENTINEL-SOURCE-Q.example.test/",
      utm: "SENTINEL-UTM-Q",
    });
    const v = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme" })], submissions: [sub] }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.text)).toEqual(["Lead delivered"]);
    const json = JSON.stringify(v.lately.lines);
    for (const sentinel of [
      "SENTINEL-NAME-Q",
      "SENTINEL-EMAIL-Q",
      "SENTINEL-PHONE-Q",
      "SENTINEL-MESSAGE-Q",
      "SENTINEL-EXTRA-Q",
      "SENTINEL-SOURCE-Q",
      "SENTINEL-UTM-Q",
    ])
      expect(json).not.toContain(sentinel);
  });

  it("shows no fleet_swept row, even when the feed holds 30 of them", () => {
    const sweeps = Array.from({ length: 30 }, (_, i) =>
      event({
        id: `sweep-${i}`,
        type: "fleet_swept",
        siteId: null,
        siteName: null,
        ts: `2026-10-27T11:${String(i).padStart(2, "0")}:00.000Z`,
        summary: `Swept ${i}`,
      }),
    );
    const others = [
      event({ id: "o1", type: "pr_automerged", ts: "2026-10-27T09:00:00.000Z", summary: "a" }),
      event({ id: "o2", type: "vuln_cleared", ts: "2026-10-27T08:00:00.000Z", summary: "b" }),
      event({ id: "o3", type: "cert_renewed", ts: "2026-10-27T07:00:00.000Z", summary: "c" }),
    ];
    const v = overviewFromSnapshot(snapshot({ feedEvents: [...sweeps, ...others] }), NOW);
    expect(v.lately.lines.map((l) => l.text)).toEqual([
      "Dependency update merged",
      "Vulnerability cleared",
      "Certificate renewed",
    ]);
    const lone = overviewFromSnapshot(
      snapshot({ feedEvents: [event({ type: "fleet_swept", siteId: null, siteName: null })] }),
      NOW,
    );
    expect(lone.lately.lines).toEqual([]);
  });

  it("makes no line for a test send or a withdrawn report", () => {
    const v = overviewFromSnapshot(
      snapshot({
        reports: [
          report({ id: "t", reportId: "REP-T", approvedBy: "Test send via Claude", sentAt: FRESH }),
          report({
            id: "w",
            reportId: "REP-W",
            sentAt: FRESH,
            withdrawnAt: FRESH,
            withdrawnBy: "op@example.com",
          }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines).toEqual([]);
  });

  it("makes one line for an override, without the reason typed on it", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" }), healthy({ id: "recB", name: "Bravo" })],
        reports: [
          report({
            id: "o",
            reportId: "REP-3",
            siteId: "recA",
            sentAt: "2026-10-26T20:00:00.000Z",
            sendOverride: true,
            overrideReason: "SECRET-REASON-Z",
          }),
          report({
            id: "n",
            reportId: "REP-4",
            reportType: "Testing",
            siteId: "recB",
            sentAt: "2026-10-26T21:00:00.000Z",
          }),
        ],
        feedEvents: [
          event({
            id: "ov",
            type: "report_sent_with_override",
            ts: "2026-10-26T20:00:00.000Z",
            siteName: "Acme",
            summary: "sent with override — SECRET-REASON-Z",
            data: { reportId: "REP-3", reason: "SECRET-REASON-Z", failing: [] },
          }),
        ],
      }),
      NOW,
    );
    // The override's own report is said by its event alone; another report still shows.
    expect(v.lately.lines.map((l) => [l.text, l.site])).toEqual([
      ["Testing report sent", "Bravo"],
      ["Report sent with an override", "Acme"],
    ]);
    expect(JSON.stringify(v.lately.lines)).not.toContain("SECRET-REASON-Z");
  });

  it("lists the newest 8 lines, newest first, and drops anything older than 7 days", () => {
    const hourly = Array.from({ length: 10 }, (_, i) =>
      event({
        id: `h${i}`,
        ts: new Date(NOW.getTime() - i * 3_600_000).toISOString(),
        summary: `hour ${i}`,
      }),
    );
    const v = overviewFromSnapshot(snapshot({ feedEvents: hourly }), NOW);
    expect(v.lately.lines).toHaveLength(8);
    expect(v.lately.lines.map((l) => l.atIso)).toEqual(hourly.slice(0, 8).map((e) => e.ts));
    const old = event({ ts: new Date(NOW.getTime() - 8 * 86_400_000).toISOString() });
    expect(overviewFromSnapshot(snapshot({ feedEvents: [old] }), NOW).lately.lines).toEqual([]);
  });

  it("takes the nightly's lines from the night expected by now, before 6am too", () => {
    const nights = [
      night("2026-10-26", {
        steps: { "fleet-db-backup.yml": { outcome: "completed", runId: 2, conclusion: "failure" } },
      }),
      night("2026-10-25", {
        steps: { "fleet-db-backup.yml": { outcome: "completed", runId: 1, conclusion: "success" } },
      }),
    ];
    const early = new Date("2026-10-27T12:00:00.000Z"); // 5:00am PT: last night is the 25th
    expect(
      overviewFromSnapshot(snapshot({ nights }), early).lately.lines.map((l) => l.text),
    ).toEqual(["Nightly run: 1 of 1 step ran to the end"]);
    // From 6am the night of the 26th is expected: one line, naming its one step that failed.
    expect(overviewFromSnapshot(snapshot({ nights }), NOW).lately.lines.map((l) => l.text)).toEqual(
      ["Nightly run: 0 of 1 step ran to the end (Backup: failed)"],
    );
  });

  it("makes one nightly line when every step ran to the end, and none for a step with no result", () => {
    const all = overviewFromSnapshot(snapshot({ nights: [night("2026-10-26")] }), NOW).lately.lines;
    expect(all.map((l) => l.text)).toEqual(["Nightly run: 8 of 8 steps ran to the end"]);
    expect(all[0]!.site).toBeNull();
    expect(all[0]!.when).toBe("Mon 11:07pm");
    // A night with no step results says nothing: a step with no result never reads "ran".
    expect(
      overviewFromSnapshot(snapshot({ nights: [night("2026-10-26", { steps: {} })] }), NOW).lately
        .lines,
    ).toEqual([]);
  });

  describe("leads delivered (P1-87 PR 4, review round 1 C)", () => {
    const lead = (over: Partial<Parameters<typeof makeSubmissionRow>[0]> = {}) =>
      makeSubmissionRow({
        siteId: "recA",
        formType: "contact",
        status: "new",
        notifyStatus: "sent",
        ...over,
      });
    const sites = [healthy({ id: "recA", name: "Acme" }), healthy({ id: "recB", name: "Bravo" })];

    it("counts two leads on one site and one Pacific day as one line, and a second site apart", () => {
      const v = overviewFromSnapshot(
        snapshot({
          sites,
          submissions: [
            lead({ id: "a1", submittedAt: "2026-10-26T18:00:00.000Z" }),
            lead({ id: "a2", submittedAt: "2026-10-26T20:00:00.000Z" }),
            lead({ id: "b1", siteId: "recB", submittedAt: "2026-10-26T19:00:00.000Z" }),
          ],
        }),
        NOW,
      );
      expect(v.lately.lines.map((l) => [l.when, l.text, l.site])).toEqual([
        ["Mon 1:00pm", "2 leads delivered", "Acme"],
        ["Mon 12:00pm", "Lead delivered", "Bravo"],
      ]);
    });

    it("joins a lead at 06:30Z on the next UTC day to the same Pacific day", () => {
      const v = overviewFromSnapshot(
        snapshot({
          sites,
          submissions: [
            lead({ id: "a1", submittedAt: "2026-10-26T18:00:00.000Z" }),
            lead({ id: "a2", submittedAt: "2026-10-26T20:00:00.000Z" }),
            lead({ id: "a3", submittedAt: "2026-10-27T06:30:00.000Z" }),
          ],
        }),
        NOW,
      );
      expect(v.lately.lines.map((l) => [l.when, l.text, l.site])).toEqual([
        ["Mon 11:30pm", "3 leads delivered", "Acme"],
      ]);
    });

    it("counts neither an RSVP, nor a lead not notified, nor a lead marked spam", () => {
      const v = overviewFromSnapshot(
        snapshot({
          sites,
          submissions: [
            lead({ id: "r1", formType: "rsvp", submittedAt: "2026-10-26T18:00:00.000Z" }),
            lead({
              id: "n1",
              notifyStatus: "skipped",
              submittedAt: "2026-10-26T18:00:00.000Z",
            }),
            lead({ id: "s1", status: "spam", submittedAt: "2026-10-26T18:00:00.000Z" }),
          ],
        }),
        NOW,
      );
      expect(v.lately.lines).toEqual([]);
    });

    it("drops a lead outside the window before it groups, so a stale one never joins a fresh line", () => {
      // NOW is Tue Oct 27, 11am PT; the window opens Tue Oct 20 at 11am PT (18:00Z).
      const v = overviewFromSnapshot(
        snapshot({
          sites: [healthy({ id: "recA", name: "A" })],
          submissions: [
            lead({ id: "early", submittedAt: "2026-10-20T17:00:00.000Z" }),
            lead({ id: "inside", submittedAt: "2026-10-20T21:00:00.000Z" }),
          ],
        }),
        NOW,
      );
      expect(v.lately.lines.map((l) => [l.text, l.site])).toEqual([["Lead delivered", "A"]]);
    });

    it("never groups a lead on the same month and day a year earlier with this one", () => {
      const v = overviewFromSnapshot(
        snapshot({
          sites,
          submissions: [
            lead({ id: "old", submittedAt: "2025-10-26T18:00:00.000Z" }),
            lead({ id: "now", submittedAt: "2026-10-26T18:00:00.000Z" }),
          ],
        }),
        NOW,
      );
      expect(v.lately.lines.map((l) => [l.when, l.text, l.site])).toEqual([
        ["Mon 11:00am", "Lead delivered", "Acme"],
      ]);
    });
  });

  it("says a site no longer listed for a report or a lead, and keeps an event's stored name", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        feedEvents: [
          event({
            id: "old",
            ts: "2026-10-27T09:00:00.000Z",
            siteId: "recA",
            siteName: "Acme (old)",
          }),
          event({
            id: "gone",
            ts: "2026-10-27T08:00:00.000Z",
            siteId: "recX",
            siteName: "Gone Co",
          }),
        ],
        reports: [
          report({
            id: "rg",
            reportId: "REP-G",
            siteId: "recX",
            sentAt: "2026-10-27T07:00:00.000Z",
          }),
        ],
        submissions: [
          makeSubmissionRow({
            siteId: "recX",
            formType: "contact",
            status: "new",
            notifyStatus: "sent",
            submittedAt: "2026-10-27T06:00:00.000Z",
          }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => [l.text, l.site])).toEqual([
      ["Dependency update merged", "Acme"],
      ["Dependency update merged", "Gone Co"],
      ["Maintenance report sent", "A site no longer listed"],
      ["Lead delivered", "A site no longer listed"],
    ]);
    // With no sites list at all, every report and lead names its site as gone.
    const nul = latelyView(
      snapshot({
        sites: null,
        reports: [report({ id: "rn", reportId: "REP-N", sentAt: "2026-10-27T07:00:00.000Z" })],
      }),
      () => null,
      NOW,
    );
    expect(nul.lines.map((l) => l.site)).toEqual(["A site no longer listed"]);
  });

  it("stamps a line six or more days old with its date, and a newer one with its weekday", () => {
    const v = overviewFromSnapshot(
      snapshot({
        feedEvents: [
          event({ id: "d5", ts: "2026-10-22T19:00:00.000Z" }),
          event({ id: "d6", ts: "2026-10-21T19:00:00.000Z" }),
          event({ id: "d7", ts: "2026-10-20T19:00:00.000Z" }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.when)).toEqual([
      "Thu 12:00pm",
      "Wed Oct 21, 12:00pm",
      "Tue Oct 20, 12:00pm",
    ]);
  });

  it("puts a tie in source order: an event before a report at the same moment", () => {
    const v = overviewFromSnapshot(
      snapshot({
        feedEvents: [event({ id: "tie", type: "vuln_cleared", ts: "2026-10-27T10:00:00.000Z" })],
        reports: [report({ id: "tr", reportId: "REP-TIE", sentAt: "2026-10-27T10:00:00.000Z" })],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.text)).toEqual([
      "Vulnerability cleared",
      "Maintenance report sent",
    ]);
  });

  it("names every source whose read failed, and shows no 'Nothing recorded' over them", () => {
    const v = overviewFromSnapshot(
      snapshot({
        gaps: ["feed events"],
        feedEvents: [],
        reports: null,
        submissions: null,
        nights: null,
      }),
      NOW,
    );
    expect(v.lately).toEqual({
      lines: [],
      unreadable: ["events", "reports", "leads", "the nightly"],
      // The events read failed, so no rehearsal can be said missing: the unreadable line says so.
      backupNote: null,
    });
  });

  it("shows the sources that did read beside the one that failed", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        feedEvents: [event({ id: "pa", type: "pr_automerged", ts: "2026-10-27T10:00:00.000Z" })],
        reports: null,
      }),
      NOW,
    );
    expect(v.lately).toEqual({
      lines: [expect.objectContaining({ text: "Dependency update merged" })],
      unreadable: ["reports"],
      backupNote: "No backup rehearsal recorded in the last 7 days.",
    });
  });

  it("reads 'Nothing recorded' only when every source read and none has a line", () => {
    expect(overviewFromSnapshot(snapshot(), NOW).lately).toEqual({
      lines: [],
      unreadable: [],
      backupNote: "No backup rehearsal recorded in the last 7 days.",
    });
  });

  it("keeps the three reports and the event of a clean night beside its one nightly line", () => {
    // The round-1 scenario: Tue 11am PT, a clean night, three reports and a vulnerability cleared on Monday.
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        nights: [night("2026-10-26")],
        reports: [
          report({ id: "m1", reportId: "REP-M1", sentAt: "2026-10-26T20:00:00.000Z" }),
          report({
            id: "t1",
            reportId: "REP-T1",
            reportType: "Testing",
            sentAt: "2026-10-26T21:00:00.000Z",
          }),
          report({ id: "m2", reportId: "REP-M2", sentAt: "2026-10-26T22:00:00.000Z" }),
        ],
        feedEvents: [
          event({
            id: "vc",
            type: "vuln_cleared",
            ts: "2026-10-26T17:00:00.000Z",
            siteName: "Acme",
          }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => [l.when, l.text, l.site])).toEqual([
      ["Mon 11:07pm", "Nightly run: 8 of 8 steps ran to the end", null],
      ["Mon 3:00pm", "Maintenance report sent", "Acme"],
      ["Mon 2:00pm", "Testing report sent", "Acme"],
      ["Mon 1:00pm", "Maintenance report sent", "Acme"],
      ["Mon 10:00am", "Vulnerability cleared", "Acme"],
    ]);
  });

  it("makes a night with two failed steps one line naming both, in step order", () => {
    const steps: Record<string, unknown> = Object.fromEntries(
      NIGHTLIES.map((n: { file: string }) => [
        n.file,
        { outcome: "completed", runId: 1, conclusion: "success" },
      ]),
    );
    steps["fleet-db-backup.yml"] = { outcome: "completed", runId: 9, conclusion: "failure" };
    steps["fleet-form-e2e.yml"] = { outcome: "completed", runId: 9, conclusion: "failure" };
    const v = overviewFromSnapshot(
      snapshot({ nights: [night("2026-10-26", { steps: steps as never })] }),
      NOW,
    );
    expect(v.lately.lines.map((l) => [l.when, l.text, l.site])).toEqual([
      [
        "Mon 11:07pm",
        "Nightly run: 6 of 8 steps ran to the end (Backup: failed; Live forms: failed)",
        null,
      ],
    ]);
  });

  it("makes the night one line naming its first two steps that did not finish, and counts the rest", () => {
    const all: Record<string, unknown> = Object.fromEntries(
      NIGHTLIES.map((n: { file: string }) => [
        n.file,
        { outcome: "completed", runId: 9, conclusion: "failure" },
      ]),
    );
    const nights = [night("2026-10-26", { steps: all as never })];
    const feedEvents = [
      event({ id: "ev8", type: "pr_automerged", ts: "2026-10-27T08:00:00.000Z" }),
    ];
    const v = overviewFromSnapshot(snapshot({ nights, feedEvents }), NOW);
    expect(v.lately.lines.map((l) => [l.when, l.text])).toEqual([
      ["Tue 1:00am", "Dependency update merged"],
      [
        "Mon 11:07pm",
        "Nightly run: 0 of 8 steps ran to the end (Backup: failed; CMS check: failed; 6 more did not)",
      ],
    ]);
    // A report sent Monday at 1pm PT still shows: the night is one line, not one per step.
    const withReport = overviewFromSnapshot(
      snapshot({
        nights,
        feedEvents,
        reports: [report({ id: "m", reportId: "REP-M", sentAt: "2026-10-26T20:00:00.000Z" })],
      }),
      NOW,
    );
    expect(withReport.lately.lines.map((l) => [l.when, l.text])).toEqual([
      ["Tue 1:00am", "Dependency update merged"],
      [
        "Mon 11:07pm",
        "Nightly run: 0 of 8 steps ran to the end (Backup: failed; CMS check: failed; 6 more did not)",
      ],
      ["Mon 1:00pm", "Maintenance report sent"],
    ]);
  });

  it("pins each outcome's words on the night's line: ran out of time, still running, could not start", () => {
    const steps = (over: Record<string, unknown>) =>
      Object.fromEntries(
        NIGHTLIES.map((n: { file: string }) => [
          n.file,
          over[n.file] ?? { outcome: "completed", runId: 1, conclusion: "success" },
        ]),
      );
    const timedAndRunning = overviewFromSnapshot(
      snapshot({
        nights: [
          night("2026-10-26", {
            steps: steps({
              "fleet-db-backup.yml": { outcome: "completed", runId: 9, conclusion: "timed_out" },
              "fleet-form-e2e.yml": { outcome: "running", runId: 9, conclusion: null },
            }) as never,
          }),
        ],
      }),
      NOW,
    );
    expect(timedAndRunning.lately.lines.map((l) => l.text)).toEqual([
      "Nightly run: 6 of 8 steps ran to the end (Backup: ran out of time; Live forms: still running when the night was written)",
    ]);
    const notStarted = overviewFromSnapshot(
      snapshot({
        nights: [
          night("2026-10-26", {
            steps: steps({
              "fleet-security.yml": {
                outcome: "failed",
                runId: null,
                conclusion: "dispatch-failed",
                error: "x",
              },
            }) as never,
          }),
        ],
      }),
      NOW,
    );
    expect(notStarted.lately.lines.map((l) => l.text)).toEqual([
      "Nightly run: 7 of 8 steps ran to the end (Security: could not start)",
    ]);
  });

  it("counts a step with no result in neither figure, and never names it", () => {
    const some = Object.fromEntries(
      NIGHTLIES.slice(0, 3).map((n: { file: string }) => [
        n.file,
        n.file === "fleet-prismic-drift.yml"
          ? { outcome: "completed", runId: 9, conclusion: "failure" }
          : { outcome: "completed", runId: 1, conclusion: "success" },
      ]),
    );
    const v = overviewFromSnapshot(
      snapshot({ nights: [night("2026-10-26", { steps: some as never })] }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.text)).toEqual([
      "Nightly run: 2 of 3 steps ran to the end (CMS check: failed)",
    ]);
  });

  it("counts days by Pacific calendar days, so 11:30pm six days back is dated", () => {
    // NOW is 11am PT on Oct 27; 6:30Z on Oct 22 is 11:30pm PT on Oct 21, which is six days back.
    const v = overviewFromSnapshot(
      snapshot({ feedEvents: [event({ id: "late", ts: "2026-10-22T06:30:00.000Z" })] }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.when)).toEqual(["Wed Oct 21, 11:30pm"]);
  });

  it("says each recorded event in its plain words, whatever its own summary says", () => {
    const cases = [
      ["pr_automerged", "Dependency update merged"],
      ["vuln_cleared", "Vulnerability cleared"],
      ["cert_renewed", "Certificate renewed"],
      ["ci_recovered", "Build + tests back to passing"],
      ["site_launched", "Site launched, now in our care"],
      ["report_sent_with_override", "Report sent with an override"],
    ] as const;
    const v = overviewFromSnapshot(
      snapshot({
        feedEvents: cases.map(([type], i) =>
          event({
            id: `pw${i}`,
            type: type as never,
            ts: new Date(NOW.getTime() - i * 60_000).toISOString(),
            summary: "SUMMARY-PLAIN",
          }),
        ),
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.text)).toEqual(cases.map(([, words]) => words));
  });

  it("says a site no longer listed for an event whose site is gone and whose stored name is blank", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        feedEvents: [
          event({ id: "bn", ts: "2026-10-27T09:00:00.000Z", siteId: "recX", siteName: null }),
          event({ id: "be", ts: "2026-10-27T08:00:00.000Z", siteId: "recX", siteName: "" }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => [l.text, l.site])).toEqual([
      ["Dependency update merged", "A site no longer listed"],
      ["Dependency update merged", "A site no longer listed"],
    ]);
  });

  it("drops the spaces around a stored site name (#2081)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        feedEvents: [
          event({ id: "t1", ts: "2026-10-27T09:00:00.000Z", siteId: null, siteName: "  Fleet " }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.site)).toEqual(["Fleet"]);
  });

  it("reads a blank stored site name as no name, and a real one as the site", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        feedEvents: [
          event({ id: "g1", ts: "2026-10-27T09:00:00.000Z", siteId: "recGone", siteName: "   " }),
          event({ id: "n1", ts: "2026-10-27T08:00:00.000Z", siteId: null, siteName: "   " }),
          event({ id: "n2", ts: "2026-10-27T07:00:00.000Z", siteId: null, siteName: "Fleet" }),
          event({ id: "n3", ts: "2026-10-27T06:00:00.000Z", siteId: null, siteName: null }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => [l.text, l.site])).toEqual([
      ["Dependency update merged", "A site no longer listed"],
      ["Dependency update merged", null],
      ["Dependency update merged", "Fleet"],
      ["Dependency update merged", null],
    ]);
  });

  it("names the first two steps that did not finish, and counts a third as one more", () => {
    const steps: Record<string, unknown> = Object.fromEntries(
      NIGHTLIES.map((n: { file: string }) => [
        n.file,
        { outcome: "completed", runId: 1, conclusion: "success" },
      ]),
    );
    steps["fleet-db-backup.yml"] = { outcome: "completed", runId: 9, conclusion: "failure" };
    steps["fleet-prismic-drift.yml"] = { outcome: "completed", runId: 9, conclusion: "failure" };
    steps["fleet-form-e2e.yml"] = { outcome: "completed", runId: 9, conclusion: "failure" };
    const v = overviewFromSnapshot(
      snapshot({ nights: [night("2026-10-26", { steps: steps as never })] }),
      NOW,
    );
    expect(v.lately.lines.map((l) => [l.when, l.text])).toEqual([
      [
        "Mon 11:07pm",
        "Nightly run: 5 of 8 steps ran to the end (Backup: failed; CMS check: failed; 1 more did not)",
      ],
    ]);
  });

  it("makes no line from an event whose date does not parse, and the page holds no 'Invalid'", () => {
    const v = overviewFromSnapshot(
      snapshot({ feedEvents: [event({ id: "bad", ts: "not a date" })] }),
      NOW,
    );
    expect(v.lately.lines).toEqual([]);
    expect(JSON.stringify(v)).not.toContain("Invalid");
  });

  it("keeps a row at exactly seven days old, and drops one a second older", () => {
    const edge = new Date(NOW.getTime() - 7 * 86_400_000).toISOString();
    const older = new Date(NOW.getTime() - 7 * 86_400_000 - 1000).toISOString();
    const v = overviewFromSnapshot(
      snapshot({
        feedEvents: [event({ id: "edge", ts: edge }), event({ id: "older", ts: older })],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.text)).toEqual(["Dependency update merged"]);
  });
});

/**
 * P1-87 PR 7a: the two traffic tiles, first on the first screen. Each tile reads the
 * guarded series (traffic.ts) from the night that holds it; an unmeasured tile says why,
 * never 0, and a stored reason is never printed.
 */
describe("P1-87 PR 7a: the traffic tiles", () => {
  const OCT26 = "2026-10-26";
  /** A row's traffic: a measured block, or the given visits and search halves. */
  const block = (date: string, over: Parameters<typeof trafficBlock>[1] = {}) => ({
    value: trafficBlock(date, over),
  });
  /** Newest first: each row is [date, its traffic block]. */
  const fleet = (rows: Array<[string, unknown]>, now = NOW) =>
    overviewFromSnapshot(
      snapshot({
        nights: rows.map(([d, t]) =>
          night(d, { traffic: t as unknown as OverviewNight["counts"]["traffic"] }),
        ),
      }),
      now,
    );
  const tiles = (rows: Array<[string, unknown]>, now = NOW) => {
    const N = fleet(rows, now).numbers;
    return {
      visits: N.find((t) => t.key === "visits")!,
      search: N.find((t) => t.key === "search")!,
    };
  };
  /** A visits and search half that is unmeasured with `reason`. */
  const unmeasured = (date: string, reason: string) =>
    block(date, { visits: { value: null, reason }, search: { value: null, reason } });
  /** One night's visits daily for `prev` over the 30 days before and `cur` over the 30 days. */
  const visitsDaily = (date: string, prev: number, cur: number) => {
    const w = trafficWindows(date);
    const p = spread(prev, 30);
    const c = spread(cur, 30);
    return datesFrom(w.previous.startDate, 60).map((d, i) => ({
      date: d,
      visits: i < 30 ? p[i]! : c[i - 30]!,
    }));
  };

  it("the probe: 1,674 engaged visits, up 9%, and 12,521 shown in Google, 623 clicks", () => {
    const t = tiles([[OCT26, block(OCT26)]]);
    expect(t.visits).toEqual({
      key: "visits",
      value: "1,674",
      label: "engaged visits, last 30 days",
      context: "up 9% on the 30 days before · 16 sites · our nightly included",
      measured: true,
      spark: null,
    });
    expect(t.search).toEqual({
      key: "search",
      value: "12,521",
      label: "times shown in Google, 28 days",
      context: "623 clicks through · 16 sites",
      measured: true,
      spark: null,
    });
  });

  it("the two traffic tiles come first, then the six nightly tiles", () => {
    const N = fleet([[OCT26, block(OCT26)]]).numbers;
    expect(N.map((t) => t.key)).toEqual([
      "visits",
      "search",
      "leads",
      "spam",
      "checks",
      "deps",
      "reports",
      "shipped",
    ]);
  });

  it("compares the 30 days with the 30 before: down, about the same, none before", () => {
    const cmp = (prev: number, cur: number, sites = 16) =>
      tiles([
        [
          OCT26,
          block(OCT26, {
            visits: {
              current: cur,
              previous: prev,
              daily: visitsDaily(OCT26, prev, cur),
              sitesRead: sites,
            },
          }),
        ],
      ]).visits.context;
    expect(cmp(1674, 1542)).toBe("down 8% on the 30 days before · 16 sites · our nightly included");
    expect(cmp(1000, 1004)).toBe(
      "about the same as the 30 days before · 16 sites · our nightly included",
    );
    expect(cmp(0, 12)).toBe("none in the 30 days before · 16 sites · our nightly included");
    expect(cmp(1674, 1542, 1)).toBe(
      "down 8% on the 30 days before · 1 site · our nightly included",
    );
  });

  it("a half-way percentage rounds up: 1,832 against 1,600 is up 15%, 17 against 40 is down 58%", () => {
    // 232 × 100 / 1,600 = 14.5 exactly (Math.round gives 15); 23 × 100 / 40 = 57.5 (58).
    const cmp = (prev: number, cur: number) =>
      tiles([
        [
          OCT26,
          block(OCT26, {
            visits: {
              current: cur,
              previous: prev,
              daily: visitsDaily(OCT26, prev, cur),
            },
          }),
        ],
      ]).visits.context;
    expect(cmp(1600, 1832)).toBe("up 15% on the 30 days before · 16 sites · our nightly included");
    expect(cmp(40, 17)).toBe("down 58% on the 30 days before · 16 sites · our nightly included");
  });

  it("a large percentage is grouped the way the other numbers are: 123,446,600%", () => {
    const N = tiles([
      [
        OCT26,
        block(OCT26, {
          visits: {
            current: 1234467,
            previous: 1,
            daily: visitsDaily(OCT26, 1, 1234467),
          },
        }),
      ],
    ]).visits;
    expect(N.value).toBe("1,234,467");
    expect(N.context).toBe(
      "up 123,446,600% on the 30 days before · 16 sites · our nightly included",
    );
  });

  it("the wrong window is caught: a previous window shifted a day later would read up 8%", () => {
    // The probe's edges: previous 52 for 12 days then 51, current 56 for 24 then 55. The
    // previous window moved a day later sums 1,546 (up 8%); the pinned value is up 9%.
    expect(tiles([[OCT26, block(OCT26)]]).visits.context).toMatch(/^up 9% /);
  });

  it("a stale series says the night it is as of; tonight's night is not read before 6am", () => {
    const stale = tiles([
      [OCT26, unmeasured(OCT26, "traffic: timeout")],
      ["2026-10-25", block("2026-10-25")],
    ]).visits;
    expect(stale.context).toBe(
      "up 9% on the 30 days before · 16 sites; as of the night of Oct 25 · our nightly included",
    );
    expect(stale.value).toBe("1,674");
    // 11:00Z on Oct 27 is 4am Pacific: the expected night is Oct 25, and Oct 26 is newer.
    const at4am = new Date("2026-10-27T11:00:00.000Z");
    const early = tiles([[OCT26, block(OCT26)]], at4am).visits;
    expect(early.context).toBeNull();
    const both = tiles(
      [
        [OCT26, block(OCT26, { visits: { current: 1 } })],
        ["2026-10-25", block("2026-10-25")],
      ],
      at4am,
    ).visits;
    expect(both.value).toBe("1,674");
    expect(both.context).toBe("up 9% on the 30 days before · 16 sites · our nightly included");
  });

  // PR 7a review round 1, group C (f2-f4): the "as of" clause, at the 6am Pacific edge and on
  // the search tile too. 2026-10-27T13:00Z is 6am Pacific (expected night Oct 26); 12:59Z is
  // 5am (expected night Oct 25).
  it("the 'as of' clause turns on at 6am Pacific: an Oct 25 series at 13:00Z says so, at 12:59Z not", () => {
    const rows: Array<[string, unknown]> = [
      [OCT26, unmeasured(OCT26, "traffic: timeout")],
      ["2026-10-25", block("2026-10-25")],
    ];
    const at13 = tiles(rows, new Date("2026-10-27T13:00:00.000Z"));
    expect(at13.visits.context).toBe(
      "up 9% on the 30 days before · 16 sites; as of the night of Oct 25 · our nightly included",
    );
    expect(at13.search.context).toBe("623 clicks through · 16 sites; as of the night of Oct 25");
    const at1259 = tiles(rows, new Date("2026-10-27T12:59:00.000Z"));
    expect(at1259.visits.context).toBe(
      "up 9% on the 30 days before · 16 sites · our nightly included",
    );
    expect(at1259.search.context).toBe("623 clicks through · 16 sites");
  });

  it("the search tile's stale clause names its night, as the visits tile's does", () => {
    const t = tiles([
      [OCT26, unmeasured(OCT26, "traffic: timeout")],
      ["2026-10-25", block("2026-10-25")],
    ]);
    expect(t.search.context).toBe("623 clicks through · 16 sites; as of the night of Oct 25");
    expect(t.search.value).toBe("12,521");
  });

  it("a series on the expected night, with older rows only, has no 'as of' clause", () => {
    const t = tiles([
      [OCT26, block(OCT26)],
      ["2026-10-25", unmeasured("2026-10-25", "traffic: timeout")],
      ["2026-10-24", unmeasured("2026-10-24", "traffic: timeout")],
    ]);
    expect(t.visits.context).toBe("up 9% on the 30 days before · 16 sites · our nightly included");
    expect(t.search.context).toBe("623 clicks through · 16 sites");
  });

  it("an unmeasured tile says why, in words, never 0, with no spark", () => {
    const cases: Array<[string, string | null, string]> = [
      ["not in this row", null, "NOT_YET"],
      ["GA not configured", "Google Analytics is not set up for the nightly", "UNREADABLE"],
      ["no site read", "no site could be read", "UNREADABLE"],
      ["traffic: timeout", null, "UNREADABLE"],
    ];
    for (const [reason, visitsContext, word] of cases) {
      const t = tiles([[OCT26, unmeasured(OCT26, reason)]]);
      // PR 7a review round 1 (A.4): the search tile is Search Console, so its GA words are Google's.
      const contextFor = (k: "visits" | "search") =>
        k === "search" && reason === "GA not configured"
          ? "Google is not set up for the nightly"
          : visitsContext;
      for (const k of ["visits", "search"] as const) {
        expect(t[k], `${reason} ${k}`).toMatchObject({
          measured: false,
          context: contextFor(k),
          spark: null,
        });
        expect(t[k].value, `${reason} ${k}`).not.toBe("0");
      }
      expect(t.visits.value).toBe(word === "NOT_YET" ? NOT_YET : UNREADABLE);
    }
    const bad = tiles([
      [OCT26, block(OCT26, { visits: { current: 1675 }, search: { clicks: 9 } })],
    ]);
    expect(bad.visits).toMatchObject({
      measured: false,
      value: UNREADABLE,
      context: "the stored reading is not in the expected shape",
    });
    // PR 7a review round 1, group C (b12): the search half reads malformed too.
    expect(bad.search).toMatchObject({
      measured: false,
      value: UNREADABLE,
      context: "the stored reading is not in the expected shape",
    });
  });

  it("a malformed stored half reads as malformed words on both tiles, never not-yet-collected", () => {
    const malformed = { value: null, reason: "malformed reading" };
    const t = tiles([[OCT26, block(OCT26, { visits: malformed, search: malformed })]]);
    for (const k of ["visits", "search"] as const) {
      expect(t[k], k).toMatchObject({
        measured: false,
        value: UNREADABLE,
        context: "the stored reading is not in the expected shape",
        spark: null,
      });
    }
  });

  it("a stored reason is never printed: a Google error's text and account stay off the page", () => {
    const N = fleet([
      [OCT26, unmeasured(OCT26, "traffic: Request failed for svc@example.iam")],
    ]).numbers;
    // The tile is there and unmeasured, so the absence below is a real absence.
    expect(N.find((t) => t.key === "visits")).toMatchObject({ measured: false });
    expect(JSON.stringify(N)).not.toContain("example.iam");
    expect(JSON.stringify(N)).not.toContain("Request failed");
  });
});

/** P1-87 PR 8a, item 7: each feed line has a key the page can animate a new line by. */
describe("the Lately feed's line keys (P1-87 PR 8a, item 7)", () => {
  const twoSites = snapshot({
    sites: [healthy({ id: "recA", name: "Acme" }), healthy({ id: "recB", name: "Bravo" })],
    feedEvents: [
      event({ id: "k1", ts: "2026-10-27T10:00:00.000Z", siteId: "recA", siteName: "Acme" }),
      event({ id: "k2", ts: "2026-10-27T10:00:00.000Z", siteId: "recB", siteName: "Bravo" }),
    ],
  });

  it("keys each line by its rank, its stamp, its site and its text", () => {
    const keys = overviewFromSnapshot(twoSites, NOW).lately.lines.map((l) => l.key);
    expect([...keys].sort()).toEqual([
      "0|2026-10-27T10:00:00.000Z|Acme|Dependency update merged",
      "0|2026-10-27T10:00:00.000Z|Bravo|Dependency update merged",
    ]);
  });

  it("keeps every key unique, even for two identical lines, and the same keys in two views of one snapshot", () => {
    const twin = snapshot({
      sites: [healthy({ id: "recA", name: "Acme" })],
      feedEvents: [
        event({ id: "t1", ts: "2026-10-27T10:00:00.000Z" }),
        event({ id: "t2", ts: "2026-10-27T10:00:00.000Z" }),
      ],
    });
    const a = overviewFromSnapshot(twin, NOW).lately.lines.map((l) => l.key);
    expect(a).toHaveLength(2);
    expect(new Set(a).size).toBe(2);
    const b = overviewFromSnapshot(twin, NOW).lately.lines.map((l) => l.key);
    expect(b).toEqual(a);
  });

  // P1-87 minors, #2167: a line whose words change while it is the same line keeps its key, so a
  // refresh that changes its count or its steps does not slide it in again as new.
  it("keeps a site's leads line on one key as its count rises, and a night's line on one key as its steps change (#2167)", () => {
    const sites = [healthy({ id: "recA", name: "Acme" }), healthy({ id: "recB", name: "Bravo" })];
    const lead = (id: string, at: string, siteId = "recA") =>
      makeSubmissionRow({
        id,
        siteId,
        formType: "contact",
        status: "new",
        notifyStatus: "sent",
        submittedAt: at,
      });
    const leadsLine = (subs: ReturnType<typeof lead>[]) =>
      overviewFromSnapshot(snapshot({ sites, submissions: subs }), NOW).lately.lines;
    const one = leadsLine([lead("a1", "2026-10-26T18:00:00.000Z")]);
    const two = leadsLine([
      lead("a1", "2026-10-26T18:00:00.000Z"),
      lead("a2", "2026-10-26T20:00:00.000Z"),
    ]);
    expect(one.map((l) => l.text)).toEqual(["Lead delivered"]);
    expect(two.map((l) => l.text)).toEqual(["2 leads delivered"]);
    expect(two[0]!.atIso, "the line's time moves to the newest lead").not.toBe(one[0]!.atIso);
    expect(two[0]!.key, "the same site's leads that day: the same line").toBe(one[0]!.key);
    // Another site's leads that day, and the same site's on another day, are other lines.
    const apart = leadsLine([
      lead("a1", "2026-10-26T18:00:00.000Z"),
      lead("b1", "2026-10-26T18:00:00.000Z", "recB"),
      lead("a0", "2026-10-25T18:00:00.000Z"),
    ]).map((l) => l.key);
    // Exact keys: the list's `#n` dedupe would keep colliding keys distinct, so a count of distinct
    // keys could not see two lines sharing one id (review round 1, tests lens).
    expect([...apart].sort()).toEqual([
      "2|leads|recA|2026-10-25",
      "2|leads|recA|2026-10-26",
      "2|leads|recB|2026-10-26",
    ]);

    const run = (conclusion: string) =>
      overviewFromSnapshot(
        snapshot({
          nights: [
            night("2026-10-26", {
              steps: { "fleet-db-backup.yml": { outcome: "completed", runId: 2, conclusion } },
            }),
          ],
        }),
        NOW,
      ).lately.lines;
    const failed = run("failure");
    const passed = run("success");
    expect(failed.map((l) => l.text)).toEqual([
      "Nightly run: 0 of 1 step ran to the end (Backup: failed)",
    ]);
    expect(passed.map((l) => l.text)).toEqual(["Nightly run: 1 of 1 step ran to the end"]);
    expect(passed[0]!.key, "the same night's run: the same line").toBe(failed[0]!.key);
    const other = overviewFromSnapshot(snapshot({ nights: [night("2026-10-25")] }), NOW).lately;
    expect(other.lines[0]?.key, "another night is another line").not.toBe(passed[0]!.key);
  });
});

// P1-87 PR 9 (d). The three new events. The backup line is formatted from its data, so
// it never depends on the stored summary; a site's line names the site and says what
// happened; no line carries a URL, a commit message or a PR title.
describe("the Lately feed's new events (P1-87 PR 9)", () => {
  it("formats the backup line's counts from data, not from the stored summary", () => {
    const v = overviewFromSnapshot(
      snapshot({
        feedEvents: [
          event({
            id: "backup_verified:2026-10-27",
            type: "backup_verified",
            ts: "2026-10-27T10:00:00.000Z",
            siteId: null,
            siteName: null,
            summary: "WRONG-SUMMARY",
            data: { tables: 44, rows: 12345 },
          }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => [l.text, l.site])).toEqual([
      ["Backup restored in rehearsal: 44 tables, 12,345 rows", null],
    ]);
  });

  it("drops the counts from a backup line whose data does not hold them", () => {
    const v = overviewFromSnapshot(
      snapshot({
        feedEvents: [
          event({
            id: "backup_verified:2026-10-27",
            type: "backup_verified",
            ts: "2026-10-27T10:00:00.000Z",
            siteId: null,
            siteName: null,
            summary: "x",
            data: { tables: "44", rows: null },
          }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.text)).toEqual(["Backup restored in rehearsal"]);
  });

  it("says a site's deploy and sync PR, naming the site and nothing else", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        feedEvents: [
          event({
            id: "site_deployed:recA:2026-10-27T09:00:00.000Z",
            type: "site_deployed",
            ts: "2026-10-27T09:00:00.000Z",
            summary: "STORED-IGNORED",
          }),
          event({
            id: "prismic_sync_opened:reddoorla/acme#7",
            type: "prismic_sync_opened",
            ts: "2026-10-27T08:00:00.000Z",
            summary: "STORED-IGNORED",
          }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => [l.text, l.site])).toEqual([
      ["Deploy published", "Acme"],
      ["Prismic sync PR opened", "Acme"],
    ]);
  });

  it("lists a deploy the snapshot read on its own, as the feed's deploys (P1-87 PR 9)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        feedDeploys: [
          event({
            id: "site_deployed:recA:2026-10-27T09:00:00.000Z",
            type: "site_deployed",
            ts: "2026-10-27T09:00:00.000Z",
            summary: "STORED-IGNORED",
          }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => [l.text, l.site])).toEqual([["Deploy published", "Acme"]]);
  });

  it("shows the merge, and not the deploy it came before on the same site (P1-87 PR 9)", () => {
    const merge = event({
      id: "pr_automerged:recA:1",
      type: "pr_automerged",
      ts: "2026-10-27T08:30:00.000Z",
    });
    const deploy = event({
      id: "site_deployed:recA:2026-10-27T09:00:00.000Z",
      type: "site_deployed",
      ts: "2026-10-27T09:00:00.000Z",
    });
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        feedEvents: [merge],
        feedDeploys: deploysToShow([deploy, merge]),
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => [l.text, l.site])).toEqual([
      ["Dependency update merged", "Acme"],
    ]);
  });

  it("never shows a URL, a title or a commit message from an event's data", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "Acme" })],
        feedEvents: [
          event({
            id: "prismic_sync_opened:reddoorla/acme#7",
            type: "prismic_sync_opened",
            ts: "2026-10-27T08:00:00.000Z",
            summary: "Prismic sync PR opened",
            data: {
              url: "https://github.com/reddoorla/acme/pull/7",
              title: "SENTINEL-TITLE-N",
              body: "SENTINEL-COMMIT-N",
            },
          }),
          event({
            id: "site_deployed:recA:2026-10-27T09:00:00.000Z",
            type: "site_deployed",
            ts: "2026-10-27T09:00:00.000Z",
            summary: "Deploy published",
            data: { url: "https://SENTINEL-URL-N.example.test/" },
          }),
        ],
      }),
      NOW,
    );
    const json = JSON.stringify(v.lately.lines);
    for (const sentinel of [
      "github.com",
      "pull/7",
      "SENTINEL-TITLE-N",
      "SENTINEL-COMMIT-N",
      "SENTINEL-URL-N",
      "http",
    ])
      expect(json).not.toContain(sentinel);
  });

  it("holds the feed to its eight newest lines with the new types present", () => {
    const feedEvents = Array.from({ length: 10 }, (_, i) =>
      event({
        id: `mix-${i}`,
        type: (["site_deployed", "prismic_sync_opened", "backup_verified"] as const)[i % 3]!,
        ts: `2026-10-27T${String(9 - (i % 9)).padStart(2, "0")}:${String(i).padStart(2, "0")}:00.000Z`,
        siteId: i % 3 === 2 ? null : "recA",
        siteName: i % 3 === 2 ? null : "Acme",
        summary: "x",
        data: i % 3 === 2 ? { tables: 1, rows: i } : null,
      }),
    );
    const v = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme" })], feedEvents }),
      NOW,
    );
    expect(v.lately.lines).toHaveLength(8);
    const ts = v.lately.lines.map((l) => l.atIso);
    expect(ts).toEqual([...ts].sort().reverse());
  });
});

describe("P1-87 PR 8b: the per-site verdicts behind the health bars", () => {
  // Fixtures over which the bar and the filter must agree: every verdict kind, a stale
  // check, an archived site that would fail, and one with no form verdict.
  const AGREE: CockpitSnapshot[] = [
    snapshot(),
    snapshot({
      sites: [
        healthy({ id: "recA", name: "Acme" }),
        healthy({ id: "recB", name: "Bravo", certDaysRemaining: 9 }),
        healthy({ id: "recC", name: "Charlie", domainCheckedAt: STALE }),
        healthy({ id: "recD", name: "Delta", smokeOk: null, lastSmokeAt: FRESH }),
        healthy({ id: "recE", name: "Echo", formE2eOk: null, formE2eCheckedAt: FRESH }),
        healthy({ id: "recH", name: "Hotel", formE2eOk: "fail" }),
        healthy({ id: "recF", name: "Foxtrot", status: "archived", certDaysRemaining: 9 }),
        healthy({ id: "recG", name: "Golf", reachableOk: "fail" }),
      ],
    }),
  ];

  it("gives each maintained site one verdict per check, and agrees with healthView's counts", () => {
    for (const s of AGREE) {
      const model = cockpitModelFromSnapshot(s, NOW);
      const verdicts = checkVerdictsFromSnapshot(s, model, NOW);
      const health = overviewFromSnapshot(s, NOW).health;
      expect(verdicts.map((v) => v.siteId).sort()).toEqual(
        model.cards
          .filter((c) => c.site.status === "maintained")
          .map((c) => c.site.id)
          .sort(),
      );
      for (const name of HEALTH_CHECK_NAMES) {
        const vs = verdicts.map((v) => v.verdicts[name]);
        const bar = health.checks.find((c) => c.name === name)!;
        expect({ name, pass: vs.filter((x) => x === true).length }).toEqual({
          name,
          pass: bar.pass,
        });
        expect({ name, fail: vs.filter((x) => x === false).length }).toEqual({
          name,
          fail: bar.fail,
        });
        expect({ name, unknown: vs.filter((x) => typeof x === "string").length }).toEqual({
          name,
          unknown: bar.unknown,
        });
      }
    }
  });

  it("reads an accessibility run that scanned no route as no verdict, not a pass (#1814)", () => {
    const a11y = (routes: number) => {
      const s = snapshot({
        sites: [
          healthy({
            id: "recZ",
            name: "Zulu",
            a11yCheckedAt: NOW.toISOString(),
            a11yViolations: 0,
            a11yRoutesScanned: routes,
            a11yRoutesTotal: routes,
          }),
        ],
      });
      return checkVerdictsFromSnapshot(s, cockpitModelFromSnapshot(s, NOW), NOW)[0]!.verdicts[
        "Accessibility"
      ];
    };
    expect(a11y(0)).toBe("noVerdict");
    expect(a11y(5)).toBe(true);
  });

  it("is the same function healthView counts from: the live rows are an input, not a copy", () => {
    const s = AGREE[1]!;
    const model = cockpitModelFromSnapshot(s, NOW);
    const live = overviewFromSnapshot(s, NOW).live;
    expect(checkVerdicts(model, live, NOW)).toEqual(checkVerdictsFromSnapshot(s, model, NOW));
  });

  it("gives every check one distinct slug, and each slug maps back to its own check", () => {
    const slugs = HEALTH_CHECK_NAMES.map((name) => CHECK_SLUGS[name]);
    expect(new Set(slugs).size).toBe(HEALTH_CHECK_NAMES.length);
    for (const name of HEALTH_CHECK_NAMES) expect(checkNameForSlug(CHECK_SLUGS[name])).toBe(name);
    expect(slugs).toEqual([
      "live",
      "certificate",
      "deploy",
      "contact-form",
      "security",
      "accessibility",
      "build-tests",
    ]);
  });

  it("names no check for a slug it does not know, or for a prototype key", () => {
    expect(checkNameForSlug("nope")).toBeNull();
    expect(checkNameForSlug("constructor")).toBeNull();
    expect(checkNameForSlug("")).toBeNull();
  });
});

// #2178: two Broken sites whose names slug alike are two Triage rows now, so the status panel's
// Broken list, rendered with a keyed {#each}, must key them apart: by site id, never by slug.
describe("section 1: two Broken namesakes get two keys (#2178)", () => {
  it("keys each Broken row by its site id", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [
          healthy({ id: "recCO", name: "Acme Co", reachableOk: "fail" }),
          healthy({ id: "recDASH", name: "Acme-Co", reachableOk: "fail" }),
        ],
        digest: {
          "uptime:recCO": { metric: 1, firstFlaggedAt: "2026-10-25" },
          "uptime:recDASH": { metric: 1, firstFlaggedAt: "2026-10-25" },
        },
      }),
      NOW,
    );
    expect(v.status.broken.map((b) => b.siteName).sort()).toEqual(["Acme Co", "Acme-Co"]);
    const keys = v.status.broken.map((b) => b.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.sort()).toEqual(["recCO", "recDASH"]);
  });
});

/** The first-screen cleanup of P1-87 minors (sidecar first-screen-cleanup.mutations.json). */
describe("the first screen's cleanup (P1-87 minors)", () => {
  it("closes the status strip with the check time, muted, and drops it when no site is stamped (#2061)", () => {
    const v = overviewFromSnapshot(snapshot(), NOW);
    const last = v.status.parts.at(-1)!;
    expect(last).toEqual({
      text: "Checked Oct 26, 11:30pm PT.",
      term: "Live",
      muted: true,
    });
    // Only the closing part is muted: the Live part before it says the count, not the time.
    expect(v.status.parts.filter((p) => p.muted)).toEqual([last]);
    expect(v.status.parts.find((p) => p.text === "All live.")).toBeDefined();
    const none = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme", urlCheckedAt: null })] }),
      NOW,
    );
    expect(none.status.parts.some((p) => p.muted)).toBe(false);
  });

  it("draws a dot at the last night of a flat sparkline, and none on a varied one (#2062)", () => {
    // Width 120, four nights: step 40. A flat line sits at mid-height (12) with a dot at its end.
    const flat = sparkGeometry([3, 3, 3, 3]);
    expect(flat.lines).toHaveLength(1);
    expect(flat.dots).toEqual([{ x: 120, y: 12 }]);
    // A varied line has no dot at its end.
    expect(sparkGeometry([1, 2, 3, 4]).dots).toEqual([]);
    // A lone point is one dot, not two.
    expect(sparkGeometry([5]).dots).toEqual([{ x: 0, y: 12 }]);
    // A gap after the last point: the dot sits at the last night that has a value.
    expect(sparkGeometry([2, 2, null]).dots).toEqual([{ x: 60, y: 12 }]);
  });

  it("suffixes a Lately stamp in the repeated hour with its zone, and no other (#2072)", () => {
    // The night the clocks went back, 1 Nov 2026: 1:30am PDT at 08:30Z, 1:30am PST at 09:30Z.
    const at = new Date("2026-11-01T12:00:00.000Z");
    const v = overviewFromSnapshot(
      snapshot({
        feedEvents: [
          event({ id: "r1", ts: "2026-11-01T08:30:00.000Z", type: "pr_automerged" }),
          event({ id: "r2", ts: "2026-11-01T09:30:00.000Z", type: "pr_automerged" }),
          event({ id: "r3", ts: "2026-11-01T14:30:00.000Z", type: "pr_automerged" }),
        ],
      }),
      at,
    );
    expect(v.lately.lines.map((l) => l.when)).toEqual([
      "Sun 6:30am",
      "Sun 1:30am PST",
      "Sun 1:30am PDT",
    ]);
  });

  it("names a report sent with an override when its event is not in the feed (#2075)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        reports: [
          report({
            id: "rOv",
            reportId: "REP-9",
            siteId: "recA",
            sentAt: "2026-10-27T10:00:00.000Z",
            sendOverride: true,
          }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.text)).toEqual(["Maintenance report sent with an override"]);
  });

  it("a report sent with an override that bounced says both, with or without its event (#1852, #2075)", () => {
    const lines = (feedEvents: ReturnType<typeof event>[]) =>
      overviewFromSnapshot(
        snapshot({
          reports: [
            report({
              id: "rOvB",
              reportId: "REP-9",
              siteId: "recA",
              sentAt: "2026-10-27T10:00:00.000Z",
              sendOverride: true,
              deliveryStatus: "bounced",
            }),
          ],
          feedEvents,
        }),
        NOW,
      ).lately.lines.map((l) => l.text);
    expect(lines([])).toEqual(["Maintenance report sent with an override, then bounced"]);
    expect(
      lines([
        event({
          id: "ovB",
          type: "report_sent_with_override",
          ts: "2026-10-27T10:00:00.000Z",
          siteName: "Acme",
          data: { reportId: "REP-9" },
        }),
      ]),
    ).toEqual(["Report sent with an override, then bounced"]);
  });

  it("falls back to 'A site no longer listed' for a blank current name (#2079)", () => {
    const v = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: "   " })],
        reports: [
          report({
            id: "rBl",
            reportId: "REP-8",
            siteId: "recA",
            sentAt: "2026-10-27T10:00:00.000Z",
          }),
        ],
      }),
      NOW,
    );
    expect(v.lately.lines.map((l) => l.site)).toEqual(["A site no longer listed"]);
  });

  it("keeps the backup counts' plurals and thousands separators (#2199)", () => {
    const text = (tables: number, rows: number) =>
      overviewFromSnapshot(
        snapshot({
          feedEvents: [
            event({
              id: "b",
              type: "backup_verified",
              siteId: null,
              siteName: null,
              data: { tables, rows },
            }),
          ],
        }),
        NOW,
      ).lately.lines[0]!.text;
    expect(text(1, 1)).toBe("Backup restored in rehearsal: 1 table, 1 row");
    expect(text(1500, 2)).toBe("Backup restored in rehearsal: 1,500 tables, 2 rows");
  });

  it("dates a backup rehearsal by its night, so a real one is not stale a night early (#2205)", () => {
    // At 10am PT on Dec 26 the expected night is Dec 25; a night before Dec 23 is stale.
    const noteFor = (ts: string) =>
      overviewFromSnapshot(
        snapshot({
          feedEvents: [
            event({
              id: "b",
              type: "backup_verified",
              ts,
              siteId: null,
              siteName: null,
              data: { tables: 1, rows: 1 },
            }),
          ],
        }),
        new Date("2026-12-26T18:00:00.000Z"),
      ).lately.backupNote;
    // 06:11Z is 10:11pm PT the evening before, so this one is night Dec 23: two nights back, not stale.
    expect(noteFor("2026-12-24T06:11:00.000Z")).toBeNull();
    // Night Dec 22 is three nights back.
    expect(noteFor("2026-12-23T06:11:00.000Z")).toBe("No backup rehearsal recorded since Dec 22.");
    // A time that cannot be read is no rehearsal recorded.
    expect(noteFor("not a time")).toBe("No backup rehearsal recorded in the last 7 days.");
    // A panel with no rehearsal in the window says so in words.
    const stale = overviewFromSnapshot(snapshot(), NOW);
    expect(stale.lately.backupNote).toBe("No backup rehearsal recorded in the last 7 days.");
    const fresh = overviewFromSnapshot(
      snapshot({
        feedEvents: [
          event({
            id: "b2",
            type: "backup_verified",
            ts: "2026-10-26T12:00:00.000Z",
            siteId: null,
            siteName: null,
            data: { tables: 1, rows: 1 },
          }),
        ],
      }),
      NOW,
    );
    expect(fresh.lately.backupNote).toBeNull();
  });

  it("falls back to 'A site no longer listed' for a blank name in Lately and the leads panel (#2079)", () => {
    const blankLeads = overviewFromSnapshot(
      snapshot({
        sites: [healthy({ id: "recA", name: " " })],
        submissions: [
          makeSubmissionRow({
            siteId: "recA",
            formType: "contact",
            status: "new",
            notifyStatus: "sent",
            submittedAt: FRESH,
          }),
        ],
      }),
      NOW,
    );
    expect(blankLeads.leads.perSite.map((x) => x.siteName)).toEqual(["A site no longer listed"]);
    // latelyView alone: a name of spaces from its caller is no name either.
    const direct = latelyView(
      snapshot({
        reports: [
          report({
            id: "rB2",
            reportId: "REP-7",
            siteId: "recA",
            sentAt: "2026-10-27T10:00:00.000Z",
          }),
        ],
      }),
      () => "  ",
      NOW,
    );
    expect(direct.lines.map((l) => l.site)).toEqual(["A site no longer listed"]);
    // A feed event of a site whose stored name is blank and whose current name is spaces.
    const feed = latelyView(
      snapshot({
        feedEvents: [event({ id: "bl", type: "pr_automerged", siteId: "recA", siteName: null })],
      }),
      () => "  ",
      NOW,
    );
    expect(feed.lines.map((l) => l.site)).toEqual(["A site no longer listed"]);
  });

  it("gives an unmeasured leads count the whole en-US format, with its breaks in the tile (#2111)", () => {
    const v = overviewFromSnapshot(snapshot(), NOW);
    const model = numbersView(
      snapshot(),
      { ...v.leads, leadsSent: { thisMonth: 12345678, allTime: 1234, since: null } } as never,
      { ...v.reports, sent: { real: 1234, approvedFirst: 1000, aroundGate: 234 } } as never,
      NOW,
    );
    expect(model.find((n) => n.key === "leads")!.value).toBe("12,345,678");
    expect(model.find((n) => n.key === "leads")!.context).toBe("1,234 all time");
    expect(model.find((n) => n.key === "reports")!.value).toBe("1,234");
    expect(model.find((n) => n.key === "reports")!.context).toBe(
      "1,000 approved by one of us first",
    );
  });

  it("writes a spam, checks or screened figure of 1,000 or more with the en-US separators (#2111)", () => {
    // The newest night (Oct 26 is expected at NOW): 12,345,678 spam stopped, and checks summed to 1,000,000.
    const big = night("2026-10-26", {
      screenouts: { value: { honeypot: 12000000, tooFast: 345678 } },
      coverage: { value: { a: { value: 600000 }, b: { value: 400000 } } },
    });
    // Two nights of checks, so the checks context names a total: 1,000,000 + 1,500 over two nights.
    const before = night("2026-10-25", { coverage: { value: { a: { value: 1500 } } } });
    const nights = [big, before];
    const v = overviewFromSnapshot(snapshot({ nights }), NOW);
    const screened = { ...v.leads, allTime: { ...v.leads.allTime!, screened: 1234567 } };
    const model = numbersView(snapshot({ nights }), screened as never, v.reports, NOW);
    const tile = (key: string) => model.find((n) => n.key === key)!;
    expect(tile("spam").value).toBe("12,345,678");
    expect(tile("spam").context).toBe("as of Oct 26; 1,234,567 more screened after arriving");
    expect(tile("checks").value).toBe("1,000,000");
    expect(tile("checks").context).toBe("1,001,500 over the last 2 nights");
    // With no count for the expected night, the newest counted night's figure is said in full.
    const late = numbersView(snapshot({ nights: [before] }), v.leads, v.reports, NOW).find(
      (n) => n.key === "checks",
    )!;
    expect(late.context).toBe("1,500 on the night of Oct 25");
  });

  it("names an unmeasured Lighthouse median as not measured, so the page can set it small (#2077)", () => {
    const v = overviewFromSnapshot(
      snapshot({ sites: [healthy({ id: "recA", name: "Acme" })] }),
      NOW,
    );
    expect(v.reports.lighthouse.every((l) => l.measured === (l.median !== NOT_YET))).toBe(true);
  });
});
