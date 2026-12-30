// The privacy placeholder gate (decision 2026-12-10-1959, answer 3(a)).
//
// The starter's /privacy page reads the client's legal name, privacy contact
// email and effective date from `src/lib/site-config.json` `privacy`. Empty,
// it prints "[client legal name]", "[privacy contact email]" and "[effective
// date]" instead, as Roalson's live page did from 10-28 to 12-10. The literal
// scan cannot see that: legal pages are exempt from it (decision 2026-11-21-1841,
// fork 2), and the bracketed fallbacks are in every site's source, filled or
// not. So this is a separate rule over the values, not the page's text.
//
// It fails only a pull request into `main` (GITHUB_BASE_REF), the promotion
// that puts the page in front of visitors, and not Renovate's: its dependency
// and security updates go straight into `main` and do not touch the page
// (decision 2026-12-10-2056, answer 3(c)). Anywhere else it warns.
//
// A push straight to `main` therefore only warns. Accepted by the operator on
// 2026-12-26 (reddoorla/reddoor-maintenance#2369): a protected `main` refuses
// the push. docs/runbooks/staging-flow.md step 2 is where that is checked.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { glob } from "tinyglobby";
import { ContentCheckConfigError } from "./check.js";

export const SITE_CONFIG = "src/lib/site-config.json";

/** The privacy route, as the starter writes it, under any route group or
 *  parameter segment (`src/routes/[[preview=preview]]/privacy/+page.svelte`). */
const PRIVACY_ROUTE = [
  "src/routes/privacy/+page.svelte",
  "src/routes/**/privacy/+page.svelte",
  // A layout reset (`+page@.svelte`, `+page@(group).svelte`) is still the page.
  "src/routes/privacy/+page@*.svelte",
  "src/routes/**/privacy/+page@*.svelte",
];

/** The repo whose empty values ARE the template a site is made from. A site
 *  made from it has its own repo name, and is gated. (reddoor-starter-blux has
 *  no privacy page, so it never reaches this.) */
const TEMPLATES = new Set(["reddoorla/reddoor-starter"]);

/** Each field, and what the page prints in its place when it is empty. */
const FIELDS = [
  { field: "legalName", placeholder: "[client legal name]" },
  { field: "contactEmail", placeholder: "[privacy contact email]" },
  { field: "effectiveDate", placeholder: "[effective date]" },
] as const;

export type PrivacyField = (typeof FIELDS)[number];

export type PrivacyGateResult =
  | { status: "no-page" }
  | { status: "skipped"; page: string; why: string }
  | { status: "filled"; page: string }
  | { status: "missing"; page: string; missing: PrivacyField[] };

/** The starter's own test for a date it can print (`formatEffectiveDate` in
 *  its `src/lib/privacy/policy.ts`): YYYY-MM-DD, and a real day. */
function printableDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const date = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso;
}

function filled(field: PrivacyField["field"], value: unknown): boolean {
  if (typeof value !== "string" || value.trim() === "") return false;
  return field === "effectiveDate" ? printableDate(value.trim()) : true;
}

export async function privacyGate(cwd: string, env: NodeJS.ProcessEnv): Promise<PrivacyGateResult> {
  const pages = (
    await glob(PRIVACY_ROUTE, { cwd, onlyFiles: true, expandDirectories: false })
  ).sort();
  const page = pages[0];
  if (page === undefined) return { status: "no-page" };

  const repo = env.GITHUB_REPOSITORY ?? "";
  if (TEMPLATES.has(repo)) {
    return { status: "skipped", page, why: `${repo} is a starter template` };
  }
  const path = join(cwd, SITE_CONFIG);
  if (!existsSync(path)) {
    // MSOT's page takes its values from its identity and Prismic, not from a
    // site-config.json it does not have.
    return { status: "skipped", page, why: `no ${SITE_CONFIG} to read its values from` };
  }
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new ContentCheckConfigError(`${SITE_CONFIG}: not JSON (${(err as Error).message})`);
  }
  const privacy =
    typeof config === "object" && config !== null
      ? (config as { privacy?: Record<string, unknown> }).privacy
      : undefined;
  const values = typeof privacy === "object" && privacy !== null ? privacy : {};
  const missing = FIELDS.filter(({ field }) => !filled(field, values[field]));
  return missing.length === 0 ? { status: "filled", page } : { status: "missing", page, missing };
}

/** Does this run gate a merge into `main`? Only a pull request says its base. */
export const intoMain = (env: NodeJS.ProcessEnv): boolean => env.GITHUB_BASE_REF === "main";

/** Renovate names its branches `renovate/…` (its default `branchPrefix`). This
 *  trusts the head ref alone: a person's branch named `renovate/…` would only
 *  warn here, and on a site that has adopted the staging flow it is `main-gate`
 *  (docs/runbooks/staging-flow.md), which also checks the bot's authorship,
 *  that keeps such a branch out of `main`. */
export const fromRenovate = (env: NodeJS.ProcessEnv): boolean =>
  (env.GITHUB_HEAD_REF ?? "").startsWith("renovate/");
