import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { AuditResult, RecipeResult, Site } from "../types.js";
import { siteLabel } from "../util/site.js";
import { selfUpdating } from "./self-updating/index.js";
import { HARNESS_JSON_RELATIVE, UNGUARDED_TWIN_TELL } from "./match-harness/template.js";
import { runAudits } from "../audits/index.js";
import {
  hasRealScores,
  lighthouseScoresFromResult,
  missingLighthouseCategories,
} from "../audits/lighthouse-fields.js";
import { writeBackOneSite } from "../audits/write-audits.js";
import { siteSlug } from "../fleet/site-row.js";
import { isHttpUrl } from "../util/url.js";
import type { WebsiteRow } from "../fleet/site-row.js";
import { createReportDraft, findReportForPeriod } from "../reports/create-report.js";
import type { DraftInput } from "../reports/draft-fields.js";
import type { ReportRow } from "../reports/report-fields.js";
import type { ReportMirror } from "../reports/report-mirror.js";
import type { SiteMirror } from "../db/site-mirror.js";
import { queueDraft } from "../reports/queue.js";
import { renderReportHtml } from "../reports/render.js";
import { resolveCopy } from "../reports/copy.js";
import type { LighthouseScores } from "../reports/types.js";
import {
  LAUNCH_CHECK_STEPS,
  blockingLines,
  type LaunchCheckLine,
  type LaunchCheckStep,
} from "./launch-check.js";

export type LaunchStepResult =
  | { kind: "recipe"; result: RecipeResult }
  | { kind: "audit"; results: AuditResult[]; scores: LighthouseScores }
  | { kind: "draft"; report: ReportRow }
  | { kind: "probe"; message: string }
  | {
      kind: "readiness";
      lines: LaunchCheckLine[];
      allowMissing: ReadonlySet<LaunchCheckStep>;
      ready: boolean;
    }
  | { kind: "error"; message: string };

export type LaunchResult = {
  site: string;
  steps: Array<{ name: string; result: LaunchStepResult }>;
  /** True if every step ran (bootstrap + audit + draft); false if a step
   * errored or a recipe `failed` short-circuited the chain. */
  complete: boolean;
};

export type LaunchDeps = {
  /** Bootstrap step (Renovate + protection; ci.yml comes from the starter). Defaults to the real `selfUpdating`. */
  bootstrap?: (site: Site) => Promise<RecipeResult>;
  /** Audit step. Defaults to the real `runAudits`. */
  audit?: (site: Site) => Promise<AuditResult[]>;
  /** Every site in the fleet, read from TURSO (#646 step 4). Required, not
   *  defaulted: the unit suite must not open a real libSQL handle. The CLI
   *  composition root wires `readFleetRoster`. */
  roster: () => Promise<WebsiteRow[]>;
  /** #539 Phase 5, and since #646 step 4 the store that MINTS and holds the
   *  Launch row: the row itself (or a re-run's refreshed scores), the rendered
   *  body, and the queue flag. Required for the same reason `roster` is. */
  reportMirror: ReportMirror;
  /** #539 Phase 5: the Websites-row twin — launch writes the site's FIRST audit
   *  results and (on send) its launched status. Injected at the CLI root. */
  siteMirror: SiteMirror;
  /** HTTP probe for `dev-guard`. Defaults to global fetch. INJECTED in tests,
   *  so a suite never probes a real url. */
  probe?: (url: string) => Promise<{ status: number; body: string }>;
  /** `launch-check` for the site's row (`docs/runbooks/site-launch.md`).
   *  Required, not defaulted, for the reason `roster` is: the CLI root wires
   *  the live check, and a suite must say what it expects. */
  readiness: (row: WebsiteRow) => Promise<LaunchCheckLine[]>;
  /** Steps the operator named in `--allow-missing`: launch proceeds past them
   *  and prints them as allowed. Every other step that is not `ok` stops it. */
  allowMissing?: ReadonlySet<LaunchCheckStep>;
};

/** The site's OWN 404. `src/routes/+error.svelte` renders `<h1>{page.status}</h1>`,
 *  so a real SvelteKit 404 from this app carries an `<h1>404</h1>`; a parked
 *  domain, a CDN 404 and a dead host do not. "The route is gone" and "the site
 *  is gone" must not look the same to this gate. */
const SITE_404_MARKER = /<h1[^>]*>\s*404\s*<\/h1>/i;

