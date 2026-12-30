import { writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RecipeResult, Site, ConfigName } from "../types.js";
import {
  ALL_TEMPLATES,
  KIT_CONFIG_PATH,
  templateForKit,
  templatesByName,
  type ConfigTemplate,
} from "./sync-configs/templates.js";
import { readKitMajor } from "./sync-configs/kit-major.js";
import {
  CANONICAL_GITIGNORE_ENTRIES,
  mergeGitignore,
  findTrackedArtifacts,
} from "./sync-configs/gitignore.js";
import { listTrackedFiles, removeFromIndex } from "../util/git.js";
import { withRecipe } from "./_with-recipe.js";
import {
  renovateActionGaps,
  withRenovatePinsFrom,
  RENOVATE_ACTION_CONFIG,
} from "./sync-configs/renovate-action.js";
import { readTextIfExists } from "../util/fs.js";
import { renovateConfigCompliant, RENOVATE_CONFIG } from "./sync-configs/renovate-config.js";

export type SyncConfigsOptions = {
  which?: ConfigName[];
};

const GITIGNORE_CONFIG: ConfigName = "gitignore";
const SVELTE_CONFIG: ConfigName = "svelte";
const PRETTIER_IGNORE_CONFIG: ConfigName = "prettier-ignore";
const NETLIFY_CONFIG: ConfigName = "netlify";
const PRETTIER_CONFIG: ConfigName = "prettier";
const PLAYWRIGHT_CONFIG: ConfigName = "playwright-a11y";
const ESLINT_CONFIG: ConfigName = "eslint";
const LIGHTHOUSE_CONFIG: ConfigName = "lighthouse";

/** A site's `svelte.config.js` is "compliant" — and left untouched by sync —
 * once it builds on the canonical helpers (createSvelteConfig + adapter-netlify).
 *
 * Unlike the other exact-match templates, svelte.config legitimately carries
 * site-specific `kit.alias` and `compilerOptions`; an exact overwrite would
 * clobber those on every sync (it silently dropped MSOT's $utils alias,
 * 2026-06-04). So once a config is on the canonical pattern we preserve it as-is
 * and only rewrite a genuinely off-pattern (or missing) config. `createSvelteConfig`
 * now provides the canonical `$lib` aliases itself, and a site's own `kit.alias`
 * overrides per key (and may add more), so a site's additive customization is safe
 * to preserve. */
function isSvelteConfigCompliant(contents: string): boolean {
  // Not on the canonical adapter (a missing file, or `adapter-auto` from a
  // stock `npm create svelte`) => bring it to the template.
  if (!contents.includes("@sveltejs/adapter-netlify")) return false;
  // The canonical shape: the helper supplies fleet aliases, the warning filter
  // and CSP defaults.
  if (contents.includes("createSvelteConfig")) return true;
  // A hand-authored config with its own `kit` block is deliberate customization,
  // not drift. Requiring the helper string treated four live sites as off-pattern
  // — the-pointe-burbank (151 lines), beachfront-dentistry (241), 1836dig,
  // data-dynamiq — plus reddoor-starter, whose placeholder-repo prerender
  // tolerance is the only reason a freshly cloned site builds green. Replacing
  // any of those with the 8-line template is the clobbering bug this predicate
  // exists to prevent (MSOT's $utils aliases, 2026-06-04), not a fix for it.
  // A stub with no `kit` config at all still gets the template.
  return /\bkit\s*:/.test(contents);
}

/** A SvelteKit 3 site's `sveltekit.config.js` is compliant on the canonical
 * adapter. Kit 3's options are top-level, so there is no `kit` block to look
 * for, and a hand-authored config (the starter's is ~240 lines) is deliberate
 * customization for the same reason as {@link isSvelteConfigCompliant}'s. */
function isKitConfigCompliant(contents: string): boolean {
  return contents.includes("@sveltejs/adapter-netlify");
}

/** Any of the baseline security headers — the marker that a netlify.toml is
 * deliberately hardened (vs. e.g. a cache-control-only `[[headers]]` block). */
const SECURITY_HEADER_RE =
  /Strict-Transport-Security|Content-Security-Policy|X-Frame-Options|X-Content-Type-Options|Referrer-Policy|Permissions-Policy|Cross-Origin-Opener-Policy/i;

