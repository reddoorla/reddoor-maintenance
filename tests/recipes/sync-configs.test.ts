import { describe, it, expect } from "vitest";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve, dirname, join } from "node:path";
import { syncConfigs } from "../../src/recipes/sync-configs.js";
import { templatesByName } from "../../src/recipes/sync-configs/templates.js";
import { copyFixtureToTmp } from "./_helpers/site-tmpdir.js";

function gitListFiles(cwd: string): string[] {
  return execFileSync("git", ["ls-files"], { cwd, encoding: "utf-8" })
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

async function writeCommitted(cwd: string, relPath: string, contents: string): Promise<void> {
  const full = join(cwd, relPath);
  const dir = dirname(full);
  if (dir !== cwd) await mkdir(dir, { recursive: true });
  await writeFile(full, contents, "utf-8");
  execFileSync("git", ["add", "-A"], { cwd, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", `add ${relPath}`], { cwd, stdio: "ignore" });
}

const here = dirname(fileURLToPath(import.meta.url));
const drift = resolve(here, "../fixtures/sync-drift");

describe("recipes/sync-configs", () => {
  it("applies templates that differ and commits one per config", async () => {
    const cwd = await copyFixtureToTmp(drift);
    const result = await syncConfigs({ path: cwd });
    expect(result.status).toBe("applied");
    expect(result.commits.length).toBeGreaterThan(0);

    const eslintCfg = await readFile(join(cwd, "eslint.config.js"), "utf-8");
    expect(eslintCfg).toContain("@reddoorla/maintenance/configs/eslint");

    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf-8",
    }).trim();
    expect(branch).toMatch(/^maint\/sync-configs-\d{8}T\d{9}Z$/);
  });

  it("running twice on drift leaves the second run as a noop", async () => {
    const cwd = await copyFixtureToTmp(drift);
    const first = await syncConfigs({ path: cwd });
    expect(first.status).toBe("applied");
    const second = await syncConfigs({ path: cwd });
    expect(second.status).toBe("noop");
    expect(second.commits).toHaveLength(0);
  });

  it("respects opts.which", async () => {
    const cwd = await copyFixtureToTmp(drift);
    const result = await syncConfigs({ path: cwd }, { which: ["prettier"] });
    expect(result.status).toBe("applied");
    expect(result.commits).toHaveLength(1);
    const eslintCfg = await readFile(join(cwd, "eslint.config.js"), "utf-8");
    expect(eslintCfg).not.toContain("@reddoorla/maintenance/configs/eslint");
  });

  it("refuses to run when the working tree is dirty", async () => {
    const cwd = await copyFixtureToTmp(drift);
    execFileSync("touch", ["dirty.txt"], { cwd });
    await expect(syncConfigs({ path: cwd })).rejects.toThrow(/working tree/i);
  });

  it("leaves a compliant svelte.config untouched, preserving custom aliases", async () => {
    // A site on the canonical pattern (createSvelteConfig + adapter-netlify) may add
    // its own kit.alias. Exact-match sync would clobber those every run; compliance
    // checking preserves them. Regression for the MSOT $utils alias loss (2026-06-04).
    const cwd = await copyFixtureToTmp(drift);
    const compliant = `import { createSvelteConfig } from "@reddoorla/maintenance/configs/svelte";
import adapter from "@sveltejs/adapter-netlify";

export default createSvelteConfig({
  kit: {
    adapter: adapter({ edge: false, split: false }),
    alias: { $utils: "src/lib/utils" },
  },
});
`;
    await writeCommitted(cwd, "svelte.config.js", compliant);

    const result = await syncConfigs({ path: cwd }, { which: ["svelte"] });
    expect(result.status).toBe("noop");

    const after = await readFile(join(cwd, "svelte.config.js"), "utf-8");
    expect(after).toBe(compliant);
    expect(after).toContain("$utils");
  });

  it("leaves a hand-authored svelte.config untouched when it has its own kit block", async () => {
    // Four LIVE sites carry a hand-authored config rather than calling the helper —
    // the-pointe-burbank (151 lines), beachfront-dentistry (241), 1836dig,
    // data-dynamiq — and so does reddoor-starter, whose placeholder-repo prerender
    // tolerance is the only reason a freshly cloned site's build stays green.
    // Requiring the literal "createSvelteConfig" treated every one of them as
    // off-pattern, i.e. one sync away from being replaced by the 8-line template.
    const cwd = await copyFixtureToTmp(drift);
    const handAuthored = `import adapter from "@sveltejs/adapter-netlify";

/** @type {import('@sveltejs/kit').Config} */
const config = {
  kit: {
    adapter: adapter(),
    prerender: {
      handleHttpError: ({ status }) => {
        if (status === 404) return;
        throw new Error("prerender failed");
      },
    },
    alias: { $components: "src/lib/components" },
    csp: { directives: { "object-src": ["none"] } },
  },
};

export default config;
`;
    await writeCommitted(cwd, "svelte.config.js", handAuthored);

    const result = await syncConfigs({ path: cwd }, { which: ["svelte"] });
    expect(result.status).toBe("noop");

    const after = await readFile(join(cwd, "svelte.config.js"), "utf-8");
    expect(after).toBe(handAuthored);
    expect(after).toContain("handleHttpError");
    expect(after).toContain("$components");
  });

  it("still overwrites a svelte.config on the wrong adapter, kit block or not", async () => {
    // Broadening compliance must not mean "never heal anything". A stock
    // `npm create svelte` config has a kit block but the wrong adapter.
    const cwd = await copyFixtureToTmp(drift);
    await writeCommitted(
      cwd,
      "svelte.config.js",
      `import adapter from "@sveltejs/adapter-auto";
export default { kit: { adapter: adapter() } };
`,
    );

    const result = await syncConfigs({ path: cwd }, { which: ["svelte"] });
    expect(result.status).toBe("applied");

    const after = await readFile(join(cwd, "svelte.config.js"), "utf-8");
    expect(after).toContain("@sveltejs/adapter-netlify");
  });

  it("still overwrites an adapter-netlify stub that has no kit config", async () => {
    const cwd = await copyFixtureToTmp(drift);
    await writeCommitted(
      cwd,
      "svelte.config.js",
      `import adapter from "@sveltejs/adapter-netlify";
export default {};
`,
    );

    const result = await syncConfigs({ path: cwd }, { which: ["svelte"] });
    expect(result.status).toBe("applied");
    expect(await readFile(join(cwd, "svelte.config.js"), "utf-8")).toContain("createSvelteConfig");
  });

  it("overwrites a non-compliant svelte.config with the canonical template", async () => {
    // sync-drift ships `export default { kit: {} }` — no createSvelteConfig, no
    // adapter-netlify — so it's off-pattern and must be brought to canonical.
    const cwd = await copyFixtureToTmp(drift);
    const result = await syncConfigs({ path: cwd }, { which: ["svelte"] });
    expect(result.status).toBe("applied");
    expect(result.commits).toHaveLength(1);

    const after = await readFile(join(cwd, "svelte.config.js"), "utf-8");
    expect(after).toContain("createSvelteConfig");
    expect(after).toContain("@sveltejs/adapter-netlify");
  });

  it("#651: leaves a renovate.yml that differs only by a newer digest pin + quoting untouched (noop)", async () => {
    // The false-drift bug: Renovate bumps its own digest pin on the site (never
    // to be reverted), and the site's prettier quotes the cron + RENOVATE_*
    // scalar values (both forms are prettier-clean, so prettier never converges
    // them). renovate.yml is compliance-checked, not byte-matched — this must
    // stay a noop, not open a PR that downgrades Renovate's own pin.
    const cwd = await copyFixtureToTmp(drift);
    const canonical = templatesByName(["renovate-action"])[0]!.contents;
    const starterShape = canonical
      .replace(
        "renovatebot/github-action@1a96852b0384df1837619d04c60b2d10d1f9ff08 # v46.1.21",
        "renovatebot/github-action@e09d604f8f803bb527bd8321ed5be06c460b8682 # v46.2.2",
      )
      .replace("- cron: 0 */12 * * *", "- cron: '0 */12 * * *'")
      .replace(
        "RENOVATE_USERNAME: reddoor-renovate[bot]",
        "RENOVATE_USERNAME: 'reddoor-renovate[bot]'",
      );
    expect(starterShape).not.toBe(canonical);
    await writeCommitted(cwd, ".github/workflows/renovate.yml", starterShape);

    const result = await syncConfigs({ path: cwd }, { which: ["renovate-action"] });
    expect(result.status).toBe("noop");

    const after = await readFile(join(cwd, ".github/workflows/renovate.yml"), "utf-8");
    expect(after).toBe(starterShape);
    expect(after).toContain("e09d604f8f803bb527bd8321ed5be06c460b8682");
  });

  it("leaves a staging-flow renovate.json (org preset + renovate-staging-flow) untouched (noop)", async () => {
    // reddoorla/mantis-landscaping#102: an exact overwrite dropped the
    // staging-flow preset, pointing Renovate's PRs at `main`.
    const cwd = await copyFixtureToTmp(drift);
    const stagingFlow = `{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": [
    "github>reddoorla/.github:renovate-config",
    "github>reddoorla/.github:renovate-staging-flow"
  ]
}
`;
    await writeCommitted(cwd, "renovate.json", stagingFlow);

    const result = await syncConfigs({ path: cwd }, { which: ["renovate-config"] });
    expect(result.status).toBe("noop");
    expect(await readFile(join(cwd, "renovate.json"), "utf-8")).toBe(stagingFlow);
  });

  it("merges .prettierignore, preserving a site's own entries", async () => {
    // Regression for the same clobber class as svelte.config/netlify.toml:
    // reddoor-starter ignores the Slice Machine-generated
    // src/prismicio-types.d.ts because a prettier version bump reformats it and
    // reds `prettier --check` on otherwise-fine dependency PRs. An exact
    // overwrite deleted that line and re-armed the failure.
    const cwd = await copyFixtureToTmp(drift);
    const canonical = templatesByName(["prettier-ignore"])[0]!.contents;
    const siteOwn = canonical + "\n# site-specific\nsrc/prismicio-types.d.ts\nscratchpad/\n";
    await writeCommitted(cwd, ".prettierignore", siteOwn);

    const result = await syncConfigs({ path: cwd }, { which: ["prettier-ignore"] });
    expect(result.status).toBe("noop");

    const after = await readFile(join(cwd, ".prettierignore"), "utf-8");
    expect(after).toContain("src/prismicio-types.d.ts");
    expect(after).toContain("scratchpad/");
  });

  it("backfills only the canonical .prettierignore entries a site is missing", async () => {
    const cwd = await copyFixtureToTmp(drift);
    await writeCommitted(cwd, ".prettierignore", "src/prismicio-types.d.ts\n");

    const result = await syncConfigs({ path: cwd }, { which: ["prettier-ignore"] });
    expect(result.status).toBe("applied");

    const after = await readFile(join(cwd, ".prettierignore"), "utf-8");
    // The site's own entry survives...
    expect(after).toContain("src/prismicio-types.d.ts");
    // ...and every canonical entry is now present.
    for (const entry of ["pnpm-lock.yaml", ".svelte-kit/", "build/", ".netlify/", "dist/"]) {
      expect(after).toContain(entry);
    }
  });

  it("ships security headers in the canonical netlify template", () => {
    // Regression guard: the template once shipped header-less and a sync STRIPPED
    // live sites' security headers (gallerysonder, 2026-06-10). Never again.
    const [netlify] = templatesByName(["netlify"]);
    for (const header of [
      "Strict-Transport-Security",
      "X-Content-Type-Options",
      "X-Frame-Options",
      "Referrer-Policy",
      "Permissions-Policy",
      "Cross-Origin-Opener-Policy",
    ]) {
      expect(netlify?.contents).toContain(header);
    }
  });

  it("leaves a netlify.toml that already has [[headers]] untouched (preserves custom security config)", async () => {
    // A hardened netlify.toml (e.g. a site-specific CSP) must survive sync — an
    // exact overwrite would strip it. Regression for the gallerysonder header
    // loss (2026-06-10): compliance check, not exact-match, like svelte.config.
    const cwd = await copyFixtureToTmp(drift);
    const custom = `[build]
    command = "pnpm run build"
    publish = "build/"

[[headers]]
    for = "/*"
    [headers.values]
        Content-Security-Policy = "frame-ancestors 'self' https://example.com"
        Strict-Transport-Security = "max-age=63072000; includeSubDomains; preload"
`;
    await writeCommitted(cwd, "netlify.toml", custom);

    const result = await syncConfigs({ path: cwd }, { which: ["netlify"] });
    expect(result.status).toBe("noop");

    const after = await readFile(join(cwd, "netlify.toml"), "utf-8");
    expect(after).toBe(custom);
    expect(after).toContain("frame-ancestors");
  });

  it("backfills the security headers onto a header-less netlify.toml (the stripped state)", async () => {
    // The old template shipped no headers, so a prior sync left sites stripped.
    // A header-less file is non-compliant → it gets the upgraded template back.
    const cwd = await copyFixtureToTmp(drift);
    const stripped = `[build]
    command = "pnpm build"
    publish = "build/"
    functions = "functions/"

[build.environment]
    NODE_VERSION = "22"
    COREPACK_INTEGRITY_KEYS = "0"
`;
    await writeCommitted(cwd, "netlify.toml", stripped);

    const result = await syncConfigs({ path: cwd }, { which: ["netlify"] });
    expect(result.status).toBe("applied");

    const after = await readFile(join(cwd, "netlify.toml"), "utf-8");
    expect(after).toContain("[[headers]]");
    expect(after).toContain("Strict-Transport-Security");
    expect(after).toContain("X-Frame-Options");
  });

  it("backfills security headers onto a netlify.toml whose only [[headers]] block is non-security (cache-only)", async () => {
    // "Compliant" must mean "has a security baseline", not merely "has a
    // [[headers]] block" — a cache-control-only file (a common hand-addition)
    // is NOT hardened and must still receive HSTS/X-Frame-Options/etc.
    const cwd = await copyFixtureToTmp(drift);
    const cacheOnly = `[build]
    command = "pnpm build"
    publish = "build/"

[[headers]]
    for = "/_app/immutable/*"
    [headers.values]
        Cache-Control = "public, max-age=31536000, immutable"
`;
    await writeCommitted(cwd, "netlify.toml", cacheOnly);

    const result = await syncConfigs({ path: cwd }, { which: ["netlify"] });
    expect(result.status).toBe("applied");

    const after = await readFile(join(cwd, "netlify.toml"), "utf-8");
    expect(after).toContain("Strict-Transport-Security");
    expect(after).toContain("X-Frame-Options");
  });
});

describe("recipes/sync-configs gitignore handling", () => {
  it("creates .gitignore from canonical when none exists", async () => {
    const cwd = await copyFixtureToTmp(drift);
    expect(gitListFiles(cwd)).not.toContain(".gitignore");

    await syncConfigs({ path: cwd });

    const content = await readFile(join(cwd, ".gitignore"), "utf-8");
    expect(content).toContain("node_modules/");
    expect(content).toContain(".svelte-kit/");
    expect(content).toContain("build/");
    expect(content).toContain("# canonical entries from @reddoorla/maintenance");
  });

  it("merges missing canonical entries into existing .gitignore, preserving site lines", async () => {
    const cwd = await copyFixtureToTmp(drift);
    await writeCommitted(cwd, ".gitignore", "node_modules\n\n# site-specific\nmy-custom-dir/\n");

    await syncConfigs({ path: cwd });

    const content = await readFile(join(cwd, ".gitignore"), "utf-8");
    expect(content).toContain("my-custom-dir/");
    expect(content).toContain("# site-specific");
    expect(content).toContain(".svelte-kit/");
    expect(content).toContain("build/");
    // existing node_modules entry preserved (no trailing slash style) — not duplicated
    expect(content.match(/^node_modules$/gm)?.length).toBe(1);
    expect(content).not.toMatch(/^node_modules\/$/m);
  });

  it("untracks tracked build artifacts as part of the gitignore commit", async () => {
    const cwd = await copyFixtureToTmp(drift);
    await writeCommitted(cwd, "build/index.html", "<html></html>");
    await writeCommitted(cwd, ".svelte-kit/generated/whatever.ts", "// stale");
    expect(gitListFiles(cwd)).toContain("build/index.html");
    expect(gitListFiles(cwd)).toContain(".svelte-kit/generated/whatever.ts");

    const result = await syncConfigs({ path: cwd }, { which: ["gitignore"] });
    expect(result.status).toBe("applied");
    expect(result.commits).toHaveLength(1);

    const tracked = gitListFiles(cwd);
    expect(tracked).not.toContain("build/index.html");
    expect(tracked).not.toContain(".svelte-kit/generated/whatever.ts");
    expect(tracked).toContain(".gitignore");
  });

  it("opts.which=['gitignore'] touches only .gitignore", async () => {
    const cwd = await copyFixtureToTmp(drift);
    const result = await syncConfigs({ path: cwd }, { which: ["gitignore"] });

    expect(result.status).toBe("applied");
    expect(result.commits).toHaveLength(1);

    const eslintCfg = await readFile(join(cwd, "eslint.config.js"), "utf-8");
    expect(eslintCfg).not.toContain("@reddoorla/maintenance/configs/eslint");
  });

  it("re-running gitignore sync against its own output is a noop", async () => {
    const cwd = await copyFixtureToTmp(drift);
    const first = await syncConfigs({ path: cwd }, { which: ["gitignore"] });
    expect(first.status).toBe("applied");
    const second = await syncConfigs({ path: cwd }, { which: ["gitignore"] });
    expect(second.status).toBe("noop");
    expect(second.commits).toHaveLength(0);
  });
});
