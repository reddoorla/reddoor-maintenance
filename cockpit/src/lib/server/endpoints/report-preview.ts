import type { Context } from "@netlify/functions";
import { requireOperator, denialResponse } from "../../../../../src/dashboard/index.js";
import { openDb, readDbConfig } from "../../../../../src/db/client.js";
import { getReportPreview } from "../../../../../src/db/fleet-state.js";
import { loadHeaderImage } from "../../../../../src/db/header-images.js";
import { CHECK_CID } from "../../../../../src/reports/maintenance-email/assets/index.js";
import {
  dataUri,
  headerCidsIn,
  resolvePreviewImages,
} from "../../../../../src/reports/preview-images.js";
// The send's own check.png, inlined by Vite at build: the function ships no
// asset files, so `loadBundledImages`' disk read cannot run here. The test pins
// these bytes to that read's.
import checkPngDataUri from "../../../../../src/reports/maintenance-email/assets/check.png?inline";
import { handlerError } from "../../../../../src/dashboard/handler-helpers.js";
import { isReportId } from "../../../../../src/fleet/report-id.js";

// Serve a report's rendered body from Turso (reports.rendered_html), behind the
// same operator auth as every other dashboard page. The body is the email's
// HTML, whose images are `cid:` attachments a browser cannot load, so each known
// one is swapped for a `data:` URI of the bytes the send attaches: the header
// stored beside the body (reports.preview_header, made by the send's own
// `prepareSentHeader`), else the site's plate for a body rendered before it; and
// the bundled check. The stored body is not changed.

function plainText(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...headers },
  });
}

/** The site's stored plate, for a body stored before its header was: the same
 *  screenshot and domain the send uses, without the report type's headline. */
async function plateDataUri(
  db: Awaited<ReturnType<typeof openDb>>,
  siteId: string | null,
): Promise<string | null> {
  if (!siteId) return null;
  const plate = await loadHeaderImage(db, siteId);
  return plate ? dataUri(plate.contentType, plate.bytes) : null;
}

export default async (req: Request, ctx: Context): Promise<Response> => {
  if (req.method !== "GET") return plainText("Method not allowed.", 405);

  // Opened as a link in a new tab, so a navigation — redirect rather than 401,
  // even though the path sits under /api/.
  const auth = requireOperator(req, { wants: "redirect" });
  if (!auth.ok) return denialResponse(auth.denial);

  if (!process.env.TURSO_DATABASE_URL) {
    console.error("[report-preview] TURSO_DATABASE_URL missing");
    return plainText("Turso env missing", 500);
  }

  const id = ctx.params?.id;
  // Both report id shapes — `rec…` (pre-#646) and a minted
  // `report_<ULID>` — and nothing else: anything else is a probe, not a report.
  if (!id || !isReportId(id)) return plainText("Not found.", 404);

  try {
    const db = await openDb(readDbConfig());
    const report = await getReportPreview(db, id);
    if (!report) return plainText("No rendered body stored for this report.", 404);
    const sources = new Map<string, string>([[CHECK_CID, checkPngDataUri]]);
    const headerIds = headerCidsIn(report.html);
    if (headerIds.length > 0) {
      const header = report.previewHeader
        ? dataUri("image/jpeg", report.previewHeader)
        : await plateDataUri(db, report.siteId);
      if (header) for (const cid of headerIds) sources.set(cid, header);
    }
    return new Response(resolvePreviewImages(report.html, sources), {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        // Never index. Never cache: "refresh preview" rewrites the body, and a
        // cached copy would show the old scores for minutes after it (P1-34).
        "x-robots-tag": "noindex",
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    return handlerError("report-preview", err);
  }
};
