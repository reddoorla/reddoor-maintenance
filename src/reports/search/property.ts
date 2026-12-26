const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

export function normalizeSearchConsoleProperty(raw: string): string | null {
  const v = raw.trim();
  const domain = /^sc-domain:(.+)$/i.exec(v);
  if (domain) {
    const host = domain[1]!.trim();
    return HOST.test(host) ? `sc-domain:${host.toLowerCase()}` : null;
  }
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.search || url.hash || url.username || url.password) return null;
  if (!HOST.test(url.hostname)) return null;
  return url.href.endsWith("/") ? url.href : `${url.href}/`;
}

/** Whether `property` answers for `url`: a Domain property for its host and every subdomain,
 *  a URL-prefix one only for addresses under its prefix, so the `www` one does not cover the
 *  apex and the `/blog/` one does not cover the home page. False for an address that does not
 *  parse. */
export function propertyCovers(property: string, url: string): boolean {
  const p = property.trim();
  try {
    const page = new URL(url);
    if (!/^sc-domain:/i.test(p)) return page.href.startsWith(new URL(p).href);
    const domain = p.slice("sc-domain:".length).trim().toLowerCase();
    return page.hostname === domain || page.hostname.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}
