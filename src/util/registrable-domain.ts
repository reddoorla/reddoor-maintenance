/**
 * The registrable domain, roughly.
 *
 * `www.acme.co.uk` → `acme.co.uk`. Done with a short list of known two-label
 * public suffixes rather than the full Public Suffix List, which is a
 * dependency and a monthly update for a job this small. A miss asks about the
 * wrong name: `acme.uk.com` reads as `uk.com`, whose registration is not Acme's.
 * Add the suffix here when a site on one joins the fleet.
 */
const TWO_LABEL_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "me.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.za",
  "com.br",
  "co.jp",
  "co.in",
  "com.mx",
  "com.sg",
]);

export function registrableDomain(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || !host.includes(".")) return null;
  const parts = host.split(".");
  if (parts.length < 2) return null;
  const lastTwo = parts.slice(-2).join(".");
  if (TWO_LABEL_SUFFIXES.has(lastTwo) && parts.length >= 3) return parts.slice(-3).join(".");
  return lastTwo;
}