/** A site's `netlify.toml` is "compliant" — and left untouched by sync — once it
 * carries a `[[headers]]` block AND a security header (HSTS/CSP/X-Frame-Options/…).
 *
 * Like svelte.config, netlify.toml legitimately holds site-specific config
 * (custom CSP, redirects, per-route headers). The canonical template ships the
 * baseline security headers, but an exact overwrite would CLOBBER a site's own
 * hardening — that bug stripped gallerysonder's headers on a routine sync
 * (2026-06-10). So a genuinely-hardened file is left alone, while a missing,
 * header-less (previously-stripped), OR merely cache-header file is non-compliant
 * and gets the canonical header rules, which backfill the security baseline. */
function isNetlifyConfigCompliant(contents: string): boolean {
  return contents.includes("[[headers]]") && SECURITY_HEADER_RE.test(contents);
}

/** The template's `[[headers]]` rules appended to a site's own netlify.toml.
 * Only the headers are canonical: writing the whole template took four sites
 * from Node 24 back to 22, and would drop a site's redirects (#1007). A cache
 * rule the site already has for a path is not repeated. The `/*` rule always
 * goes in, because this runs only on a file with no security header. */
function withCanonicalHeaders(existing: string, template: string): string {
  const [, ...rules] = template.split(/^(?=\[\[headers\]\]$)/m);
  const pathOf = (rule: string) => /^\s*for\s*=\s*["'](.*?)["']/m.exec(rule)?.[1] ?? "";
  const own = new Set(
    existing
      .split(/^(?=\s*\[)/m)
      .filter((table) => /^\s*\[\[headers\]\]/.test(table))
      .map(pathOf),
  );
  const missing = rules.filter((r) => pathOf(r) === "/*" || !own.has(pathOf(r)));
  return `${existing.trimEnd()}\n\n${missing.map((r) => r.trimEnd()).join("\n\n")}\n`;
}

/** Code without its comments, near enough to look for an import in a config.
 * Only whole-line `//` and block comments go, so a URL or a glob in a string
 * survives. */
function withoutComments(code: string): string {
  return code.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
}

/** A `playwright.config.ts` is compliant once it builds on the shared config:
 * re-exports it, or imports it and spreads it or hands it to `defineConfig`.
 * Sites add to it, and what they add can be load-bearing: three point the
 * contact form at a local capture server, and an exact overwrite would have sent
 * smoke submissions to the live ingest (#1007). */
function isPlaywrightConfigCompliant(contents: string): boolean {
  const code = withoutComments(contents);
  const from = `from\\s*["']@reddoorla/maintenance/configs/playwright-a11y["']`;
  if (new RegExp(`^export\\s*\\{\\s*default\\s*\\}\\s*${from}`, "m").test(code)) return true;
  const name = new RegExp(`^import\\s+(\\w+)\\s+${from}`, "m").exec(code)?.[1];
  return (
    name !== undefined &&
    new RegExp(`(?:\\.\\.\\.|\\bdefineConfig\\(\\s*)${name}(?![\\w.[])`).test(code)
  );
}

/** An `eslint.config.js` is compliant once it calls the shared
 * `createEslintConfig` and reads the same kit config file as the template: what
 * it adds around the call is the site's own (reddoor-website turns a rule off
 * for `+error.svelte`). The kit file is checked because the other major's is the
 * one thing a kit 3 move leaves wrong. */
function isEslintConfigCompliant(contents: string, template: string): boolean {
  const code = withoutComments(contents);
  const kitFile = /["'](\.\/svelte(?:kit)?\.config\.js)["']/;
  return (
    /from\s*["']@reddoorla\/maintenance\/configs\/eslint["']/.test(code) &&
    /\bcreateEslintConfig\(/.test(code) &&
    kitFile.exec(code)?.[1] === kitFile.exec(template)?.[1]
  );
}

/** The same JSON, however a site's Prettier lays it out. */
function sameJson(a: string, b: string): boolean {
  try {
    return isDeepStrictEqual(JSON.parse(a), JSON.parse(b));
  } catch {
    return false;
  }
}

/** Where else Prettier reads a config from, besides package.json's `prettier`
 * key. A `.prettierrc.json` written beside one is either never read
 * (package.json and `.prettierrc` win) or silently overrides the site's own (the
 * rest lose), so sync writes none. */
const OTHER_PRETTIER_CONFIGS = [
  ".prettierrc",
  ...["yaml", "yml", "json5", "toml"].map((ext) => `.prettierrc.${ext}`),
  ...["js", "ts", "mjs", "mts", "cjs", "cts"].flatMap((ext) => [
    `.prettierrc.${ext}`,
    `prettier.config.${ext}`,
  ]),
];

async function hasOtherPrettierConfig(cwd: string): Promise<boolean> {
  try {
    const pkg = await readTextIfExists(join(cwd, "package.json"));
    if (pkg !== null && "prettier" in (JSON.parse(pkg) as object)) return true;
  } catch {
    // An unreadable package.json is not this check's to report.
  }
  const found = await Promise.all(
    OTHER_PRETTIER_CONFIGS.map((f) => readTextIfExists(join(cwd, f))),
  );
  return found.some((c) => c !== null);
}

/** Runtime enumeration of every `ConfigName`. Mirror of the union in
 * `src/types.ts`. Used by CLI `--only` validation; a missing entry would
 * silently accept typos. The type-test in `tests/types.test.ts` guards
 * against drift between this array and the union. */
export const ALL_CONFIG_NAMES: ConfigName[] = [
  "lighthouse",
  "eslint",
  "prettier",
  "prettier-ignore",
  "playwright-a11y",
  "svelte",
  "gitignore",
  "renovate-action",
  "renovate-config",
  "netlify",
];

export function isConfigName(value: string): value is ConfigName {
  return (ALL_CONFIG_NAMES as string[]).includes(value);
}

export async function planTemplateDiffs(
  cwd: string,
  templates: ConfigTemplate[],
): Promise<ConfigTemplate[]> {
  const diffs: ConfigTemplate[] = [];
  const kitMajor = await readKitMajor(cwd);
  const kit3 = typeof kitMajor === "number" && kitMajor >= 3;
  // On kit 3 the config may live in sveltekit.config.js (the starter's shape)
  // or inline in vite.config.ts (kit's own default). sync-configs owns neither
  // vite.config.ts nor the choice, so with no sveltekit.config.js it writes no
  // config (a second one nothing reads) and no eslint.config.js importing one.
  // A kit spec it cannot read gets neither: either guess breaks one major.
  const kitConfigPresent = kit3 && (await readTextIfExists(join(cwd, KIT_CONFIG_PATH))) !== null;
  const skipKitFiles = kitMajor === "unreadable" || (kit3 && !kitConfigPresent);
  for (const base of templates) {
    const t = templateForKit(base, kit3 ? kitMajor : null);
    if (skipKitFiles && (t.config === SVELTE_CONFIG || t.config === "eslint")) continue;
    const existing = await readTextIfExists(join(cwd, t.path));
    if (existing === t.contents) continue;
    // svelte.config is compliance-checked, not exact-matched: an existing config
    // already on the canonical pattern is left alone so its aliases/compilerOptions
    // survive. A missing (null) or off-pattern config still gets the canonical template.
    if (
      t.config === SVELTE_CONFIG &&
      existing !== null &&
      (kit3 ? isKitConfigCompliant(existing) : isSvelteConfigCompliant(existing))
    ) {
      continue;
    }
    // netlify.toml is likewise compliance-checked: a file that already carries
    // `[[headers]]` is hardened and left alone (an exact overwrite would strip
    // its security headers). A missing file gets the template.
    // The rest of a site's file is its own, so the headers are added to it.
    if (t.config === NETLIFY_CONFIG && existing !== null) {
      if (isNetlifyConfigCompliant(existing)) continue;
      diffs.push({ ...t, contents: withCanonicalHeaders(existing, t.contents) });
      continue;
    }
    if (
      t.config === PLAYWRIGHT_CONFIG &&
      existing !== null &&
      isPlaywrightConfigCompliant(existing)
    ) {
      continue;
    }
    if (
      t.config === ESLINT_CONFIG &&
      existing !== null &&
      isEslintConfigCompliant(existing, t.contents)
    ) {
      continue;
    }
    if (t.config === LIGHTHOUSE_CONFIG && existing !== null && sameJson(existing, t.contents)) {
      continue;
    }
    if (t.config === PRETTIER_CONFIG && existing === null && (await hasOtherPrettierConfig(cwd))) {
      continue;
    }
    // renovate.yml is likewise compliance-checked, not byte-matched: Renovate
    // legitimately bumps its own digest pins forward (an exact overwrite would
    // DOWNGRADE them — reddoorla/reddoor-starter-blux#1, 2026-08-31), and a
    // site's prettier may legitimately quote the cron / RENOVATE_* scalars
    // differently than the template (both forms are prettier-clean, so
    // prettier never converges them — issue #651). A file with zero
    // `renovateActionGaps` is left alone.
    if (
      t.config === RENOVATE_ACTION_CONFIG &&
      existing !== null &&
      renovateActionGaps(existing).length === 0
    ) {
      continue;
    }
    // renovate.json is compliance-checked as well: a staging-flow site's file
    // extends `renovate-staging-flow` beside the org preset, and an exact
    // overwrite would drop it (reddoorla/mantis-landscaping#102, 2026-12-07).
    if (t.config === RENOVATE_CONFIG && existing !== null && renovateConfigCompliant(existing)) {
      continue;
    }
    // When renovate.yml genuinely IS non-compliant, heal it with the template
    // but carry the site's own (still-digest-pinned) action refs forward onto
    // it first — writing the template verbatim would re-introduce the same
    // pin downgrade this compliance check exists to prevent.
    if (t.config === RENOVATE_ACTION_CONFIG) {
      diffs.push({ ...t, contents: withRenovatePinsFrom(t.contents, existing) });
      continue;
    }
    // .prettierignore is MERGED, not overwritten — the same treatment
    // .gitignore has always had, because it is the same kind of file: a list a
    // site legitimately extends. reddoor-starter adds the Slice Machine-
    // generated `src/prismicio-types.d.ts`, whose reformatting on a prettier
    // version bump reds `prettier --check` on otherwise-fine dependency PRs.
    // An exact overwrite silently deleted that and re-armed the failure.
    if (t.config === PRETTIER_IGNORE_CONFIG) {
      const merged = mergeGitignore(existing, canonicalIgnoreEntries(t.contents));
      if (merged.added.length === 0) continue;
      diffs.push({ ...t, contents: merged.content });
      continue;
    }
    diffs.push(t);
  }
  return diffs;
}

/** `configs` names the targets a hazard belongs to, so `--only eslint` still
 *  reports a broken eslint.config.js and `--only prettier` reports none. */
export type KitHazard = { path: string; note: string; configs: ConfigName[] };

/**
 * What sync-configs can see is wrong on a site but will not fix by writing a
 * template. Removing or moving a config is a move, not a sync: its options must
 * reach `sveltekit(...)` first, and sync-configs never deletes a site's file.
 *  - kit 3 with a `svelte.config.js`: kit refuses to start beside it
 *    (config_file_unsupported). This is what a Renovate kit 3 bump with no
 *    migration looks like.
 *  - kit 3 with no `sveltekit.config.js` (config inline in vite.config.ts) and
 *    an `eslint.config.js` still importing `./svelte.config.js`.
 *  - a kit spec sync-configs cannot read, so it left both files alone.
 */
export async function planKitHazards(cwd: string): Promise<KitHazard[]> {
  const kitMajor = await readKitMajor(cwd);
  if (kitMajor === "unreadable") {
    return [
      {
        path: "package.json",
        configs: [SVELTE_CONFIG, "eslint"],
        note:
          "package.json declares @sveltejs/kit with a spec sync-configs cannot read (a catalog, " +
          "workspace, git or tag spec such as latest, or a range that does not pin one major, " +
          "such as >=2.61.1), so it left svelte.config.js and eslint.config.js alone: " +
          "check them against the site's real kit major by hand",
      },
    ];
  }
  if (kitMajor === null || kitMajor < 3) return [];
  const hazards: KitHazard[] = [];
  if ((await readTextIfExists(join(cwd, "svelte.config.js"))) !== null) {
    hazards.push({
      path: "svelte.config.js",
      configs: [SVELTE_CONFIG],
      note:
        `svelte.config.js is present on SvelteKit ${kitMajor}, which refuses to start beside it ` +
        "(config_file_unsupported): move its options into the sveltekit(...) plugin " +
        `(the starter keeps them in ${KIT_CONFIG_PATH}) and delete it`,
    });
  }
  const eslint = await readTextIfExists(join(cwd, "eslint.config.js"));
  if (
    (await readTextIfExists(join(cwd, KIT_CONFIG_PATH))) === null &&
    eslint !== null &&
    /["']\.\/svelte\.config\.js["']/.test(eslint)
  ) {
    hazards.push({
      path: "eslint.config.js",
      configs: ["eslint"],
      note:
        `eslint.config.js imports ./svelte.config.js, which SvelteKit ${kitMajor} does not use: ` +
        "import the object vite.config.ts passes to sveltekit(...) instead",
    });
  }
  return hazards;
}

/** The template's own entries, minus comments and blank lines — the set a site
 *  must contain for its .prettierignore to be considered complete. */
function canonicalIgnoreEntries(templateContents: string): string[] {
  return templateContents
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

export type GitignorePlan =
  { kind: "noop" } | { kind: "apply"; content: string; toUntrack: string[]; added: string[] };

export async function planGitignore(
  cwd: string,
  tracked?: readonly string[],
): Promise<GitignorePlan> {
  const existing = await readTextIfExists(join(cwd, ".gitignore"));
  const merge = mergeGitignore(existing, CANONICAL_GITIGNORE_ENTRIES);
  tracked ??= await listTrackedFiles(cwd);
  const toUntrack = findTrackedArtifacts(tracked, CANONICAL_GITIGNORE_ENTRIES);
  if (merge.added.length === 0 && toUntrack.length === 0) return { kind: "noop" };
  return { kind: "apply", content: merge.content, toUntrack, added: merge.added };
}

async function applyGitignore(
  cwd: string,
  plan: Extract<GitignorePlan, { kind: "apply" }>,
): Promise<void> {
  await writeFile(join(cwd, ".gitignore"), plan.content, "utf-8");
  if (plan.toUntrack.length > 0) {
    await removeFromIndex(cwd, plan.toUntrack);
  }
}

export async function syncConfigs(
  site: Site,
  opts: SyncConfigsOptions = {},
): Promise<RecipeResult> {
  const requested = opts.which ?? ALL_TEMPLATES.map((t) => t.config).concat(GITIGNORE_CONFIG);
  const templateNames = requested.filter((c): c is ConfigName => c !== GITIGNORE_CONFIG);
  const templates = templatesByName(templateNames);
  const includeGitignore = requested.includes(GITIGNORE_CONFIG);

  return withRecipe({
    name: "sync-configs",
    site,
    plan: async () => {
      const templateDiffs = await planTemplateDiffs(site.path, templates);
      const gitignorePlan: GitignorePlan = includeGitignore
        ? await planGitignore(site.path)
        : { kind: "noop" };
      const hazards = (await planKitHazards(site.path)).filter((h) =>
        h.configs.some((c) => templateNames.includes(c)),
      );
      if (templateDiffs.length === 0 && gitignorePlan.kind === "noop") {
        return {
          kind: "noop",
          notes: ["all targeted configs already match", ...hazards.map((h) => h.note)].join("\n"),
        };
      }
      return { kind: "apply", plan: { templateDiffs, gitignorePlan, hazards } };
    },
    apply: async ({ templateDiffs, gitignorePlan, hazards }, { commit }) => {
      for (const t of templateDiffs) {
        const dest = join(site.path, t.path);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, t.contents, "utf-8");
        await commit(`chore: sync ${t.config} config from @reddoorla/maintenance`);
      }
      if (gitignorePlan.kind === "apply") {
        await applyGitignore(site.path, gitignorePlan);
        await commit(`chore: sync gitignore from @reddoorla/maintenance`);
      }
      return hazards.length > 0
        ? { kind: "ok", notes: hazards.map((h) => h.note).join("\n") }
        : { kind: "ok" };
    },
  });
}
