/**
 * P1-87 PR 7a: the guarded read of the nightly traffic block for the first screen's two
 * traffic tiles. PURE: it takes the overview's nights and returns the series, or the reason
 * there is none. It never throws and never reads a missing number as 0.
 *
 * The series is the newest night that read the half (never simply the newest row). Every stored total
 * is checked against the windows that night implies, computed here (`windowsFor`, pinned to
 * `trafficWindows` by a test), never the stored windows, so a wrong stored window fails too.
 * Any failed check is "malformed" (#2103).
 */
import type { OverviewNight } from "../../../../src/fleet-daily/read.js";
import { MALFORMED_HALF } from "../../../../src/fleet-daily/types.js";

/** Why a series is not shown; the view words each one (view.ts `TRAFFIC_WORDS`). */
export type TrafficReason =
  "not collected" | "not readable" | "not configured" | "no site read" | "malformed";

export type Reading<T> = { value: T } | { value: null; reason: TrafficReason };

export type VisitsSeries = {
  night: string;
  current: number;
  previous: number;
  sitesRead: number;
  /** Each date's engaged visits, over the 60 days (oldest first). */
  daily: Map<string, number>;
};

export type SearchSeries = {
  night: string;
  clicks: number;
  impressions: number;
  sitesRead: number;
  /** Each date's clicks and impressions, over the 28 days (oldest first). */
  daily: Map<string, { clicks: number; impressions: number }>;
};

type Win = { startDate: string; endDate: string };

const MS_PER_DAY = 86_400_000;

const shift = (night: string, offset: number): string =>
  new Date(Date.parse(`${night}T00:00:00Z`) + offset * MS_PER_DAY).toISOString().slice(0, 10);

/** The three windows a night's block covers, as the nightly writes them (the same offsets as
 *  `trafficWindows` in src/fleet-daily/traffic.ts: visits 30 days and the 30 before, search
 *  28 days ending 3 days before the night). */
export function windowsFor(night: string): { current: Win; previous: Win; search: Win } {
  const w = (from: number, to: number): Win => ({
    startDate: shift(night, from),
    endDate: shift(night, to),
  });
  return { current: w(-29, 0), previous: w(-59, -30), search: w(-30, -3) };
}

/** Every date from `start` to `end`, both inclusive, oldest first. */
function datesBetween(start: string, end: string): string[] {
  const out: string[] = [];
  const last = Date.parse(`${end}T00:00:00Z`);
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= last; t += MS_PER_DAY) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

const isPlain = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x);

/** A count the nightly writes: a whole number, not negative. */
const isCount = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 0;

const sameWindow = (x: unknown, w: Win): boolean =>
  isPlain(x) && x.startDate === w.startDate && x.endDate === w.endDate;

/** The half of `key` on a night's stored traffic block, or undefined when the block or the
 *  half is not there. */
function halfOf(row: unknown, key: "visits" | "search"): unknown {
  if (!isPlain(row) || !isPlain(row.counts)) return undefined;
  const block = row.counts.traffic;
  if (!isPlain(block) || !isPlain(block.value)) return undefined;
  return block.value[key];
}

/** A night that read the half: it holds a value, whatever its `daily`. The newest such night is
 *  the one the page reads, so one whose series is malformed says so, and an older night's copy is
 *  never shown in its place (#2104). */
const readHalf = (row: OverviewNight, key: "visits" | "search"): boolean => {
  const h = halfOf(row, key);
  return isPlain(h) && isPlain(h.value);
};

/** With no night that read a half, the newest night's stored reason says why. */
const WORDS: Record<string, TrafficReason> = {
  "not in this row": "not collected",
  "GA not configured": "not configured",
  "no site read": "no site read",
  [MALFORMED_HALF]: "malformed",
};

/** A stored reason's words, only for a key the table itself holds: `WORDS["constructor"]` is
 *  Object's function, not a reason (#2113). */
const wordsFor = (reason: string): TrafficReason =>
  Object.hasOwn(WORDS, reason) ? WORDS[reason]! : "not readable";

