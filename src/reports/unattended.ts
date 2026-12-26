import type { WebsiteRow } from "../fleet/site-row.js";
import { ymd } from "../util/date.js";
import {
  isPendingApproval,
  isTestSend,
  redatedMove,
  UNATTENDED_BY,
  type ReportRow,
} from "./report-row.js";
import { DAY_MS, ELIGIBLE_STATUSES, heldUntilDue, nextDueDate, sendDayLabel } from "./due.js";
import { gaCountVisible } from "./analytics-visible.js";
import { approveBlockers, formatBlockers } from "./preflight.js";

/** How late a clean report still sends on its own. Past this its date and analytics are
 *  old news, so it waits for a person. */
const LATE_DAYS = 7;

/** The last day a clean report due on `dueOn` still sends on its own. PURE. */
export function lastUnattendedDay(dueOn: string): string {
  return ymd(new Date(Date.parse(dueOn) + LATE_DAYS * DAY_MS));
}

const written = (s: string | null): boolean => (s ?? "").trim() !== "";

/**
 * R19 (the operator, 2026-12-23, Q2): a Maintenance report with no blockers sends on its
 * due date without the approval click.
 *
 * Why this report keeps the approval click, or null when nothing but a blocker would
 * hold it. The operator's four cases are a note, an override, a site's first report and
 * a hidden analytics block. The others are not clean reports on a running schedule: any
 * other type, a row with no due date (drafted by hand), a site whose Maintenance reports
 * are switched off, a due date the cycle has since moved past (his edit of the frequency,
 * or a Testing report that covers it), a report over {@link LATE_DAYS} late, and a report
 * whose approval he took back himself. PURE.
 *
 * `reports` may be the whole table or the site's own rows.
 */
export function keepsClick(
  site: WebsiteRow,
  report: ReportRow,
  reports: ReportRow[],
  now: Date,
): string | null {
  if (report.reportType !== "Maintenance") return `a ${report.reportType} report`;
  if (report.dueOn === null) return "no due date";
  if (
    site.status === null ||
    !ELIGIBLE_STATUSES.has(site.status) ||
    site.maintenanceFreq === "None"
  ) {
    return "the site's Maintenance reports are off";
  }
  // One site's unreadable schedule holds its own report, never the run or the digest.
  try {
    const next = nextDueDate(site, reports, "Maintenance", now);
    if (next === null || ymd(next) > report.dueOn) return "its cycle has moved to a later date";
    if (ymd(now) > lastUnattendedDay(report.dueOn)) return `over ${LATE_DAYS} days late`;
  } catch {
    return "its schedule could not be read";
  }
  if (report.unapprovedBy !== null && redatedMove(report) === null) return "approval taken back";
  if (written(report.commentary)) return "has a note";
  // `overrideAt` outlives an approval taken back by the nightly, `sendOverride` does not.
  if (report.sendOverride || report.overrideAt !== null || written(report.subjectOverride)) {
    return "has an override";
  }
  const sentBefore = reports.some(
    (r) =>
      r.siteId === site.id && r.reportType === "Maintenance" && r.sentAt !== null && !isTestSend(r),
  );
  if (!sentBefore) return "the site's first report";
  const analyticsShown = gaCountVisible({
    current: report.gaUsersCurrent ?? undefined,
    previous: report.gaUsersPrevious ?? undefined,
  });
  return analyticsShown ? null : "its analytics block is hidden";
}

/** {@link keepsClick}, then the approve gate's own blockers: null means the report
 *  sends on its own on its due date. PURE. */
export function unattendedHold(
  site: WebsiteRow,
  report: ReportRow,
  reports: ReportRow[],
  now: Date,
): string | null {
  return (
    keepsClick(site, report, reports, now) ??
    formatBlockers(approveBlockers(site, report))[0] ??
    null
  );
}

