import { siteSlug, type WebsiteRow } from "../../fleet/site-row.js";
import { registrationFields } from "../../fleet/site-fields.js";
import type { FleetRoster } from "../../fleet/roster.js";
import type { HealthMirror } from "../../audits/health-mirror.js";
import {
  REGISTRATION_ALERT_DAYS,
  REGISTRATION_URGENT_DAYS,
  registrationDays,
  registrationExpiry,
  watchedDomain,
} from "../../audits/registration.js";
import { fetchRdap } from "../../prospect/dns.js";

/** Injectable wiring; every default is the real path. */
export type RegistrationExpiryDeps = {
  roster: FleetRoster;
  makeMirror: () => Promise<HealthMirror>;
  /** The registry's RDAP record, or null when it did not answer. */
  rdap: (domain: string) => Promise<unknown | null>;
  now: () => Date;
};

/** A domain whose registry certainly publishes an expiry. When this reads unknown, the
 *  lookup is what is broken, and the run writes nothing. */
export const REGISTRATION_CONTROL_DOMAIN = "reddoorla.com";

/**
 * `registration-expiry --fleet [--write-back]` (R26): days until each site's domain
 * registration lapses, from RDAP. The nightly `domain` audit reads only the TLS
 * certificate, which renews itself; a lapsed registration takes the site and the client's
 * email down at once.
 *
 * A lookup that gives no date is `unknown`, printed as a warning and never written: the
 * stored stamp then ages, and `collectRegistrationAlerts` counts the domain as unknown.
 * Without `--write-back` it only prints.
 */
export async function runRegistrationExpiryCommand(
  opts: { fleet?: boolean | undefined; writeBack?: boolean | undefined },
  deps: Partial<RegistrationExpiryDeps> = {},
): Promise<{ output: string; code: number }> {
  if (!opts.fleet) {
    return { output: "registration-expiry currently supports only --fleet", code: 2 };
  }
  const rdap = deps.rdap ?? fetchRdap;
  const now = deps.now?.() ?? new Date();
  const lookup = async (domain: string): Promise<string | null> => {
    // One retry: a registry that drops a single request is not an unknown domain.
    for (let attempt = 0; attempt < 2; attempt++) {
      const expiresAt = registrationExpiry(await rdap(domain).catch(() => null), now);
      if (expiresAt !== null) return expiresAt;
    }
    return null;
  };

  if ((await lookup(REGISTRATION_CONTROL_DOMAIN)) === null) {
    return {
      output: `::error::registration-expiry: the control ${REGISTRATION_CONTROL_DOMAIN} gave no expiry date, so RDAP is not answering here — nothing written`,
      code: 1,
    };
  }

  const roster =
    deps.roster ??
    (async () => {
      const { readFleetRoster } = await import("../../fleet/roster.js");
      return readFleetRoster();
    });
  const byDomain = new Map<string, WebsiteRow[]>();
  for (const row of await roster()) {
    const domain = watchedDomain(row);
    if (domain !== null) byDomain.set(domain, [...(byDomain.get(domain) ?? []), row]);
  }

  const mirror = opts.writeBack
    ? await (
        deps.makeMirror ??
        (async () => {
          const { makeHealthMirror } = await import("../../audits/health-mirror.js");
          return makeHealthMirror();
        })
      )()
    : null;

  const found: { days: number; text: string }[] = [];
  const unknown: string[] = [];
  let mirrored = 0;
  let mirrorFailed = 0;
  for (const [domain, rows] of byDomain) {
    const sites = rows.map((r) => siteSlug(r.name)).join(", ");
    const expiresAt = await lookup(domain);
    const days = registrationDays(expiresAt, now);
    if (expiresAt === null || days === null) {
      unknown.push(
        `::warning::registration-expiry: ${domain} (${sites}) unknown, the registry gave no expiry date`,
      );
      continue;
    }
    const text = `${domain} (${sites}) ${days} days, expires ${expiresAt.slice(0, 10)}`;
    found.push({
      days,
      text: days <= REGISTRATION_ALERT_DAYS ? `::warning::registration-expiry: ${text}` : text,
    });
    if (!mirror) continue;
    for (const row of rows) {
      try {
        if (
          await mirror(
            row.id,
            registrationFields({ domain, expiresAt, checkedAt: now.toISOString() }),
          )
        ) {
          mirrored++;
        } else {
          mirrorFailed++;
          console.error(`[health-mirror] ${row.name}: no site_health row matched`);
        }
      } catch (e) {
        mirrorFailed++;
        console.error(`[health-mirror] ${row.name}: ${(e as Error).message}`);
      }
    }
  }
  const within = (n: number) => found.filter((f) => f.days <= n).length;
  return {
    output: [
      ...unknown,
      ...found.sort((a, b) => a.days - b.days).map((f) => f.text),
      `REGISTRATION_EXPIRY_SUMMARY domains=${byDomain.size} known=${found.length} unknown=${unknown.length} within_60=${within(REGISTRATION_ALERT_DAYS)} within_30=${within(REGISTRATION_URGENT_DAYS)} mirrored=${mirrored} mirror_failed=${mirrorFailed}`,
    ].join("\n"),
    code: mirrorFailed > mirrored ? 1 : 0,
  };
}
