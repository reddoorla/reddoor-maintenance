/** The fields a new report row carries, as ONE pure function (#646 step 4).
 *
 *  The consumer is the Turso creator (`createReportDraft`, via `mapReportRecord`
 *  in `src/db/field-map.ts`).
 *
 *  The keys are legacy COLUMN NAMES and stay that way on purpose: they are the
 *  vocabulary `mapReportRecord` reads, so a draft maps to a `reports` row through
 *  the one column map rather than a second column list someone has to remember to
 *  extend.
 */
import type { ReportType, LighthouseScores } from "./types.js";
import type { EvidenceRecord } from "./auto-tick.js";
import type { WorkDone } from "./work-done.js";
import { ymd } from "../util/date.js";

export type DraftInput = {
  reportId: string;
  siteId: string;
  reportType: ReportType;
  /** UTC `YYYY-MM` recurrence key. Omitted on legacy callers; written only when supplied. */
  period?: string;
  periodStart: Date;
  periodEnd: Date;
  completedOn: Date;
  lighthouse: LighthouseScores;
  lastTestedDate: Date | null;
  /** GA "Engaged visits" (`engagedSessions`) for the last 30 complete days / the 30 before
   *  (P1-73; the field keeps its stored "GA users" name). Omitted when GA is not configured
   *  for the site or the fetch failed — the operator fills the fields manually. */
  gaUsersCurrent?: number;
  gaUsersPrevious?: number;
  /** P1-127: leads in the same two windows. Omitted when they could not be read. */
  leadsCurrent?: number;
  leadsPrevious?: number;
  /** R22: work done in the period. Omitted when it could not be read. */
  workDone?: WorkDone;
  /** Search-presence result. `searchFoundPage1` is written only when a query ran against a
   *  resolved Search Console property (true or false — false is the operator-only negative
   *  signal); with no matching property it is omitted and the column stays NULL.
   *  `searchPosition` only when found. */
  searchFoundPage1?: boolean;
  searchPosition?: number;
  subjectOverride?: string;
  /** Checklist fields to tick at create time (the auto-tick "pass" set). */
  checklistTicks?: string[];
  /** Auto-tick evidence snapshot to persist (keyed by checklist field). */
  autoEvidence?: Record<string, EvidenceRecord>;
  /** P1-117: the due date the nightly drafted this report for. Written only
   *  when supplied; the manual and recipe drafts have none. */
  dueOn?: Date;
};

/** `YYYY-MM-DD`, the date shape every report date column stores. Re-exported
 *  because `report-fields.ts` re-exports it as part of this module's surface. */
export { ymd };

/**
 * The full field set for a new report row.
 *
 * `Delivery status` is set to "pending" at CREATION time, not at send time. This
 * matters for H4: if the send's stamp wrote "pending" after the webhook had
 * already written "delivered" (a race), the operator would see a regressed status.
 *
 * Optional values are OMITTED rather than written as null — the pre-GA behaviour,
 * where a blank cell means "fill this in by hand" and a written null would claim
 * the value was measured as absent.
 */
export function draftFields(input: DraftInput): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    "Report ID": input.reportId,
    Site: [input.siteId],
    "Report type": input.reportType,
    "Period start": ymd(input.periodStart),
    "Period end": ymd(input.periodEnd),
    "Completed on": ymd(input.completedOn),
    "Lighthouse — Performance": input.lighthouse.performance,
    "Lighthouse — Accessibility": input.lighthouse.accessibility,
    "Lighthouse — Best Practices": input.lighthouse.bestPractices,
    "Lighthouse — SEO": input.lighthouse.seo,
    "Delivery status": "pending",
  };
  if (input.lastTestedDate) fields["Last tested date"] = ymd(input.lastTestedDate);
  if (input.gaUsersCurrent !== undefined) fields["GA users (period)"] = input.gaUsersCurrent;
  if (input.gaUsersPrevious !== undefined) fields["GA users (prev period)"] = input.gaUsersPrevious;
  if (input.leadsCurrent !== undefined) fields["Leads (period)"] = input.leadsCurrent;
  if (input.leadsPrevious !== undefined) fields["Leads (prev period)"] = input.leadsPrevious;
  if (input.workDone) fields["Work done"] = JSON.stringify(input.workDone);
  if (input.searchFoundPage1 !== undefined) fields["Search found page 1"] = input.searchFoundPage1;
  if (input.searchPosition !== undefined) fields["Search position"] = input.searchPosition;
  if (input.period !== undefined) fields["Period"] = input.period;
  if (input.dueOn !== undefined) fields["Due on"] = ymd(input.dueOn);
  if (input.subjectOverride !== undefined) fields["Subject override"] = input.subjectOverride;
  // Auto-ticked checklist boxes + the evidence snapshot. The booleans are the same columns the
  // operator/dashboard toggle; the JSON is what the health gate reads (isHealthGateClear/gatingHealth)
  // and also drives the dashboard's green/amber badges.
  for (const field of input.checklistTicks ?? []) fields[field] = true;
  if (input.autoEvidence && Object.keys(input.autoEvidence).length > 0) {
    fields["Checklist auto-evidence"] = JSON.stringify(input.autoEvidence);
  }
  return fields;
}