/** When a pending report will send on its own ("Thu 01-07, 8:07am PT", or "at the next
 *  send" once it is due), or null when it waits for the click. PURE. */
export function sendsOnItsOwn(
  site: WebsiteRow,
  report: ReportRow,
  reports: ReportRow[],
  now: Date,
): string | null {
  if (!isPendingApproval(report) || unattendedHold(site, report, reports, now) !== null)
    return null;
  return heldUntilDue(report, now) ? sendDayLabel(report.dueOn!) : "at the next send";
}

export type UnattendedDeps = {
  /** Takes back an unattended approval an earlier run gave and could not send
   *  (`takeBackUnattended`), so it is decided again on what is true today. False when the
   *  row was claimed or sent meanwhile. */
  takeBack: (reportId: string) => Promise<boolean>;
  roster: () => Promise<WebsiteRow[]>;
  allReports: () => Promise<ReportRow[]>;
  /** Re-ticks the row's evidence and scores from tonight's readings and re-renders its
   *  body, as `report --rerender` does. The draft can be a week old by its due date.
   *  Returns the render's status. */
  refresh: (reportId: string) => Promise<string>;
  getReport: (reportId: string) => Promise<ReportRow | null>;
  /** The conditioned write (`approveUnattended`); false when the row changed meanwhile. */
  approve: (reportId: string, dueOn: string, at: Date) => Promise<boolean>;
};

/**
 * The unattended half of the send run: approve every pending Maintenance report whose due
 * date has come and that {@link unattendedHold} lets go, so the queue read right after
 * picks it up and the send's own gates still apply. One report's failure is its own line
 * and never stops another.
 */
export async function approveCleanReports(
  deps: UnattendedDeps,
  now: Date,
): Promise<{ lines: string[]; failed: boolean }> {
  const lines: string[] = [];
  let failed = false;
  const notDecided = (r: ReportRow, e: unknown): void => {
    lines.push(`✗ ${r.reportId} — unattended send not decided: ${(e as Error).message}`);
    failed = true;
  };
  const reports: ReportRow[] = [];
  for (const r of await deps.allReports()) {
    const leftover =
      r.approvedBy === UNATTENDED_BY && r.sentAt === null && r.sendStartedAt === null;
    let taken = false;
    try {
      taken = leftover && (await deps.takeBack(r.id));
    } catch (e) {
      notDecided(r, e);
    }
    reports.push(taken ? { ...r, approvedToSend: false, approvedAt: null, approvedBy: null } : r);
  }
  const due = reports.filter(
    (r) => isPendingApproval(r) && r.dueOn !== null && !heldUntilDue(r, now),
  );
  if (due.length === 0) return { lines, failed };
  const sites = new Map((await deps.roster()).map((s) => [s.id, s]));
  const waits = (r: ReportRow, why: string): void => {
    lines.push(`• waits for approval (${why}): ${r.reportId}`);
  };
  for (const row of due) {
    const site = sites.get(row.siteId);
    if (!site) {
      waits(row, "its site is not in the store");
      continue;
    }
    const kept = keepsClick(site, row, reports, now);
    if (kept !== null) {
      waits(row, kept);
      continue;
    }
    try {
      const status = await deps.refresh(row.id);
      // Nothing was stored because the row moved meanwhile: he approved it, say.
      if (status === "not-stored") {
        waits(row, "it changed while this run worked");
        continue;
      }
      const fresh = status === "rendered" ? await deps.getReport(row.id) : null;
      if (!fresh) throw new Error(`its preview could not be refreshed (${status})`);
      const hold = unattendedHold(site, fresh, reports, now);
      if (hold !== null) waits(row, hold);
      else if (await deps.approve(row.id, row.dueOn!, now)) {
        lines.push(`• clean on its due date, sending without a click: ${row.reportId}`);
      } else waits(row, "it changed while this run worked");
    } catch (e) {
      notDecided(row, e);
    }
  }
  return { lines, failed };
}
