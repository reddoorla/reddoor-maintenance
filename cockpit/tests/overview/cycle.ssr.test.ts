import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { overviewFromSnapshot } from "../../src/lib/overview/view.js";
import {
  markerAt,
  RUN_WINDOW_MINUTES,
  untilWords,
  type CycleView,
} from "../../src/lib/overview/cycle.js";
import { NIGHTLY_STEPS } from "../../src/lib/overview/view.js";
import { NIGHTLIES } from "../../../scripts/nightly-conductor.mjs";
import { makeWebsiteRow } from "../../../tests/_helpers/website-row.js";
import { NOW, night, snapshot } from "./fixtures.js";
import { seededNights } from "../../../tests/_helpers/bar-nights.js";
import type { WebsiteRow } from "../../../src/fleet/site-row.js";
import type { StepResult } from "../../../src/fleet-daily/types.js";
import type { OverviewNight } from "../../../src/fleet-daily/read.js";

/**
 * P1-87 PR 5a: the nightly audit bar's model (plan, "The model"). Each fixture site
 * carries only the stamps its test names: `healthy()` stamps every check at 06:30Z,
 * which would read as tonight's run.
 */

const SHORTS = [
  "Backup",
  "CMS check",
  "CMS sync",
  "Security",
  "Site checks",
  "Build and tests",
  "Live forms",
  "Report drafts",
];

/** A maintained site with only the given stamps. The helper's default `urlCheckedAt`
 *  is 2100, a future stamp that would read as tonight's, so it is cleared here. */
function site(id: string, stamps: Partial<WebsiteRow> = {}): WebsiteRow {
  return makeWebsiteRow({ id, name: id, status: "maintained", urlCheckedAt: null, ...stamps });
}

/** A `fleet_daily` night whose every step is given (default: all ran to the end). */
function nightWith(date: string, steps: Record<string, StepResult | null>): OverviewNight {
  const n = night(date);
  const ok: StepResult = { outcome: "completed", runId: 1, conclusion: "success" };
  return {
    ...n,
    counts: {
      ...n.counts,
      steps: Object.fromEntries(
        NIGHTLIES.map((x: { file: string }) => [
          x.file,
          x.file in steps ? (steps[x.file] ?? null) : ok,
        ]),
      ),
    },
  };
}

const cycle = (s: ReturnType<typeof snapshot>, now: Date): CycleView =>
  overviewFromSnapshot(s, now).cycle;

describe("the bar's model: a recorded night (plan, Tests 1, 2, 8, 9, 10)", () => {
  it("shows all eight steps, ran to the end, with the CMS check's time", () => {
    const s = snapshot({
      nights: [night("2026-10-26")],
      sites: [site("recA", { prismicModelsCheckedAt: "2026-10-27T06:15:00.000Z" })],
    });
    const v = cycle(s, NOW);
    expect(v.mode).toBe("recorded");
    expect(v.steps.map((x) => x.short)).toEqual(SHORTS);
    expect(v.steps.map((x) => x.state)).toEqual(Array(8).fill("done"));
    expect(v.steps[1]!.time).toBe("11:15pm");
    expect(v.steps[1]!.words).toBe("ran to the end, 11:15pm PT");
    for (const i of [0, 2, 7]) expect(v.steps[i]!.time).toBeNull();
    expect(v.line).toBe(
      "Night of Oct 26: 8 of 8 steps ran to the end · next run starts 11:07pm PT",
    );
    expect(v.marker).not.toBeNull();
    expect(v.marker!).toBeCloseTo(0.3623, 3);
    expect(v.runningLabel).toBeNull();
    expect(v.next).toEqual({
      startIso: "2026-10-28T06:07:00.000Z",
      startsAt: "11:07pm PT",
    });
  });

  it("words and counts per step: null, failed, skipped and running", () => {
    const s = snapshot({
      nights: [
        nightWith("2026-10-26", {
          "fleet-db-backup.yml": null,
          "fleet-prismic-drift.yml": { outcome: "completed", runId: 1, conclusion: "failure" },
          "fleet-prismic-sync.yml": { outcome: "skipped", runId: null, conclusion: null },
          "fleet-security.yml": { outcome: "running", runId: 1, conclusion: null },
        }),
      ],
      sites: [site("recA", { prismicModelsCheckedAt: "2026-10-27T06:15:00.000Z" })],
    });
    const v = cycle(s, NOW);
    expect(v.steps.map((x) => x.state)).toEqual([
      "none",
      "problem",
      "none",
      "none",
      "done",
      "done",
      "done",
      "done",
    ]);
    expect(v.steps[0]!.words).toBe("not recorded");
    expect(v.steps[2]!.words).toBe("already run that night");
    expect(v.steps[3]!.words).toBe("still running when the night was written");
    // A failure keeps its stamp's time.
    expect(v.steps[1]!.words).toBe("failed, 11:15pm PT");
    expect(v.steps[1]!.time).toBe("11:15pm");
    // The line counts only the steps that ran to the end.
    expect(v.line).toBe(
      "Night of Oct 26: 4 of 8 steps ran to the end · next run starts 11:07pm PT",
    );
  });

  it("a row written before the window ends is recorded: the marker is 0 and the page re-reads the next night", () => {
    const v = cycle(
      snapshot({ nights: [night("2026-10-26")] }),
      new Date("2026-10-27T09:00:00.000Z"),
    );
    expect(v.mode).toBe("recorded");
    expect(v.marker).toBe(0);
    expect(v.refresh).toEqual({
      fromIso: "2026-10-28T06:07:00.000Z",
      untilIso: "2026-10-28T11:07:00.000Z",
    });
  });

  it("only tonight's row counts: an older recorded night is never shown as this run", () => {
    const v = cycle(snapshot({ nights: [night("2026-10-25")], sites: [] }), NOW);
    expect(v.mode).toBe("unrecorded");
    expect(v.steps.every((x) => x.state === "none")).toBe(true);
  });
});

