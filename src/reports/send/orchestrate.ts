import { launchedFields } from "../../fleet/site-fields.js";
import { siteSlug, type WebsiteRow } from "../../fleet/site-row.js";
import type { ReportRow } from "../report-row.js";
import { renderReportFromRow, requireLighthouse } from "./render-from-row.js";
import { defaultResendClient, isDefiniteRejection, type ResendClient } from "./resend.js";
import { isIdempotencyConflict } from "./idempotency.js";
import { gatingHealth, isHealthGateClear, isSendOverridden } from "../checklist.js";
import { recordFleetEventsBestEffort } from "../../audits/fleet-events-writer.js";
import { heldUntilDue } from "../due.js";
import type { SiteMirror } from "../../db/site-mirror.js";
import {
  GLOBAL_REPORT_CC,
  REPORT_FROM_ADDRESS,
  isProbablyEmail,
  parseAddresses,
  reportRecipients,
  withGlobalCc,
} from "./addresses.js";

// Re-exported so existing importers keep working. New code that needs only
// these should import ./addresses.js: this module pulls in the whole send
// pipeline (Playwright, Resend's React renderer), about 11 MB in a bundle.
export { GLOBAL_REPORT_CC, isProbablyEmail, parseAddresses, withGlobalCc };

const FROM_ADDRESS = REPORT_FROM_ADDRESS;
const REPLY_TO = "info@reddoorla.com";

export type OrchestrateOptions = {
  resend?: ResendClient;
  /**
   * #646 step 4: the send queue and the fleet roster, read from TURSO.
   *
   * Required rather than defaulted, for the reason the mirrors below are: this
   * function is called directly by tests, and a default would let one reach a
   * live store. The CLI wires `listSendableReports`/`listSites` over one
   * connection.
   */
  sendable: () => Promise<ReportRow[]>;
  roster: () => Promise<WebsiteRow[]>;
  /**
   * The site's header plate, from `sites.header_image*` (design D5 made Turso its
   * source; the re-render path has read it from there since #643). `null` means
   * Turso holds no bytes for that site, and the send refuses it by name.
   */
  loadHeaderPlate: (siteId: string) => Promise<Uint8Array | null>;
  /** #539 Phase 5: the Turso write for the site row a Launch send updates —
   *  the only place the Launch flip lands. Required, not defaulted: this
   *  function is called directly by tests, and a default would open a real
   *  libSQL handle inside the suite. */
  siteMirror: SiteMirror;
  /** #643 (the freeze): the `Sent at` / `Resend message ID` stamp, the only
   *  thing that removes a row from the send queue. The console's already-sent guards (approve, the commentary lock,
   *  re-render) read `sent_at` from Turso. Injected like siteMirror; the CLI wires it
   *  through `mirrorWrite`, so a failed stamp throws. */
  reportSentMirror: (
    reportId: string,
    sentAt: Date,
    messageId: string | null,
    /** The header image the email carried (#2407); null on the 409 replay, whose
     *  email an earlier run rendered. */
    sentHeader: Uint8Array | null,
  ) => Promise<void>;
  /** #1262 (Operator decisions 100): the claim taken right before Resend is
   *  called, conditioned on the row still being sendable under the approval the
   *  queue read (`approvedAt`). `false` means the row was unapproved, withdrawn
   *  or re-approved after the queue was read, and the report is skipped.
   *  Required for the same reason as reportSentMirror. */
  claimForSend: (reportId: string, approvedAt: string | null, at: Date) => Promise<boolean>;
  /** Drops the claim after Resend refused the send outright, so a report whose
   *  send keeps being refused can still be unapproved. */
  releaseSendClaim: (reportId: string) => Promise<void>;
  /** #1613. Approved, unsent, unwithdrawn reports that are NOT draft-ready, so
   *  the queue cannot see them. Each reds the run by name: before this, an empty
   *  queue returned "No reports ready to send." with exit 0 whether or not an
   *  approval existed. The CLI wires it; a test that omits it skips the check. */
  approvedUnqueued?: () => Promise<Array<{ id: string; reportId: string }>>;
  /** R19: approves the clean Maintenance reports due today (`approveCleanReports`),
   *  before the queue is read. The CLI wires it; a caller that omits it sends only what
   *  a person approved. */
  approveUnattended?: (now: Date) => Promise<{ lines: string[]; failed: boolean }>;
  /** The clock the due-date hold reads (P1-117). Defaults to the real time;
   *  tests pin it. */
  now?: () => Date;
};

