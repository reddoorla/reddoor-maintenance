import { nextDueDatesFields, siteSlug, type WebsiteRow } from "../../fleet/site-fields.js";
import type { ReportRow } from "../../reports/report-fields.js";
import { redatedBy, redatedMove } from "../../reports/report-row.js";
import {
  cycleBase,
  dueFromReportDay,
  findDueReports,
  heldUntilDue,
  nextDueDate,
  nextDueDates,
  reportPeriodKey,
} from "../../reports/due.js";
import { analyticsEnrolled, draftReportForSite } from "../../reports/draft.js";
import { reportTier } from "../../reports/queue.js";
import { readGaConfig } from "../../reports/ga/config.js";
import {
  assessAnalyticsAlert,
  composeAnalyticsAlertEmail,
  type AnalyticsRunHealth,
} from "../../alerts/analytics-health.js";
import type { ReportType } from "../../reports/types.js";
import type { ScheduleMirror } from "../../audits/health-mirror.js";
import type { ReportMirror } from "../../reports/report-mirror.js";
import type { SiteMirror } from "../../db/site-mirror.js";
import type { Db } from "../../db/client.js";
import type { RedatedMark } from "../../db/fleet-state.js";
import type { RerenderDeps } from "../../reports/send/rerender.js";
import { operatorEmail } from "../../util/operator.js";
import { lazyFleetDb } from "../../db/lazy-fleet-db.js";
import { ymd } from "../../util/date.js";
import { resolveDashboardBaseUrl } from "../../dashboard/handler-helpers.js";

export type ReportCommandOptions = {
  due?: boolean;
  preview?: boolean;
  enrich?: boolean;
  sendReady?: boolean;
  digest?: boolean;
  rerender?: string;
  /** P1-33(c): email the operator alone the [TEST] render of one report. */
  testSend?: string;
  /** P1-33(c): record the operator's verdict on one test send; the verdict is
   *  the positional argument (`clean`, or what was wrong). */
  testVerdict?: string;
  /** P1-33(c): print the clean-send streak from `report_test_sends`. */
  testStreak?: boolean | string;
  type?: string;
  cwd?: string;
  /** Every positional word cac parsed (`cli.args`). The `[site]` argument keeps
   *  only the first, so an unquoted `--test-verdict ts_x header is broken` would
   *  record "header"; the test modes refuse more than one word instead. */
  positionals?: string[];
  /** The words after a bare `--`, which cac keeps out of the positionals. */
  "--"?: string[];
  /** Never accepted: present only so `--test-send` can refuse it by name. cac
   *  already rejects these as unknown options; this guards direct callers of
   *  `runReportCommand`, which bypass the parser. */
  to?: unknown;
  cc?: unknown;
  bcc?: unknown;
};

/**
 * Summary line for a drafted report, reflecting the single-queue outcome. `queued === false`
 * means a higher-or-equal-tier report was already pending for the site, so this draft was
 * created but deliberately left OUT of the approve queue. A non-empty `supersededIds` means it
 * un-queued that many lower-tier drafts. `null` is the previewOnly path (no queue).
 */
function draftLine(
  reportId: string | undefined,
  queued: boolean | null,
  supersededIds: string[],
  verb = "drafted",
): string {
  const id = reportId ?? "(unknown)";
  if (queued === false) {
    return `• ${verb} but NOT queued: ${id} — a higher-or-equal-tier report is already pending approval`;
  }
  const sup =
    supersededIds.length > 0
      ? ` (superseded ${supersededIds.length} lower-tier draft${supersededIds.length > 1 ? "s" : ""})`
      : "";
  return `✓ ${verb}: ${id}${sup}`;
}

/**
 * Parse the single-site `--type` flag. Only Maintenance and Testing are draftable
 * this way — Launch has the `launch <site>` command and Announcement has
 * `announce <site>`, each with its own purpose-built flow. Case-insensitive;
 * defaults to Maintenance (the historical single-site behaviour). Throws an
 * exitCode-2 usage error on anything else. PURE.
 */
export function parseSingleSiteReportType(raw: string | undefined): ReportType {
  if (raw === undefined || raw.trim() === "") return "Maintenance";
  const norm = raw.trim().toLowerCase();
  if (norm === "maintenance") return "Maintenance";
  if (norm === "testing") return "Testing";
  const hint =
    norm === "launch"
      ? " — use the `launch <site>` command"
      : norm === "announcement"
        ? " — use the `announce <site>` command"
        : "";
  throw Object.assign(
    new Error(`--type must be Maintenance or Testing (got ${JSON.stringify(raw)})${hint}`),
    { exitCode: 2 },
  );
}

/** Dashboard origin for digest /s/<slug> links: the same resolver the cockpit
 *  and its sign-in use, so the two cannot name different hosts. */
function dashboardBaseUrl(): string {
  return resolveDashboardBaseUrl(process.env.DASHBOARD_BASE_URL);
}

