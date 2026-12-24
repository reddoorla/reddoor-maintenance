export type ReportType = "Maintenance" | "Testing" | "Launch" | "Announcement";

/** Recurrence pace. Mirrors `Frequency` in src/fleet/site-row.ts — inlined here so
 *  the base types stay free of a fleet-layer import. */
export type ReportFrequency = "None" | "Monthly" | "Quarterly" | "Yearly";
export type ReportCadence = { maintenance: ReportFrequency; testing: ReportFrequency };

export type LighthouseScores = {
  performance: number;
  accessibility: number;
  bestPractices: number;
  seo: number;
};

/** Scores as extracted from a single audit run for write-back. Unlike
 *  {@link LighthouseScores} (which the report/email path needs fully populated),
 *  a category is `null` when that run produced no score for it — e.g. Lighthouse
 *  errors the LCP audit (NO_LCP) and nulls the whole performance category. The
 *  write path persists `null` (clears the cell → dashboard "—") rather
 *  than a misleading 0 that reads as a real, catastrophic score. */
export type LighthouseScoreWriteback = {
  performance: number | null;
  accessibility: number | null;
  bestPractices: number | null;
  seo: number | null;
};

export type HeaderImage = {
  /** Stable filename, used as the CID inside the email and as the attachment name in Resend. */
  filename: string;
  /** Bytes of the image, fetched once before render+send. */
  bytes: Uint8Array;
  /** MIME, e.g. "image/jpeg". */
  contentType: string;
};

/** Everything the template needs to render one report email. */
export type ReportData = {
  siteName: string;
  siteUrl: string;
  reportType: ReportType;
  completedOn: Date;
  lighthouse: LighthouseScores;
  /** GA "Engaged visits" (`engagedSessions`, P1-73) for the last 30 complete days / the 30
   *  before; the `gaUsers*` names are the stored columns'. `undefined` = GA unavailable (not
   *  configured, no property ID, or fetch failed) — rendered as "—", distinct from a real 0.
   *  `| undefined` is explicit so callers can pass `undefined` under exactOptionalPropertyTypes. */
  gaUsersCurrent?: number | undefined;
  gaUsersPrevious?: number | undefined;
  /** P1-127: leads in the last 30 complete Pacific days and the 30 before. `undefined`
   *  = not read, and the LEADS block is left out; a real 0 renders. */
  leadsCurrent?: number | undefined;
  leadsPrevious?: number | undefined;
  /** R22, Maintenance-only: the work done in the report's period, and how often the site is
   *  reported on, which words the heading. Absent, or nothing to list: no block. */
  workDone?: import("./work-done.js").WorkDone | null | undefined;
  frequency?: ReportFrequency | undefined;
  /** Length in days of the GA "current" window (compared against the equal-length prior window).
   *  Drives the analytics trend label ("vs the previous N days"); omitted → the generic
   *  "last period". `| undefined` for exactOptionalPropertyTypes. */
  gaPeriodDays?: number | undefined;
  /** Site's rounded average Google position for its query, when on page 1 (from Search Console).
   *  `undefined` = not on page 1, not checked, or unconfigured — rendered as today's plain check. */
  searchPosition?: number | undefined;
  /** Stored with the report. No template shows it: the blurred-testing image it once sat
   *  beside went on 2026-11-25. */
  lastTestedDate: Date | null;
  /** Optional free-text rendered as a section above the footer. */
  commentary: string | null;
  /** Announcement-only: which recent-improvement callouts to render. Undefined for
   *  Maintenance/Testing/Launch → the section is absent. */
  improvements?: { resendForms?: boolean; svelte5?: boolean };
  /** Announcement-only: the client's go-forward pace, baked into each section's intro copy
   *  ("We do this every month."). A "None" pace omits that check section; undefined → neither. */
  cadence?: ReportCadence;
  /** The report's checklist evidence, keyed by checklist field. A row whose evidence is `n/a`
   *  is dropped from the client email (BACKLOG Operator decision 17), and Google Indexed also
   *  needs a `pass`. Omitted → every row but Google Indexed renders. `| undefined` for exactOptionalPropertyTypes. */
  checklistEvidence?: Record<string, import("./auto-tick.js").EvidenceRecord> | undefined;
  /** Maintenance-only: the Testing checklist fields the nightly automated tests passed when
   *  this email was built (`passedAutomatedTests`), shown at the end of the MAINTENANCE CHECKS
   *  list. Omitted → no Testing rows. `| undefined` for exactOptionalPropertyTypes. */
  automatedTestsPassed?: string[] | undefined;
  /** Resolved per-site copy (M6a). Omitted → the template falls back to DEFAULT_COPY. */
  copy?: import("./copy.js").ResolvedCopy;
  /** Used in the header `mj-image src`; the email attaches the bytes with this CID. */
  headerImageCid: string;
  /**
   * Header display dimensions (CSS px) and placeholder color. When all three are present,
   * the template renders the header with an explicit width/height (reserves the box, so the
   * email doesn't reflow when the image loads) and a `container-background-color` placeholder.
   * Absent (e.g. local preview), the header falls back to a bare `<mj-image>`.
   * Produced by `prepareHeaderImage` in the send path.
   */
  headerWidth?: number;
  headerHeight?: number;
  headerBgColor?: string;
};
