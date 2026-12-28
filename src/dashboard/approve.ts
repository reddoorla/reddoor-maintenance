import type { ReportRow } from "../reports/report-fields.js";
import { reportVersion } from "../reports/report-version.js";

/** The operator marker stamped into the audit trail when the caller has no
 *  identity: the shared-password fallback signs in no one (#672 step 4). A
 *  signed-in approval, unapprove or withdraw stamps the operator's email instead. */
export const APPROVED_BY = "dashboard";

export type ApproveResult =
  | { status: "approved"; reportId: string }
  | { status: "overridden"; reportId: string; reason: string }
  | {
      status: "noop";
      reportId: string;
      reason: "already-approved" | "already-sent" | "not-draft-ready" | "withdrawn";
    }
  | {
      status: "blocked";
      reportId: string;
      /** `changed`: the row's numbers or date are not the ones the page showed. */
      reason: "send-blocked" | "override-reason-required" | "changed";
      /** Human-readable blockers ("check: message"). */
      blockers?: string[];
    }
  | { status: "not-found"; reportId: string };

/**
 * Injected IO. The handler is pure w.r.t. these: the endpoint handler
 * (cockpit/src/lib/server/endpoints/approve-report.ts) binds them to Turso, tests bind fakes. `now` is injected so the audit
 * timestamp is deterministic under test (matches the report-HTML/render split).
 */
export type ApproveDeps = {
  getReportById: (id: string) => Promise<ReportRow | null>;
  /** Resolves `false` when the conditioned write matched no row: the row was
   *  withdrawn, sent or rewritten after it was read (P1-28, #1725). */
  approveReportRow: (id: string, approvedAt: Date, approvedBy: string) => Promise<boolean | void>;
  /** Raw writer for the logged override: stamps Send override + reason/by/at + Approved to send. */
  overrideReport: (id: string, at: Date, by: string, reason: string) => Promise<boolean | void>;
  now: () => Date;
  /** Send-blocking problems for this report (empty = clear to approve). The endpoint
   *  handler binds approveBlockers() over the live Websites row; tests bind fakes.
   *  This closes the vacuous gate on Launch/Announcement (no checklist) and stops
   *  ANY type being approved into a send that is already known to throw. */
  sendBlockers: (report: ReportRow) => Promise<string[]>;
};

/**
 * Approve a report for sending: the audited flag-flip half of the M3 loop.
 * Idempotent — a no-op (no write) if the row is already approved or already
 * sent; never un-approves. The daily cron's send step keys off the flag.
 */
export async function approveReport(
  deps: ApproveDeps,
  reportId: string,
  override?: { reason: string },
  /** The signed-in operator's email, from the session, never the request body
   *  (#672 step 4). Null under the shared-password fallback, which stamps
   *  APPROVED_BY. */
  approvedBy: string | null = null,
  /** The {@link reportVersion} of the row the operator saw. The endpoint always
   *  passes one ("" when the request carried none, which is refused); undefined
   *  is a caller with no page behind it, and checks nothing. */
  seen?: string,
): Promise<ApproveResult> {
  const by = approvedBy?.trim() || APPROVED_BY;
  const report = await deps.getReportById(reportId);
  if (!report) return { status: "not-found", reportId };
  if (report.sentAt !== null) return { status: "noop", reportId, reason: "already-sent" };
  // P1-28: a withdrawn draft is out of the queue for good. Checked before the
  // override branch, so a send-anyway cannot bring it back either.
  if (report.withdrawnAt !== null) return { status: "noop", reportId, reason: "withdrawn" };
  if (report.approvedToSend) return { status: "noop", reportId, reason: "already-approved" };
  // The spec gate is draftReady ∧ ¬approved ∧ ¬sent: a not-yet-draft-ready row
  // must never be approvable, even via a hand-crafted authed POST. Without this
  // guard such a POST would pre-approve a row before its draft was prepared.
  if (!report.draftReady) return { status: "noop", reportId, reason: "not-draft-ready" };
  if (changedSince(report, seen)) return { status: "blocked", reportId, reason: "changed" };

  // Logged send-anyway override: a distinct, deliberate action. An empty reason is refused. The
  // override bypasses the HEALTH gate but NOT the real send blockers (missing recipients / header
  // image / report scores) — so evaluate blockers against a synthetic report already carrying the
  // override, which makes healthBlockers self-suppress while the infra blockers remain.
  if (override) {
    const reason = override.reason.trim();
    if (reason === "") return { status: "blocked", reportId, reason: "override-reason-required" };
    const overridden: ReportRow = { ...report, sendOverride: true, overrideReason: reason };
    const blockers = await deps.sendBlockers(overridden);
    if (blockers.length > 0)
      return { status: "blocked", reportId, reason: "send-blocked", blockers };
    if ((await deps.overrideReport(reportId, deps.now(), by, reason)) === false)
      return lostRace(deps, reportId, seen);
    return { status: "overridden", reportId, reason };
  }

  // The send-blocker gate: approving a report whose send is already known to
  // throw (no recipients / malformed address / no header image / no report
  // scores) only schedules a red cron run — block with the reasons instead.
  const blockers = await deps.sendBlockers(report);
  if (blockers.length > 0) return { status: "blocked", reportId, reason: "send-blocked", blockers };
  if ((await deps.approveReportRow(reportId, deps.now(), by)) === false)
    return lostRace(deps, reportId, seen);
  return { status: "approved", reportId };
}

function changedSince(report: ReportRow, seen: string | undefined): boolean {
  return seen !== undefined && reportVersion(report) !== seen;
}

/** The write matched nothing, so the row changed after it was read. Name what
 *  changed from a fresh read. */
async function lostRace(
  deps: ApproveDeps,
  reportId: string,
  seen: string | undefined,
): Promise<ApproveResult> {
  const now = await deps.getReportById(reportId);
  if (!now) return { status: "not-found", reportId };
  if (now.sentAt !== null) return { status: "noop", reportId, reason: "already-sent" };
  if (now.withdrawnAt !== null) return { status: "noop", reportId, reason: "withdrawn" };
  if (!now.draftReady) return { status: "noop", reportId, reason: "not-draft-ready" };
  if (changedSince(now, seen)) return { status: "blocked", reportId, reason: "changed" };
  throw new Error(`approve ${reportId}: the write matched no row, and a re-read cannot say why`);
}
