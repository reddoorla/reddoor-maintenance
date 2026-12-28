import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ReportType, LighthouseScores } from "./types.js";
import { renderReportHtml } from "./render.js";
import {
  analyticsHealthFields,
  searchConsoleLookupFields,
  siteSlug,
  type FieldSet,
} from "../fleet/site-fields.js";
import type { SearchConsoleOutcome } from "../fleet/search-console-evidence.js";
import { resolveCopy } from "./copy.js";
import type { WebsiteRow } from "../fleet/site-row.js";
import { searchEnrichment, type ReportRow } from "./report-fields.js";
import { emailDate } from "./report-row.js";
import { createReportDraft } from "./create-report.js";
import type { ReportMirror } from "./report-mirror.js";
import { headerCidFor } from "./preview-images.js";
import type { SiteMirror } from "../db/site-mirror.js";
import { queueDraft, type QueueOutcome } from "./queue.js";
import { autoTickChecklist } from "./auto-tick.js";
import { passedAutomatedTests } from "./automated-tests.js";
import { readGaConfig } from "./ga/config.js";
import { isForbidden, maskAddresses } from "./ga/failover.js";
import { searchEnrolled } from "./search-enrolled.js";
import { fetchReportVisits, measuredHostnames, REPORT_WINDOW_DAYS } from "./ga/client.js";
import { leadPeriods, LEADS_TIME_ZONE } from "./lead-periods.js";
import { reportWindows } from "./ga/window.js";
import type { WorkDone } from "./work-done.js";
import { fetchSearchPresence } from "./search/client.js";
import type { SearchPresence } from "./search/client.js";
import { generateHeaderImage } from "./header-image/index.js";
import type { GeneratedHeaderImage } from "./header-image/index.js";
import type { StoredHeaderImage } from "../db/header-images.js";

export type RefreshHeaderDeps = {
  generate?: (input: { url: string; slug?: string }) => Promise<GeneratedHeaderImage>;
  store?: (siteId: string, image: StoredHeaderImage) => Promise<void>;
};

async function storeHeaderPlateInTurso(siteId: string, image: StoredHeaderImage): Promise<void> {
  const [{ openDb, readDbConfig }, { storeHeaderImage }] = await Promise.all([
    import("../db/client.js"),
    import("../db/header-images.js"),
  ]);
  await storeHeaderImage(await openDb(readDbConfig()), siteId, image);
}

/**
 * Regenerate a site's Header image from its live homepage so the report ships a
 * current screenshot rather than one frozen whenever the image was last made by
 * hand. Sonder alone runs 16 reports a year, so a static header goes visibly
 * stale.
 *
 * BEST-EFFORT BY DESIGN — returns false and never throws. A capture or store
 * failure must not fail the draft: the stored image is still perfectly usable,
 * and the operator reviews the rendered preview before approving the send.
 */
export async function refreshHeaderImage(
  site: WebsiteRow,
  deps: RefreshHeaderDeps = {},
): Promise<boolean> {
  if (!site.url) return false;
  const generate = deps.generate ?? generateHeaderImage;
  const store = deps.store ?? storeHeaderPlateInTurso;
  try {
    const gen = await generate({ url: site.url, slug: siteSlug(site.name) });
    await store(site.id, {
      bytes: gen.bytes,
      filename: gen.filename,
      contentType: gen.contentType,
      generatedAt: new Date().toISOString(),
    });
    return true;
  } catch (err) {
    console.warn(
      `⚠ header-image refresh skipped for ${site.name}: ${
        err instanceof Error ? err.message : String(err)
      } — keeping the stored image`,
    );
    return false;
  }
}

