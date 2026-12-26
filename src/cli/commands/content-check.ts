// `reddoor-maint content-check`: warn (or, per site, fail) on NEW hard-coded
// visitor-facing content in a SvelteKit site's src/routes and src/lib (P1-120
// phase 2). The rules are in src/content-check/.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASELINE_FILE,
  CONFIG_FILE,
  ContentCheckConfigError,
  asksForFailMode,
  newFindings,
  readBaseline,
  readConfig,
  scanSite,
  staleCount,
  writeBaselineFile,
} from "../../content-check/check.js";
import type { Finding } from "../../content-check/scan.js";
import {
  STARTER_CONFIG,
  WORKFLOW_PATH,
  contentCheckWorkflow,
} from "../../content-check/workflow.js";
import { fromRenovate, intoMain, privacyGate, SITE_CONFIG } from "../../content-check/privacy.js";
import { resolvePackageVersion } from "../version.js";

export type ContentCheckOptions = {
  cwd?: string;
  writeBaseline?: boolean;
  all?: boolean;
  init?: boolean;
  /** Injected by tests; production reads process.env. */
  env?: NodeJS.ProcessEnv;
  /** Injected by tests; production reads this package's own version. */
  version?: string;
};

/** How many findings become GitHub annotations. GitHub shows ten of each
 *  level per step; the rest are in the log, in full. */
const MAX_ANNOTATIONS = 10;

const escapeData = (s: string): string =>
  s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProp = (s: string): string => escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

const quote = (text: string): string => (text.length > 120 ? `${text.slice(0, 117)}…` : text);

export function annotation(f: Finding, level: "warning" | "error"): string {
  return (
    `::${level} file=${escapeProp(f.file)},line=${f.line},title=${escapeProp(`Hard-coded content (${f.kind})`)}::` +
    escapeData(
      `"${quote(f.text)}" is written in code, so an editor cannot change it. ` +
        `Read it from a Prismic field (a code fallback behind the field is fine), ` +
        `or exempt it in ${CONFIG_FILE}.`,
    )
  );
}

/**
 * The check, with one softening for CI: in GitHub Actions a settings or baseline file that
 * cannot be read as written is an `::error` annotation and exit 0 on a site that did not ask
 * for fail mode, because a warn-mode site's CI must never go red over the literal scan
 * (#2232). Everywhere else it is exit 2: on a local run, under `--init`, `--write-baseline`
 * and `--all`, and in fail mode. The privacy gate is no part of the mode, so it still runs.
 */
export async function runContentCheckCommand(
  opts: ContentCheckOptions = {},
): Promise<{ output: string; code: number }> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const env = opts.env ?? process.env;
  try {
    return await runCheck(opts, cwd, env);
  } catch (err) {
    const soft =
      err instanceof ContentCheckConfigError &&
      env.GITHUB_ACTIONS === "true" &&
      !opts.init &&
      !opts.writeBaseline &&
      !opts.all &&
      !asksForFailMode(cwd);
    if (!soft) throw err;
    const lines = [
      `::error title=${escapeProp("content-check did not run")}::${escapeData(err.message)}`,
      `error ${err.message}; nothing was checked for hard-coded content. This site is in warn mode, so that alone does not fail the step.`,
    ];
    // Its own unreadable site-config.json is thrown from here, and still fails.
    const gateFailed = await runPrivacyGate(cwd, env, lines);
    return { output: lines.join("\n"), code: gateFailed ? 1 : 0 };
  }
}