export async function runReportCommand(
  slug: string | undefined,
  opts: ReportCommandOptions,
): Promise<{ output: string; code: number }> {
  if (opts.testSend !== undefined || opts.testVerdict !== undefined || opts.testStreak) {
    return runTestCommand(slug, opts);
  }

  // A fleet mode reads none of --preview, --enrich, --type or a <slug>, so
  // `report --send-ready --preview` would send for real. Refused before any
  // store opens. Two fleet modes together keep their precedence (--digest
  // before --due is pinned on purpose in tests/cli/report-digest.test.ts).
  const fleetFlags = [
    opts.digest ? "--digest" : null,
    opts.sendReady ? "--send-ready" : null,
    opts.rerender !== undefined ? "--rerender" : null,
    opts.due ? "--due" : null,
  ].filter((flag): flag is string => flag !== null);
  if (fleetFlags.length > 0) {
    const named = fleetFlags.join(" and ");
    if (opts.preview || opts.enrich || opts.type !== undefined) {
      usage(
        `--preview, --enrich and --type apply only to a single-site draft (report <slug>); ${named} would ignore them, so this is refused`,
      );
    }
    if (slug) {
      usage(`${named} takes no <slug> (got '${slug}')`);
    }
  }

  if (opts.digest) {
    const { runDigest } = await import("../../reports/digest.js");
    // #646 step 4: the digest's two datasets come from Turso. ONE connection for
    // both reads, opened here (the command is the composition root) and closed
    // when the run is done. Opened LAZILY, on the first read: a run that never
    // reads (a routing test, a caller that fails earlier) must not need a database.
    const { listSites, listAllReports } = await import("../../db/fleet-state.js");
    const fleetDb = lazyFleetDb();
    try {
      return await runDigest({
        baseUrl: dashboardBaseUrl(),
        roster: async () => listSites(await fleetDb.get()),
        allReports: async () => listAllReports(await fleetDb.get()),
        latestDeps: async () => {
          const { readLatestDeps } = await import("../../fleet-daily/read.js");
          return readLatestDeps(await fleetDb.get());
        },
      });
    } finally {
      await fleetDb.close();
    }
  }

  if (opts.sendReady) {
    const { sendApprovedReports } = await import("../../reports/send/orchestrate.js");
    // #539 Phase 5: a Launch send flips Status + stamps `Launched at` on the
    // Websites row; #643 retired the hourly sync, so these mirrors are the ONLY
    // way either write reaches Turso.
    const { makeSiteMirror } = await import("../../db/site-mirror.js");
    const { mirrorWrite } = await import("../../db/mirror-write.js");
    const { openDb, readDbConfig } = await import("../../db/client.js");
    const {
      stampReportSent,
      listSendableReports,
      listApprovedUnqueuedReports,
      listSites,
      listAllReports,
      getReportById,
      approveUnattended,
      takeBackUnattended,
      claimReportForSend,
      releaseSendClaim,
    } = await import("../../db/fleet-state.js");
    const { loadHeaderImage } = await import("../../db/header-images.js");
    const { approveCleanReports } = await import("../../reports/unattended.js");
    const { rerenderReport } = await import("../../reports/send/rerender.js");
    // #646 step 4: the queue, the roster and the header plate all come from Turso,
    // over ONE connection opened on the first of those reads and closed when the
    // run ends.
    type FleetDb = Awaited<ReturnType<typeof openDb>>;
    // Held in an object rather than a `let`: the only assignment happens inside the
    // closure below, and TypeScript's flow analysis then narrows the variable to
    // `null` for the `finally` that has to close it.
    const held: { db: FleetDb | null } = { db: null };
    const getFleetDb = async (): Promise<FleetDb> => (held.db ??= await openDb(readDbConfig()));
    try {
      return await sendApprovedReports({
        approveUnattended: async (now) => {
          const db = await getFleetDb();
          // Evidence, scores and the body only. The send step holds no Google
          // credentials, and leads refreshed without GA would cover other days than it.
          const {
            measureSearch: _s,
            measureVisits: _v,
            measureLeads: _l,
            ...refreshDeps
          } = await bindRerender(db);
          return approveCleanReports(
            {
              takeBack: (id) => takeBackUnattended(db, id),
              roster: () => listSites(db),
              allReports: () => listAllReports(db),
              refresh: async (id) => (await rerenderReport(refreshDeps, id)).status,
              getReport: (id) => getReportById(db, id),
              approve: (id, dueOn, at) => approveUnattended(db, id, dueOn, at),
            },
            now,
          );
        },
        sendable: async () => listSendableReports(await getFleetDb()),
        approvedUnqueued: async () => listApprovedUnqueuedReports(await getFleetDb()),
        roster: async () => listSites(await getFleetDb()),
        loadHeaderPlate: async (siteId) =>
          (await loadHeaderImage(await getFleetDb(), siteId))?.bytes ?? null,
        siteMirror: await makeSiteMirror(),
        // The sent stamp, routed through mirrorWrite: a failed write throws and
        // the send loop reds the run. The 409
        // replay path has no message id, so the stamp omits it there. The row
        // count is handed through (#647): a stamp for a report row Turso never
        // held is `missed`, not a green no-op.
        reportSentMirror: (reportId, sentAt, messageId, sentHeader) =>
          mirrorWrite(`stamp-sent ${reportId}`, async () => {
            const db = await openDb(readDbConfig());
            return stampReportSent(db, reportId, sentAt.toISOString(), messageId, sentHeader);
          }),
        claimForSend: async (reportId, approvedAt, at) =>
          claimReportForSend(await getFleetDb(), reportId, approvedAt, at),
        releaseSendClaim: async (reportId) => releaseSendClaim(await getFleetDb(), reportId),
      });
    } finally {
      if (held.db) await held.db.destroy();
    }
  }

  // Refresh ONE unsent report's stored body so the console preview reflects
  // commentary edited after drafting. Runs here rather than in a Netlify
  // function because rendering needs sharp — see rerender.ts.
  if (opts.rerender) {
    const { rerenderReport, formatRerenderResult } = await import("../../reports/send/rerender.js");
    const { openDb, readDbConfig } = await import("../../db/client.js");
    const db = await openDb(readDbConfig());
    const result = await rerenderReport(await bindRerender(db), opts.rerender);
    // Exit 1 on anything but a render, so a dispatched run that refused is RED
    // rather than a green run that silently changed nothing.
    return { output: formatRerenderResult(result), code: result.status === "rendered" ? 0 : 1 };
  }

  if (opts.due) {
    return runDueDraft();
  }

  if (slug) {
    // Validate the type BEFORE any store access so a bad --type fails fast (and
    // without needing credentials).
    const reportType = parseSingleSiteReportType(opts.type);
    return runSingleSiteDraft(slug, {
      previewOnly: Boolean(opts.preview),
      enrich: Boolean(opts.enrich),
      reportType,
    });
  }

  throw Object.assign(
    new Error(
      "Usage: reddoor-maint report [<slug>] [--type <Maintenance|Testing>] [--due] [--preview] [--enrich] [--send-ready] [--digest] [--rerender <reportId>]",
    ),
    {
      exitCode: 2,
    },
  );
}

function usage(message: string): never {
  throw Object.assign(new Error(message), { exitCode: 2 });
}

/** `--test-send`, `--test-verdict` and `--test-streak` (P1-33(c)). Checked
 *  before any store opens, so a refused invocation needs no credentials. */