export type DraftOptions = {
  /** Where to write the local preview HTML when `previewOnly`. Defaults to `reports/<slug>/draft.html`. */
  previewPath?: string;
  /** If true: render locally only, never touch a store. */
  previewOnly?: boolean;
  /** Whether to run the GA / Search Console enrichment fetches. Defaults to
   *  `!previewOnly`, i.e. the real drafting path enriches and a preview does not.
   *
   *  This exists because the preview flag once carried two unrelated meanings —
   *  "never write to a store" AND "perform no IO at all" — and only the first is
   *  what `previewOnly` actually asks for. Enrichment reads Google; it writes
   *  nothing, so there is no reason a preview cannot do it on request. Conflating
   *  the two made the preview path structurally incapable of ever producing an
   *  ANALYTICS section, which in turn made a CI job built to prove the GA secrets
   *  fail 100% of the time and report it as a credential outage (2026-08-12). Set
   *  this true to render a preview that exercises the credentials for real. */
  enrich?: boolean;
  /** UTC "YYYY-MM" recurrence key; falls back to periodEnd's month when omitted. */
  period?: string;
  /** P1-117: the due date the nightly drafts this report for, stored on the row
   *  so the send can hold an early approval until it. Omitted by the manual and
   *  recipe drafts, whose rows send at the next send as before. */
  dueOn?: Date;
  /** Id of an EXISTING (not-ready) row to COMPLETE in place rather than creating
   *  a new one. When set, we skip the create and only re-render → store the body
   *  → flip Draft ready on this row. Used by the --due re-draft path to finish a
   *  draft whose create succeeded but whose queue flag never landed (a crash
   *  mid-sequence wedged the period). */
  completeRowId?: string;
  /** The mapped ReportRow being completed, returned as `reportRow` from the
   *  complete path so callers keep the same shape they get on the create path. */
  existingRow?: ReportRow;
  /** Injected deps for the draft-time header refresh, or `false` to skip it
   *  entirely. Tests set `false` (or a stub) so a unit suite never launches a
   *  browser or resolves DNS. Production leaves it unset and gets the real thing. */
  refreshHeader?: RefreshHeaderDeps | false;
  /** #539 Phase 5: the Turso writer for everything this function writes — the
   *  created row, the rendered body, and the queue flag.
   *
   *  Deliberately NOT defaulted here. Defaulting would open a real libSQL handle
   *  from inside `draftReportForSite`, which every unit test calls — and on a
   *  machine with TURSO_* exported that means a test suite writing rows into
   *  production. The wiring lives at the composition roots (cli/commands/report.ts,
   *  recipes) where it is pinned by test, the same division `runFleetWriteBack`
   *  uses for the health mirror. */
  reportMirror?: ReportMirror;
  /** The read-only lead timestamps for a site (P1-127), used for the LEADS block
   *  when there is no `reportMirror`: a `--preview --enrich` run reads them here and
   *  writes nothing. A store's own `leadsForSite` wins when a store is wired. */
  leadsForSite?: (site: { id: string; url: string }) => Promise<readonly string[]>;
  /** #539 Phase 5: the Websites-row twin of `reportMirror`. Drafting stamps
   *  `Analytics soft-fail at` on the SITE row, which is a different Turso table
   *  and a different mirror. Injected for the same reason — see reportMirror. */
  siteMirror?: SiteMirror;
};

/** An enrichment fetch that *errored* (not one that was legitimately skipped
 *  because it isn't configured / the site lacks the inputs). Surfaced so a
 *  fleet-wide GA/Search outage is visible in a `--due` batch summary instead of
 *  hiding behind one easily-missed console.warn per site. */
export type SoftFailure = "ga" | "search";

export type DraftResult = {
  /** null when previewOnly. */
  reportRow: ReportRow | null;
  /** Path to the local preview file (only set when previewOnly). */
  htmlPath: string | null;
  /** Always present — the rendered HTML string. */
  html: string;
  /** Enrichment fetches that errored for this site (empty on success or skip). */
  softFailures: SoftFailure[];
  /** True when search enrichment fell back to the site name (no explicit `Search query`)
   *  AND that default matched nothing in Search Console — the signal that this site needs
   *  a hand-tuned brand query. Distinct from a soft-failure/outage: the fetch succeeded, it
   *  just found no data for the name. Requires a property to have RESOLVED — a site with no
   *  Search Console property at all raises `searchPropertyMissing` instead (a query change
   *  can't fix that, and prescribing one would silence the real problem). */
  searchDefaultMissed: boolean;
  /** True when NO Search Console property matched the site for any subject — a
   *  missing/unverified property or lost service-account access. Fires for BOTH explicit
   *  and name-default queries (unlike `searchDefaultMissed`), because no query can succeed
   *  without a property. Distinct from a soft-failure: the API worked, the property list
   *  just contained nothing for this site. */
  searchPropertyMissing: boolean;
  /** Whether the draft was placed in the approve queue. False when a higher-or-equal-tier
   *  report is already queued for the site (single-queue rule); null on the previewOnly path. */
  queued: boolean | null;
  /** Ids of lower-tier queued reports this draft superseded (un-queued). */
  supersededIds: string[];
};

