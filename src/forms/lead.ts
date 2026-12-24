import type { RequestEvent } from "@sveltejs/kit";
import { LEAD_TIMING } from "../util/lead-timing.js";

/**
 * Tell the page its submission was stored, so the GA4 tag sends one
 * `generate_lead`. Call it only after the ingest said yes: a bot-screened
 * submission looks like a success to the visitor and is not a lead.
 */
export function markLead(event: RequestEvent, formType: string): void {
  try {
    event.setHeaders({ "server-timing": `${LEAD_TIMING};desc="${encodeURIComponent(formType)}"` });
  } catch (err) {
    // The lead is already stored. A SvelteKit that refuses a second
    // Server-Timing header must cost the count, not the visitor's answer.
    console.warn(`[forms-ingest] ${formType}: lead not marked for analytics: ${String(err)}`);
  }
}