async function runTestCommand(
  positional: string | undefined,
  opts: ReportCommandOptions,
): Promise<{ output: string; code: number }> {
  const modes = [
    opts.testSend !== undefined,
    opts.testVerdict !== undefined,
    Boolean(opts.testStreak),
  ];
  const others = [
    opts.due,
    opts.sendReady,
    opts.digest,
    opts.rerender !== undefined,
    opts.preview,
    opts.enrich,
    opts.type !== undefined,
  ];
  if (modes.filter(Boolean).length > 1 || others.some(Boolean)) {
    usage("--test-send, --test-verdict and --test-streak each run alone");
  }
  const afterDashes = opts["--"] ?? [];
  const words = [...(opts.positionals ?? []), ...afterDashes];
  if (words.length > 1 || afterDashes.length > 0) {
    usage(
      `got ${words.length} word${words.length === 1 ? "" : "s"} (${words.join(" ")}): ` +
        `quote a verdict and leave out any bare --, ` +
        `e.g. report --test-verdict <sendId> "header is broken"`,
    );
  }
  for (const flag of ["to", "cc", "bcc"] as const) {
    if (opts[flag] !== undefined) {
      usage(`--${flag} is refused: a test send goes to operatorEmail() and nobody else`);
    }
  }

  const { openDb, readDbConfig } = await import("../../db/client.js");
  const testSends = await import("../../db/test-sends.js");

  if (opts.testStreak) {
    // cac makes a word after the flag its value, not a positional.
    if (positional !== undefined || opts.testStreak !== true) {
      usage("--test-streak takes no argument");
    }
    const db = await openDb(readDbConfig());
    try {
      return { output: testSends.formatTestStreak(await testSends.listTestSends(db)), code: 0 };
    } finally {
      await db.destroy();
    }
  }

  if (opts.testVerdict !== undefined) {
    const id = String(opts.testVerdict).trim();
    if (id === "" || id === "true")
      usage('Usage: report --test-verdict <sendId> clean|"<what was wrong>"');
    const verdict = testSends.parseVerdict(positional);
    const db = await openDb(readDbConfig());
    try {
      const before = await testSends.setTestSendVerdict(db, id, verdict, new Date());
      if (!before) return { output: `No test send ${id}`, code: 1 };
      const now = verdict.verdict === "clean" ? "clean" : `problem: ${verdict.problem}`;
      const was =
        before.verdict === "awaiting"
          ? ""
          : ` (was ${before.verdict === "clean" ? "clean" : `problem: ${before.problem ?? ""}`})`;
      return { output: `TEST_SEND_VERDICT send=${id} ${now}${was}`, code: 0 };
    } finally {
      await db.destroy();
    }
  }

  const ref = String(opts.testSend).trim();
  if (ref === "" || ref === "true") usage("Usage: report --test-send <reportId|slug>");
  if (positional !== undefined)
    usage("--test-send takes its report id or slug as the flag's value");
  const { testSendReport, formatTestSendResult } = await import("../../reports/send/test-send.js");
  const { renderReportFromRow } = await import("../../reports/send/render-from-row.js");
  const { defaultResendClient } = await import("../../reports/send/resend.js");
  const { getReportById, getSiteById, getSiteBySlug, listReportsForSite } =
    await import("../../db/fleet-state.js");
  const { loadHeaderImage } = await import("../../db/header-images.js");
  const db = await openDb(readDbConfig());
  try {
    const result = await testSendReport(
      {
        getReport: (id) => getReportById(db, id),
        getSite: (id) => getSiteById(db, id),
        getSiteBySlug: (s) => getSiteBySlug(db, s),
        listReportsForSite: (siteId) => listReportsForSite(db, siteId),
        loadHeaderPlate: async (siteId) => (await loadHeaderImage(db, siteId))?.bytes ?? null,
        render: (site, report, plate) => renderReportFromRow(site, report, plate),
        client: defaultResendClient(),
        log: (row) => testSends.insertTestSend(db, row),
        operator: operatorEmail,
        newId: testSends.newTestSendId,
        now: () => new Date(),
      },
      ref,
    );
    return { output: formatTestSendResult(result), code: 0 };
  } finally {
    await db.destroy();
  }
}

/** The Turso, GA and Search IO `rerenderReport` runs on: shared by
 *  `--rerender` and the nightly's re-date (#2157), so both render as the send
 *  does. Rendering needs sharp, which is why neither runs in a function. */
async function bindRerender(db: Db): Promise<RerenderDeps> {
  const { atomicRerenderDeps } = await import("../../reports/send/rerender.js");
  return atomicRerenderDeps(db, rerenderIo);
}

/** The writes and reads {@link bindRerender} makes in one transaction, each on `db`. */
async function rerenderIo(db: Db): Promise<RerenderDeps> {
  const { renderReportFromRow } = await import("../../reports/send/render-from-row.js");
  const {
    getReportById,
    getSiteById,
    storeRenderedHtml,
    storeChecklistEvidence,
    storeLighthouseScores,
    storeGaVisits,
    storeLeadCounts,
    mirrorHealthFields,
  } = await import("../../db/fleet-state.js");
  const { loadHeaderImage } = await import("../../db/header-images.js");
  const { fetchSearch, fetchGaVisits, measureLeads } = await import("../../reports/draft.js");
  const { listLeadTimestampsForSite } = await import("../../db/submissions.js");
  return {
    getReport: (id) => getReportById(db, id),
    getSite: (id) => getSiteById(db, id),
    loadHeaderPlate: (id) => loadHeaderImage(db, id),
    render: (site, report, plate) => renderReportFromRow(site, report, plate),
    store: (id, html, previewHeader, dueOn) =>
      storeRenderedHtml(db, id, html, previewHeader, { dueOn }),
    storeEvidence: (id, checklist, autoEvidence, search) =>
      storeChecklistEvidence(db, id, checklist, autoEvidence, search),
    storeScores: (id, scores) => storeLighthouseScores(db, id, scores),
    measureSearch: (site, start, end) => fetchSearch(site, start, end),
    storeLookup: (siteId, fields) => mirrorHealthFields(db, siteId, fields),
    measureVisits: (site, now) => fetchGaVisits(site, now),
    storeVisits: (id, visits) => storeGaVisits(db, id, visits),
    measureLeads: (site, now) => measureLeads(site, () => listLeadTimestampsForSite(db, site), now),
    storeLeads: (id, leads) => storeLeadCounts(db, id, leads),
    now: () => new Date(),
  };
}