/** The site row's four Lighthouse scores, or null when any is missing. The draft
 *  throws on null (`scoresFromWebsite`); a preview refresh keeps the stored ones. */
export function siteLighthouseScores(siteRow: WebsiteRow): LighthouseScores | null {
  const { pScore, rScore, bpScore, seoScore } = siteRow;
  if (pScore === null || rScore === null || bpScore === null || seoScore === null) return null;
  return { performance: pScore, accessibility: rScore, bestPractices: bpScore, seo: seoScore };
}

function scoresFromWebsite(siteRow: WebsiteRow): LighthouseScores {
  const scores = siteLighthouseScores(siteRow);
  if (!scores) {
    throw new Error(
      `Site '${siteRow.name}' is missing one or more Lighthouse scores on the Websites row (pScore, rScore, bpScore, seoScore). ` +
        `Run 'reddoor-maint audit lighthouse --write-back' from the site's checkout, then retry.`,
    );
  }
  return scores;
}

function daysAgo(today: Date, n: number): Date {
  // UTC accessors to stay TZ-consistent with `due.ts` (and avoid landing
  // `Period start` on a different calendar day than the operator
  // expects on late-night runs near a month boundary). See morning brief
  // 2026-05-29 (M1) for context.
  const out = new Date(today);
  out.setUTCDate(out.getUTCDate() - n);
  return out;
}

/**
 * Render and create a report draft for one site.
 *
 * No idempotency guard here — the recurrence guard lives in draftDueReports
 * (cli/commands/report.ts), keyed on reportPeriodKey(dueDate).  The manual
 * single-site path intentionally always drafts (an operator asking for a draft
 * gets one).  `findReportForPeriod` (create-report.ts) is the point lookup for
 * callers that need the same idempotency guarantee outside the CLI batch loop.
 */