async function runCheck(
  opts: ContentCheckOptions,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ output: string; code: number }> {
  const config = readConfig(cwd);
  const result = await scanSite(cwd, config);
  const lines: string[] = [];
  const notes = (): void => {
    for (const u of result.unparsed) lines.push(`note: not scanned, could not parse ${u}`);
    for (const e of result.unmatchedExempt) {
      lines.push(`note: exempt entry ${JSON.stringify(e)} in ${CONFIG_FILE} matches no file`);
    }
  };

  if (opts.init) {
    const version = opts.version ?? resolvePackageVersion(dirname(fileURLToPath(import.meta.url)));
    const workflow = contentCheckWorkflow(version);
    mkdirSync(join(cwd, dirname(WORKFLOW_PATH)), { recursive: true });
    writeFileSync(join(cwd, WORKFLOW_PATH), workflow);
    lines.push(`wrote ${WORKFLOW_PATH} (pinned to @reddoorla/maintenance@${version})`);
    if (!existsSync(join(cwd, CONFIG_FILE))) {
      writeFileSync(join(cwd, CONFIG_FILE), STARTER_CONFIG);
      lines.push(`wrote ${CONFIG_FILE} (mode: warn)`);
    } else {
      lines.push(`kept ${CONFIG_FILE} (mode: ${config.mode})`);
    }
  }

  if (opts.init || opts.writeBaseline) {
    // Re-running --init re-pins the workflow; it must never re-record the
    // baseline as a side effect, which would absorb every literal added since.
    if (opts.init && !opts.writeBaseline && existsSync(join(cwd, BASELINE_FILE))) {
      readBaseline(cwd); // a broken one is still exit 2
      lines.push(`kept ${BASELINE_FILE} (--write-baseline re-records it)`);
    } else {
      writeBaselineFile(cwd, result.findings);
      lines.push(
        `wrote ${BASELINE_FILE}: ${result.findings.length} literal(s) in ${result.files} file(s) (${result.exempt.length} exempt)`,
      );
    }
    notes();
    return { output: lines.join("\n"), code: 0 };
  }

  const baseline = readBaseline(cwd);
  const shown = opts.all ? result.findings : newFindings(result.findings, baseline);
  const level = config.mode === "fail" ? "error" : "warning";
  const inActions = env.GITHUB_ACTIONS === "true";

  shown.forEach((f, i) => {
    if (inActions && i < MAX_ANNOTATIONS) lines.push(annotation(f, level));
    lines.push(`${level} ${f.file}:${f.line} ${f.kind} "${quote(f.text)}"`);
  });
  notes();

  const stale = staleCount(result.findings, baseline);
  const what = opts.all ? "hard-coded literal(s), baseline ignored" : "NEW hard-coded literal(s)";
  lines.push(
    `content-check: ${shown.length} ${what}; ${result.findings.length} in ${result.files} file(s), ${result.exempt.length} exempt; mode ${config.mode}.`,
  );
  if (stale > 0) {
    lines.push(
      `content-check: ${stale} baseline entr${stale === 1 ? "y is" : "ies are"} no longer in the code; \`reddoor-maint content-check --write-baseline\` shrinks ${BASELINE_FILE}.`,
    );
  }
  const failed = config.mode === "fail" && !opts.all && shown.length > 0;

  const gateFailed = opts.all ? false : await runPrivacyGate(cwd, env, lines);
  return { output: lines.join("\n"), code: failed || gateFailed ? 1 : 0 };
}

/** The privacy placeholder gate: separate from the literal scan and from its
 *  mode, and never under --all, which never fails. Adds its lines to `lines`;
 *  true when it fails the run. */
async function runPrivacyGate(
  cwd: string,
  env: NodeJS.ProcessEnv,
  lines: string[],
): Promise<boolean> {
  const inActions = env.GITHUB_ACTIONS === "true";
  let gateFailed = false;
  const gate = await privacyGate(cwd, env);
  if (gate.status === "skipped") {
    const note = `privacy gate skipped for ${gate.page}: ${gate.why}`;
    // An annotation too, so a pull request shows that this site is not gated.
    if (inActions) {
      lines.push(
        `::notice file=${escapeProp(gate.page)},title=${escapeProp("Privacy gate skipped")}::${escapeData(note)}`,
      );
    }
    lines.push(`note: ${note}`);
  } else if (gate.status === "missing") {
    const renovate = intoMain(env) && fromRenovate(env);
    gateFailed = intoMain(env) && !renovate;
    const gateLevel = gateFailed ? "error" : "warning";
    const fields = gate.missing.map((m) => `privacy.${m.field}`).join(", ");
    const shows = gate.missing.map((m) => m.placeholder).join(", ");
    const one = gate.missing.length === 1;
    const dateToo = gate.missing.some((m) => m.field === "effectiveDate");
    const message =
      `${gate.page} prints ${shows} because ${SITE_CONFIG} ${fields} ` +
      `${one ? "is" : "are"} empty${dateToo ? " (the date must be a real YYYY-MM-DD day)" : ""}. ` +
      (gateFailed
        ? `Fill ${one ? "it" : "them"} before this reaches main.`
        : renovate
          ? `Renovate's pull requests are not held on ${one ? "it" : "them"}; a promotion or feature pull request into main fails until ${one ? "it is" : "they are"} filled.`
          : `A pull request into main fails until ${one ? "it is" : "they are"} filled.`);
    if (inActions) {
      lines.push(
        `::${gateLevel} file=${escapeProp(SITE_CONFIG)},title=${escapeProp("Privacy policy placeholders")}::${escapeData(message)}`,
      );
    }
    lines.push(`${gateLevel} ${message}`);
  }
  return gateFailed;
}
