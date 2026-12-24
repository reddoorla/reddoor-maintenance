import type { WebsiteRow } from "../../fleet/site-row.js";
import type { ReportRow } from "../report-fields.js";
import { emailDate } from "../report-row.js";
import { resolveCopy } from "../copy.js";
import { announcementSiteExtras } from "../announcement-email/template.js";
import {
  renderReportEmail,
  type PreparedHeader,
  type RenderedReportEmail,
} from "./render-email.js";
import type { ReportData } from "../types.js";
import { REPORT_WINDOW_DAYS } from "../ga/window.js";
import { prepareHeaderImage } from "../maintenance-email/header-image.js";
import { applyReportTypeHeadline } from "../header-image/index.js";
import { passedAutomatedTests } from "../automated-tests.js";
import { headerCidFor } from "../preview-images.js";

/**
 * The scores a render cannot proceed without, or a message naming the exact
 * cause. Exported so `sendOne` can fail fast on it BEFORE the header
 * fetch and the sharp downscale, while the renderer stays independently safe for
 * a caller that did not — one message, one rule, two call sites.
 */
export function requireLighthouse(report: ReportRow): NonNullable<ReportRow["lighthouse"]> {
  if (!report.lighthouse) {
    throw new Error(
      `Report ${report.reportId} has no Lighthouse scores — all four cells ` +
        `(Lighthouse — Performance / Accessibility / Best Practices / SEO) must be numeric ` +
        `on the Reports row; one non-numeric or blank cell nulls all four`,
    );
  }
  return report.lighthouse;
}

/**
 * The header image exactly as the send attaches it: the report type's headline
 * stamped onto the stored CLEAN plate (all four types are registered — see
 * assets/index.ts HEADLINE_FILES), then downscaled from the (often multi-MB /
 * 2400px+) result to email display size, with display dims and a placeholder
 * color so the template can reserve the box. Needs sharp, so it runs only where
 * the send renders (Actions, the CLI), never in a dashboard function. Shared by
 * {@link renderReportFromRow} and the draft, which stores its bytes for the
 * dashboard preview (`reports.preview_header`).
 */
export async function prepareSentHeader(
  headerPlateBytes: Uint8Array,
  reportType: string,
): Promise<PreparedHeader> {
  const withHeadline = await applyReportTypeHeadline(headerPlateBytes, reportType);
  return prepareHeaderImage(withHeadline);
}

/** What {@link renderReportFromRow} returns: the email, plus the header it
 *  attached, for the stores that keep it beside the body for the preview. */
export type RenderedReportFromRow = RenderedReportEmail & { previewHeader: Uint8Array };

/**
 * Assemble and render EXACTLY the email a send would produce, from a stored
 * report row plus the site's clean header plate.
 *
 * Lifted verbatim out of `sendOne`, which is the point: it is now the ONE path
 * from a row to rendered output, so the on-demand re-render behind the console's
 * report preview cannot drift from what the client actually receives. A preview
 * whose only job is fidelity is worthless if it renders through a second code
 * path that agrees with the sender by coincidence.
 *
 * Deliberately NOT included: recipient resolution, the health gate, and the
 * Resend call. Those are send concerns — a preview must be renderable for a
 * report that is not yet approvable, and must never be able to email anyone.
 *
 * `headerPlateBytes` is the CLEAN plate, not a finished header: this stamps the
 * report type's headline onto it and downscales the result.
 */
export async function renderReportFromRow(
  site: WebsiteRow,
  report: ReportRow,
  headerPlateBytes: Uint8Array,
): Promise<RenderedReportFromRow> {
  const header = await prepareSentHeader(headerPlateBytes, report.reportType);

  const cidName = headerCidFor(site.name);
  // Every report's GA numbers cover the same fixed window since P1-73, whatever the
  // report's period: the last 30 complete days in the property's timezone.
  const gaPeriodDays = REPORT_WINDOW_DAYS;
  const reportData: ReportData = {
    siteName: site.name,
    siteUrl: site.url,
    reportType: report.reportType,
    // P1-117: dated by its due date when it has one (`emailDate`). The data still
    // runs to the last refresh before approval.
    completedOn: emailDate(report),
    lighthouse: requireLighthouse(report),
    gaUsersCurrent: report.gaUsersCurrent ?? undefined,
    gaUsersPrevious: report.gaUsersPrevious ?? undefined,
    leadsCurrent: report.leadsCurrent ?? undefined,
    leadsPrevious: report.leadsPrevious ?? undefined,
    gaPeriodDays,
    searchPosition:
      report.searchFoundPage1 && report.searchPosition !== null ? report.searchPosition : undefined,
    lastTestedDate: report.lastTestedDate ? new Date(report.lastTestedDate) : null,
    commentary: report.commentary,
    checklistEvidence: report.autoEvidence ?? undefined,
    // Read at render, so the send shows the nightly results as of the send.
    ...(report.reportType === "Maintenance"
      ? {
          automatedTestsPassed: passedAutomatedTests(site, new Date()),
          workDone: report.workDone,
          frequency: site.maintenanceFreq,
        }
      : {}),
    copy: resolveCopy(site),
    headerImageCid: cidName,
    headerWidth: header.displayWidth,
    headerHeight: header.displayHeight,
    headerBgColor: header.placeholderColor,
    // Announcement-only: re-derive cadence + improvements from the site row so the SENT email
    // keeps its cadence copy + improvement callouts (not stored on the Reports row).
    ...(report.reportType === "Announcement" ? announcementSiteExtras(site) : {}),
  };

  const email = await renderReportEmail(reportData, {
    header,
    cidName,
    subjectOverride: report.subjectOverride ?? undefined,
  });
  return { ...email, previewHeader: header.bytes };
}