export async function draftReportForSite(
  siteRow: WebsiteRow,
  reportType: ReportType,
  options: DraftOptions = {},
): Promise<DraftResult> {
  const scores = scoresFromWebsite(siteRow);

  // #646 step 4: Turso mints the report id and owns the row, so the report writer
  // is required on every path that creates or completes one — it is also what the
  // period derivation below reads through. Checked FIRST so a missing dependency
  // fails before a GA fetch and a full render, not after.
  const store = options.previewOnly ? null : (options.reportMirror ?? null);
  if (!options.previewOnly && !store) {
    throw new Error(
      "draftReportForSite: a reportMirror is required when previewOnly=false — " +
        "Turso owns the report row since #646 step 4, and the caller (a CLI command or " +
        "recipe) wires it at its composition root",
    );
  }

  const today = new Date();
  const slug = siteSlug(siteRow.name);

  const periodStart = store
    ? await derivePeriodStart(store, siteRow, reportType, today)
    : daysAgo(today, 30);

  const periodEnd = today;
  const completedOn = today;
  // "Last Tested" on the Maintenance email is the REAL timestamp of the most recent automated
  // Lighthouse audit — stamped live on the Websites row (`Last lighthouse audit at`) by
  // `audit lighthouse --write-back` every time the scores refresh. It is deliberately NOT
  // the `testing day` field: that's the recurrence anchor consumed by due.ts and is hand-set, so
  // it goes stale. Reading the audit timestamp keeps the date current with no manual upkeep.
  const lastTestedDate =
    reportType === "Maintenance" && siteRow.lastLighthouseAuditAt
      ? new Date(siteRow.lastLighthouseAuditAt)
      : null;

  // GA enrichment. Soft-fail: any GA problem leaves the numbers null so
  // the draft still proceeds (operator fills them manually) — GA is an enhancement, not a
  // gate. Rendered with the fetched numbers so the review HTML matches the stored fields.
  // An *error* (vs a legitimate not-configured skip) is recorded in softFailures so the
  // caller can surface a fleet-wide outage in the batch summary.
  const shouldEnrich = options.enrich ?? !options.previewOnly;
  const gaResult = shouldEnrich ? await fetchGaVisits(siteRow, today) : NO_ENRICHMENT;
  const searchResult = shouldEnrich
    ? await fetchSearch(siteRow, periodStart, periodEnd)
    : // No-IO render path: nothing was attempted, so this is not an environment gap
      // (`notConfigured` would wrongly tell the operator to go wire a secret).
      {
        ...NO_ENRICHMENT,
        defaultQueryMissed: false,
        propertyMissing: false,
        notConfigured: false,
        lookup: null,
      };
  const gaUsers = gaResult.value;
  const search = searchResult.value;
  // P1-127: leads in the same two windows, from the submissions table. Soft-fails
  // to no LEADS block, like GA. Only the maintenance template (Maintenance and
  // Testing) renders the block.
  const readLeads = store?.leadsForSite ?? options.leadsForSite;
  const leads =
    shouldEnrich && readLeads && (reportType === "Maintenance" || reportType === "Testing")
      ? await measureLeads(siteRow, () => readLeads(siteRow), today)
      : null;
  // R22: counted once here, over this report's own period less its draft day (the mirror moves
  // both ends back one), and stored on the row.
  const workDone =
    reportType === "Maintenance" && !options.completeRowId && store?.workDoneForSite
      ? await softWorkDone(siteRow, () =>
          store.workDoneForSite!(siteRow.id, periodStart, periodEnd),
        )
      : (options.existingRow?.workDone ?? null);
  const softFailures: SoftFailure[] = [
    ...(gaResult.softFailed ? (["ga"] as const) : []),
    ...(searchResult.softFailed ? (["search"] as const) : []),
  ];

  // Header-image refresh (real path only). Regenerated BEFORE the render so the
  // preview the operator approves carries the same screenshot the client will
  // receive — the send reads this plate from Turso. The preview path must not
  // launch a browser or write to production. `refreshHeader: false` is the second
  // gate, for suites that run the real path and would otherwise pay a real
  // chromium launch per case. Production leaves it unset and gets the real
  // refresh. Best-effort — see refreshHeaderImage.
  //
  // P1-117: the plate is site-wide, and the send reads it at send time. While an
  // approved report for this site waits to send (up to a week, when approved
  // before its due date), the plate it was approved with is the one it must ship
  // with, so no draft for the site replaces it until that report is sent,
  // withdrawn or unapproved.
  if (!options.previewOnly && options.refreshHeader !== false) {
    await refreshHeaderUnlessHeld(siteRow, store!, options.refreshHeader ?? {});
  }

  // Auto-tick the checklist boxes the system can prove (Phase 1: Google Indexed via the
  // inline search signal). Fail-safe lives in autoTickChecklist: only `pass` entries are ticked;
  // the evidence snapshot drives the dashboard's green/amber badges and drops `n/a` rows, and a
  // Google Indexed that is not a pass, from the rendered body. The operator's approve gate and per-box override are unchanged.
  const evidence = autoTickChecklist(siteRow, reportType, completedOn, { search: searchResult });
  const autoEvidence = Object.fromEntries(evidence);

  const cidName = headerCidFor(siteRow.name);
  const { html } = await renderReportHtml({
    siteName: siteRow.name,
    siteUrl: siteRow.url,
    reportType,
    // P1-117: dated as the send will date it (`emailDate`). The completing path
    // reads the row's due date, which the nightly stamps first.
    completedOn:
      options.dueOn ?? (options.existingRow ? emailDate(options.existingRow) : completedOn),
    lighthouse: scores,
    gaUsersCurrent: gaUsers?.current,
    gaUsersPrevious: gaUsers?.previous,
    gaPeriodDays: REPORT_WINDOW_DAYS,
    ...(leads ? { leadsCurrent: leads.current, leadsPrevious: leads.previous } : {}),
    searchPosition: search?.foundOnPage1 ? (search.position ?? undefined) : undefined,
    lastTestedDate,
    commentary: null,
    // The stored body (the cockpit preview) shows today's nightly results; the send re-reads them.
    ...(reportType === "Maintenance"
      ? {
          automatedTestsPassed: passedAutomatedTests(siteRow, completedOn),
          workDone,
        }
      : {}),
    // Completing a half-made row re-stores ITS body, so render with the evidence that row holds:
    // the send re-renders from the row, and the preview must drop the rows the send will.
    checklistEvidence: options.completeRowId
      ? (options.existingRow?.autoEvidence ?? undefined)
      : autoEvidence,
    copy: resolveCopy(siteRow),
    headerImageCid: cidName,
  });

  if (options.previewOnly) {
    const path = options.previewPath ?? `reports/${slug}/draft.html`;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, html, "utf-8");
    return {
      reportRow: null,
      htmlPath: path,
      html,
      softFailures,
      searchDefaultMissed: searchResult.defaultQueryMissed,
      searchPropertyMissing: searchResult.propertyMissing,
      queued: null,
      supersededIds: [],
    };
  }

  // Record this site's GA/Search enrichment health for the per-site analytics-failure
  // signal (cockpit/digest). Only when analytics is configured for THIS site — set the
  // timestamp on a soft-fail, clear it (null) on a clean enrichment so the signal
  // self-heals.
  // Best-effort: a stamp is re-derived on every draft, so a lost one costs a
  // period's signal, not the draft the operator is waiting on.
  if (readGaConfig() !== null && analyticsEnrolled(siteRow)) {
    const at = softFailures.length > 0 ? today.toISOString() : null;
    try {
      await options.siteMirror?.health(siteRow.id, {
        ...analyticsHealthFields(at),
        ...lookupFields(searchResult, today),
      });
    } catch (e) {
      console.warn(
        `⚠ analytics-health Turso mirror failed for ${siteRow.name}: ${(e as Error).message}`,
      );
    }
  }

  // "Finish an existing row" path (the --due re-draft wedge fix). When the caller
  // hands us a row that was created but never made Draft-ready — a crash between
  // the create and the queue flag leaves exactly this — we DON'T create again
  // (that would duplicate the period). We re-store the rendered body and queue the
  // EXISTING row, completing the half-made draft in place. The row's other fields
  // (scores, period, dates) were already written at create time; the only pieces a
  // crash drops are the body + the ready flag.
  if (options.completeRowId) {
    const outcome = await storeAndQueueDraft(
      { id: options.completeRowId, siteId: siteRow.id, reportType },
      html,
      store!,
    );
    return {
      reportRow: options.existingRow ?? null,
      htmlPath: null,
      html,
      softFailures,
      searchDefaultMissed: searchResult.defaultQueryMissed,
      searchPropertyMissing: searchResult.propertyMissing,
      queued: outcome.queued,
      supersededIds: outcome.supersededIds,
    };
  }

  const checklistTicks = [...evidence.entries()]
    .filter(([, e]) => e.result === "pass")
    .map(([field]) => field);

  const reportId = `${siteRow.name} — ${reportType} — ${periodEnd.toISOString().slice(0, 10)}`;
  // #646 step 4: the row is MINTED and written in Turso (`report_<ULID>`).
  const created = await createReportDraft(
    {
      reportId,
      siteId: siteRow.id,
      reportType,
      period: options.period ?? periodEnd.toISOString().slice(0, 7),
      periodStart,
      periodEnd,
      completedOn,
      lighthouse: scores,
      lastTestedDate,
      ...(gaUsers ? { gaUsersCurrent: gaUsers.current, gaUsersPrevious: gaUsers.previous } : {}),
      ...(leads ? { leadsCurrent: leads.current, leadsPrevious: leads.previous } : {}),
      ...(workDone ? { workDone } : {}),
      ...searchEnrichment(search),
      checklistTicks,
      autoEvidence,
      ...(options.dueOn ? { dueOn: options.dueOn } : {}),
    },
    { create: store!.create },
  );

  const outcome = await storeAndQueueDraft(
    { id: created.id, siteId: siteRow.id, reportType },
    html,
    store!,
  );

  return {
    reportRow: created,
    htmlPath: null,
    html,
    softFailures,
    searchDefaultMissed: searchResult.defaultQueryMissed,
    searchPropertyMissing: searchResult.propertyMissing,
    queued: outcome.queued,
    supersededIds: outcome.supersededIds,
  };
}