export async function sendApprovedReports(
  options: OrchestrateOptions,
): Promise<{ output: string; code: number }> {
  const client = options.resend ?? defaultResendClient();

  const now = (options.now ?? (() => new Date()))();
  // R19. A failure here reds the run and never stops what a person approved.
  let unattended: { lines: string[]; failed: boolean } = { lines: [], failed: false };
  try {
    unattended = (await options.approveUnattended?.(now)) ?? unattended;
  } catch (e) {
    unattended = {
      lines: [`✗ could not check for reports to send unattended: ${(e as Error).message}`],
      failed: true,
    };
  }

  const sendable = await options.sendable();
  // #1613. What the queue cannot see. A failed read of it reds the run, but never
  // stops the sends below: it is a check, and the queue is already read.
  let invisibleLines: string[];
  try {
    invisibleLines = ((await options.approvedUnqueued?.()) ?? []).map(
      (r) =>
        `✗ ${r.reportId} — approved but not in the send queue (not draft-ready), so no run will ` +
        `send it. A pending higher-tier draft for the site can hold it out. Unapprove it in the ` +
        `site's report history to clear this, then re-draft it to send it.`,
    );
  } catch (e) {
    invisibleLines = [
      `✗ could not check for approved reports outside the send queue: ${(e as Error).message}`,
    ];
  }
  if (sendable.length === 0) {
    if (invisibleLines.length > 0 || unattended.failed) {
      return { output: [...unattended.lines, ...invisibleLines].join("\n"), code: 1 };
    }
    // #1613. An empty queue from a store that holds no sites is not a quiet day:
    // it is an empty or wrong database, and every approval is somewhere else.
    if ((await options.roster()).length === 0) {
      return {
        output:
          "✗ The send queue is empty and the store holds no sites: this is an empty or wrong " +
          "database (check TURSO_DATABASE_URL), not a day with nothing approved.",
        code: 1,
      };
    }
    return { output: [...unattended.lines, "No reports ready to send."].join("\n"), code: 0 };
  }

  const websites = await options.roster();
  const sites = new Map(websites.map((w) => [w.id, w]));

  const lines: string[] = [...unattended.lines, ...invisibleLines];
  let anyFailed = unattended.failed || invisibleLines.length > 0;
  for (const report of sendable) {
    // P1-28: the queue's WHERE already drops a withdrawn row; this is the
    // backstop for any other `sendable` source.
    if (report.withdrawnAt !== null) {
      lines.push(`• skipped (withdrawn): ${report.reportId}`);
      continue;
    }
    if (heldUntilDue(report, now)) {
      lines.push(
        `• held (approved before its due date; sends on or after ${report.dueOn} PT): ${report.reportId}`,
      );
      continue;
    }
    const site = sites.get(report.siteId);
    if (!site) {
      lines.push(`✗ ${report.reportId} — Site row not found for id=${report.siteId}`);
      anyFailed = true;
      continue;
    }
    try {
      const sent = await sendOne(
        client,
        site,
        report,
        options.loadHeaderPlate,
        options.claimForSend,
        options.releaseSendClaim,
      );
      if (sent === null) {
        lines.push(
          `• skipped (unapproved or withdrawn since the queue was read): ${report.reportId}`,
        );
        continue;
      }
      lines.push(`✓ sent: ${report.reportId} (${sent.display})`);
      // Stamp the send. Caught here rather than thrown so one report's lost
      // stamp still lets the batch continue AND still runs this report's Launch
      // flip below — but it reds the run (`anyFailed`), because nothing else
      // converges the miss.
      try {
        await options.reportSentMirror(report.id, sent.sentAt, sent.messageId, sent.header);
      } catch (e) {
        lines.push(`  ✗ sent-stamp mirror failed for ${report.reportId}: ${(e as Error).message}`);
        anyFailed = true;
      }
      if (report.sendOverride) {
        const failing = gatingHealth({
          reportType: report.reportType,
          autoEvidence: report.autoEvidence ?? {},
        })
          .filter((h) => h.status !== "pass" && h.status !== "n/a")
          .map((h) => h.field);
        await recordFleetEventsBestEffort(
          [
            {
              id: `report_sent_with_override:${report.id}`,
              ts: new Date().toISOString(),
              type: "report_sent_with_override",
              siteId: site.id,
              siteName: site.name,
              summary: `sent with override — ${report.overrideReason ?? ""}`,
              data: { reportId: report.reportId, reason: report.overrideReason, failing },
            },
          ],
          new Date(),
        );
      }
      if (report.reportType === "Launch") {
        try {
          const at = new Date().toISOString();
          // Status and `Launched at` travel together — mirroring them as two
          // updates would open a window where Turso says a site is maintained
          // but never launched.
          await options.siteMirror.site(site.id, launchedFields(at));
          lines.push(`  ↳ launched: ${site.name} flipped to maintained`);
          await recordFleetEventsBestEffort(
            [
              {
                id: `site_launched:${site.id}`,
                ts: new Date().toISOString(),
                type: "site_launched",
                siteId: site.id,
                siteName: site.name,
                summary: "launched — now in maintenance",
                data: null,
              },
            ],
            new Date(),
          );
        } catch (e) {
          // A swallowed flip failure is permanent: Turso — the store lead
          // routing reads — would keep the site in launch-period forever (its
          // leads go operator-only). Red the run instead of shrugging; the
          // email itself already went out.
          lines.push(`  ⚠ launch flip failed for ${site.name}: ${(e as Error).message}`);
          anyFailed = true;
        }
      }
    } catch (e) {
      lines.push(`✗ ${report.reportId} — ${(e as Error).message}`);
      anyFailed = true;
    }
  }
  return { output: lines.join("\n"), code: anyFailed ? 1 : 0 };
}

