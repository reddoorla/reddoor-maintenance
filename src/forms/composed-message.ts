/** Browser-safe (no imports): the cockpit and the notification email both read a
 *  site-composed lead's extra fields with this rule.
 *
 *  A site that wrote `message` from its own template sends `composedMessage: true`
 *  and the visitor's own words in `visitorText`. ingest.ts sets both on the stored
 *  row, and only the exact boolean `true` counts. Any other value leaves both keys
 *  as ordinary fields. */
export const SITE_COMPOSED_KEYS: ReadonlySet<string> = new Set(["composedMessage", "visitorText"]);

export function isSiteComposed(extra: Record<string, unknown>): boolean {
  return extra.composedMessage === true;
}
