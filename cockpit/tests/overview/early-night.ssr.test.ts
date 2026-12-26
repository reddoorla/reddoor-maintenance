import { describe, it, expect } from "vitest";
import type { OverviewNight } from "../../../src/fleet-daily/read.js";
import { OVERVIEW_NIGHTS } from "../../../src/fleet-daily/types.js";
import { howFromSnapshot } from "../../src/lib/how/view.js";
import { overviewFromSnapshot } from "../../src/lib/overview/view.js";
import { night, snapshot } from "./fixtures.js";

/**
 * #2066: before 6am PT the night expected by now is the one before the newest row, so
 * a row for the newer night is left out. Every reader on the page then names the same
 * newest night: the tiles, Trends, the spam tile and Upkeep.
 */

const DAY = 86_400_000;
/** `n` consecutive nights ending on `last`, newest first, as the reader returns them. */
function run(last: string, n: number): OverviewNight[] {
  return Array.from({ length: n }, (_, i) => {
    const date = new Date(Date.parse(`${last}T00:00:00Z`) - i * DAY).toISOString().slice(0, 10);
    return night(date);
  });
}

/** Every line the page names a night in, read from one overview. */
function namedNights(now: Date) {
  const v = overviewFromSnapshot(snapshot({ nights: run("2026-10-26", 40) }), now);
  const spam = v.numbers.find((t) => t.key === "spam")!;
  return {
    trends: v.trends.status,
    spam: spam.context ?? "",
    upkeep: v.upkeep.depsBehind,
  };
}

describe("#2066: the night the page names is the one expected by now", () => {
  it("at 5:00am PT on Oct 27, with rows to Oct 26, every line names Oct 25", () => {
    const named = namedNights(new Date("2026-10-27T12:00:00.000Z"));
    expect(named.trends).toContain("Oct 25");
    expect(named.trends).not.toContain("Oct 26");
    expect(named.spam).toContain("as of Oct 25");
    expect(named.spam).not.toContain("Oct 26");
    expect(named.upkeep).toContain("night of Oct 25");
    expect(named.upkeep).not.toContain("Oct 26");
  });

  it("at 6:00am PT on Oct 27 every line names Oct 26", () => {
    const named = namedNights(new Date("2026-10-27T13:00:00.000Z"));
    expect(named.trends).toContain("Oct 26");
    expect(named.trends).not.toContain("Oct 27");
    expect(named.spam).toContain("as of Oct 26");
    expect(named.upkeep).toContain("night of Oct 26");
  });
});

describe("#2066: a morning before 6am loses nothing but tonight's night", () => {
  const FIVE = new Date("2026-10-27T12:00:00.000Z");
  const SIX = new Date("2026-10-27T13:00:00.000Z");
  const full = snapshot({ nights: run("2026-10-26", OVERVIEW_NIGHTS) });

  it("a full read still gives the charts a base for their first night, at 5am and at 6am", () => {
    for (const now of [FIVE, SIX]) {
      const { charts } = overviewFromSnapshot(full, now).trends;
      expect(charts).not.toBeNull();
      const notes = charts!.flatMap((c) => c.series.flatMap((s) => s.points.map((x) => x.note)));
      expect(notes).not.toContain("no count the night before, so nothing to subtract");
    }
  });

  it("the nights written are counted whole, tonight's too", () => {
    expect(howFromSnapshot(full, FIVE).nightsCollected).toBe(`at least ${OVERVIEW_NIGHTS} nights`);
    const three = snapshot({ nights: run("2026-10-26", 3) });
    expect(howFromSnapshot(three, FIVE).nightsCollected).toBe("3 nights");
  });

  it("the nightly's own lines and the PRs merged stop at the same night", () => {
    const nights = [
      night("2026-10-26", { prsMerged: { value: 900 }, steps: {} }),
      night("2026-10-25", { prsMerged: { value: 610 } }),
      night("2026-10-24", { prsMerged: { value: 600 } }),
    ];
    const at = (now: Date) => overviewFromSnapshot(snapshot({ nights }), now);
    expect(at(FIVE).prsMerged).toBe("10 over the last night");
    expect(at(SIX).prsMerged).toBe("300 over the last 2 nights");
    expect(at(FIVE).nightly.reliability).toContain("over the last 2 nights");
    // From 6am tonight's row, with no step on it, is the newest night.
    expect(at(FIVE).nightly).not.toEqual(at(SIX).nightly);
  });

  it("/how's levels do not take the ladder's version from tonight's row", () => {
    const nights = run("2026-10-26", 10).map((n, i) =>
      i === 0 ? { ...n, counts: { ...n.counts, ladderVersion: 3 } } : n,
    );
    const levels = howFromSnapshot(snapshot({ nights }), FIVE).ladder.map((l) => l.nights);
    for (const line of levels) expect(line).toMatch(/9 nights counted in the last 21/);
  });

  it("5:59am is before, on an ordinary day and on both days the clock changes", () => {
    const deps = (last: string, at: string) =>
      overviewFromSnapshot(snapshot({ nights: run(last, 5) }), new Date(at)).upkeep.depsBehind;
    expect(deps("2026-10-26", "2026-10-27T12:59:00.000Z")).toContain("Oct 25");
    expect(deps("2026-10-31", "2026-11-01T13:59:00.000Z")).toContain("Oct 30");
    expect(deps("2026-10-31", "2026-11-01T14:00:00.000Z")).toContain("Oct 31");
    expect(deps("2027-03-13", "2027-03-14T12:59:00.000Z")).toContain("Mar 12");
    expect(deps("2027-03-13", "2027-03-14T13:00:00.000Z")).toContain("Mar 13");
  });
});