/** R22: a failed read drafts the report without the block. */
async function softWorkDone(
  site: WebsiteRow,
  read: () => Promise<WorkDone>,
): Promise<WorkDone | null> {
  try {
    return await read();
  } catch (e) {
    console.warn(`⚠ work-done count failed for ${site.name}: ${(e as Error).message}`);
    return null;
  }
}

/** Approved, queued and waiting to send: what freezes the site's header plate.
 *  A row that is not draft-ready never sends, so it holds nothing. */
function isApprovedUnsent(r: ReportRow): boolean {
  return r.approvedToSend && r.draftReady && r.sentAt === null && r.withdrawnAt === null;
}

/**
 * P1-117: the plate is site-wide, and the send reads it at send time. While an
 * approved report for the site waits to send (up to a week, when approved before
 * its due date), the plate it was approved with is the one it must ship with, so
 * a draft or an announcement for the site keeps the stored plate until that
 * report is sent, withdrawn or unapproved. `header-image --write-back` is the
 * operator replacing the plate on purpose, and is not held. Best-effort like the
 * refresh: a failed read keeps the stored plate. Returns whether it refreshed.
 */
export async function refreshHeaderUnlessHeld(
  site: WebsiteRow,
  store: Pick<ReportMirror, "forSite">,
  deps: RefreshHeaderDeps = {},
): Promise<boolean> {
  let holding: ReportRow | undefined;
  try {
    holding = (await store.forSite(site.id)).find(isApprovedUnsent);
  } catch (e) {
    console.warn(
      `⚠ header-image refresh skipped for ${site.name}: could not check for an approved report (${(e as Error).message}) — keeping the stored image`,
    );
    return false;
  }
  if (holding) {
    console.log(
      `• header image kept for ${site.name}: ${holding.reportId} is approved and not yet sent`,
    );
    return false;
  }
  return refreshHeaderImage(site, deps);
}

