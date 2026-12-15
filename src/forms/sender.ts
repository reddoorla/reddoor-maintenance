/**
 * The address a site's form emails come FROM (2026-12-14, Roalson).
 *
 * Every site sent from `forms@reddoorla.com` until a client asked for its own
 * domain. A site may now name its own sender in `sites.forms_from`, but only on
 * a domain verified in our Resend account: mail From an unverified domain
 * either fails DMARC and lands in spam, or Resend refuses it outright, and the
 * lead's notification would be lost. So the address is checked against
 * {@link VERIFIED_SENDER_DOMAINS} twice, with this one predicate: at save in
 * the dashboard (dashboard/site-details.ts), and again at send, where a value
 * that does not pass falls back to the shared address with a warning.
 *
 * Adding a domain is a manual step, in this order: add the domain in Resend,
 * have its DNS records added, wait for Resend to read `verified`
 * (`GET https://api.resend.com/domains/<id>`), then add it here in a PR.
 */

/** The shared sender, and the fallback for every site without a verified one. */
export const FORMS_FROM = "forms@reddoorla.com";

/** Domains whose status in Resend is `verified`, exactly as Resend names them.
 *  An exact match only: a subdomain is a separate Resend domain with its own
 *  DKIM key, so `mail.roalson.com` is not covered by `roalson.com`. */
export const VERIFIED_SENDER_DOMAINS: readonly string[] = ["reddoorla.com", "roalson.com"];

/** One bare address: no display name, no angle brackets, no whitespace, no
 *  comma, so a stored value can never smuggle a second header or recipient.
 *  The local part is a dot-atom (no leading, trailing or doubled dot): Resend
 *  refuses such a From, and a refused From would lose the lead's email. */
const BARE_ADDRESS_RE =
  /^[A-Za-z0-9_%+-]+(?:\.[A-Za-z0-9_%+-]+)*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/;

/** True when `addr` (already trimmed) is one bare address on a verified domain. */
export function isVerifiedSenderAddress(addr: string): boolean {
  const m = BARE_ADDRESS_RE.exec(addr);
  return m !== null && VERIFIED_SENDER_DOMAINS.includes(m[1]!.toLowerCase());
}

/** The From address for a site's form emails: its own `formsFrom` when that
 *  passes {@link isVerifiedSenderAddress}, else {@link FORMS_FROM}. A set value
 *  that is refused is logged, since it means a setting is being ignored. */
export function formsFromAddress(site: { name: string; formsFrom: string | null }): string {
  const own = site.formsFrom?.trim() ?? "";
  if (own === "") return FORMS_FROM;
  if (isVerifiedSenderAddress(own)) return own;
  console.warn(
    `[forms] ${site.name}: Forms From ${JSON.stringify(own)} is not on a Resend-verified domain ` +
      `(${VERIFIED_SENDER_DOMAINS.join(", ")}); sending from ${FORMS_FROM}`,
  );
  return FORMS_FROM;
}
