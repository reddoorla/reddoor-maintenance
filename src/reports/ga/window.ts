import { ymd } from "../../util/date.js";

const MS_PER_DAY = 86_400_000;

/** The length of every report's analytics window, and of the window it is
 *  compared against. The email says "vs the previous 30 days", so this is the
 *  number the label is built from (P1-73). */
export const REPORT_WINDOW_DAYS = 30;

/** An inclusive GA Data API date range, as calendar dates in the property's timezone. */
export type GaDateRange = { startDate: string; endDate: string };

/** How many days before the run a report's windows end: the day before yesterday. GA can
 *  take 24 to 48 hours to finish counting a day, and the nightly drafts run around
 *  midnight Pacific, when "yesterday" may be minutes old (the operator, 2026-12-26, #1724). */
const REPORT_ENDS_DAYS_AGO = 2;

/** The report's two windows, for its analytics and its leads alike: {@link windowsEnding}
 *  the day before yesterday. PURE. */
export function reportWindows(
  now: Date,
  timeZone: string,
  days: number = REPORT_WINDOW_DAYS,
): { current: GaDateRange; previous: GaDateRange } {
  return windowsEnding(REPORT_ENDS_DAYS_AGO, now, timeZone, days);
}

/**
 * The `days` complete days that ended `daysAgo` days ago in `timeZone`, and the
 * `days` before those. PURE.
 *
 * GA cuts its days in the property's reporting timezone, so a window built
 * from UTC dates (the old `ymd`) is a different set of days. Ending before
 * "today" there keeps a day still in progress out of the count: the
 * 12:16am PT 2026-10-25 ERP draft queried a 16-minute-old day while 10-24 was
 * still processing, and stored 906 where the finished data gives 940. Throws
 * on a timezone `Intl` cannot read, rather than falling back to UTC.
 */
export function windowsEnding(
  daysAgo: number,
  now: Date,
  timeZone: string,
  days: number,
): { current: GaDateRange; previous: GaDateRange } {
  if (!timeZone) throw new Error("GA property has no reporting timezone");
  // en-CA formats as YYYY-MM-DD. Throws a RangeError on an unknown zone.
  const localToday = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  // Calendar arithmetic on a date with no time of day, so a DST change in the
  // window cannot shift a boundary.
  const end = Date.parse(`${localToday}T00:00:00Z`) - daysAgo * MS_PER_DAY;
  const back = (n: number): string => ymd(new Date(end - n * MS_PER_DAY));
  return {
    current: { startDate: back(days - 1), endDate: back(0) },
    previous: { startDate: back(2 * days - 1), endDate: back(days) },
  };
}

const MS_PER_HOUR = 3_600_000;

/** The zone Reddoor's nightly runs in, and its hours there: 10pm to midnight. */
const NIGHTLY_ZONE = "America/Los_Angeles";
const NIGHTLY_HOURS = ["22", "23"];

/**
 * The hours of `range` in which Reddoor's nightly audits load the fleet's sites,
 * as GA4 `dateHour` values (`YYYYMMDDHH`) in the property's own timezone. PURE.
 *
 * GA4's `hour` is cut in the property's timezone, so "22" means 10pm Pacific
 * only on a Pacific property. Walking the instants keeps the window Pacific in
 * any zone a whole number of hours from it (`dateHour` cannot say half an hour).
 *
 * The nightly's clock is UTC (`netlify/functions/nightly-clock.mts`): it starts
 * at 10:07pm in winter and 11:07pm in daylight time, when its last audits can
 * run past midnight and stay counted.
 */
export function nightlyDateHours(range: GaDateRange, timeZone: string): string[] {
  const pacific = new Intl.DateTimeFormat("en-US", {
    timeZone: NIGHTLY_ZONE,
    hour: "2-digit",
    hourCycle: "h23",
  });
  const local = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const first = range.startDate.replaceAll("-", "");
  const last = range.endDate.replaceAll("-", "");
  const out = new Set<string>();
  // A day either side in UTC covers every zone's offset.
  const end = Date.parse(`${range.endDate}T00:00:00Z`) + 2 * MS_PER_DAY;
  for (let t = Date.parse(`${range.startDate}T00:00:00Z`) - MS_PER_DAY; t < end; t += MS_PER_HOUR) {
    if (!NIGHTLY_HOURS.includes(pacific.format(t))) continue;
    const dateHour = local.format(t).replace(/\D/g, "");
    const day = dateHour.slice(0, 8);
    if (day >= first && day <= last) out.add(dateHour);
  }
  return [...out];
}