/** Store the rendered HTML on the report row, then queue it (Draft ready + the
 *  single-queue reconciliation), so both the create path and the "complete a
 *  half-made row" path share the identical, re-runnable step. Storing the row
 *  without the body leaves a visible draft whose preview answers "No rendered
 *  body stored". */
async function storeAndQueueDraft(
  report: { id: string; siteId: string; reportType: ReportType },
  html: string,
  store: ReportMirror,
): Promise<QueueOutcome> {
  const previewHeader = store.previewHeader
    ? await store.previewHeader(report.siteId, report.reportType)
    : null;
  await store.body(report.id, html, previewHeader);
  return queueDraft(report, store);
}

/** Result of an enrichment fetch: the value (null if unavailable) plus whether
 *  it errored (`softFailed`) as opposed to being legitimately not-configured. */
type Enrichment<T> = { value: T | null; softFailed: boolean };
/** A not-configured / skipped enrichment — null value, not a soft-failure. */
const NO_ENRICHMENT: Enrichment<never> = { value: null, softFailed: false };

/**
 * Fetch the report's GA "Engaged visits" ({@link fetchReportVisits}: engaged sessions over
 * the 30 days that ended the day before yesterday in the property's timezone, and the 30
 * before), soft-failing
 * to null. The window is fixed, not the report's period: the email says "vs the previous
 * 30 days" whatever the cadence (P1-73). Returns a null value (no enrichment)
 * when GA isn't configured (`GA_SUBJECT` unset) or the site has no GA4 property ID — those are
 * legitimate skips, `softFailed: false`. When the GA API errors it logs a one-line warning and
 * returns `softFailed: true`. Never throws, so a GA problem can never block a draft; the
 * operator can always enter the numbers by hand.
 */
export async function fetchGaVisits(
  siteRow: WebsiteRow,
  now: Date,
): Promise<Enrichment<{ current: number; previous: number }>> {
  const cfg = readGaConfig();
  if (!cfg || !siteRow.ga4PropertyId) return NO_ENRICHMENT;
  try {
    const value = await fetchReportVisits(
      {
        propertyId: siteRow.ga4PropertyId,
        subjects: cfg.subjects,
        keyPath: cfg.keyPath,
        hostnames: measuredHostnames(siteRow.url),
      },
      now,
    );
    return { value, softFailed: false };
  } catch (e) {
    console.warn(`⚠ GA skipped for ${siteRow.name}: ${maskAddresses((e as Error).message)}`);
    return { value: null, softFailed: true };
  }
}