describe("the bar mid-run: running (plan, Tests 3 to 6, 9)", () => {
  const NOW_RUN = new Date("2026-10-27T07:30:00.000Z");

  it("CMS check stamped: it is finished, and CMS sync or Security is running", () => {
    const s = snapshot({
      nights: [],
      sites: [
        site("recA", { prismicModelsCheckedAt: "2026-10-27T06:10:00.000Z" }),
        site("recC", { prismicModelsCheckedAt: "2026-10-27T06:10:00.000Z" }),
        // Yesterday's audit, on two other sites: both before tonight's start, so ignored.
        // (Two, so that only the start bound can keep Security from counting.)
        site("recB", { lastSecurityAuditAt: "2026-10-26T05:00:00.000Z" }),
        site("recD", { lastSecurityAuditAt: "2026-10-26T05:00:00.000Z" }),
      ],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.mode).toBe("running");
    expect(v.steps.map((x) => x.state)).toEqual([
      "done",
      "done",
      "running",
      "running",
      "waiting",
      "waiting",
      "waiting",
      "waiting",
    ]);
    expect(v.steps[1]!.words).toBe("finished at 11:10pm PT");
    expect(v.steps[1]!.time).toBe("11:10pm");
    expect(v.steps[0]!.words).toBe("finished");
    expect(v.steps[2]!.words).toBe("running now, or the step beside it");
    expect(v.steps[4]!.words).toBe("not started yet");
    expect(v.runningLabel).toBe("CMS sync or Security");
    expect(v.line).toBe("Running since 11:07pm PT · now on CMS sync or Security");
    expect(v.marker).toBeNull();
  });

  it("nothing stamped: Backup or CMS check is running", () => {
    const v = cycle(snapshot({ nights: [], sites: [site("recA")] }), NOW_RUN);
    expect(v.mode).toBe("running");
    expect(v.steps.map((x) => x.state)).toEqual([
      "running",
      "running",
      "waiting",
      "waiting",
      "waiting",
      "waiting",
      "waiting",
      "waiting",
    ]);
    expect(v.runningLabel).toBe("Backup or CMS check");
    expect(v.line).toBe("Running since 11:07pm PT · now on Backup or CMS check");
  });

  it("Live forms stamped: Report drafts alone is running", () => {
    const s = snapshot({
      // A night that measured the live form test on one site, so one site counts.
      nights: [night("2026-10-25")],
      sites: [site("recA", { formE2eCheckedAt: "2026-10-27T06:20:00.000Z" })],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.steps.map((x) => x.state).filter((x) => x === "running")).toHaveLength(1);
    expect(v.steps[7]!.state).toBe("running");
    expect(v.runningLabel).toBe("Report drafts");
  });

  it("Site checks stamped but CMS check not: Build and tests is the one running step", () => {
    const s = snapshot({
      nights: [],
      sites: [
        site("recA", { lastLighthouseAuditAt: "2026-10-27T06:40:00.000Z" }),
        site("recB", { lastLighthouseAuditAt: "2026-10-27T06:40:00.000Z" }),
      ],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.steps.slice(0, 5).map((x) => x.state)).toEqual([
      "done",
      "done",
      "done",
      "done",
      "done",
    ]);
    expect(v.steps[1]!.time).toBeNull();
    expect(v.steps[1]!.words).toBe("finished");
    expect(v.steps[4]!.words).toBe("finished at 11:40pm PT");
    expect(v.steps[5]!.state).toBe("running");
    expect(v.steps.filter((x) => x.state === "running")).toHaveLength(1);
  });

  it("refreshes every 2 minutes until the window ends, from now", () => {
    const v = cycle(snapshot({ nights: [], sites: [site("recA")] }), NOW_RUN);
    expect(v.refresh).toEqual({
      fromIso: "2026-10-27T07:30:00.000Z",
      untilIso: "2026-10-27T11:07:00.000Z",
    });
  });
});

describe("the bar after the window with no row: unrecorded (plan, Test 7)", () => {
  const NOW_LATE = new Date("2026-10-27T12:30:00.000Z");

  it("infers the steps from tonight's stamps, with nothing running", () => {
    const s = snapshot({
      nights: [],
      sites: [
        site("recA", { prismicModelsCheckedAt: "2026-10-27T06:15:00.000Z" }),
        site("recB", { prismicModelsCheckedAt: "2026-10-27T06:15:00.000Z" }),
      ],
    });
    const v = cycle(s, NOW_LATE);
    expect(v.mode).toBe("unrecorded");
    expect(v.steps.map((x) => x.state)).toEqual([
      "done",
      "done",
      "none",
      "none",
      "none",
      "none",
      "none",
      "none",
    ]);
    expect(v.steps[2]!.words).toBe("not recorded");
    expect(v.line).toBe(
      "The run that started Oct 26, 11:07pm PT has not been recorded · next run starts 11:07pm PT",
    );
    expect(v.refresh).toEqual({
      fromIso: "2026-10-28T06:07:00.000Z",
      untilIso: "2026-10-28T11:07:00.000Z",
    });
  });

  it("with nights unreadable, says the record could not be read", () => {
    const v = cycle(snapshot({ nights: null }), NOW_LATE);
    expect(v.mode).toBe("unrecorded");
    expect(v.line).toBe("The nightly record could not be read · next run starts 11:07pm PT");
  });

  it("the marker runs along the wait to the next start, from the window's end", () => {
    const v = cycle(snapshot({ nights: [] }), NOW_LATE);
    // (12:30 - 11:07) / (06:07 + 24h - 11:07) = 83 / 1140
    expect(v.marker!).toBeCloseTo(83 / 1140, 6);
  });
});

describe("the start, in winter (plan, Test 11)", () => {
  it("reads 10:07pm PT in November", () => {
    const v = cycle(snapshot({ nights: [] }), new Date("2026-11-17T18:00:00.000Z"));
    expect(v.next.startsAt).toBe("10:07pm PT");
  });
});

describe("the pins against the code (plan, Test 12)", () => {
  it("each step's wait is the conductor's", () => {
    expect(NIGHTLY_STEPS.map((s) => s.waitMinutes)).toEqual(
      NIGHTLIES.map((n: { waitMinutes: number }) => n.waitMinutes),
    );
  });

  it("the run window is the conductor job's timeout-minutes", () => {
    const yml = readFileSync(
      new URL("../../../.github/workflows/fleet-nightly.yml", import.meta.url),
      "utf8",
    );
    const first = /timeout-minutes:\s*(\d+)/.exec(yml);
    expect(first).not.toBeNull();
    expect(RUN_WINDOW_MINUTES).toBe(Number(first![1]));
    expect(RUN_WINDOW_MINUTES).toBe(300);
  });
});

describe("untilWords (plan, Test 13)", () => {
  const at = (iso: string) => Date.parse(iso);
  const START = "2026-10-28T06:07:00.000Z";

  it("says the time left to the next start, in whole hours above an hour, else minutes", () => {
    expect(untilWords(START, at("2026-10-27T19:07:00.000Z"))).toBe("in 11 hours");
    expect(untilWords(START, at("2026-10-28T05:27:00.000Z"))).toBe("in 40 minutes");
    expect(untilWords(START, at("2026-10-28T06:06:00.000Z"))).toBe("in 1 minute");
    expect(untilWords(START, at("2026-10-28T06:07:00.000Z"))).toBe("starting now");
    expect(untilWords(START, at("2026-10-28T06:08:00.000Z"))).toBe("starting now");
  });

  it("rounds down: 11 hours 30 minutes is 11 hours, 61 minutes is 1 hour, 60 minutes is 60 minutes, 59 minutes 30 seconds is 59 minutes (P1-87 PR 5a, review round 1, Group E)", () => {
    // 11h30m before the start.
    expect(untilWords(START, at("2026-10-27T18:37:00.000Z"))).toBe("in 11 hours");
    // 61 minutes: over the hour, so whole hours.
    expect(untilWords(START, at("2026-10-28T05:06:00.000Z"))).toBe("in 1 hour");
    // Exactly 60 minutes: not over the hour, so whole minutes (the code's own output).
    expect(untilWords(START, at("2026-10-28T05:07:00.000Z"))).toBe("in 60 minutes");
    // 59 minutes 30 seconds: whole minutes, rounded down.
    expect(untilWords(START, at("2026-10-28T05:07:30.000Z"))).toBe("in 59 minutes");
  });
});

/**
 * P1-87 PR 5a, review round 1 (correctness majors 2 and 3, minor 6, nit "future stamp";
 * tests major 2 and minors): the bar believes only the conductor's stamps. A step counts
 * mid-run on enough maintained sites (two, or one where it reached only one site last
 * night); a stamp outside the run's window is not tonight's; and a recorded step's time
 * is its own run's, not a later daytime re-test's.
 */
describe("the bar counts only what tonight's stamps prove (P1-87 PR 5a, review round 1, Group B)", () => {
  const NOW_RUN = new Date("2026-10-27T07:30:00.000Z");
  /** A night whose security audit reached 18 sites, so a step needs two sites to count.
   *  It is the night before tonight's (2026-10-25): tonight's own row would be the record. */
  const WIDE = () =>
    night("2026-10-25", {
      coverage: { value: { security_audit_at: { value: 18 } } } as never,
    });

  it("two steps stamped on two sites each: both count, and Security's time is its newest stamp", () => {
    const s = snapshot({
      nights: [],
      sites: [
        site("recA", {
          prismicModelsCheckedAt: "2026-10-27T06:10:00.000Z",
          lastSecurityAuditAt: "2026-10-27T06:20:00.000Z",
        }),
        site("recB", {
          prismicModelsCheckedAt: "2026-10-27T06:10:00.000Z",
          lastSecurityAuditAt: "2026-10-27T06:20:00.000Z",
        }),
      ],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.mode).toBe("running");
    expect(v.steps.map((x) => x.state)).toEqual([
      "done",
      "done",
      "done",
      "done",
      "running",
      "waiting",
      "waiting",
      "waiting",
    ]);
    expect(v.steps[3]!.words).toBe("finished at 11:20pm PT");
    expect(v.steps[1]!.words).toBe("finished at 11:10pm PT");
    expect(v.runningLabel).toBe("Site checks");
  });

  it("a re-test on one site moves nothing: a step that reached three sites last night needs two tonight", () => {
    const s = snapshot({
      nights: [WIDE()],
      sites: [
        site("recA", { lastSecurityAuditAt: "2026-10-27T06:10:00.000Z" }),
        site("recB"),
        site("recC"),
      ],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.mode).toBe("running");
    expect(v.steps[3]!.state).toBe("waiting");
    expect(v.runningLabel).toBe("Backup or CMS check");
    expect(v.line).toBe("Running since 11:07pm PT · now on Backup or CMS check");
  });

  it("a smoke stamp on one site, mid-run, is not the conductor's progress when the step reached more sites last night", () => {
    const s = snapshot({
      nights: [WIDE()],
      sites: [site("recA", { lastSmokeAt: "2026-10-27T06:10:00.000Z" }), site("recB")],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.runningLabel).toBe("Backup or CMS check");
    expect(v.steps[5]!.state).toBe("waiting");
    expect(v.line).not.toContain("Live forms");
  });

  it("a step whose last coverage is one site counts on that one site", () => {
    const s = snapshot({
      nights: [night("2026-10-25")],
      sites: [site("recA", { formE2eCheckedAt: "2026-10-27T06:20:00.000Z" })],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.steps[6]!.state).toBe("done");
    expect(v.steps[6]!.words).toBe("finished at 11:20pm PT");
    expect(v.runningLabel).toBe("Report drafts");
  });

  it("the window's start is inclusive: a stamp at 06:07:00.000Z counts, one a second earlier does not", () => {
    const counted = snapshot({
      nights: [],
      sites: [
        site("recA", { prismicModelsCheckedAt: "2026-10-27T06:07:00.000Z" }),
        site("recB", { prismicModelsCheckedAt: "2026-10-27T06:07:00.000Z" }),
      ],
    });
    expect(cycle(counted, NOW_RUN).steps[1]!.words).toBe("finished at 11:07pm PT");
    const earlier = snapshot({
      nights: [],
      sites: [
        site("recA", { lastSecurityAuditAt: "2026-10-27T06:06:59.000Z" }),
        site("recB", { lastSecurityAuditAt: "2026-10-27T06:06:59.000Z" }),
      ],
    });
    const v = cycle(earlier, NOW_RUN);
    expect(v.steps[3]!.state).toBe("waiting");
    expect(v.runningLabel).toBe("Backup or CMS check");
  });

  it("a stamp in the future does not count: no step is finished by a stamp dated 2100", () => {
    const s = snapshot({
      nights: [],
      sites: [
        site("recA", { prismicModelsCheckedAt: "2100-01-01T00:00:00.000Z" }),
        site("recB", { prismicModelsCheckedAt: "2100-01-01T00:00:00.000Z" }),
      ],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.runningLabel).toBe("Backup or CMS check");
    expect(v.steps[1]!.state).toBe("running");
  });

  it("a recorded step's time is from its run's window: a daytime re-test does not become the night's time", () => {
    const s = snapshot({
      nights: [night("2026-10-26")],
      sites: [
        site("recA", {
          lastLighthouseAuditAt: "2026-10-27T06:40:00.000Z",
          browserCheckedAt: "2026-10-27T21:00:00.000Z",
        }),
      ],
    });
    const v = cycle(s, new Date("2026-10-27T22:00:00.000Z"));
    expect(v.mode).toBe("recorded");
    expect(v.steps[4]!.time).toBe("11:40pm");
    expect(v.steps[4]!.words).toBe("ran to the end, 11:40pm PT");
  });
});

/**
 * P1-87 PR 5a, review round 2 (correctness minor 2; tests M1, M2, e4, e5, e8, e9, e13): the
 * view's stale time, the distinct-site rule, the cap on the need, the night order, and the
 * clock's end of tonight are each pinned by a test that fails if it is wrong.
 */
describe("the bar's stale time, site counting and night order are pinned (P1-87 PR 5a, round 2)", () => {
  const NOW_RUN = new Date("2026-10-27T07:30:00.000Z");
  const LIGHTHOUSE_18 = () =>
    night("2026-10-25", {
      coverage: { value: { lighthouse_at: { value: 18 } } } as never,
    });

  it("staleAfterIso while running is the window's end", () => {
    expect(cycle(snapshot({ nights: [], sites: [site("recA")] }), NOW_RUN).staleAfterIso).toBe(
      "2026-10-27T11:07:00.000Z",
    );
  });

  it("staleAfterIso once recorded, before 6am, is 6am Pacific, when the page's night moves on (#2066)", () => {
    const v = cycle(
      snapshot({ nights: [night("2026-10-26")], sites: [] }),
      new Date("2026-10-27T09:00:00.000Z"),
    );
    expect(v.mode).toBe("recorded");
    expect(v.staleAfterIso).toBe("2026-10-27T13:00:00.000Z");
  });

  it("staleAfterIso from 6am is the next start, on either side of a clock change", () => {
    const stale = (night_: string, at: string) =>
      cycle(snapshot({ nights: [night(night_)], sites: [] }), new Date(at)).staleAfterIso;
    expect(stale("2026-10-26", "2026-10-27T13:00:00.000Z")).toBe("2026-10-28T06:07:00.000Z");
    // Nov 1 is the day the clock goes back: 5:59am and 6am PST are 13:59Z and 14:00Z.
    expect(stale("2026-10-31", "2026-11-01T13:59:00.000Z")).toBe("2026-11-01T14:00:00.000Z");
    expect(stale("2026-10-31", "2026-11-01T14:00:00.000Z")).toBe("2026-11-02T06:07:00.000Z");
  });

  it("staleAfterIso when unrecorded, before 6am, is 6am Pacific too", () => {
    const v = cycle(snapshot({ nights: [] }), new Date("2026-10-27T12:30:00.000Z"));
    expect(v.mode).toBe("unrecorded");
    expect(v.staleAfterIso).toBe("2026-10-27T13:00:00.000Z");
  });

  it("one site stamping two of Site checks' fields does not count: the step needs two sites", () => {
    const s = snapshot({
      nights: [LIGHTHOUSE_18()],
      sites: [
        site("recA", {
          lastLighthouseAuditAt: "2026-10-27T06:20:00.000Z",
          browserCheckedAt: "2026-10-27T06:20:00.000Z",
        }),
        site("recB"),
      ],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.steps[4]!.state).toBe("waiting");
    expect(v.steps[4]!.words).toBe("not started yet");
  });

  it("a second site with one field in range makes Site checks count", () => {
    const s = snapshot({
      nights: [LIGHTHOUSE_18()],
      sites: [
        site("recA", {
          lastLighthouseAuditAt: "2026-10-27T06:20:00.000Z",
          browserCheckedAt: "2026-10-27T06:20:00.000Z",
        }),
        site("recB", { browserCheckedAt: "2026-10-27T06:20:00.000Z" }),
      ],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.steps[4]!.state).toBe("done");
    expect(v.steps[4]!.words).toBe("finished at 11:20pm PT");
  });

  it("one maintained site with no measured coverage: CMS check counts on that site", () => {
    const s = snapshot({
      nights: [],
      sites: [site("recA", { prismicModelsCheckedAt: "2026-10-27T06:10:00.000Z" })],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.steps[1]!.state).toBe("done");
    expect(v.steps[1]!.words).toBe("finished at 11:10pm PT");
  });

  it("the newest night's coverage sets the need: a step that reached one site last night counts on one", () => {
    const s = snapshot({
      // Newest first, as the query returns them: last night reached one site, the night
      // before reached eighteen.
      nights: [
        night("2026-10-25", {
          coverage: { value: { prismic_models_checked_at: { value: 1 } } } as never,
        }),
        night("2026-10-24", {
          coverage: { value: { prismic_models_checked_at: { value: 18 } } } as never,
        }),
      ],
      sites: [site("recA", { prismicModelsCheckedAt: "2026-10-27T06:10:00.000Z" }), site("recB")],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.steps[1]!.state).toBe("done");
  });

  it("a stamp after now but before the window's end is not tonight's: the bar does not read the future", () => {
    const s = snapshot({
      nights: [],
      sites: [
        site("recA", { prismicModelsCheckedAt: "2026-10-27T08:00:00.000Z" }),
        site("recB", { prismicModelsCheckedAt: "2026-10-27T08:00:00.000Z" }),
      ],
    });
    const v = cycle(s, NOW_RUN);
    expect(v.steps[1]!.state).toBe("running");
    expect(v.runningLabel).toBe("Backup or CMS check");
  });
});

/**
 * P1-87 PR 5a, review round 3 (tests major, Group C): the browser seed writes the nights the
 * bar reads at any hour. The bar's own run night is a night later than the expected one from
 * 10pm to 6am Pacific, so without its row the bar is running or unrecorded then, and the
 * forced-colours test failed in that window. The seed here is the browser seed's shape.
 */
describe("the bar is recorded, with its marker, at every hour of the seeded night (P1-87 PR 5a, round 3)", () => {
  const DATE = "2026-10-27";
  for (const iso of [
    `${DATE}T05:00:00.000Z`,
    `${DATE}T06:30:00.000Z`,
    `${DATE}T08:00:00.000Z`,
    `${DATE}T11:00:00.000Z`,
    `${DATE}T12:30:00.000Z`,
    `${DATE}T15:00:00.000Z`,
  ]) {
    it(`at ${iso.slice(11, 16)}Z the bar reads the seeded run as recorded`, () => {
      const now = new Date(iso);
      const nights = seededNights(now).map((n) =>
        nightWith(n.night, n.backupRan ? {} : { "fleet-db-backup.yml": null }),
      );
      const v = cycle(snapshot({ nights, sites: [] }), now);
      expect(v.mode).toBe("recorded");
      expect(v.marker).not.toBeNull();
      expect(v.steps.some((st) => st.state === "none")).toBe(true);
    });
  }
});

/**
 * P1-87 PR 5a, review round 3 (tests minor 3, Group D): tonight's stamps run to the window's
 * end, not to the clock, so a stamp made after the window does not finish a step even once
 * the clock has passed it.
 */
describe("tonight's stamps end at the window's end (P1-87 PR 5a, round 3)", () => {
  it("after the window has ended, two Security stamps made after it do not finish Security", () => {
    // 9:00am PST on 2026-11-17: the run that started at 10:07pm the night before ended at
    // 3:07am, and no row exists for it. Its Security stamps are at 8:30am, after the end.
    const now = new Date("2026-11-17T17:00:00.000Z");
    const s = snapshot({
      nights: [],
      sites: [
        site("recB", { lastSecurityAuditAt: "2026-11-17T16:30:00.000Z" }),
        site("recD", { lastSecurityAuditAt: "2026-11-17T16:30:00.000Z" }),
      ],
    });
    const v = cycle(s, now);
    expect(v.mode).toBe("unrecorded");
    expect(v.steps[3]!.short).toBe("Security");
    expect(v.steps[3]!.state).toBe("none");
    expect(v.steps[3]!.words).toBe("not recorded");
  });
});

/**
 * P1-87 PR 5a, review round 4 (#2090): at exactly the run's start instant the run is the one
 * starting, and the next run is the following day's, so "Running since" and "Next run" never
 * both say "starting now".
 */
describe("the bar at the exact start instant (P1-87 PR 5a, #2090)", () => {
  it("at 06:07:00.000Z the run has just started, and the next run is the following day's", () => {
    const start = new Date("2026-10-27T06:07:00.000Z");
    const v = cycle(snapshot({ nights: [], sites: [] }), start);
    expect(v.mode).toBe("running");
    expect(v.line).toBe("Running since 11:07pm PT · now on Backup or CMS check");
    expect(v.next.startIso).toBe("2026-10-28T06:07:00.000Z");
    expect(v.next.startsAt).toBe("11:07pm PT");
    expect(v.marker).toBeNull();
    expect(v.refresh.fromIso).toBe(start.toISOString());
  });

  it("1 ms before the start, the run is still the previous night's and the next start is this instant", () => {
    const v = cycle(snapshot({ nights: [], sites: [] }), new Date("2026-10-27T06:06:59.999Z"));
    expect(v.next.startIso).toBe("2026-10-27T06:07:00.000Z");
    expect(v.line).toBe(
      "The run that started Oct 25, 11:07pm PT has not been recorded · next run starts 11:07pm PT",
    );
  });
});

/**
 * #2087: the run's real start. The clock fires at 06:07Z, but GitHub's fallback can start a
 * run hours later. Winter dates, so the Pacific clock is PST (UTC-8).
 */
describe("the run's real start, from its recorded start (#2087)", () => {
  // The fallback started 02:17Z on the 27th: its cron was the 26th's 06:07Z, a night the 25th names.
  const FALLBACK = { night: "2026-12-25", startedAt: "2026-12-27T02:17:00.000Z" };
  const AT = new Date("2026-12-27T03:00:00.000Z");
  const UNRECORDED =
    "The run that started Dec 25, 10:07pm PT has not been recorded · next run starts 10:07pm PT";

  it("a fallback run that started 02:17Z is running at 03:00Z, timed from its real start", () => {
    const v = cycle(snapshot({ nights: [], nightlyStart: FALLBACK, sites: [site("recA")] }), AT);
    expect(v.mode).toBe("running");
    expect(v.line.startsWith("Running since 6:17pm PT · now on ")).toBe(true);
    expect(v.marker).toBeNull();
  });

  it("the window ends at the next 06:07Z, never past it, and the page re-reads until then", () => {
    const v = cycle(snapshot({ nights: [], nightlyStart: FALLBACK, sites: [site("recA")] }), AT);
    expect(v.windowEndIso).toBe("2026-12-27T06:07:00.000Z");
    expect(v.staleAfterIso).toBe("2026-12-27T06:07:00.000Z");
    expect(v.refresh).toEqual({
      fromIso: AT.toISOString(),
      untilIso: "2026-12-27T06:07:00.000Z",
    });
  });

  it("a stamp from before the real start does not count, though it is after the cron", () => {
    const v = cycle(
      snapshot({
        nights: [],
        nightlyStart: FALLBACK,
        sites: [site("recA", { prismicModelsCheckedAt: "2026-12-26T20:00:00.000Z" })],
      }),
      AT,
    );
    expect(v.steps[1]!.state).not.toBe("done");
  });

  it("a stamp from after the real start counts, with its time", () => {
    const v = cycle(
      snapshot({
        nights: [],
        nightlyStart: FALLBACK,
        sites: [site("recA", { prismicModelsCheckedAt: "2026-12-27T02:30:00.000Z" })],
      }),
      AT,
    );
    expect(v.steps[1]!.state).toBe("done");
    expect(v.steps[1]!.words).toBe("finished at 6:30pm PT");
  });

  it("once the row lands, the bar is recorded", () => {
    const v = cycle(
      snapshot({ nights: [night("2026-12-25")], nightlyStart: FALLBACK, sites: [site("recA")] }),
      AT,
    );
    expect(v.mode).toBe("recorded");
  });

  it("a start for another night, one in the future, and one before the scheduled start are all ignored", () => {
    const others = [
      { night: "2026-12-24", startedAt: "2026-12-27T02:17:00.000Z" },
      { night: "2026-12-25", startedAt: "2026-12-27T04:00:00.000Z" },
      { night: "2026-12-25", startedAt: "2026-12-26T05:00:00.000Z" },
    ];
    for (const nightlyStart of others) {
      const v = cycle(snapshot({ nights: [], nightlyStart, sites: [site("recA")] }), AT);
      expect(v.mode).toBe("unrecorded");
      expect(v.line).toBe(UNRECORDED);
    }
  });

  it("a clock run that started 40 minutes late is still running at 5h20m after its cron", () => {
    const late = { night: "2026-12-25", startedAt: "2026-12-26T06:47:00.000Z" };
    const at = new Date("2026-12-26T11:27:00.000Z");
    const v = cycle(snapshot({ nights: [], nightlyStart: late, sites: [site("recA")] }), at);
    expect(v.mode).toBe("running");
    expect(v.line.startsWith("Running since 10:47pm PT · now on ")).toBe(true);
    expect(v.windowEndIso).toBe("2026-12-26T11:47:00.000Z");
  });

  it("without the late start, the same clock run is not recorded at 5h20m after its cron", () => {
    const at = new Date("2026-12-26T11:27:00.000Z");
    const v = cycle(snapshot({ nights: [], sites: [site("recA")] }), at);
    expect(v.mode).toBe("unrecorded");
  });

  it("an unrecorded run names its real start, not the cron's, when a start for its night is recorded", () => {
    const late = { night: "2026-12-25", startedAt: "2026-12-26T06:47:00.000Z" };
    const v = cycle(
      snapshot({ nights: [], nightlyStart: late, sites: [site("recA")] }),
      new Date("2026-12-26T11:50:00.000Z"),
    );
    expect(v.mode).toBe("unrecorded");
    expect(v.line).toBe(
      "The run that started Dec 25, 10:47pm PT has not been recorded · next run starts 10:07pm PT",
    );
  });

  it("a start exactly at now counts: the run is timed from it, and is running", () => {
    const atNow = { night: "2026-12-25", startedAt: "2026-12-27T03:00:00.000Z" };
    const v = cycle(snapshot({ nights: [], nightlyStart: atNow, sites: [site("recA")] }), AT);
    expect(v.mode).toBe("running");
    expect(v.line.startsWith("Running since 7:00pm PT · now on ")).toBe(true);
  });

  it("markerAt with the window's end equal to the next start is 1, never NaN", () => {
    const next = { startIso: "2026-12-27T06:07:00.000Z", startsAt: "10:07pm PT" };
    const m = markerAt({ next }, "2026-12-27T06:07:00.000Z", Date.parse("2026-12-27T05:00:00Z"));
    expect(m).toBe(1);
    expect(Number.isNaN(m)).toBe(false);
  });
});
