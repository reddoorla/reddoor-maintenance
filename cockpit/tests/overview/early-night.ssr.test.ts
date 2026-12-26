import { describe, it, expect } from "vitest";
import type { OverviewNight } from "../../../src/fleet-daily/read.js";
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