/**
 * P1-127: a site's leads in the report's two 30-day windows ({@link reportWindows}: the
 * 30 Pacific days that ended the day before yesterday, and the 30 before), from
 * `read` (the site's lead timestamps). Never throws: a failed read logs one line
 * and returns null, and the report goes out without its LEADS block.
 */
export async function measureLeads(
  siteRow: WebsiteRow,
  read: () => Promise<readonly string[]>,
  now: Date,
): Promise<{ current: number; previous: number } | null> {
  try {
    const p = leadPeriods(await read(), now, reportWindows(now, LEADS_TIME_ZONE));
    return { current: p.last30, previous: p.prior30 };
  } catch (e) {
    console.warn(`⚠ leads skipped for ${siteRow.name}: ${(e as Error).message}`);
    return null;
  }
}

/** A search enrichment, plus the two distinct miss flags (see `fetchSearch` /
 *  `DraftResult.searchDefaultMissed` / `DraftResult.searchPropertyMissing`) and the
 *  environment-gap flag `notConfigured`. */
type SearchEnrichment = Enrichment<SearchPresence> & {
  /** Google refused every configured account (see `AutoTickSignals`). */
  denied?: boolean;
  defaultQueryMissed: boolean;
  propertyMissing: boolean;
  /** True when the site IS analytics-enrolled but this environment has no GA/SC
   *  credentials (`GA_SUBJECT` unset) — so the check could not run at all. Distinct
   *  from the un-enrolled skip (nothing to measure) and from a soft-fail (the API
   *  errored). See {@link fetchSearch}. */
  notConfigured: boolean;
  /** What the lookup resolved (#943), or null when it did not run (not enrolled,
   *  opted out, no credentials). Persisted per site by the draft and announce. */
  lookup: { outcome: SearchConsoleOutcome; property: string | null } | null;
};

/** The #943 Search Console cells for one enrichment, or none when the lookup did
 *  not run, so an environment without credentials never erases the evidence. */
export function lookupFields(search: Pick<SearchEnrichment, "lookup">, at: Date): FieldSet {
  return search.lookup
    ? searchConsoleLookupFields({ ...search.lookup, checkedAt: at.toISOString() })
    : {};
}

export { searchEnrolled };

export function analyticsEnrolled(row: WebsiteRow): boolean {
  return Boolean(row.ga4PropertyId) || searchEnrolled(row);
}

/**
 * Fetch the site's Google search presence for the period, soft-failing to null. Runs whenever
 * GA/SA is configured (`readGaConfig()` non-null — search shares the SA credentials) AND the
 * site is search-enrolled ({@link searchEnrolled}: a `ga4PropertyId`, an explicit
 * `searchQuery` or a recorded `searchConsoleProperty`, and no "no search console" opt-out);
 * otherwise a legitimate skip (null value, `softFailed: false`). The brand query defaults to the site NAME
 * when no explicit `searchQuery` is set (whitespace-only counts as unset) — so brand presence is
 * tracked automatically, and the operator only hand-tunes the handful of sites the name misses.
 *
 * `propertyMissing` is true when NO Search Console property matched the site for any subject
 * (missing/unverified property or lost SA access) — flagged for BOTH explicit and name-default
 * queries, because no query can fix a missing property. Pre-split, this case was folded into
 * `defaultQueryMissed`, whose "set an explicit Search query" remedy would permanently SILENCE
 * it (an explicit query that finds nothing is by design never flagged).
 *
 * `defaultQueryMissed` is true ONLY when a property resolved, the site-name default was used,
 * AND Search Console returned no data for it (`position === null`) — the signal to set an
 * explicit `Search query`. It is false for an explicit query (even one that finds nothing —
 * that's a valid measurement), a default that does find a position, the not-enrolled skip,
 * and the errored soft-fail path.
 *
 * `notConfigured` splits the old single skip in two. An un-enrolled site is a true skip —
 * there is nothing to measure, and the check reads unknown. But an ENROLLED site in an
 * environment with no credentials is an environment gap: the check was supposed to run and
 * couldn't. Collapsing the two made a credential-less run (exactly what the daily-reports
 * workflow was) indistinguishable from "this site opted out", so the Google Indexed row
 * silently vanished from every drafted report instead of saying why.
 *
 * When the Search Console API errors it logs a one-line warning and returns `softFailed: true`.
 * Never throws, so a search problem never blocks a draft; the send waits on the evidence.
 *
 * `quiet` drops the three ⚑ advice lines (no credentials, no property, default query
 * missed) for a caller that reports the outcome itself: `search-console-recheck` prints
 * its own line per site, and its no-property control is meant to match nothing (#1340).
 * The ⚠ soft-fail line still prints, because it carries the error and the outcome does not.
 */