/** The UNGUARDED twin's OWN refusal. `src/routes/dev/match/[uid]/+page.server.ts`
 *  404s for any uid absent from its assembly map — and that message renders
 *  through the very same `+error.svelte` the guard's 404 uses, so it carries an
 *  `<h1>404</h1>` too. On a site whose uid set lacks "home", a LIVE twin and a
 *  guarded one are byte-indistinguishable to SITE_404_MARKER, and the check
 *  could never fail. Verified on disk: beachfront-dentistry's copy of that route
 *  imports `$app/environment` zero times.
 *
 *  The contract is the MACHINE tell `UNGUARDED_TWIN_TELL`, imported from the
 *  template that installs the route rather than re-typed here: the installed
 *  twin puts it ahead of its human-readable message. Matching the prose was
 *  the defect of #719 — reword the message ("no document for", "unknown uid")
 *  and the guard silently stopped denying, i.e. failed OPEN with fixtures
 *  public. The two prose wordings are STILL accepted, on purpose and for now:
 *  beachfront-dentistry's on-disk twin predates the tell and says "no matching
 *  assembly for", and any site installed before the tell says "no assembly
 *  for". Drop the prose alternates once beachfront's twin has been
 *  re-installed from the harness; until then they only ever widen the deny.
 *
 *  This is a DENY clause and only ever a deny — it can refuse a green, never
 *  grant one. Widening it can only ever refuse a launch that would otherwise
 *  have proceeded, so widening is always the safe direction here. */
export const UNGUARDED_TWIN_MARKER = new RegExp(
  `${UNGUARDED_TWIN_TELL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|no (matching )?assembly for`,
  "i",
);

const MATCH_ROUTE_DIR = "src/routes/dev/match";

/** Positive evidence that `sitePath` is a SvelteKit checkout at all. Without it,
 *  the absence of MATCH_ROUTE_DIR is evidence of nothing: a path never cloned, a
 *  stale clone, a mistyped site name and the wrong working directory all produce
 *  exactly the same `false`, and `resolveSites` builds the path with
 *  `localPath(resolve(cwd, site))` and no existence check of its own. This is
 *  the filesystem twin of the `/health` control on the deployed gate — an absent
 *  error must never be allowed to grant a green. */
const CHECKOUT_MARKER = "src/routes";

/** Tokens after which a `/` opens a REGEX literal rather than a division. This
 *  is the usual JS ambiguity, answered by lookback at the last significant
 *  character — a scanner's answer, not a parser's.
 *
 *  `)` is deliberately NOT here. `if (x) /re/.test(y)` is legal and is read as
 *  division, which costs nothing (the `/` is copied through unchanged, exactly
 *  as before this function existed) and keeps `(a + b) / 2` right, which is far
 *  commoner in that position. That is the residual: a regex literal opening
 *  directly after `)` AND containing a quote falls back to the old behaviour and
 *  therefore DENIES. Deny is the safe direction here — see `carriesGuard`. */
const REGEX_PRECEDERS = /[(,=:[!&|?{};+\-*%~^<>]/;
const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "instanceof",
  "do",
  "else",
  "yield",
  "await",
]);

function opensRegex(prevChar: string, prevWord: string): boolean {
  if (prevChar === "") return true;
  if (REGEX_PRECEDERS.test(prevChar)) return true;
  return REGEX_KEYWORDS.has(prevWord);
}

/** The last significant character emitted so far, and the identifier ending at
 *  it. Both scanners look back over their own OUTPUT, which is why masking is
 *  safe to interleave: masked bodies are spaces and the delimiters survive, so
 *  the structural lookback reads the same either way. */
function lookback(out: string): { char: string; word: string } {
  let i = out.length - 1;
  while (i >= 0 && /\s/.test(out[i]!)) i--;
  if (i < 0) return { char: "", word: "" };
  let j = i;
  while (j >= 0 && /[A-Za-z0-9_$]/.test(out[j]!)) j--;
  return { char: out[i]!, word: out.slice(j + 1, i + 1) };
}

/** Index of a regex literal's CLOSING `/`, or -1 if `source[at]` does not in
 *  fact open one. `[...]` character classes are tracked because a `/` inside one
 *  does not close the literal (`/[a-z/]/`). A newline or an unterminated run
 *  means this was never a regex, and the caller then treats the `/` as an
 *  ordinary character — the behaviour that predates regex-awareness. */
function regexLiteralEnd(source: string, at: number): number {
  let inClass = false;
  for (let i = at + 1; i < source.length; i++) {
    const c = source[i]!;
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "\n") return -1;
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      continue;
    }
    if (c === "/") return i;
  }
  return -1;
}

/** Strip line and block comments, so the COMMON commented-out guard cannot
 *  satisfy the match — an import left in place above `// if (!dev) error(404);`
 *  is the likeliest real-world state, and it used to pass. String and template
 *  literals are skipped so a `//` inside a URL is not read as a comment.
 *
 *  Regex literals are recognised (#726). Without that, a quote character inside
 *  one — `/[a-z0-9']+/` — opened a string that never closed, and everything to
 *  the next matching quote was preserved as if it were string content. On a
 *  CORRECTLY guarded file that swallowed the live `if (!dev) error(404)` and the
 *  twin read as unguarded, so a launch was blocked on a site that was fine. The
 *  literal is now copied through verbatim, which is what a comment stripper
 *  should do with one. */
