import type { WebsiteRow } from "../fleet/site-row.js";
import { isPendingApproval, redatedMove, type ReportRow } from "./report-row.js";
import { ELIGIBLE_STATUSES, heldUntilDue, sendDayLabel } from "./due.js";
import { gaCountVisible } from "./analytics-visible.js";
import { approveBlockers, formatBlockers } from "./preflight.js";

const written = (s: string | null): boolean => (s ?? "").trim() !== "";

/**
 * R19 (the operator, 2026-12-23, Q2): a Maintenance report with no blockers sends on its
 * due date without the approval click.
 *
 * Why this report keeps the approval click, or null when nothing but a blocker would
 * hold it. The operator's four cases are a note, an override, a site's first report and
 * a hidden analytics block. The others are not clean reports on a running schedule: any
 * other type, a row with no due date (drafted by hand), a site whose Maintenance reports
 * are switched off, and a report whose approval he took back himself. PURE.
 *
 * `reports` may be the whole table or the site's own rows.
 */
export function keepsClick(
  site: WebsiteRow,
  report: ReportRow,
  reports: ReportRow[],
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
  if (report.unapprovedBy !== null && redatedMove(report) === null) return "approval taken back";
  if (written(report.commentary)) return "has a note";
  // `overrideAt` outlives an approval taken back by the nightly, `sendOverride` does not.
  if (report.sendOverride || report.overrideAt !== null || written(report.subjectOverride)) {
    return "has an override";
  }
  const sentBefore = reports.some(
    (r) => r.siteId === site.id && r.reportType === "Maintenance" && r.sentAt !== null,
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
): string | null {
  return (
    keepsClick(site, report, reports) ?? formatBlockers(approveBlockers(site, report))[0] ?? null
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
  if (!isPendingApproval(report) || unattendedHold(site, report, reports) !== null) return null;
  return heldUntilDue(report, now) ? sendDayLabel(report.dueOn!) : "at the next send";
}

export type UnattendedDeps = {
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
  const reports = await deps.allReports();
  const due = reports.filter(
    (r) =>
      isPendingApproval(r) &&
      r.reportType === "Maintenance" &&
      r.dueOn !== null &&
      !heldUntilDue(r, now),
  );
  if (due.length === 0) return { lines: [], failed: false };
  const sites = new Map((await deps.roster()).map((s) => [s.id, s]));
  const lines: string[] = [];
  let failed = false;
  const waits = (r: ReportRow, why: string): void => {
    lines.push(`• waits for approval (${why}): ${r.reportId}`);
  };
  for (const row of due) {
    const site = sites.get(row.siteId);
    if (!site) {
      waits(row, "its site is not in the store");
      continue;
    }
    const kept = keepsClick(site, row, reports);
    if (kept !== null) {
      waits(row, kept);
      continue;
    }
    try {
      const status = await deps.refresh(row.id);
      const fresh = status === "rendered" ? await deps.getReport(row.id) : null;
      if (!fresh) {
        waits(row, `could not be refreshed: ${status}`);
        continue;
      }
      const hold = unattendedHold(site, fresh, reports);
      if (hold !== null) waits(row, hold);
      else if (await deps.approve(row.id, row.dueOn!, now)) {
        lines.push(`• clean on its due date, sending without a click: ${row.reportId}`);
      } else waits(row, "it changed while this run worked");
    } catch (e) {
      lines.push(`✗ ${row.reportId} — unattended send not decided: ${(e as Error).message}`);
      failed = true;
    }
  }
  return { lines, failed };
}