/** #2157: the nightly's re-date IO over Turso: the take-back is
 *  `unapproveReportIfUnsent` with the move's marker, and the re-render runs on
 *  `bindBase` (the send's own path, {@link rerenderIo}) and stores through
 *  `storeRedatedBody`. Exported for its test, which binds a fake renderer. */
export async function bindRedateDeps(
  getDb: () => Promise<Db>,
  bindBase: (db: Db) => Promise<RerenderDeps> = rerenderIo,
): Promise<RedateDeps> {
  const { unapproveReportIfUnsent, remarkRedatedReport, storeRedatedBody } =
    await import("../../db/fleet-state.js");
  const { rerenderReport, redatedRerenderDeps, atomicRerenderDeps } =
    await import("../../reports/send/rerender.js");
  return {
    now: () => new Date(),
    unapprove: async (id, at, by, dueOn) =>
      unapproveReportIfUnsent(await getDb(), id, at, by, dueOn),
    remark: async (id, dueOn, was, now) => remarkRedatedReport(await getDb(), id, dueOn, was, now),
    rerender: async (id, move, mark) => {
      const db = await getDb();
      const deps = await atomicRerenderDeps(db, async (d) =>
        redatedRerenderDeps(await bindBase(d), move.to, (rid, html, header) =>
          storeRedatedBody(d, rid, move, html, mark, header),
        ),
      );
      const { status } = await rerenderReport(deps, id);
      // The nightly has its own line for a body that rendered and was not stored.
      return status === "not-stored"
        ? { status: "rendered", stored: false }
        : { status, stored: status === "rendered" };
    },
  };
}

async function runDueDraft(): Promise<{ output: string; code: number }> {
  // Phase 3 (#539): next-due writes land in site_schedule. Null when libSQL
  // creds are absent, reported as `mirror=absent` on the NEXT_DUE_WRITE line.
  const { makeScheduleMirror } = await import("../../audits/health-mirror.js");
  // Phase 5 (#539): mirror this batch's report writes — the created
  // rows, their bodies, and the queue flags. Unlike the schedule mirror this is
  // never null — creds-absent is reported on the REPORT_MIRROR line rather than
  // being indistinguishable from success, the failure mode that hid #585.
  const { makeReportMirror } = await import("../../reports/report-mirror.js");
  const { makeSiteMirror } = await import("../../db/site-mirror.js");
  // #646 step 4: the roster and every report come from Turso, over ONE connection
  // opened on the first read and closed when the run ends.
  const { listSites, listAllReports } = await import("../../db/fleet-state.js");
  const fleetDb = lazyFleetDb();
  try {
    const result = await draftDueReports(new Date(), {
      roster: async () => listSites(await fleetDb.get()),
      allReports: async () => listAllReports(await fleetDb.get()),
      scheduleMirror: await makeScheduleMirror(),
      reportMirror: await makeReportMirror(),
      siteMirror: await makeSiteMirror(),
      redate: await bindRedateDeps(() => fleetDb.get()),
    });
    await alertOnFleetAnalyticsFailure(result.health);
    return { output: result.output, code: result.code };
  } finally {
    await fleetDb.close();
  }
}

/** Best-effort: when a draft run's GA/Search soft-failures look FLEET-WIDE (the shared
 *  GA_SUBJECT lost access — see assessAnalyticsAlert), email the operator one alert.
 *  NEVER throws — a Resend or config hiccup must not fail the nightly draft cron; the
 *  per-site `⚠ GA skipped` warnings + the run-output line still carry the signal. The
 *  daily idempotency key dedupes multiple runs in one day (Resend dedupes 24h). */
async function alertOnFleetAnalyticsFailure(health: AnalyticsRunHealth): Promise<void> {
  if (!assessAnalyticsAlert(health).fire) return;
  try {
    const to = operatorEmail();
    const { subject, html } = composeAnalyticsAlertEmail(health, dashboardBaseUrl());
    const { defaultResendClient } = await import("../../reports/send/resend.js");
    await defaultResendClient().send({
      from: "Reddoor Reports <reports@reddoorla.com>",
      to: [to],
      subject,
      html,
      idempotencyKey: `analytics-alert-${new Date().toISOString().slice(0, 10)}`,
    });
    console.warn(`⚠ ${subject} — operator alerted (${to})`);
  } catch (e) {
    console.warn(`⚠ analytics-failure alert send failed: ${(e as Error).message}`);
  }
}

/** The row already drafted for a (site, type, period), preferring one that is
 *  not withdrawn (P1-28): a live row beside a withdrawn one is the one to
 *  complete or skip on. */
export function findExistingForPeriod(
  reports: ReportRow[],
  siteId: string,
  reportType: ReportType,
  period: string,
): ReportRow | undefined {
  const matches = reports.filter(
    (r) => r.siteId === siteId && r.reportType === reportType && r.period === period,
  );
  return matches.find((r) => r.withdrawnAt === null) ?? matches[0];
}

/**
 * Write each site's code-computed next-maintenance / next-testing date into
 * site_schedule (date-only, or null when there's no schedule), so the "next" dates
 * the console shows derive from the SAME `nextDueDate` the scheduler uses.
 * Best-effort and per-site isolated: one bad row warns and is skipped, never
 * aborting the nightly draft run.
 *
 * The diff-guard (#539 Phase 3): a site whose computed dates equal what its row
 * already holds is SKIPPED — before it, every one of the 44 sites got a nightly
 * write while only the handful whose schedule actually moved needed one (a
 * never-maintained site re-wrote null over null forever). This also scopes the
 * write to maintained sites by construction: no schedule → computed null →
 * equal to the stored null → skipped. Each real write goes through
 * `scheduleMirror` into site_schedule (null mirror = Turso creds absent). The
 * NEXT_DUE_WRITE line is a CI gate since #1613: daily-reports.yml's draft step
 * reds on failed, mirror_failed or mirror_missed above 0, and on mirror=absent.
 */
