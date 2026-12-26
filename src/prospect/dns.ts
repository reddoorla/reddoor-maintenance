/**
 * What the domain itself says, as opposed to what the website says.
 *
 * Five questions, one lookup each, and none of them touches the prospect's web
 * server at all — so this is the cheapest section of the whole audit and the
 * one nobody else sends. "Anyone can send email as you" and "your domain
 * renews in 41 days" are findings a reader acts on the same afternoon, and
 * neither is visible from any amount of reading their HTML.
 *
 * `basics.ts` deliberately excludes TLS certificate expiry, on the grounds that
 * a successful https fetch already proved the certificate valid to a real
 * client. DOMAIN expiry is a different thing entirely — nothing about today's
 * successful request tells you the registration lapses in six weeks — which is
 * why it belongs here and that one does not.
 *
 * EVERY FAILURE MODE HERE IS OURS. A DNS timeout, a resolver that refuses, an
 * RDAP service that is down, a TLD that publishes no expiry: each is a gap in
 * our measurement and each must come back `unmeasured`. The one thing this
 * module must never do is report "no SPF record" because the lookup failed —
 * that is our network outage printed as their security hole.
 */

import { registrableDomain } from "../util/registrable-domain.js";

export type DnsFindings = {
  /** False when the domain itself could not be determined — nothing below is
   *  then attributable to the prospect. */
  measured: boolean;
  domain: string | null;
  /** The apex TXT record starting `v=spf1`, or null when there is none.
   *  `undefined` means the lookup did not answer — a different claim. */
  spf: string | null | undefined;
  /** The `_dmarc` TXT record starting `v=DMARC1`. Same three states. */
  dmarc: string | null | undefined;
  /** Mail exchangers for the apex, lowest preference first. */
  mx: string[] | undefined;
  /** Whether the domain in a published `mailto:` can receive mail. Null when
   *  the site publishes no email address to check. */
  contactMx: { domain: string; hasMx: boolean } | null | undefined;
  /** ISO date the registration lapses, from RDAP. Undefined when RDAP did not
   *  answer or the registry publishes no expiry, which many ccTLDs do not. */
  expiresAt: string | undefined;
};

export type DnsDeps = {
  /** TXT records for a name. Throwing means "we could not ask", never "none". */
  resolveTxt: (name: string) => Promise<string[][]>;
  resolveMx: (name: string) => Promise<{ exchange: string; priority: number }[]>;
  /** RDAP lookup for a domain, returning the raw JSON body or null. */
  rdap: (domain: string) => Promise<unknown | null>;
};

/**
 * Which RDAP server is authoritative for this domain's TLD.
 *
 * Via IANA's bootstrap registry, NOT via rdap.org. The obvious approach is to
 * hand rdap.org the domain and let it redirect, and it is what the first
 * version did — but rdap.org sits behind Cloudflare and answers a plain fetch
 * with a 403 challenge page. Every expiry then came back "not measured",
 * including for `.com`, where the data is definitely published. A check that is
 * unmeasured everywhere is a broken check, not a fact about the world.
 *
 * The bootstrap is fetched once per process: it is a 590-entry document that
 * changes when a TLD does, and a batch of audits has no business asking IANA
 * for it once per site.
 */
let bootstrapPromise: Promise<Map<string, string> | null> | null = null;