function stripComments(source: string): string {
  let out = "";
  for (let i = 0; i < source.length;) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "/") {
      const { char, word } = lookback(out);
      if (opensRegex(char, word)) {
        const end = regexLiteralEnd(source, i);
        if (end !== -1) {
          out += source.slice(i, end + 1);
          i = end + 1;
          continue;
        }
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      out += ch;
      i++;
      while (i < source.length) {
        if (source[i] === "\\") {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += source[i]!;
        i++;
        if (source[i - 1] === ch) break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Blank the CONTENTS of string and template literals, keeping the quote
 *  characters, the newlines and the overall length. Only the guard scan uses
 *  this — never the `$app/environment` check, whose whole subject is an import
 *  specifier and therefore is itself a string literal.
 *
 *  It exists because `if (!dev) console.warn("this should throw error(404)")`
 *  read as a refusal. Masking can only ever REMOVE candidate refusal tokens, so
 *  it can only ever deny.
 *  Regex BODIES are masked too, for the same reason and with the same effect: a
 *  regex is data, so `if (!dev) RE = /throw/` must not be read as a refusal. It
 *  was, before #726. */
function maskLiterals(code: string): string {
  let out = "";
  for (let i = 0; i < code.length;) {
    const ch = code[i]!;
    if (ch === "/") {
      const { char, word } = lookback(out);
      if (opensRegex(char, word)) {
        const end = regexLiteralEnd(code, i);
        if (end !== -1) {
          // Delimiters and length kept, body blanked — exactly the string rule.
          out += "/" + " ".repeat(end - i - 1) + "/";
          i = end + 1;
          continue;
        }
      }
    }
    if (ch !== '"' && ch !== "'" && ch !== "`") {
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
    while (i < code.length) {
      const c = code[i]!;
      if (c === "\\") {
        out += "  ";
        i += 2;
        continue;
      }
      i++;
      if (c === ch) {
        out += c;
        break;
      }
      out += c === "\n" ? "\n" : " ";
    }
  }
  return out;
}

/** The statement or block the `if (...)` ending at `from` actually governs: a
 *  braced block, or the single statement up to its terminating `;` — or, under
 *  ASI, the end of its line. Bracket depth is tracked so
 *  `error(404, {\n  message: "…"\n});` is ONE statement rather than three
 *  fragments. Expects `code` to be comment-stripped and literal-masked, so every
 *  bracket it sees is a real one. */
function consequentAt(code: string, from: number): string {
  let i = from;
  while (i < code.length && /\s/.test(code[i]!)) i++;
  const start = i;
  if (code[i] === "{") {
    let depth = 0;
    for (; i < code.length; i++) {
      if (code[i] === "{") depth++;
      else if (code[i] === "}" && --depth === 0) return code.slice(start, i + 1);
    }
    return code.slice(start);
  }
  let depth = 0;
  for (; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return code.slice(start, i);
      depth--;
    } else if (depth === 0 && (ch === ";" || ch === "\n")) return code.slice(start, i);
  }
  return code.slice(start);
}

/** An actual refusal: SvelteKit's `error(404, …)`, or any `throw`. */
const REFUSAL = /\berror\s*\(\s*404|\bthrow\b/;

/** A guard is `dev` from `$app/environment` or `$app/env` + an `if (!dev)` **whose own branch refuses**.
 *
 *  The three conditions used to be ANDed across the WHOLE file, with nothing
 *  tying the refusal to the `if`. Two shapes passed that should not have: a
 *  warn-only `if (!dev)` alongside the route's own unrelated `throw` (the exact
 *  half-fix this comment used to claim was closed), and a refusal occurring only
 *  inside a string. Reading the guard's consequent, on literal-masked source, is
 *  strictly narrower than the old whole-file grep — every input it rejects, the
 *  old predicate also had to reject on `$app/environment` or `if (!dev)`, or was
 *  a false pass. It can therefore only deny, never grant.
 *
 *  It is a contract with plan BC's `ROUTE_SERVER` template, which BC installs
 *  and this pre-flight must accept; tests/recipes/launch.test.ts lifts that
 *  template out of the plan and runs this predicate over it rather than
 *  restating the pattern. */
function carriesGuard(source: string): boolean {
  const code = stripComments(source);
  // `dev` comes from $app/environment (kit 2) or $app/env (kit 3, where
  // svelte-check cannot resolve the old name). Quoted, so $app/env/private and
  // $app/env/public, which hold env variables and no `dev`, do not count. As
  // before, the module test runs before literals are masked, so the name
  // inside an ordinary string also satisfies it; binding `dev` to the import
  // would close that, and is not done here.
  if (!/["']\$app\/env(?:ironment)?["']/.test(code)) return false;
  const masked = maskLiterals(code);
  const guards = /if\s*\(\s*!\s*dev\s*\)/g;
  for (let m = guards.exec(masked); m; m = guards.exec(masked)) {
    if (REFUSAL.test(consequentAt(masked, m.index + m[0].length))) return true;
  }
  return false;
}

const DEV_ROUTE_DIR = "src/routes/dev";

/** Every SvelteKit route file at or below `relDir`, site-root-relative. The
 *  gates used to read a FIXED list of three paths, which is why a `+server.ts`
 *  endpoint and a `/dev/match/frozen` sibling were inspected by neither of them
 *  (#723). What exists under the twin is a question for the filesystem, not for
 *  a constant. */
async function routeFilesUnder(sitePath: string, relDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(sitePath, relDir), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const rel = `${relDir}/${e.name}`;
    if (e.isDirectory()) out.push(...(await routeFilesUnder(sitePath, rel)));
    else if (e.name.startsWith("+")) out.push(rel);
  }
  return out;
}

/** `carriesGuard` for one file, memoised — a layout is asked about once per page
 *  directory below it. An unreadable file is not a guard. */
async function guardAt(
  sitePath: string,
  rel: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const hit = cache.get(rel);
  if (hit !== undefined) return hit;
  let ok: boolean;
  try {
    ok = carriesGuard(await readFile(join(sitePath, rel), "utf-8"));
  } catch {
    ok = false;
  }
  cache.set(rel, ok);
  return ok;
}

/** The nearest guarded `+layout.server.ts` at or above `dir`, up to and
 *  including `src/routes/dev`, or null.
 *
 *  `src/routes/dev/+layout.server.ts` is the STRONGEST placement and the
 *  fleet-wide class-fix for "dev routes ship in production" (#717): one `load`
 *  doing `if (!dev) error(404)` runs for every `/dev/*` page, `/dev/match/[uid]`
 *  included. An earlier version read only inside `/dev/match` and so reported
 *  such a site as "the matching twin would ship" — untrue, and it penalised the
 *  better fix. It also contradicted the deployed half of this feature, which was
 *  deliberately redesigned to survive that class-fix: see the `/health` comment
 *  at the dev-guard step for why the 200 control moved off `/dev/a11y-fixtures`.
 *
 *  Layouts cover PAGES only. A `+server.ts` endpoint runs no layout `load` at
 *  all, which is why `matchingDisposition` checks endpoints separately and never
 *  lets a layout vouch for one (#723). */
async function coveringLayout(
  sitePath: string,
  dir: string,
  cache: Map<string, boolean>,
): Promise<string | null> {
  let d = dir;
  for (;;) {
    const rel = `${d}/+layout.server.ts`;
    if (await guardAt(sitePath, rel, cache)) return rel;
    if (d === DEV_ROUTE_DIR) return null;
    const up = d.slice(0, d.lastIndexOf("/"));
    if (up.length < DEV_ROUTE_DIR.length) return null;
    d = up;
  }
}

/**
 * Pre-flight: a checkout that still carries the matching twin must carry the
 * dev guard the `match-harness` recipe installs with it. Nothing is deleted at
 * launch — the harness stays for the next round — so the guard is the whole
 * mechanism keeping `/dev/match/*` off the production build.
 *
 * Filesystem only, and it runs BEFORE any GitHub write: a site that will fail
 * the deployed check should not first acquire branch protection and an audit.
 *
 * Liveness first. `src/routes` has to be there before a missing
 * `src/routes/dev/match` may be read as "this site has no twin" — otherwise the
 * pass is granted by an absence, and four separate operator errors produce that
 * same absence. See CHECKOUT_MARKER.
 */
export async function matchingDisposition(
  sitePath: string,
): Promise<{ ok: boolean; message: string }> {
  if (!existsSync(join(sitePath, CHECKOUT_MARKER))) {
    return {
      ok: false,
      message: `${sitePath} has no ${CHECKOUT_MARKER} — this is not a SvelteKit checkout (never cloned, a stale clone, a mistyped site name, or the wrong working directory), so the twin's disposition cannot be established`,
    };
  }
  if (!existsSync(join(sitePath, MATCH_ROUTE_DIR))) {
    return {
      ok: true,
      message: `no ${MATCH_ROUTE_DIR} in this checkout (${CHECKOUT_MARKER} is present, so the absence is a real one)`,
    };
  }
  const files = await routeFilesUnder(sitePath, MATCH_ROUTE_DIR);
  if (files.length === 0) {
    return {
      ok: false,
      message: `${MATCH_ROUTE_DIR} exists but carries no route files (+page/+server/+layout) — the twin's disposition cannot be established`,
    };
  }

  const cache = new Map<string, boolean>();
  const unguarded: string[] = [];
  const covers: string[] = [];

  // Endpoints FIRST, and never covered by a layout: SvelteKit layout `load` does
  // not run for `+server.ts`, so the #717 class-fix at src/routes/dev that
  // legitimately covers every page leaves an endpoint fully live (#723).
  for (const ep of files.filter((f) => f.endsWith("/+server.ts"))) {
    if (await guardAt(sitePath, ep, cache)) covers.push(ep);
    else
      unguarded.push(
        `${ep} (a \`+server.ts\` endpoint — layout \`load\` does not run for it, so it needs its own guard)`,
      );
  }

  // Then every directory holding a page, each covered by its own guarded
  // +page.server.ts or by a +layout.server.ts at or above it.
  const pageDirs = [
    ...new Set(
      files
        .filter((f) => /\/\+page\.(server\.ts|ts|svelte)$/.test(f))
        .map((f) => f.slice(0, f.lastIndexOf("/"))),
    ),
  ];
  for (const dir of pageDirs) {
    const layout = await coveringLayout(sitePath, dir, cache);
    if (layout) {
      covers.push(layout);
      continue;
    }
    const own = `${dir}/+page.server.ts`;
    if (await guardAt(sitePath, own, cache)) {
      covers.push(own);
      continue;
    }
    unguarded.push(`${dir}/ (no guarded +page.server.ts and no covering +layout.server.ts)`);
  }

  if (unguarded.length > 0) {
    return {
      ok: false,
      message: `${MATCH_ROUTE_DIR} is not fully guarded — ${unguarded.join("; ")} — an \`if (!dev)\` guard on \`dev\` from \`$app/environment\` or \`$app/env\` whose own branch refuses (\`error(404\` or \`throw\`) is required, once comments are stripped and string and regex contents masked; the matching twin would ship`,
    };
  }
  // Deliberately NOT "the twin is guarded in production". This function reads
  // source text on disk; it cannot observe the deployed build, and a field that
  // can only see configuration must not be named after the thing it cannot see.
  // The deployed behaviour is the `dev-guard` step's job.
  return {
    ok: true,
    message: `every route under ${MATCH_ROUTE_DIR} is covered by dev guard source — ${[...new Set(covers)].join(", ")} (source text only; the deployed build is checked at the dev-guard step)`,
  };
}

/** The uids whose `/dev/match` twin must be proved dead, read from the harness's
 *  OWN page table — the file `match-harness` installs and every gate already
 *  reads — so the gate and the harness cannot disagree about which pages exist.
 *  Probing a hardcoded "home" left every sibling uid unprobed (#723).
 *
 *  A page whose `uid` is null has no twin (harness.mjs says so) and is skipped.
 *  An absent or unparseable harness.json falls back to "home": not every
 *  launched site carries the harness, so a missing file must not become a
 *  refusal — and must not yield an EMPTY list either, which would prove nothing
 *  while looking like a pass. */
async function twinUids(sitePath: string): Promise<string[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(sitePath, HARNESS_JSON_RELATIVE), "utf-8"));
  } catch {
    return ["home"];
  }
  const pages = (parsed as { pages?: Record<string, { uid?: unknown } | null> })?.pages;
  if (!pages || typeof pages !== "object") return ["home"];
  const uids = Object.values(pages)
    .map((p) => p?.uid)
    .filter((u): u is string => typeof u === "string" && u.length > 0);
  return uids.length > 0 ? [...new Set(uids)] : ["home"];
}

/** Undici's defaults are 300s headers + 300s body, and the body timeout is an
 *  INACTIVITY timer — so a trickling origin can hold this open for ~10 minutes,
 *  AFTER the GitHub writes have already run.
 *
 *  15s is NOT the house number, and this comment used to imply it was by citing
 *  `audits/function-health.ts`, which is 10s. The 15s call sites are
 *  `audits/netlify-deploy.ts`, `github/gh-rest.ts`, `prismic/models/remote.ts`
 *  and the inline ones in `prospect/pipeline.ts` and `prospect/http-probes.ts`;
 *  `audits/function-health.ts`, `audits/form-e2e.ts`, `audits/browser.ts` and
 *  `prospect/dns.ts` are 10s, `prospect/ownership.ts` 12s, `prospect/crawl.ts`
 *  20s. Each is set for its own workload — see the note on PRISMIC_TIMEOUT_MS.
 *  15s here is a bound on a two-request pre-send check, not a convention.
 *
 *  An abort rejects, and dev-guard treats a rejection as a refusal, which is the
 *  correct reading: an origin that will not answer has proved nothing. */
const PROBE_TIMEOUT_MS = 15_000;

const defaultProbe = async (url: string): Promise<{ status: number; body: string }> => {
  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  return { status: res.status, body: await res.text() };
};

/**
 * Launch a site: bootstrap → first-audit → DRAFT a launch email. The M3
 * approve loop is what actually sends; `launch` never sends — it stops at a
 * dashboard-queued draft (`reportType: "Launch"`) carrying the just-audited
 * Lighthouse scores, so `sendOne`'s `report.lighthouse` guard passes.
 *
 * EXECUTION order, stopping on the first error or `failed` recipe:
 *   0. matchingDisposition — filesystem pre-flight, BEFORE any GitHub write.
 *   0b. readiness — `launch-check` on the Websites row and the live site, also
 *      before any GitHub write. Any step not `ok` stops the chain unless it is
 *      named in `allowMissing`.
 *   1. selfUpdating — Renovate + protection (platform auto-merge OFF; ci.yml is the starter's).
 *   2. the row's url (read in 0b); a url that is not http(s) stops here.
 *   3. dev-guard — the same twin, checked against the DEPLOYED url. Its /health
 *      control is also the proof that the url answers, so it runs BEFORE the
 *      audit: a host that does not answer stops the chain unaudited (#1056).
 *   4. audit — run with `deployedUrl` set to the row's url, so Lighthouse scores
 *      the live site and never the checkout's dev server (#1056).
 *   5. writeBackOneSite — the `audit --write-back` writer.
 *   6. createReportDraft — reportType "Launch", today's period, the audited scores.
 *
 * The emitted steps read
 * `matching-disposition -> readiness -> self-updating -> dev-guard -> audit -> draft`, which
 * is what the CLI prints and what tests/recipes/launch.test.ts asserts. The
 * `audit` step is only pushed once its write succeeds. Steps 0 and 0b precede a
 * GitHub write; dev-guard does not.
 */
export async function launch(site: Site, deps: LaunchDeps): Promise<LaunchResult> {
  const label = siteLabel(site);
  const bootstrap = deps.bootstrap ?? selfUpdating;
  const audit = deps.audit ?? runAudits;
  const probe = deps.probe ?? defaultProbe;

  const steps: Array<{ name: string; result: LaunchStepResult }> = [];
  const stop = (): LaunchResult => ({ site: label, steps, complete: false });

  // 0. Matching disposition — filesystem, before any GitHub write.
  const disposition = await matchingDisposition(site.path);
  steps.push({
    name: "matching-disposition",
    result: disposition.ok
      ? { kind: "probe", message: disposition.message }
      : { kind: "error", message: disposition.message },
  });
  if (!disposition.ok) return stop();

  // 0b. Readiness — the row and the live site, before any GitHub write. The
  //     Websites row is read here, once, and supplies the live url every later
  //     step uses.
  const websites = await deps.roster();
  const target = websites.find((w) => siteSlug(w.name) === siteSlug(label));
  if (!target) {
    steps.push({
      name: "readiness",
      result: { kind: "error", message: `no site row matched site "${label}"` },
    });
    return stop();
  }
  let lines: LaunchCheckLine[];
  try {
    lines = await deps.readiness(target);
  } catch (err) {
    steps.push({ name: "readiness", result: errorOf(err) });
    return stop();
  }
  const allowMissing = deps.allowMissing ?? new Set<LaunchCheckStep>();
  // Every step must have answered. A readiness that returns early, or drops a
  // line, is a gap in the check, and a gap must never read as a pass.
  const absent = LAUNCH_CHECK_STEPS.filter((step) => !lines.some((l) => l.step === step));
  lines = [
    ...lines,
    ...absent.map((step) => ({
      step,
      state: "unverified" as const,
      detail: "the readiness check returned no line for this step",
    })),
  ];
  const ready = blockingLines(lines, allowMissing).length === 0;
  steps.push({ name: "readiness", result: { kind: "readiness", lines, allowMissing, ready } });
  if (!ready) return stop();

  // 1. Bootstrap.
  let recipe: RecipeResult;
  try {
    recipe = await bootstrap(site);
  } catch (err) {
    steps.push({ name: "self-updating", result: errorOf(err) });
    return stop();
  }
  steps.push({ name: "self-updating", result: { kind: "recipe", result: recipe } });
  if (recipe.status === "failed") return stop();

  // 2. The row's url, read in step 0b.
  if (!isHttpUrl(target.url)) {
    steps.push({
      name: "dev-guard",
      result: {
        kind: "error",
        message: `the site row's url ${JSON.stringify(target.url)} is not an http(s) url — launch audits the live site and has nothing to audit`,
      },
    });
    return stop();
  }

  // 3. The dev guard, on the DEPLOYED build. Two halves, both required:
  //     /dev/match/home must 404 WITH this site's own error page, and /health
  //     must answer 200. Without the second, a dead host, a wrong url and a
  //     parked domain all "pass" the first — an absent error granting a green,
  //     which is the one shape this fleet does not allow. Reading the deployed
  //     url makes this a production-build check by construction; no local build
  //     can substitute.
  //
  //     The control is /health, NOT a /dev/* route. It used to be
  //     /dev/a11y-fixtures, which made this gate require an unguarded dev page
  //     to be publicly reachable in production — so the obvious class-fix for
  //     "dev routes ship in production" (one src/routes/dev/+layout.server.ts
  //     doing `if (!dev) error(404)`) would have taken the control down with it
  //     and failed every correctly-guarded site. /health is a real production
  //     endpoint shipped by the starter and present in all 23 starter-derived
  //     repos, each declaring `prerender = false` — so a 200 from it is still a
  //     live render/function path, not a static file served by the CDN.
  const origin = target.url.replace(/\/+$/, "");
  const uids = await twinUids(site.path);
  const twins: Array<{ uid: string; res: { status: number; body: string } }> = [];
  let control: { status: number; body: string };
  try {
    for (const uid of uids) twins.push({ uid, res: await probe(`${origin}/dev/match/${uid}`) });
    control = await probe(`${origin}/health`);
  } catch (err) {
    steps.push({ name: "dev-guard", result: errorOf(err) });
    return stop();
  }
  if (control.status !== 200) {
    steps.push({
      name: "dev-guard",
      result: {
        kind: "error",
        message: `${origin}/health answered ${control.status}, not 200 — the twin's 404 proves nothing (host down, wrong url, or the site's /health function is not deploying, in which case the function-health audit is failing too)`,
      },
    });
    return stop();
  }
  for (const { uid, res } of twins) {
    const unguardedTell = res.body.match(UNGUARDED_TWIN_MARKER);
    if (unguardedTell) {
      steps.push({
        name: "dev-guard",
        result: {
          kind: "error",
          message: `${origin}/dev/match/${uid} answered ${res.status} carrying the twin route's OWN "${unguardedTell[0]}" message — the twin is LIVE and merely has no assembly for the uid "${uid}". That is not evidence of a dev guard.`,
        },
      });
      return stop();
    }
    if (res.status !== 404 || !SITE_404_MARKER.test(res.body)) {
      steps.push({
        name: "dev-guard",
        result: {
          kind: "error",
          message:
            res.status === 404
              ? `${origin}/dev/match/${uid} 404s, but not with this site's own error page — cannot tell the guard from a dead route`
              : `${origin}/dev/match/${uid} answered ${res.status} — the matching twin is live in production`,
        },
      });
      return stop();
    }
  }
  steps.push({
    name: "dev-guard",
    result: {
      kind: "probe",
      message: `${uids.map((u) => `${origin}/dev/match/${u}`).join(", ")} 404 (site error page), /health 200`,
    },
  });

  // 4. Audit the LIVE site (#1056). `launch` resolves its site from a local
  //    path (`localPath`), which never carries `deployedUrl`, so
  //    `lighthouseAudit` fell back to the checkout's dev server: VLF's stored
  //    baseline was 52/100/100/61 against 85/100/100/100 live. The url is set here, on the launch path only,
  //    and only after dev-guard's /health control proved it answers, so an
  //    unreachable host stops the chain instead of scoring localhost.
  let results: AuditResult[];
  try {
    results = await audit({ ...site, deployedUrl: target.url });
  } catch (err) {
    steps.push({ name: "audit", result: errorOf(err) });
    return stop();
  }
  const lhResult = results.find((r) => r.audit === "lighthouse");
  if (!lhResult || !hasRealScores(lhResult)) {
    steps.push({
      name: "audit",
      result: { kind: "error", message: "lighthouse audit produced no real scores" },
    });
    return stop();
  }
  // The launch email prints all four scores, and a category Lighthouse could not
  // measure is not a 0 (#1662), so the chain stops here as it does with no scores.
  // The drafts and announce refuse a missing score the same way.
  const missing = missingLighthouseCategories(lhResult);
  if (missing.length > 0) {
    steps.push({
      name: "audit",
      result: {
        kind: "error",
        message: `lighthouse did not measure ${missing.join(", ")} (${lhResult.summary}) — run launch again`,
      },
    });
    return stop();
  }
  const rawScores = lighthouseScoresFromResult(lhResult);
  const scores: LighthouseScores = {
    performance: rawScores.performance ?? 0,
    accessibility: rawScores.accessibility ?? 0,
    bestPractices: rawScores.bestPractices ?? 0,
    seo: rawScores.seo ?? 0,
  };

  try {
    // #539 Phase 5: the first-audit write-back. Launch is the ONE path
    // that writes a brand-new site's health, so without this its row reads empty
    // in the console.
    await writeBackOneSite({
      websites,
      slug: siteSlug(target.name),
      results,
      mirrorHealth: async (siteId, fields) => deps.siteMirror.health(siteId, fields),
    });
  } catch (err) {
    steps.push({ name: "audit", result: errorOf(err) });
    return stop();
  }
  steps.push({ name: "audit", result: { kind: "audit", results, scores } });

  // 6. Draft the launch email (reuses draft.ts's reportId/period scheme). DRAFTS
  //    ONLY — the M3 approve loop sends it and flips Status on send.
  const today = new Date();
  const period = today.toISOString().slice(0, 7);
  const slug = siteSlug(target.name);

  let report: ReportRow;
  try {
    // Re-run dedupe: reuse an existing Launch row for this (site, period) instead
    // of stacking a second draft. findReportByPeriod is the same idempotency
    // lookup draft.ts documents (dashboard/digest point lookup).
    const existing = await findReportForPeriod(deps.reportMirror, target.id, "Launch", period);
    if (existing) {
      // Reuse path: the row was created on a prior run with THAT run's scores. This
      // re-run just produced fresh audit scores AND will re-render the preview from
      // them — so refresh the row's Lighthouse cells (+ Completed on) to match,
      // otherwise the sent email (which reads the row) ships stale scores. The
      // create path already writes fresh scores via createReportDraft.
      // The same refresh — see the announce reuse path for why.
      await deps.reportMirror.patch(existing.id, {
        lighthouse_performance: scores.performance,
        lighthouse_accessibility: scores.accessibility,
        lighthouse_best_practices: scores.bestPractices,
        lighthouse_seo: scores.seo,
        completed_on: today.toISOString().slice(0, 10),
      });
      report = existing;
    } else {
      // #646 step 4: minted and written in Turso (`report_<ULID>`).
      report = await createReportDraft(draftInputFor(target, scores, today, period), {
        create: deps.reportMirror.create,
      });
    }
  } catch (err) {
    steps.push({ name: "draft", result: errorOf(err) });
    return stop();
  }

  // Mirror draft.ts:135-154 — render → store the preview body → flip
  // Draft ready. Without the ready flag the draft never enters the approve queue
  // (every pending-approval gate requires draftReady true), so it can never be
  // approved or sent. The body is a review convenience; the ready flag is the
  // critical step.
  try {
    const { html } = await renderReportHtml({
      siteName: target.name,
      siteUrl: target.url,
      reportType: "Launch",
      completedOn: today,
      lighthouse: scores,
      lastTestedDate: null,
      commentary: null,
      copy: resolveCopy(target),
      headerImageCid: `${slug}-header`,
    });
    // A preview-upload hiccup must NOT fail the launch — log and continue.
    try {
      // The console preview reads the body from Turso.
      // With the header the send will attach, for the dashboard preview (best-effort:
      // null when it cannot be prepared, and the preview shows the plate).
      const previewHeader = (await deps.reportMirror.previewHeader?.(target.id, "Launch")) ?? null;
      await deps.reportMirror.body(report.id, html, previewHeader);
    } catch (uploadErr) {
      console.warn(
        `⚠ Launch preview upload skipped for ${target.name}: ${
          uploadErr instanceof Error ? uploadErr.message : String(uploadErr)
        }`,
      );
    }
    // Critical: NOT wrapped — a failure here must surface as a failed launch. queueDraft
    // supersedes any lower-tier (Maintenance/Testing) drafts queued for this site; a Launch is
    // top tier so it only stands down if another Launch/Announcement is already queued.
    await queueDraft({ id: report.id, siteId: target.id, reportType: "Launch" }, deps.reportMirror);
  } catch (err) {
    steps.push({ name: "draft", result: errorOf(err) });
    return stop();
  }

  steps.push({ name: "draft", result: { kind: "draft", report } });

  return { site: label, steps, complete: true };
}

/** Build the Launch `DraftInput`. reportId/period mirror `draftReportForSite`
 *  (draft.ts) — do not invent a new id scheme. `today`/`period` are threaded in
 *  from `launch()` so a single timestamp drives the render, the draft, the
 *  dedupe lookup, and the preview filename. Launch reports have no period window
 *  and no prior maintenance test, so periodStart/periodEnd/completedOn all
 *  collapse to "today" and `lastTestedDate` is null. */
function draftInputFor(
  target: WebsiteRow,
  scores: LighthouseScores,
  today: Date,
  period: string,
): DraftInput {
  const reportType = "Launch" as const;
  const reportId = `${target.name} — ${reportType} — ${today.toISOString().slice(0, 10)}`;
  return {
    reportId,
    siteId: target.id,
    reportType,
    period,
    periodStart: today,
    periodEnd: today,
    completedOn: today,
    lighthouse: scores,
    lastTestedDate: null,
  };
}

function errorOf(err: unknown): LaunchStepResult {
  return { kind: "error", message: err instanceof Error ? err.message : String(err) };
}