function noSeries(nights: readonly OverviewNight[], key: "visits" | "search"): TrafficReason {
  const newest = nights[0];
  if (newest === undefined) return "not collected";
  const row = newest as unknown;
  if (!isPlain(row) || !isPlain(row.counts)) return "malformed";
  const block = row.counts.traffic;
  if (!isPlain(block)) return "not collected";
  // A block that is unmeasured as a whole carries its reason on the block itself.
  if (block.value === null) {
    return typeof block.reason === "string" ? wordsFor(block.reason) : "not readable";
  }
  const h = halfOf(row, key);
  if (h === undefined) return "not collected";
  if (isPlain(h) && h.value === null && typeof h.reason === "string") {
    return wordsFor(h.reason);
  }
  // A half that is not the shape the nightly writes.
  return "malformed";
}

/** The visits series from the newest night that read visits, or why there is none. */
export function readVisits(nights: readonly OverviewNight[] | null): Reading<VisitsSeries> {
  if (nights === null) return { value: null, reason: "not readable" };
  const row = nights.find((n) => readHalf(n, "visits"));
  if (row === undefined) return { value: null, reason: noSeries(nights, "visits") };
  const value = (halfOf(row, "visits") as { value: Record<string, unknown> }).value;
  const w = windowsFor(row.night);
  const expected = datesBetween(w.previous.startDate, w.current.endDate);
  const daily = value.daily;
  if (
    !sameWindow(value.currentWindow, w.current) ||
    !sameWindow(value.previousWindow, w.previous) ||
    !isCount(value.current) ||
    !isCount(value.previous) ||
    !isCount(value.sitesRead) ||
    !Array.isArray(daily) ||
    daily.length !== expected.length
  ) {
    return { value: null, reason: "malformed" };
  }
  const counts = new Map<string, number>();
  for (let i = 0; i < expected.length; i++) {
    const d = daily[i];
    if (!isPlain(d) || d.date !== expected[i] || !isCount(d.visits)) {
      return { value: null, reason: "malformed" };
    }
    counts.set(expected[i]!, d.visits);
  }
  const sumOf = (dates: string[]) => dates.reduce((n, x) => n + (counts.get(x) ?? 0), 0);
  if (
    sumOf(datesBetween(w.current.startDate, w.current.endDate)) !== value.current ||
    sumOf(datesBetween(w.previous.startDate, w.previous.endDate)) !== value.previous
  ) {
    return { value: null, reason: "malformed" };
  }
  return {
    value: {
      night: row.night,
      current: value.current,
      previous: value.previous,
      sitesRead: value.sitesRead,
      daily: counts,
    },
  };
}

/** The search series, read the way `readVisits` reads visits. */
export function readSearch(nights: readonly OverviewNight[] | null): Reading<SearchSeries> {
  if (nights === null) return { value: null, reason: "not readable" };
  const row = nights.find((n) => readHalf(n, "search"));
  if (row === undefined) return { value: null, reason: noSeries(nights, "search") };
  const value = (halfOf(row, "search") as { value: Record<string, unknown> }).value;
  const w = windowsFor(row.night);
  const expected = datesBetween(w.search.startDate, w.search.endDate);
  const daily = value.daily;
  if (
    !sameWindow(value.window, w.search) ||
    !isCount(value.clicks) ||
    !isCount(value.impressions) ||
    !isCount(value.sitesRead) ||
    !Array.isArray(daily) ||
    daily.length !== expected.length
  ) {
    return { value: null, reason: "malformed" };
  }
  const counts = new Map<string, { clicks: number; impressions: number }>();
  for (let i = 0; i < expected.length; i++) {
    const d = daily[i];
    if (!isPlain(d) || d.date !== expected[i] || !isCount(d.clicks) || !isCount(d.impressions)) {
      return { value: null, reason: "malformed" };
    }
    counts.set(expected[i]!, { clicks: d.clicks, impressions: d.impressions });
  }
  const clicks = expected.reduce((n, x) => n + (counts.get(x)?.clicks ?? 0), 0);
  const impressions = expected.reduce((n, x) => n + (counts.get(x)?.impressions ?? 0), 0);
  if (clicks !== value.clicks || impressions !== value.impressions) {
    return { value: null, reason: "malformed" };
  }
  return {
    value: {
      night: row.night,
      clicks: value.clicks,
      impressions: value.impressions,
      sitesRead: value.sitesRead,
      daily: counts,
    },
  };
}