/**
 * The header plate for one send, from Turso. A site with no plate gets a named
 * error with the command that fixes it — not a silent unillustrated report.
 */
async function headerPlateFor(
  site: WebsiteRow,
  loadHeaderPlate: (siteId: string) => Promise<Uint8Array | null>,
): Promise<{ bytes: Uint8Array; source: "turso" }> {
  const stored = await loadHeaderPlate(site.id);
  if (stored) return { bytes: stored, source: "turso" };
  const slug = siteSlug(site.name);
  throw new Error(
    `Site '${site.name}' has no Header image: no header plate in Turso — ` +
      `run \`reddoor-maint header-image ${slug || site.name} --write-back\``,
  );
}

/** What the caller stamps (`messageId` null on the 409 path), plus the display
 *  string for the ✓ line. */
type SentStamp = {
  display: string;
  sentAt: Date;
  messageId: string | null;
  header: Uint8Array | null;
};

async function sendOne(
  client: ResendClient,
  site: WebsiteRow,
  report: ReportRow,
  loadHeaderPlate: (siteId: string) => Promise<Uint8Array | null>,
  claimForSend: OrchestrateOptions["claimForSend"],
  releaseSendClaim: OrchestrateOptions["releaseSendClaim"],
): Promise<SentStamp | null> {
  // Hard health gate: a Maintenance/Testing report whose gating evidence isn't all pass/n/a must
  // never go out — even if "Approved to send" was set directly in the store. Throw so the row is
  // skipped and `Sent at` stays null (at-least-once retry preserved). Launch/Announcement have no
  // gating fields → vacuously clear. A logged send-anyway override (Phase 10) bypasses the gate.
  const gateReport = { reportType: report.reportType, autoEvidence: report.autoEvidence ?? {} };
  if (!isHealthGateClear(gateReport) && !isSendOverridden(report)) {
    const failing = gatingHealth(gateReport)
      .filter((h) => h.status !== "pass" && h.status !== "n/a")
      .map((h) => {
        const note = report.autoEvidence?.[h.field]?.note;
        return `${h.field} (${h.status}${note ? `: ${note}` : ""})`;
      })
      .join("; ");
    throw new Error(`Report ${report.reportId} health gate not clear — ${failing}`);
  }
  // Fail fast, before the header fetch and the sharp downscale. Same rule and
  // same message the renderer enforces — shared, not restated.
  requireLighthouse(report);

  // Resolve + validate recipients BEFORE the expensive work (header fetch + sharp
  // downscale + full MJML render). A misconfigured-recipients site is a guaranteed
  // failure, so fail fast here rather than after burning that work. Same checks +
  // messages as before — only the position moved.
  // reportRecipients runs pointOfContact through the parser too: operators
  // sometimes paste "a@x, b@y" into that single-line field. Its CC carries the
  // per-site CC, the site's Reddoor contact (P1-127) and the ops inbox.
  const { to, cc: finalCc } = reportRecipients(site);
  if (to.length === 0) {
    throw new Error(
      `Site '${site.name}' has no recipients (Report recipients (To) AND point of contact are both empty)`,
    );
  }
  for (const addr of to) {
    if (!isProbablyEmail(addr)) {
      throw new Error(
        `Site '${site.name}' recipient is malformed: ${addr} — use a bare address only ` +
          `(no \`Name <addr>\` display-name syntax); fix Report recipients (To) or point of contact in the site's details`,
      );
    }
  }
  for (const addr of finalCc) {
    if (!isProbablyEmail(addr)) {
      throw new Error(
        `Site '${site.name}' CC is malformed: ${addr} — fix Report recipients (CC) or Reddoor contact in the site's details`,
      );
    }
  }

  const header = await headerPlateFor(site, loadHeaderPlate);
  console.log(`REPORT_SEND report=${report.reportId} site=${site.name} header=${header.source}`);
  // ONE render path, shared with the console's on-demand re-render — so a
  // preview cannot drift from what the client actually receives. The assembly
  // that used to live here moved into renderReportFromRow unchanged.
  const { html, attachments, subject, previewHeader } = await renderReportFromRow(
    site,
    report,
    header.bytes,
  );

  const payload: Parameters<ResendClient["send"]>[0] = {
    from: FROM_ADDRESS,
    to,
    replyTo: REPLY_TO,
    subject,
    html,
    attachments,
    // Stable across retries of the same row — if stamping fails after a
    // successful Resend, the next --send-ready replays with the same key and
    // Resend returns the original message id rather than sending a duplicate.
    idempotencyKey: `report:${report.id}`,
  };
  // Always CC the Reddoor contact and the ops inbox (info@reddoorla.com), in
  // addition to any per-site CC.
  if (finalCc.length > 0) payload.cc = finalCc;

  // The last step before the email leaves: anything that changed the row since
  // the queue was read, an unapprove above all, wins here.
  if (!(await claimForSend(report.id, report.approvedAt, new Date()))) return null;

  let result: Awaited<ReturnType<ResendClient["send"]>>;
  try {
    result = await client.send(payload);
  } catch (err) {
    // The send path is at-least-once: client.send succeeds → the caller stamps
    // `Sent at` (the ONLY thing that removes the row from listSendableReports). If
    // the stamp failed on a PRIOR run, `Sent at` stayed null and the row replays
    // here. By replay time the rendered body has usually changed
    // (operator Commentary edit, `report --due` rewrote scores, or the header
    // re-encodes non-deterministically), so Resend rejects the same-key
    // (`report:<id>`) / different-body re-send with a 409 (`invalid_idempotent_request`).
    //
    // That 409 means the email ALREADY WENT OUT under this key on the prior run.
    // Do NOT re-throw and do NOT re-send (re-throwing leaves the row unstamped, and
    // after the 24h key TTL a SECOND real email would go out). Instead return success
    // so the caller stamps the row (it stops replaying) and runs the Launch flip —
    // which self-heals a launch that sent-but-never-flipped on the prior run.
    //
    // Any OTHER error (real network/Resend failure) re-throws, exactly as before, so
    // a genuine failure still fails loudly and the row replays next run.
    if (isIdempotencyConflict(err)) {
      // `Sent at` ONLY — the original send's messageId is unrecoverable on
      // the 409 path, so we leave `Resend message ID` null rather than writing a
      // sentinel that would masquerade as a real id and orphan webhook lookups.
      // Still return the sentinel string so the caller logs the already-sent path
      // and runs the Launch flip.
      console.log(`↻ already sent (idempotency conflict): ${report.reportId}`);
      return { display: "idempotent-conflict", sentAt: new Date(), messageId: null, header: null };
    }
    // Resend refused the send, so no email went out: drop the claim, or the row
    // stays un-unapprovable for as long as the refusal repeats. An ambiguous
    // failure keeps it, because the email may have left.
    if (isDefiniteRejection(err)) {
      try {
        await releaseSendClaim(report.id);
      } catch (e) {
        console.warn(`claim release failed for ${report.reportId}: ${(e as Error).message}`);
      }
    }
    throw err;
  }
  return {
    display: result.messageId,
    sentAt: new Date(),
    messageId: result.messageId,
    header: previewHeader,
  };
}
