import type { WebsiteRow } from "../fleet/site-row.js";
import { registrableDomain } from "../util/registrable-domain.js";
import { isNetlifyAppUrl } from "../util/url.js";

/** A registration this close to lapsing needs its owner told, and told again. */
export const REGISTRATION_ALERT_DAYS = 60;
export const REGISTRATION_URGENT_DAYS = 30;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** The sites whose domain matters to us. Wider than the nightly audits' `maintained`: a
 *  hosted-only site goes dark the same way, and one about to launch needs its domain. */
const WATCHED: ReadonlySet<string> = new Set([
  "maintained",
  "hosted-only",
  "launching",
  "building",
]);

/** The registered domain behind a row's url, or null when there is none to watch. */
export function watchedDomain(row: Pick<WebsiteRow, "status" | "url">): string | null {
  if (row.status === null || !WATCHED.has(row.status) || isNetlifyAppUrl(row.url)) return null;
  try {
    return registrableDomain(new URL(row.url).hostname);
  } catch {
    return null;
  }
}

/** Whole days until a registration lapses, negative once it has; null for no usable date. */
export function registrationDays(expiresAt: string | null, now: Date): number | null {
  const at = Date.parse(expiresAt ?? "");
  return Number.isFinite(at) ? Math.floor((at - now.getTime()) / MS_PER_DAY) : null;
}