async function rdapBootstrap(): Promise<Map<string, string> | null> {
  bootstrapPromise ??= (async () => {
    try {
      const res = await fetch("https://data.iana.org/rdap/dns.json", {
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { services?: [string[], string[]][] };
      const map = new Map<string, string>();
      for (const [tlds, urls] of body.services ?? []) {
        const base = urls.find((u) => u.startsWith("https://"));
        if (!base) continue;
        for (const tld of tlds) map.set(tld.toLowerCase(), base.endsWith("/") ? base : `${base}/`);
      }
      return map.size > 0 ? map : null;
    } catch {
      return null;
    }
  })();
  const map = await bootstrapPromise;
  // One dropped request is not an answer: let the next lookup ask again.
  if (map === null) bootstrapPromise = null;
  return map;
}

async function rdapBaseFor(domain: string): Promise<string | null> {
  const map = await rdapBootstrap();
  if (!map) return null;
  const labels = domain.split(".");
  // Longest suffix first: `co.uk` before `uk`, because the bootstrap lists
  // both and only one of them is authoritative for the domain in hand.
  for (let i = 1; i < labels.length; i++) {
    const suffix = labels.slice(i).join(".");
    const base = map.get(suffix);
    if (base) return base;
  }
  return null;
}

/** One way of asking DNS. Throws with the codes Node's resolver uses:
 *  `ENOTFOUND` (no such name), `ENODATA` (the name exists, no such record),
 *  anything else for "we could not ask". */
export type DnsBackend = Pick<DnsDeps, "resolveTxt" | "resolveMx">;

/**
 * A name that certainly publishes MX records and a `v=spf1` TXT record. A
 * resolver that cannot find gmail.com's mail servers or its SPF is not telling
 * us anything about anyone else's domain.
 */
export const CONTROL_MX_DOMAIN = "gmail.com";

const dnsError = (code: string, name: string): Error & { code: string } =>
  Object.assign(new Error(`${code} ${name}`), { code });

/**
 * The machine's own resolver, via Node.
 *
 * On its own this is NOT a trustworthy instrument. In a cloud session behind
 * the egress proxy, the resolver answers ENODATA for every name it is asked —
 * gmail.com and google.com included — and ENODATA is the code that means
 * "this name has no such record". The 2026-11-04 audit of
 * medicalsolutionsoftx.com read that as "no MX record" and "no v=spf1 record",
 * while dns.google answered both. Hence `defaultDnsDeps` proves it first.
 */
export const systemDnsBackend: DnsBackend = {
  async resolveTxt(name) {
    const { resolveTxt } = await import("node:dns/promises");
    return resolveTxt(name);
  },
  async resolveMx(name) {
    const { resolveMx } = await import("node:dns/promises");
    return resolveMx(name);
  },
};

/**
 * One TXT answer as its text. Google's JSON gives the text itself,
 * joined and unquoted, and that is returned untouched. Another endpoint
 * (Cloudflare's) gives the zone-file form, `"chunk" "chunk"`, whose `\"`, `\\`
 * and `\059` escapes are decoded chunk by chunk (RFC 1035 5.1), so an escaped
 * record reaches the SPF and DMARC match as what the domain published (#1961).
 */
function txtText(data: string): string {
  const s = data.trim();
  if (!/^"(?:[^"\\]|\\.)*"(?:\s*"(?:[^"\\]|\\.)*")*$/s.test(s)) return data;
  return [...s.matchAll(/"((?:[^"\\]|\\.)*)"/gs)]
    .map((m) =>
      // Decimal escapes are bytes, so a run of them is decoded as UTF-8.
      m[1]!.replace(/((?:\\\d{3})+)|\\(.)/gs, (_, bytes?: string, char?: string) =>
        bytes ? Buffer.from(bytes.slice(1).split("\\").map(Number)).toString("utf8") : char!,
      ),
    )
    .join("");
}

/** The records that name a mail server. A null MX (`0 .`, RFC 7505) is a domain
 *  saying it takes no mail, so it is not one; both resolvers hand it over as an
 *  empty or `.` exchange. */
function mailServers(
  records: { exchange: string; priority: number }[],
): { exchange: string; priority: number }[] {
  return records.filter((r) => !/^\.?$/.test(r.exchange.trim()));
}

/**
 * DNS over HTTPS, via Google's JSON API. It goes out as an ordinary HTTPS
 * request, so it works wherever the audit can fetch the site at all —
 * including through an egress proxy that gives the system resolver nothing.
 */