/** One day of a traffic chart: its count, or null and why. `partial`: the count is the
 *  newest day, still being counted; `lag`: Search Console has no data for the day yet. */
export type TrafficSlot = {
  value: number | null;
  note: string | null;
  partial: boolean;
  lag: boolean;
};

/** The words the view gives a day that has no count (view.ts owns the wording). */
export type TrafficWords = {
  /** A day after the series' night: no reading since that night. */
  after: (night: string) => string;
  /** A stored reason that shows no series at all, as words. */
  reason: (r: TrafficReason) => string;
};

const blank = (note: string, lag = false): TrafficSlot => ({
  value: null,
  note,
  partial: false,
  lag,
});

/** The window's days (oldest first) that fall before the axis starts, which the axis does not cover. */
const droppedDays = (w: Win, days: readonly string[]): string[] =>
  datesBetween(w.startDate, w.endDate).filter((d) => d < days[0]!);

/** The engaged-visits chart: each day's own count over the tile's 30 days. `dropped` is the
 *  window's days older than the axis (the chart cannot show them); `droppedSum` is what those
 *  days counted, so the note can say whether the drawn columns still add up to the tile.
 *  `expected` is the night expected by now: a series on an older night was taken before its
 *  last day ended, so that day is not "still being counted" (#2141). */
export function visitsSlots(
  r: Reading<VisitsSeries>,
  days: readonly string[],
  words: TrafficWords,
  expected: string,
): { slots: TrafficSlot[]; dropped: number; droppedSum: number } {
  if (r.value === null) {
    return { slots: days.map(() => blank(words.reason(r.reason))), dropped: 0, droppedSum: 0 };
  }
  const s = r.value;
  const w = windowsFor(s.night).current;
  const slots = days.map((d): TrafficSlot => {
    if (d > s.night) return blank(words.after(s.night));
    if (d < w.startDate) return blank("before the 30 days the tile counts");
    const v = s.daily.get(d);
    if (v === undefined) return blank(words.reason("malformed"));
    const partial = s.night >= expected && d === w.endDate;
    return { value: v, note: partial ? "still being counted" : null, partial, lag: false };
  });
  const dropped = droppedDays(w, days);
  return {
    slots,
    dropped: dropped.length,
    droppedSum: dropped.reduce((sum, d) => sum + (s.daily.get(d) ?? 0), 0),
  };
}

/** A search chart: clicks or impressions per day over the 28 days ending 3 days before the
 *  night; the last 3 days (after the window, up to the night) are lag, not blank, when the
 *  series is current. A series on an older night has no lag days: they say no reading since
 *  its night (#2141). `dropped` and `droppedSum` are as for visitsSlots, in the picked measure. */
export function searchSlots(
  r: Reading<SearchSeries>,
  days: readonly string[],
  words: TrafficWords,
  pick: "clicks" | "impressions",
  expected: string,
): { slots: TrafficSlot[]; dropped: number; droppedSum: number } {
  if (r.value === null) {
    return { slots: days.map(() => blank(words.reason(r.reason))), dropped: 0, droppedSum: 0 };
  }
  const s = r.value;
  const w = windowsFor(s.night).search;
  const slots = days.map((d): TrafficSlot => {
    if (d > s.night) return blank(words.after(s.night));
    if (d > w.endDate)
      return s.night >= expected
        ? blank("Google has no data yet", true)
        : blank(words.after(s.night));
    if (d < w.startDate) return blank("before the 28 days the tile counts");
    const day = s.daily.get(d);
    if (day === undefined) return blank(words.reason("malformed"));
    return { value: day[pick], note: null, partial: false, lag: false };
  });
  const dropped = droppedDays(w, days);
  return {
    slots,
    dropped: dropped.length,
    droppedSum: dropped.reduce((sum, d) => sum + (s.daily.get(d)?.[pick] ?? 0), 0),
  };
}
