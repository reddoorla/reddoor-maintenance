import type { RequestEvent } from "@sveltejs/kit";
import { LEAD_TIMING } from "../util/lead-timing.js";
import { TEST_MODE_ID } from "./types.js";

/**
 * Tell the page the ingest stored its submission as `id`, so the GA4 tag sends
 * one `generate_lead`. Call it only after the ingest said yes: a submission this
 * package's bot screen dropped looks like a success to the visitor and is not a
 * lead. One the ingest itself files as spam is stored and answered like any
 * other, so it does count.
 */
export function markLead(event: RequestEvent, formType: string, id: string): void {
  // A probe is accepted and never stored.
  if (id === TEST_MODE_ID) return;
  try {
    event.setHeaders({ "server-timing": `${LEAD_TIMING};desc="${encodeURIComponent(formType)}"` });
  } catch (err) {
    // The lead is already stored. A SvelteKit that refuses a second
    // Server-Timing header must cost the count, not the visitor's answer.
    console.warn(`[forms-ingest] ${formType}: lead not marked for analytics: ${String(err)}`);
  }
}
