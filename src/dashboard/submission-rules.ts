import type { SubmissionRow } from "../reports/submission-row.js";

/**
 * Display rules for a submission that every renderer of one shares: the
 * Netlify functions' string renderer and the SvelteKit cockpit (#582). Kept out
 * of the renderer module so the cockpit never imports a renderer.
 */

/** A submission belongs in the per-site strip unless it was auto-filtered as spam
 *  (status "spam_auto"): auto-spam is reviewed only on /submissions, so it never
 *  crowds the real-lead window. PURE. */
export function isVisibleInStrip(s: SubmissionRow): boolean {
  return s.status !== "spam_auto";
}

/** A lead whose notification failed to send and nobody has acknowledged: what the
 *  `notify-failed:` alarm counts, so every list that alarm points at must show the
 *  row however old it is. `unsentLead` in db/submissions.ts is the SQL twin. PURE. */
export function isUnsentLead(s: SubmissionRow): boolean {
  return (
    s.notifyStatus === "failed" && !s.bounceAckAt && s.status !== "spam" && s.status !== "spam_auto"
  );
}

/** The fan-out tokens that did NOT succeed (see ingest.ts for the grammar: one
 *  `<destination>:<outcome>` token per attempt, `ok` being the only good outcome).
 *  A failure here means the signup never reached that destination — the row itself
 *  still looks perfectly healthy, which is exactly why it needs surfacing. PURE. */
export function fanoutFailures(fanoutStatus: string | null | undefined): string[] {
  return (fanoutStatus ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "" && !t.endsWith(":ok"));
}

/** The most characters of one visitor-written field the cockpit's snapshot keeps (snapshot.ts
 *  says why). A longer stored value is a cut one: the kept text and a note of what was cut.
 *  It lives here because the pages read it too, and snapshot.ts is server-only. */
export const SNAPSHOT_FIELD_MAX = 20_000;