export async function writeNextDueDates(
  websites: WebsiteRow[],
  reports: ReportRow[],
  today: Date,
  scheduleMirror: ScheduleMirror | null = null,
): Promise<void> {
  let wrote = 0;
  let skipped = 0;
  let failed = 0;
  let mirrored = 0;
  let mirrorFailed = 0;
  let mirrorMissed = 0;
  for (const site of websites) {
    // The whole per-site body sits in ONE try — compute included — so a bad
    // row can only cost its own write, exactly the pre-diff-guard blast radius.
    try {
      const dates = nextDueDates(site, reports, today);
      if (
        dates.maintenanceAt === site.nextMaintenanceAt &&
        dates.testingAt === site.nextTestingAt
      ) {
        skipped++;
        continue;
      }
      if (scheduleMirror) {
        try {
          const fields = nextDueDatesFields(dates);
          // false = the UPDATE matched no site_schedule row — missed, not mirrored.
          if (await scheduleMirror(site.id, fields, today.toISOString())) {
            mirrored++;
            wrote++;
          } else {
            mirrorMissed++;
            console.warn(`⚠ [schedule-mirror] ${site.name}: no site_schedule row to update`);
          }
        } catch (e) {
          mirrorFailed++;
          console.warn(`⚠ [schedule-mirror] ${site.name}: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      failed++;
      console.warn(`⚠ next-due write skipped for ${site.name}: ${(e as Error).message}`);
    }
  }
  // failed= keeps a write outage visible: without it wrote+skipped silently
  // undercounts, and a FULL outage prints wrote=0 skipped=0 — indistinguishable
  // from an empty fleet.
  // A null mirror writes nothing and throws nothing, so its only trace used to
  // be an ABSENT suffix — which reads exactly like a healthy run. `mirror=absent`
  // states it instead. Counters stay off in that case deliberately: `mirrored=0`
  // would claim a write that returned nothing, not one that was never attempted.
  const mirrorNote = scheduleMirror
    ? ` mirrored=${mirrored} mirror_failed=${mirrorFailed} mirror_missed=${mirrorMissed}`
    : " mirror=absent";
  console.log(`NEXT_DUE_WRITE wrote=${wrote} skipped=${skipped} failed=${failed}${mirrorNote}`);
}

/** What the nightly draft batch reads and writes, injected at its composition
 *  root (`runDueDraft`).
 *
 *  #646 step 4: `roster` and `allReports` READ FROM TURSO. They are required
 *  rather than defaulted for the reason every other step-4 reader is — this
 *  function is called directly by tests, and a default would let a unit suite
 *  open a real store. */
export type DraftDueDeps = {
  /** Every site in the fleet — `site_<ULID>` sites included. */
  roster: () => Promise<WebsiteRow[]>;
  /** Every report, unfiltered: the period/idempotency guard and `findDueReports`
   *  both match on siteId in memory. */
  allReports: () => Promise<ReportRow[]>;
  scheduleMirror?: ScheduleMirror | null;
  /** #539 Phase 5, and since #646 step 4 the store that MINTS and holds each new
   *  report row. Forwarded to every draftReportForSite call — the nightly batch is
   *  the only unattended creator of report rows. */
  reportMirror: ReportMirror;
  /** #539 Phase 5: the Websites-row twin — drafting stamps `Analytics soft-fail
   *  at` on the SITE row, a different Turso table from the report. */
  siteMirror?: SiteMirror;
  /** #2157: the IO that re-dates a ready row whose cycle moved (an anchor edit
   *  after its early draft, or a same-type send mid-cycle). Required, like the
   *  reads: a default would bind a real store under a unit suite. */
  redate: RedateDeps;
};

/** #2157 (the operator, 2026-11-21: "Re-draft on new date"). */
export type RedateDeps = {
  /** The clock, read again before each row (#2229): the drafting before it can run
   *  past Pacific midnight, onto a held row's own due date. */
  now: () => Date;
  /** Take back the row's approval, conditioned on it being approved, unsent,
   *  unwithdrawn, unclaimed and still due on `dueOn` (`unapproveReportIfUnsent`);
   *  false when the write matched nothing: a send, a claim or a withdraw won, the
   *  operator unapproved it himself, or another run took it back or moved it first. */
  unapprove: (reportId: string, at: Date, by: string, dueOn: string) => Promise<boolean>;
  /** Rewrite the mark of an earlier take-back to name this move
   *  (`remarkRedatedReport`); false when the mark, the date or the row's state changed. */
  remark: (reportId: string, dueOn: string, was: string, now: string) => Promise<boolean>;
  /** Re-render the row's body on the send's own path (`rerenderReport`, which
   *  refreshes an unapproved row's scores, visits and evidence first), with `move.to`
   *  in memory, then store the body, the date and its period in one conditioned write
   *  (`storeRedatedBody`, which says what `mark` refuses). `status` is the render's;
   *  `stored` is false when the write matched nothing. */
  rerender: (
    reportId: string,
    move: { from: string; to: string },
    mark: RedatedMark,
  ) => Promise<{ status: string; stored: boolean }>;
};

export async function draftDueReports(
  today: Date,
  deps: DraftDueDeps,
): Promise<{ output: string; code: number; health: AnalyticsRunHealth }> {
  const scheduleMirror = deps.scheduleMirror ?? null;
  const mirrorOpt = {
    reportMirror: deps.reportMirror,
    ...(deps.siteMirror ? { siteMirror: deps.siteMirror } : {}),
  };
  const websites = await deps.roster();
  const reports = await deps.allReports();

  // The last step of every run, due or not: move the held drafts whose cycle moved
  // (#2157), then write every site's next-due dates from the rows as they now stand,
  // so a moved Testing report's Maintenance date does not lag a night (#2226).
  const finish = async (): Promise<string[]> => {
    const redateLines = await redateHeldReports(websites, reports, today, deps);
    await writeNextDueDates(websites, reports, today, scheduleMirror);
    return redateLines;
  };

  const due = findDueReports(websites, reports, today);

  // GA/Search enrichment is configured globally (the impersonation subject) AND
  // per-site (`analyticsEnrolled`). `gaConfigured` is the global half; the per-site
  // half is checked as each draft runs, to build the fleet-wide analytics-failure
  // alert's denominator (see alertOnFleetAnalyticsFailure). The per-site half is the
  // SAME predicate the draft's own enrichment gate reads, so the two cannot drift.
  const gaConfigured = readGaConfig() !== null;
  const isAnalyticsConfigured = (s: WebsiteRow): boolean => gaConfigured && analyticsEnrolled(s);

  if (due.length === 0) {
    const redateLines = await finish();
    return {
      output: [...redateLines, "No reports due."].join("\n"),
      code: redateLines.some((l) => l.startsWith("✗")) ? 1 : 0,
      health: { softFailedSites: 0, configuredSites: 0 },
    };
  }

  const lines: string[] = [];
  let softFailedSites = 0;
  let searchDefaultMisses = 0;
  let searchPropertiesMissing = 0;
  let gaConfiguredSites = 0;
  let skipped = 0;
  for (const item of due) {
    // Idempotency: a re-run must not re-draft a (site, type) already drafted this
    // recurrence. The dueDate's YYYY-MM is the stable per-cycle key. Match against the
    // reports we already fetched — no extra query on the hot path.
    const period = reportPeriodKey(item.dueDate);
    const existing = findExistingForPeriod(reports, item.site.id, item.reportType, period);

    // A row already exists for THIS period. Two cases:
    //   - Draft ready → truly done, skip (the idempotent re-run path).
    //   - NOT ready → a crash between the create and the queue flag wedged it: the
    //     row exists (so we never re-draft) yet it's never sendable (listSendable
    //     needs Draft ready). COMPLETE it in place instead of skipping forever —
    //     re-render → re-store the HTML → flip Draft ready on the EXISTING row.
    if (existing) {
      // A withdrawn row (P1-28) is the operator's "not this period": never
      // re-complete it, whatever its Draft ready says.
      if (existing.withdrawnAt !== null) {
        skipped++;
        lines.push(`• skipped (withdrawn ${period}): ${item.site.name} ${item.reportType}`);
        continue;
      }
      // P1-117: a row that is not draft-ready (half-made, or superseded and
      // waiting) takes the cycle's current due date before it is completed, so its
      // body and its send hold carry the same date. A held ready row's moves
      // are `redateHeldReports`' (#2157), after this loop.
      const dueOn = ymd(item.dueDate);
      if (existing.sentAt === null && !existing.draftReady && existing.dueOn !== dueOn) {
        try {
          await deps.reportMirror.patch(existing.id, { due_on: dueOn });
          lines.push(
            `• due date ${existing.dueOn ?? "(none)"} → ${dueOn}: ${item.site.name} ${item.reportType}`,
          );
          existing.dueOn = dueOn;
        } catch (e) {
          lines.push(
            `✗ due date not updated: ${item.site.name} ${item.reportType} — ${(e as Error).message}`,
          );
          continue;
        }
      }
      if (existing.draftReady) {
        skipped++;
        lines.push(`• skipped (already drafted ${period}): ${item.site.name} ${item.reportType}`);
        continue;
      }
      // A not-ready row is normally a crash between the create and the queue flag — re-complete
      // it in place. BUT queueDraft also clears Draft ready on rows it supersedes/blocks, and
      // those must NOT be re-completed: doing so would re-render every nightly run, only to
      // be re-blocked. Distinguish the two: if a
      // higher-or-equal-tier report is still pending for this site, this row was intentionally
      // un-queued (not crashed) — skip it until the blocker is sent/approved or the month rolls.
      const blockedByPending = reports.some(
        (r) =>
          r.siteId === item.site.id &&
          r.id !== existing.id &&
          r.sentAt === null &&
          r.withdrawnAt === null &&
          r.draftReady &&
          reportTier(r.reportType) >= reportTier(item.reportType),
      );
      if (blockedByPending) {
        skipped++;
        lines.push(
          `• skipped (superseded — a higher-or-equal-tier report is pending): ${item.site.name} ${item.reportType}`,
        );
        continue;
      }
      try {
        const result = await draftReportForSite(item.site, item.reportType, {
          period,
          completeRowId: existing.id,
          existingRow: existing,
          ...mirrorOpt,
        });
        existing.draftReady = result.queued === true;
        lines.push(
          draftLine(
            result.reportRow?.reportId ?? existing.reportId,
            result.queued,
            result.supersededIds,
            "completed half-made draft",
          ),
        );
        if (isAnalyticsConfigured(item.site)) gaConfiguredSites++;
        if (result.softFailures.length > 0) softFailedSites++;
        if (result.searchDefaultMissed) searchDefaultMisses++;
        if (result.searchPropertyMissing) searchPropertiesMissing++;
      } catch (e) {
        lines.push(`✗ failed: ${item.site.name} ${item.reportType} — ${(e as Error).message}`);
      }
      continue;
    }

    // Pile-up guard: don't accrue a fresh new-period draft every recurrence for a
    // site nobody ever approves. The period key follows the DUE month, so each
    // recurrence wants a new (later-period) draft — but if a PRIOR draft is still
    // pending approval, a new one just stacks. Skip creating the new one while a
    // draft of another period for this (site, type) sits ready-but-unsent. A later
    // period counts too (#2221): a report day moved back a month would otherwise
    // draft a second report beside the one that is about to be moved.
    //
    // `r.draftReady` is load-bearing: a draft a higher tier SUPERSEDED has
    // draftReady=false and never gets a Sent at, so without this clause it would
    // match (sentAt null + another period) and block EVERY future draft for the
    // site forever. Pending-approval means draftReady=true AND sentAt=null. A
    // withdrawn draft (P1-28) is the operator's "skip that one" and never blocks.
    const pendingOther = reports.find(
      (r) =>
        r.siteId === item.site.id &&
        r.reportType === item.reportType &&
        r.draftReady &&
        r.sentAt === null &&
        r.withdrawnAt === null &&
        r.period !== null &&
        r.period !== period,
    );
    if (pendingOther) {
      skipped++;
      lines.push(
        `• skipped: ${item.site.name} ${item.reportType} already has an unsent ${pendingOther.period} draft pending approval`,
      );
      continue;
    }

    try {
      // Pass the SAME key the guard searches by, so the stamped Period always
      // matches a future run's reportPeriodKey(dueDate) — even if this run lags
      // into a later month than the dueDate.
      const result = await draftReportForSite(item.site, item.reportType, {
        period,
        dueOn: item.dueDate,
        ...mirrorOpt,
      });
      lines.push(draftLine(result.reportRow?.reportId, result.queued, result.supersededIds));
      // Keep the in-memory snapshot current so the guard's `.some()` check on the
      // NEXT iteration of this same run catches a row we JUST created — rather than
      // relying on findDueReports never emitting two items for the same (site, type).
      if (result.reportRow) reports.push(result.reportRow);
      // Count sites (not individual GA/Search failures) so a fleet-wide enrichment
      // outage is one obvious line at the bottom, not 200 buried console.warns.
      if (isAnalyticsConfigured(item.site)) gaConfiguredSites++;
      if (result.softFailures.length > 0) softFailedSites++;
      if (result.searchDefaultMissed) searchDefaultMisses++;
      if (result.searchPropertyMissing) searchPropertiesMissing++;
    } catch (e) {
      lines.push(`✗ failed: ${item.site.name} ${item.reportType} — ${(e as Error).message}`);
    }
  }
  lines.push(...(await finish()));
  if (skipped > 0) {
    lines.push(`• ${skipped} already drafted or pending this period`);
  }
  if (softFailedSites > 0) {
    lines.push(
      `⚠ ${softFailedSites} site${softFailedSites === 1 ? "" : "s"} had GA/Search enrichment fail — drafted with blank analytics; check the logs above`,
    );
  }
  if (searchDefaultMisses > 0) {
    lines.push(
      `⚑ ${searchDefaultMisses} site${searchDefaultMisses === 1 ? "" : "s"} returned no Search Console data for their name — set an explicit search query on the site to track brand presence.`,
    );
  }
  if (searchPropertiesMissing > 0) {
    lines.push(
      `⚑ ${searchPropertiesMissing} site${searchPropertiesMissing === 1 ? "" : "s"} matched NO Search Console property — verify the domain property exists and the service account has access (a "Search query" change cannot fix this).`,
    );
  }
  return {
    output: lines.join("\n"),
    code: lines.some((l) => l.startsWith("✗")) ? 1 : 0,
    health: { softFailedSites, configuredSites: gaConfiguredSites },
  };
}

/**
 * #2157 (the operator, 2026-11-21: "Re-draft on new date"). An early draft is
 * held until its due date; if its cycle moves while it waits (an anchor edit
 * after the draft exists, or a manual same-type send mid-cycle), it takes the
 * new date. Kept on its drafted date instead, it would send then, and that send
 * would outrank the new anchor for every later cycle.
 *
 * A row is re-dated only when all of these hold:
 *  - it is draft-ready, unsent and unwithdrawn, with a due date and a period (a
 *    row drafted before P1-117 has no due date and is left as it is);
 *  - it is still held: its due date is after today's Pacific date. Once the day
 *    arrives it is sending on this cycle, and is left to;
 *  - its cycle has a base (a send, a withdrawn draft or an anchor). With none
 *    the cycle says "due today", which moves every day;
 *  - the new date is in the row's month, or (#2221, the operator, 2026-12-26) the
 *    site's report day or frequency was edited, the only thing that moved it, and no
 *    other report of its type has the new month. Where one has, or where the new
 *    month is not the one before or after the row's, the draft is left as it is and
 *    the run says so: carried months out, a ready Testing report would keep every
 *    Maintenance report for the site from being drafted until it was sent, and an
 *    approval would send this month's numbers then. A send mid-cycle or a Testing push
 *    into another month is not a move of this draft but of the cycle after it.
 *
 * The new date may be today or earlier (an anchor moved back): it is taken as
 * it is, as a half-made row's is in the draft loop, and the row is then due as
 * soon as it is approved again.
 *
 * Checked against the cycle directly, not the 7-day draft window, so a move to a
 * date weeks out is caught too.
 */
type PlannedRedate = { row: ReportRow; from: string; to: string; site: WebsiteRow };

function monthsBetween(a: string, b: string): number {
  const count = (period: string) => Number(period.slice(0, 4)) * 12 + Number(period.slice(5, 7));
  return count(b) - count(a);
}

function planRedates(
  websites: WebsiteRow[],
  reports: ReportRow[],
  type: "Maintenance" | "Testing",
  today: Date,
): { plan: PlannedRedate[]; lines: string[] } {
  const sites = new Map(websites.map((w) => [w.id, w]));
  const plan: PlannedRedate[] = [];
  const lines: string[] = [];
  for (const row of reports) {
    if (row.reportType !== type) continue;
    if (!row.draftReady || row.sentAt !== null || row.withdrawnAt !== null) continue;
    if (row.dueOn === null || row.period === null) continue;
    if (!heldUntilDue(row, today)) continue;
    const site = sites.get(row.siteId);
    if (!site) continue;
    // One row's bad data (a base date that does not parse) costs that row
    // alone, as it does in `writeNextDueDates`: the rest of the fleet drafts.
    try {
      if (cycleBase(site, reports, type) === null) continue;
      const next = nextDueDate(site, reports, type, today);
      if (next === null) continue;
      const to = ymd(next);
      if (to === row.dueOn) continue;
      const period = reportPeriodKey(next);
      if (period !== row.period) {
        if (!dueFromReportDay(site, reports, type, next)) continue;
        if (Math.abs(monthsBetween(row.period, period)) > 1) {
          lines.push(
            `• due date ${row.dueOn} → ${to}: ${site.name} ${type} — left as it is: a waiting draft moves only to the month before or after, so it sends on ${row.dueOn}${row.approvedToSend ? "" : " once approved"}`,
          );
          continue;
        }
        const taken =
          findExistingForPeriod(reports, site.id, type, period) !== undefined ||
          plan.some((p) => p.site.id === site.id && p.to.startsWith(period));
        if (taken) {
          lines.push(
            `• due date ${row.dueOn} → ${to}: ${site.name} ${type} — left as it is: the site already has a ${period} report`,
          );
          continue;
        }
      }
      plan.push({ row, from: row.dueOn, to, site });
    } catch (e) {
      lines.push(
        `✗ ${site.name} ${type} (due ${row.dueOn}): its cycle could not be read, so a due-date move was not checked (${String(e)})`,
      );
    }
  }
  return { plan, lines };
}

/** Plan and apply the moves, one line each. Testing goes first and its rows are
 *  updated in `reports` as they move, because a Maintenance date is pushed past the
 *  Testing report near it: planned from the old Testing date, it would be a night
 *  behind (#2226). Rows of one type never change each other's plan. */
async function redateHeldReports(
  websites: WebsiteRow[],
  reports: ReportRow[],
  today: Date,
  deps: DraftDueDeps,
): Promise<string[]> {
  const out: string[] = [];
  for (const type of ["Testing", "Maintenance"] as const) {
    const { plan, lines } = planRedates(websites, reports, type, today);
    out.push(...lines);
    for (const p of plan) out.push(await redateReadyRow(p, today, deps));
  }
  return out;
}

/** One row of {@link redateHeldReports}. The approval comes back first. Then the
 *  preview is re-rendered with the new date, on the send's path (which
 *  refreshes the row's data first), and the body and the date are stored in one
 *  write conditioned on the row still being unapproved, so an approval given
 *  meanwhile keeps its date and body. The refreshed data is stored in the same
 *  transaction, so a failed render leaves the data, date and body as they were.
 *
 *  An approval is taken back once per move (#2224, the operator, 2026-12-26). A row
 *  whose mark already names this move and that is approved was approved again after
 *  its re-render failed: that approval stands, and the report sends on its old date
 *  with the preview he saw.
 *
 *  The mark always names the latest move: a row the nightly took back on an
 *  earlier night, and that moves again before the operator approves it, has its
 *  mark rewritten first. An unapprove or a rewrite that matches nothing (the
 *  operator unapproved it himself meanwhile, another run took it back or moved it,
 *  or it was sent, claimed or withdrawn) still goes on to the re-render, whose
 *  write refuses all but his own mark, no mark, and a take-back for this same
 *  move. */
async function redateReadyRow(
  { row, from, to, site }: PlannedRedate,
  today: Date,
  deps: DraftDueDeps,
): Promise<string> {
  const moved = `due date ${from} → ${to}: ${site.name} ${row.reportType}`;
  if (!heldUntilDue(row, deps.redate.now())) {
    return `• ${moved} — left as it is: its due date came while this run worked, so it sends on ${from}${row.approvedToSend ? "" : " once approved"}`;
  }
  const by = redatedBy(from, to);
  const earlier = redatedMove(row) === null ? null : row.unapprovedBy;
  // Only a real take-back counts: a row nobody approved carries the mark with no
  // `unapprovedAt` (#2225), and its first approval is not an approval given again.
  if (row.approvedToSend && earlier === by && row.unapprovedAt !== null) {
    return `• ${moved} — left as it is: approved again after the nightly took the approval back for this move, so it sends on ${from}`;
  }
  let took: string | null = null;
  let ours = false;
  try {
    if (row.approvedToSend) {
      const override = row.sendOverride;
      ours = await deps.redate.unapprove(row.id, today, by, from);
      if (ours) {
        took = override ? "approval and send-anyway override taken back" : "approval taken back";
        row.approvedToSend = false;
        row.approvedAt = null;
        row.sendOverride = false;
        row.unapprovedAt = today.toISOString();
      }
    } else if (earlier !== null) {
      ours = earlier === by || (await deps.redate.remark(row.id, from, earlier, by));
    }
  } catch (e) {
    const failed = row.approvedToSend ? "approval not taken back" : "not re-dated";
    return `✗ ${moved} — ${failed}: ${String(e)}`;
  }
  if (ours) row.unapprovedBy = by;
  const after = took ? `${took}, but ` : "";
  const kept = `its date and preview are unchanged; the next nightly tries again only while it is still held (before ${from})${ours ? " and not approved again" : ""}`;
  let result: { status: string; stored: boolean };
  try {
    result = await deps.redate.rerender(row.id, { from, to }, { by, ours });
  } catch (e) {
    return `✗ ${moved} — ${after}preview not re-rendered (${String(e)}); ${kept}`;
  }
  if (result.status === "already-sent") {
    return `⚠ ${moved} — ${after}not re-dated: it was sent while this run worked`;
  }
  if (result.status !== "rendered") {
    return `✗ ${moved} — ${after}preview not re-rendered (${result.status}); ${kept}`;
  }
  if (!result.stored) {
    const also = ours
      ? "or approved and unapproved again, or another run re-dated it"
      : "or another run took its approval back or re-dated it";
    return `⚠ ${moved} — ${after}not re-dated: it was approved, refreshed, claimed for a send, sent, withdrawn or superseded while this run worked, ${also}`;
  }
  row.dueOn = to;
  row.period = to.slice(0, 7);
  row.unapprovedBy ??= by; // storeRedatedBody marked a row that had none
  return took
    ? `• ${moved} — ${took}, preview re-rendered; approve again`
    : `• ${moved} — preview re-rendered`;
}

async function runSingleSiteDraft(
  slug: string,
  opts: { previewOnly: boolean; enrich: boolean; reportType: ReportType },
): Promise<{ output: string; code: number }> {
  const { readFleetRoster } = await import("../../fleet/roster.js");
  const websites = await readFleetRoster();
  const site = websites.find((w) => siteSlug(w.name) === slug);
  if (!site) {
    throw Object.assign(new Error(`No site matched slug "${slug}"`), { exitCode: 2 });
  }
  // Only the path that actually creates a row opens a store to write. `--preview`
  // reads the roster above and nothing more; `--enrich` adds one read of the lead
  // timestamps, through its own reader.
  const leads =
    opts.previewOnly && opts.enrich
      ? await (await import("../../reports/lead-reader.js")).openLeadReader()
      : null;
  const reportMirror = opts.previewOnly
    ? null
    : await (await import("../../reports/report-mirror.js")).makeReportMirror();
  const siteMirror = opts.previewOnly
    ? null
    : await (await import("../../db/site-mirror.js")).makeSiteMirror();
  let result: Awaited<ReturnType<typeof draftReportForSite>>;
  try {
    result = await draftReportForSite(site, opts.reportType, {
      previewOnly: opts.previewOnly,
      // Only forced on. Left undefined, draftReportForSite keeps its default
      // (enrich iff not a preview), so the real drafting path is untouched.
      ...(opts.enrich ? { enrich: true } : {}),
      ...(reportMirror ? { reportMirror } : {}),
      ...(siteMirror ? { siteMirror } : {}),
      ...(leads ? { leadsForSite: leads.read } : {}),
    });
  } finally {
    await leads?.close();
  }
  if (opts.previewOnly) {
    return { output: `Preview written to ${result.htmlPath}`, code: 0 };
  }
  return {
    output: draftLine(
      result.reportRow?.reportId,
      result.queued,
      result.supersededIds,
      "Draft created",
    ),
    code: 0,
  };
}