export async function fetchSearch(
  siteRow: WebsiteRow,
  periodStart: Date,
  periodEnd: Date,
  opts: { quiet?: boolean } = {},
): Promise<SearchEnrichment> {
  const cfg = readGaConfig();
  const enrolled = searchEnrolled(siteRow);
  if (!cfg || !enrolled) {
    const notConfigured = enrolled && !cfg;
    if (notConfigured && !opts.quiet) {
      console.warn(
        `⚑ Search: no GA/Search Console credentials in this environment (GA_SUBJECT unset) — the Google Indexed check could not run for ${siteRow.name}.`,
      );
    }
    return {
      ...NO_ENRICHMENT,
      defaultQueryMissed: false,
      propertyMissing: false,
      notConfigured,
      lookup: null,
    };
  }
  const explicit = siteRow.searchQuery?.trim();
  const query = explicit || siteRow.name;
  const usedDefault = !explicit;
  try {
    const value = await fetchSearchPresence(
      {
        keyPath: cfg.keyPath,
        subjects: cfg.subjects,
        property: siteRow.searchConsoleProperty ?? undefined,
        host: siteRow.url,
        query,
        inspectUrl: siteRow.url,
      },
      periodStart,
      periodEnd,
    );
    const propertyMissing = !value.propertyFound;
    if (propertyMissing && !opts.quiet) {
      console.warn(
        `⚑ Search: no Search Console property matched ${siteRow.url} for ${siteRow.name} — verify the domain property exists and the service account has access. (A "Search query" change cannot fix this.)`,
      );
    }
    const defaultQueryMissed = value.propertyFound && usedDefault && value.position === null;
    if (defaultQueryMissed && !opts.quiet) {
      console.warn(
        `⚑ Search: site-name default "${query}" found no Search Console data for ${siteRow.name} — set an explicit search query on the site to track brand presence.`,
      );
    }
    return {
      value,
      softFailed: false,
      defaultQueryMissed,
      propertyMissing,
      notConfigured: false,
      lookup: propertyMissing
        ? { outcome: "no-property", property: null }
        : { outcome: "resolved", property: value.property ?? null },
    };
  } catch (e) {
    console.warn(
      `⚠ Search presence skipped for ${siteRow.name}: ${maskAddresses((e as Error).message)}`,
    );
    return {
      value: null,
      softFailed: true,
      denied: isForbidden(e),
      defaultQueryMissed: false,
      propertyMissing: false,
      notConfigured: false,
      lookup: { outcome: "soft-fail", property: null },
    };
  }
}

/** The half-open period's start: the day after this site's last report of the same
 *  type ended, or 30 days ago when it has none. A withdrawn report (P1-28) was never
 *  sent, so its period is not counted as covered.
 *
 *  #646 step 4: read from TURSO (`store.forSite`). */
async function derivePeriodStart(
  store: ReportMirror,
  siteRow: WebsiteRow,
  reportType: ReportType,
  today: Date,
): Promise<Date> {
  const prior = await store.forSite(siteRow.id);
  const sameType = prior
    .filter((r) => r.reportType === reportType && r.periodEnd && r.withdrawnAt === null)
    .map((r) => r.periodEnd!)
    .sort();
  const latest = sameType[sameType.length - 1];
  if (!latest) return daysAgo(today, 30);
  // Half-open periods. The prior report's Search window is inclusive of its
  // periodEnd, so starting this report on the *same* day double-counts that
  // boundary day across two consecutive reports. Start the next day instead. (GA
  // no longer reads the period: it counts a fixed 30-day window, P1-73.) UTC to stay TZ-consistent with daysAgo.
  const start = new Date(latest);
  start.setUTCDate(start.getUTCDate() + 1);
  return start;
}
