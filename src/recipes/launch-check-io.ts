import type { WebsiteRow } from "../fleet/site-row.js";
import type { LaunchCheckDeps, SearchRead, StreamRead } from "./launch-check.js";
import type { PropertyRead } from "../audits/analytics.js";
import { isOwnerRepo } from "../util/owner-repo.js";

const PAGE_TIMEOUT_MS = 15_000;

/** Where the fleet sweeps live: the `prismic-token` step reads them as merged. */
const SWEEP_REPO = "reddoorla/reddoor-maintenance";

/**
 * `launch-check`'s two GitHub reads, unauthenticated, from raw.githubusercontent.com.
 *
 * The fleet's site repos and reddoor-maintenance are public, and the drift sweep
 * already clones them with no token. An authenticated `gh api` read would need a
 * token the PM pass's cloud session does not hold (its proxy answers only for
 * repos attached to that session), and every Prismic site would read `unverified`
 * there for want of one. The CDN can serve a file up to about five minutes stale.
 *
 * A 404 is ambiguous here: the file is absent, or the repo is private, renamed or
 * gone. Only the first may read as "not a Prismic site", or a site we cannot see
 * passes as one that needs no token. So when both config files 404, the repo's
 * `package.json` must answer, as a JSON object, before null is returned; every
 * fleet site is a SvelteKit repo and carries one. A workflow body likewise counts
 * as read only when it carries a `PRISMIC_TOKEN_` line at all, so an empty or
 * error page reads `unverified`, never "line missing".
 */
