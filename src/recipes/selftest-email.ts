import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { siteSlug } from "../fleet/site-row.js";
import { ELIGIBLE_STATUSES } from "../reports/due.js";
import type { WebsiteRow } from "../fleet/site-row.js";
import { prepareHeaderImage } from "../reports/maintenance-email/header-image.js";
import { applyReportTypeHeadline } from "../reports/header-image/index.js";
import { buildReportDataForSite, scoresFromRow } from "../reports/report-data.js";
import { renderReportEmail } from "../reports/send/render-email.js";
import { defaultResendClient, type ResendClient } from "../reports/send/resend.js";
import { parseAddresses, isProbablyEmail } from "../reports/send/addresses.js";
import { operatorEmail } from "../util/operator.js";
import type { ReportType } from "../reports/types.js";

const FROM_ADDRESS = "Reddoor Reports <reports@reddoorla.com>";
const REPLY_TO = "info@reddoorla.com";

export type SelftestEmailDeps = {
  /** The fleet roster. Defaults to Turso (`readFleetRoster`). */
  roster?: () => Promise<WebsiteRow[]>;
  /** A site's clean header plate, or null when none is stored. Defaults to
   *  Turso's `loadHeaderImage`, the same plate the real send reads. */
  loadHeaderPlate?: (siteId: string) => Promise<Uint8Array | null>;
  /** Resend client. Defaults to the real client. */
  resend?: ResendClient;
  /** Single-site slug. Mutually exclusive with `all`. */
  site?: string;
  /** All `maintenance` sites (one email each). Mutually exclusive with `site`. */
  all?: boolean;
  /** Report type to preview. Default "Announcement". */
  type?: ReportType;
  /** Raw `--to` (comma- or newline-separated). Default: the operator inbox. */
  to?: string;
  /** Render only; write reports/<slug>/selftest-<type>.html, never send. */
  dryRun?: boolean;
  /** Single timestamp driving the window + completedOn. */
  now?: Date;
  /** The site's lead timestamps for the LEADS block (P1-127). Absent, no block. */
  leadsForSite?: (site: { id: string; url: string }) => Promise<readonly string[]>;
};

export type SelftestEmailSiteResult =
  | { site: string; status: "sent" | "dry-run"; subject: string; recipients: string[] }
  | { site: string; status: "skipped"; reason: string }
  | { site: string; status: "error"; message: string };

export type SelftestEmailResult = { results: SelftestEmailSiteResult[] };

/** Resolve the recipient list: explicit `--to` (validated) else the operator default. */
function resolveRecipients(to: string | undefined): string[] {
  const operator = operatorEmail();
  const parsed = to ? parseAddresses(to) : null;
  const list = parsed ?? [operator];
  for (const addr of list) {
    if (!isProbablyEmail(addr)) {
      throw Object.assign(new Error(`--to has a malformed address: ${addr}`), { exitCode: 2 });
    }
  }
  return list;
}

/**
 * Send (or dry-render) a single report email per target site to the operator/`--to`, with NO
 * store side effects (no draft, queue, or stamp). Mirrors the production render+send via the
 * shared `renderReportEmail` seam, so the preview matches a real send. One bad site never aborts
 * `--all` (per-site try/catch). Sites missing stored scores or a header image are skipped.
 */
export async function selftestEmail(deps: SelftestEmailDeps): Promise<SelftestEmailResult> {
  const resend = deps.resend ?? defaultResendClient();
  const type: ReportType = deps.type ?? "Announcement";
  const now = deps.now ?? new Date();
  const recipients = resolveRecipients(deps.to);

  const websites = await (deps.roster ?? readRoster)();
  const loadHeaderPlate = deps.loadHeaderPlate ?? loadHeaderPlateFromDb;
  let targets: WebsiteRow[];
  if (deps.all) {
    // The report-eligible set (maintained + hosted-only), not a hard-coded "maintained" —
    // the latter silently excluded hosting sites and implied a type↔status coupling that
    // doesn't exist (the requested --type drives the rendered template; single-site mode
    // applies no status filter at all).
    targets = websites.filter((w) => w.status !== null && ELIGIBLE_STATUSES.has(w.status));
  } else if (deps.site) {
    const wanted = siteSlug(deps.site);
    targets = websites.filter((w) => siteSlug(w.name) === wanted);
  } else {
    throw Object.assign(new Error("Provide a site slug or --all"), { exitCode: 2 });
  }

  const results: SelftestEmailSiteResult[] = [];
  for (const w of targets) {
    try {
      const scores = scoresFromRow(w);
      if (!scores) {
        results.push({ site: w.name, status: "skipped", reason: "missing Lighthouse scores" });
        continue;
      }
      const plate = await loadHeaderPlate(w.id);
      if (!plate) {
        results.push({ site: w.name, status: "skipped", reason: "no Header image" });
        continue;
      }
      // Mirror orchestrate.ts exactly: the stored header is the CLEAN plate, so the
      // report type's headline has to be stamped on before downscaling. Omitting this
      // step made every selftest preview ship a header with an EMPTY headline band —
      // the one thing a preview exists to catch, silently wrong in the preview itself.
      const withHeadline = await applyReportTypeHeadline(plate, type);
      const header = await prepareHeaderImage(withHeadline);
      const slug = siteSlug(w.name);
      const reportData = await buildReportDataForSite(w, type, now, {
        scores,
        header,
        ...(deps.leadsForSite ? { leadsForSite: deps.leadsForSite } : {}),
      });
      const { html, attachments, subject } = await renderReportEmail(reportData, {
        header,
        cidName: `${slug}-header`,
      });

      if (deps.dryRun) {
        const path = `reports/${slug}/selftest-${type.toLowerCase()}.html`;
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, html, "utf-8");
        results.push({ site: w.name, status: "dry-run", subject, recipients });
        continue;
      }

      await resend.send({
        from: FROM_ADDRESS,
        to: recipients,
        replyTo: REPLY_TO,
        subject,
        html,
        attachments,
      });
      results.push({ site: w.name, status: "sent", subject, recipients });
    } catch (err) {
      results.push({
        site: w.name,
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { results };
}

async function readRoster(): Promise<WebsiteRow[]> {
  const { readFleetRoster } = await import("../fleet/roster.js");
  return readFleetRoster();
}

async function loadHeaderPlateFromDb(siteId: string): Promise<Uint8Array | null> {
  const [{ openDb, readDbConfig }, { loadHeaderImage }] = await Promise.all([
    import("../db/client.js"),
    import("../db/header-images.js"),
  ]);
  return (await loadHeaderImage(await openDb(readDbConfig()), siteId))?.bytes ?? null;
}
