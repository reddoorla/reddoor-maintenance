import type { ReportRow } from "./report-row.js";

/**
 * One short string for the values a report's email shows that change without the
 * operator typing them: its date, scores, visits, leads, search result, work done
 * and health evidence. The site page sends it back with an approval, and the
 * approve handler refuses one whose row has changed since (#1725, #2225): a
 * refresh or the nightly's re-date rewrote the row, and he has not seen that body.
 *
 * The note and the subject are left out. He writes them on the same page, which
 * keeps its old copy of the row after a save, so counting them would refuse the
 * approval that follows his own edit.
 *
 * PURE and browser-safe: the page and the handler must compute the same string.
 */
export function reportVersion(r: ReportRow): string {
  return hash(
    stable([
      r.dueOn,
      r.completedOn,
      r.lighthouse,
      r.gaUsersCurrent,
      r.gaUsersPrevious,
      r.leadsCurrent,
      r.leadsPrevious,
      r.workDone ?? null,
      r.searchFoundPage1,
      r.searchPosition,
      r.lastTestedDate,
      r.autoEvidence,
    ]),
  );
}

/** JSON with object keys sorted, so two reads of one value give one string. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v !== null && typeof v === "object")
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${stable(x)}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** cyrb53, 53 bits as hex. It tells two versions of one row apart; it is not a
 *  secret, and the approve endpoint has its own sign-in. */
function hash(s: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(16);
}