export function githubRawReads(
  doFetch: typeof fetch,
): Pick<LaunchCheckDeps, "readPrismicRepository" | "readSweepWorkflow"> {
  const raw = async (repo: string, ref: string, path: string): Promise<string | null> => {
    if (!isOwnerRepo(repo)) throw new Error(`${JSON.stringify(repo)} is not owner/repo`);
    const url = `https://raw.githubusercontent.com/${repo}/${ref}/${path}`;
    const res = await doFetch(url, { signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GET ${url} answered ${res.status}`);
    return res.text();
  };
  return {
    readPrismicRepository: async (gitRepo) => {
      const { resolvePrismicConfig } = await import("../prismic/models/config.js");
      const cfg = await resolvePrismicConfig((name) => raw(gitRepo, "HEAD", name));
      if (cfg !== null) return cfg.repositoryName;
      const pkg = await raw(gitRepo, "HEAD", "package.json");
      if (pkg === null) {
        throw new Error(
          `${gitRepo} could not be read at HEAD (no package.json either: private, renamed or gone?)`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(pkg);
      } catch {
        parsed = undefined;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`${gitRepo}: package.json at HEAD is not JSON, so the repo was not read`);
      }
      return null;
    },
    readSweepWorkflow: async (path) => {
      const text = await raw(SWEEP_REPO, "main", path);
      if (text === null) throw new Error(`${path} is not on ${SWEEP_REPO} main`);
      if (!text.includes("PRISMIC_TOKEN_")) {
        throw new Error(
          `${path} on ${SWEEP_REPO} main answered without any PRISMIC_TOKEN_ line, so it was not read as the sweep`,
        );
      }
      return text;
    },
  };
}

/** The account production reads Google as (`docs/runbooks/site-launch.md` step 4). */
const REPORTS_ACCOUNT = "reports@reddoorla.com";

/**
 * The subjects the Google steps must each answer for: `GA_SUBJECT`'s, plus the reports
 * account. A cloud session's `GA_SUBJECT` can name one person, and then `ok` proved only
 * that the person can read the property, not that the reports can.
 */
export function withReportsAccount(subjects: string[]): string[] {
  return subjects.some((s) => s.toLowerCase() === REPORTS_ACCOUNT)
    ? subjects
    : [REPORTS_ACCOUNT, ...subjects];
}

/** Whether Netlify served a response. A proxy in front (Cloudflare) rewrites `server` but
 *  passes `x-nf-request-id` through. */
export function servedByNetlify(headers: Headers): boolean {
  return (
    headers.has("x-nf-request-id") || headers.get("server")?.trim().toLowerCase() === "netlify"
  );
}

/** Every hostname a Netlify project answers for (`readNetlifyDomains`), or null with no token. */
export function netlifyDomainsRead(
  token: string | undefined,
  doFetch: typeof fetch,
): LaunchCheckDeps["readNetlifyDomains"] {
  if (!token) return null;
  return async (netlifyId) => {
    const res = await doFetch(
      `https://api.netlify.com/api/v1/sites/${encodeURIComponent(netlifyId)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      },
    );
    if (!res.ok) throw new Error(`Netlify answered ${res.status} for project ${netlifyId}`);
    const site = (await res.json()) as Record<string, unknown> | null;
    const aliases = Array.isArray(site?.["domain_aliases"]) ? site["domain_aliases"] : [];
    const names = [site?.["custom_domain"], site?.["default_domain"], ...aliases].filter(
      (d): d is string => typeof d === "string" && d.trim() !== "",
    );
    // Every project has its own netlify.app address, so an answer that names nothing was not read.
    if (names.length === 0) throw new Error(`Netlify named no domain for project ${netlifyId}`);
    return names;
  };
}

const READ_WINDOW_DAYS = 7;
const DAY_MS = 86_400_000;

/**
 * The real IO behind `launch-check`. Every Google client is imported lazily:
 * they are central devDependencies, and the CLI entry must not load them at
 * start-up (`scripts/smoke-dist.mjs` refuses a dist that does).
 */
export async function defaultLaunchCheckDeps(): Promise<LaunchCheckDeps> {
  const { readGaConfig } = await import("../reports/ga/config.js");
  const { classifyPropertyError, defaultTagProbe } = await import("../audits/analytics.js");
  const cfg = readGaConfig();

  let probeTag: LaunchCheckDeps["probeTag"];
  try {
    probeTag = await defaultTagProbe();
  } catch {
    probeTag = null;
  }

  const end = new Date();
  const start = new Date(end.getTime() - READ_WINDOW_DAYS * DAY_MS);

  return {
    subjects: () => (cfg ? withReportsAccount(cfg.subjects) : null),
    ...githubRawReads(fetch),
    readProperty: async (propertyId, subject, hostnames): Promise<PropertyRead> => {
      if (!cfg) return { ok: false, kind: "credentials", error: "no GA credentials" };
      const { fetchPeriodUsers } = await import("../reports/ga/client.js");
      try {
        const { current } = await fetchPeriodUsers(
          { propertyId, subjects: [subject], keyPath: cfg.keyPath, hostnames },
          start,
          end,
        );
        return { ok: true, users: current };
      } catch (e) {
        return { ok: false, kind: classifyPropertyError(e), error: (e as Error).message };
      }
    },
    readStreams: async (propertyId, subjects): Promise<StreamRead> => {
      if (!cfg) return { ok: false, kind: "credentials", error: "no GA credentials" };
      const { fetchWebStreamIds } = await import("../reports/ga/admin.js");
      try {
        return {
          ok: true,
          measurementIds: await fetchWebStreamIds(propertyId, subjects, cfg.keyPath),
        };
      } catch (e) {
        return { ok: false, kind: classifyPropertyError(e), error: (e as Error).message };
      }
    },
    probeTag,
    readNetlifyDomains: netlifyDomainsRead(process.env.NETLIFY_PAT, fetch),
    fetchPage: async (url) => {
      const res = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      });
      return {
        status: res.status,
        url: res.url,
        body: await res.text(),
        netlify: servedByNetlify(res.headers),
      };
    },
    readSearch: async (row: WebsiteRow, subject: string): Promise<SearchRead> => {
      if (!cfg) return { ok: false, kind: "credentials", error: "no Search Console credentials" };
      const { fetchSearchPresence } = await import("../reports/search/client.js");
      try {
        const v = await fetchSearchPresence(
          {
            keyPath: cfg.keyPath,
            subjects: [subject],
            property: row.searchConsoleProperty ?? undefined,
            host: row.url,
            query: row.searchQuery?.trim() || row.name,
          },
          start,
          end,
        );
        return { ok: true, propertyFound: v.propertyFound, property: v.property ?? null };
      } catch (e) {
        return { ok: false, kind: classifyPropertyError(e), error: (e as Error).message };
      }
    },
  };
}