export function dohDnsBackend(
  fetchImpl: typeof fetch = (...a) => fetch(...a),
  endpoint = "https://dns.google/resolve",
): DnsBackend {
  type DohAnswer = { type?: number; data?: string };
  async function query(name: string, type: 15 | 16): Promise<string[]> {
    let body: { Status?: number; Answer?: DohAnswer[] };
    try {
      const res = await fetchImpl(`${endpoint}?name=${encodeURIComponent(name)}&type=${type}`, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw dnsError("ESERVFAIL", name);
      body = (await res.json()) as typeof body;
    } catch (err) {
      if ((err as { code?: string }).code === "ESERVFAIL") throw err;
      throw dnsError("ECONNREFUSED", name);
    }
    // Status is the DNS RCODE: 0 NOERROR, 3 NXDOMAIN. Anything else (SERVFAIL,
    // REFUSED) is a failure to ask, not an answer about their domain.
    if (body.Status === 3) throw dnsError("ENOTFOUND", name);
    if (body.Status !== 0) throw dnsError("ESERVFAIL", name);
    // Answer can carry a CNAME chain too; keep only the type asked for.
    const data = (body.Answer ?? [])
      .filter((a) => a.type === type && typeof a.data === "string")
      .map((a) => a.data!);
    if (data.length === 0) throw dnsError("ENODATA", name);
    return data;
  }
  return {
    async resolveTxt(name) {
      return (await query(name, 16)).map((d) => [txtText(d)]);
    },
    async resolveMx(name) {
      return (await query(name, 15)).map((d) => {
        const [priority = "", exchange = ""] = d.trim().split(/\s+/);
        return { priority: Number(priority), exchange: exchange.replace(/\.$/, "") };
      });
    },
  };
}

/** How long a backend gets to pass the control. Node's resolver retries with
 *  backoff by default, and a hung one must not hold the fallback for tens of
 *  seconds; one that is merely slow fails over to the next candidate. */
const CONTROL_TIMEOUT_MS = 5_000;

/**
 * Whether this backend can find what is certainly there, for BOTH record types
 * the audit asks for: a resolver that answers MX but gives ENODATA for every
 * TXT name would otherwise pass an MX-only control and report "no SPF" again.
 */
async function passesControl(backend: DnsBackend): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), CONTROL_TIMEOUT_MS);
  });
  const control = (async () => {
    try {
      const [mx, txt] = await Promise.all([
        backend.resolveMx(CONTROL_MX_DOMAIN),
        backend.resolveTxt(CONTROL_MX_DOMAIN),
      ]);
      return mx.length > 0 && joinTxt(txt).some((r) => /^v=spf1\b/i.test(r.trim()));
    } catch {
      return false;
    }
  })();
  try {
    return await Promise.race([control, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The first backend that passes the control, or a stand-in that refuses every
 * question. A refusal throws `EUNPROVEN`, which `lookupDns` reads as
 * unmeasured — "we couldn't check", never "you have no record".
 *
 * Proven once per deps object (one audit), lazily, on the first DNS question.
 */
export function provenDnsBackend(candidates: DnsBackend[]): DnsBackend {
  let chosen: Promise<DnsBackend | null> | null = null;
  const pick = () =>
    (chosen ??= (async () => {
      for (const b of candidates) if (await passesControl(b)) return b;
      return null;
    })());
  return {
    async resolveTxt(name) {
      const b = await pick();
      if (!b) throw dnsError("EUNPROVEN", name);
      return b.resolveTxt(name);
    },
    async resolveMx(name) {
      const b = await pick();
      if (!b) throw dnsError("EUNPROVEN", name);
      return b.resolveMx(name);
    },
  };
}

/** The resolvers an audit tries, in order: the machine's, then DNS over HTTPS. */
export function defaultDnsBackends(): DnsBackend[] {
  return [systemDnsBackend, dohDnsBackend()];
}

/** A proven resolver (the system's, else DNS over HTTPS) plus the registry RDAP
 *  service for the domain's TLD. Nothing here is influenced by the content of
 *  the site being audited. */
export function defaultDnsDeps(backends: DnsBackend[] = defaultDnsBackends()): DnsDeps {
  const dns = provenDnsBackend(backends);
  return {
    resolveTxt: (name) => dns.resolveTxt(name),
    resolveMx: (name) => dns.resolveMx(name),
    rdap: fetchRdap,
  };
}

/** The registry's RDAP record for a domain, or null when it did not answer. */
export async function fetchRdap(domain: string): Promise<unknown | null> {
  const base = await rdapBaseFor(domain);
  if (!base) return null;
  try {
    const res = await fetch(`${base}domain/${encodeURIComponent(domain)}`, {
      headers: { accept: "application/rdap+json" },
      redirect: "follow",
      signal: AbortSignal.timeout(10_000),
    });
    // A 404 is a real answer — this registry has no record — but it is not
    // an expiry date, so it lands as "we learned nothing" either way.
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** Joins the chunks a long TXT record is split into — a DKIM or SPF record over
 *  255 bytes arrives as several strings and means nothing until concatenated. */
const joinTxt = (chunks: string[][]): string[] => chunks.map((c) => c.join(""));

async function txtStartingWith(
  deps: DnsDeps,
  name: string,
  prefix: RegExp,
): Promise<string | null | undefined> {
  try {
    const records = joinTxt(await deps.resolveTxt(name));
    return records.find((r) => prefix.test(r.trim())) ?? null;
  } catch (err) {
    // ENOTFOUND / ENODATA mean the name resolved and carries no such record —
    // a real answer of "none". Anything else (timeout, refused, no resolver)
    // is our failure, and must not be reported as their missing record.
    const code = (err as { code?: string }).code;
    if (code === "ENOTFOUND" || code === "ENODATA") return null;
    return undefined;
  }
}

/** The first plausible ISO date in an RDAP event list. Registries disagree
 *  about casing and about which event names they publish. */
function expiryFrom(rdap: unknown): string | undefined {
  if (!rdap || typeof rdap !== "object") return undefined;
  const events = (rdap as { events?: unknown }).events;
  if (!Array.isArray(events)) return undefined;
  for (const e of events) {
    if (!e || typeof e !== "object") continue;
    const action = String((e as { eventAction?: unknown }).eventAction ?? "").toLowerCase();
    if (!/expir/.test(action)) continue;
    const date = (e as { eventDate?: unknown }).eventDate;
    if (typeof date === "string" && !Number.isNaN(Date.parse(date))) return date;
  }
  return undefined;
}

export async function lookupDns(
  origin: string,
  contactEmails: string[],
  deps: DnsDeps,
): Promise<DnsFindings> {
  let domain: string | null = null;
  try {
    domain = registrableDomain(new URL(origin).hostname);
  } catch {
    domain = null;
  }
  if (!domain) {
    return {
      measured: false,
      domain: null,
      spf: undefined,
      dmarc: undefined,
      mx: undefined,
      contactMx: undefined,
      expiresAt: undefined,
    };
  }

  const [spf, dmarc] = await Promise.all([
    txtStartingWith(deps, domain, /^v=spf1\b/i),
    txtStartingWith(deps, `_dmarc.${domain}`, /^v=DMARC1\b/i),
  ]);

  let mx: string[] | undefined;
  try {
    mx = mailServers(await deps.resolveMx(domain))
      .sort((a, b) => a.priority - b.priority)
      .map((r) => r.exchange.toLowerCase());
  } catch (err) {
    const code = (err as { code?: string }).code;
    mx = code === "ENOTFOUND" || code === "ENODATA" ? [] : undefined;
  }

  // Only an address on a DIFFERENT domain needs its own lookup; one on the
  // site's own domain is already answered by `mx` above.
  const otherDomains = [
    ...new Set(
      contactEmails
        .map((e) => registrableDomain(e.split("@")[1] ?? ""))
        .filter((d): d is string => d !== null && d !== domain),
    ),
  ];
  let contactMx: DnsFindings["contactMx"] = null;
  if (otherDomains.length > 0) {
    const target = otherDomains[0]!;
    try {
      const records = await deps.resolveMx(target);
      contactMx = { domain: target, hasMx: mailServers(records).length > 0 };
    } catch (err) {
      const code = (err as { code?: string }).code;
      contactMx =
        code === "ENOTFOUND" || code === "ENODATA" ? { domain: target, hasMx: false } : undefined;
    }
  }

  return {
    measured: true,
    domain,
    spf,
    dmarc,
    mx,
    contactMx,
    expiresAt: expiryFrom(await deps.rdap(domain)),
  };
}
