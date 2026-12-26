import type { AuditResult } from "../types.js";
import type { BrowserAuditFields } from "../fleet/site-fields.js";

type BrowserDetails = {
  desktopOk: boolean | null;
  mobileOk: boolean | null;
  linksOk: boolean | null;
  reachableOk: boolean | null;
  unreachableUrls?: string[];
  titleMetaOk: boolean | null;
  brokenLinks: number;
  checkedAt: string;
};

/** True when an AuditResult is a `browser` audit that actually ran (has a details payload — a
 *  "skip" for a site with no deployed URL has none). */
export function hasBrowserResult(result: AuditResult): boolean {
  if (result.audit !== "browser") return false;
  const d = result.details as BrowserDetails | undefined;
  return !!d && typeof d.checkedAt === "string";
}

/** true → pass, null → not measured, anything else (false, a missing key) → fail, as before. */
function verdictOf(v: boolean | null | undefined): boolean | null {
  return v === null ? null : v === true;
}

/** The first `n` of a list, and how many more there are. */
export const firstOf = (xs: string[], n: number) =>
  xs.slice(0, n).join("; ") + (xs.length > n ? ` (+${xs.length - n} more)` : "");

/** Extract the writable browser verdicts from a `browser` audit. */
export function browserFieldsFromAudit(result: AuditResult): BrowserAuditFields {
  if (result.audit !== "browser") {
    throw new Error(`Expected a 'browser' AuditResult, got '${result.audit}'`);
  }
  const d = result.details as BrowserDetails | undefined;
  return {
    desktopOk: verdictOf(d?.desktopOk),
    mobileOk: verdictOf(d?.mobileOk),
    // P1-78c, #1815: null (nothing sampled) stays null, "not measured"; only a stored false is a fail.
    linksOk: verdictOf(d?.linksOk),
    reachableOk: verdictOf(d?.reachableOk),
    unreachablePages: d?.unreachableUrls?.length ? firstOf(d.unreachableUrls, 3) : null,
    titleMetaOk: verdictOf(d?.titleMetaOk),
    brokenLinks: typeof d?.brokenLinks === "number" ? d.brokenLinks : 0,
    checkedAt: typeof d?.checkedAt === "string" ? d.checkedAt : new Date().toISOString(),
  };
}
