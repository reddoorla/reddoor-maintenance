import { describe, it, expect } from "vitest";
import { access, chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { analyticsTag, rangeFloor } from "../../src/recipes/analytics-tag/index.js";
import {
  HOOKS_CLIENT_RELATIVE,
  hooksClientTemplate,
} from "../../src/recipes/analytics-tag/template.js";
import { HAND_ADD_HOSTS } from "../../src/recipes/analytics-tag/csp-edit.js";
import { ANALYTICS_CSP } from "../../src/configs/svelte.js";
import { PRETTIER_FLAG_NOTE } from "../../src/recipes/_prettier.js";
import { RESTORED_NOTE } from "../../src/recipes/_head-guard.js";
import { runAnalyticsTagCommand } from "../../src/cli/commands/analytics-tag.js";
import { analyticsAudit } from "../../src/audits/analytics.js";
import type { SpawnFn, SpawnOptions } from "../../src/audits/util/spawn.js";
import { copyFixtureToTmp } from "./_helpers/site-tmpdir.js";

/**
 * The recipe, run against a real git checkout. Until round five its only
 * tests grepped its own source for words, so the refusal that keeps beachfront
 * from double-counting could be disabled with the words left in place.
 */
const here = dirname(fileURLToPath(import.meta.url));
const pristine = resolve(here, "../fixtures/pristine-starter");
const ID = "G-ABCDEFGHIJ";
const HOST = "www.example.com";

function recordingSpawn(): {
  spawn: SpawnFn;
  calls: Array<{ cmd: string; args: string[]; opts: SpawnOptions | undefined }>;
} {
  const calls: Array<{ cmd: string; args: string[]; opts: SpawnOptions | undefined }> = [];
  const spawn: SpawnFn = async (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], opts });
    return { code: 0, stdout: "", stderr: "" };
  };
  return { spawn, calls };
}

const noPrettier = async () => null;
const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const headFiles = (cwd: string) =>
  git(cwd, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean).sort();

const PRIVACY_PAGE = "src/routes/privacy/+page.svelte";

/** The pristine starter, depending on a @reddoorla/maintenance that exports
 *  initAnalytics, with a /privacy page, plus `files`. */
async function site(
  files: Record<string, string> = {},
  deps: Record<string, string> = { "@reddoorla/maintenance": "^0.102.0" },
  executable: string[] = [],
): Promise<string> {
  return copyFixtureToTmp(pristine, async (dir) => {
    const pkgPath = join(dir, "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
      devDependencies: Record<string, string>;
    };
    Object.assign(pkg.devDependencies, deps);
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2));
    for (const [rel, body] of Object.entries({ [PRIVACY_PAGE]: "<h1>Privacy</h1>\n", ...files })) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), body);
    }
    for (const rel of executable) await chmod(join(dir, rel), 0o755);
  });
}

const run = (cwd: string, id = ID, host = HOST, spawn = recordingSpawn().spawn) =>
  analyticsTag(
    { path: cwd },
    { measurementId: id, productionHost: host },
    { spawn, resolvePrettier: noPrettier },
  );

async function siteWithoutPrivacy(files: Record<string, string> = {}): Promise<string> {
  const cwd = await site(files);
  git(cwd, "rm", "-q", PRIVACY_PAGE);
  git(cwd, "commit", "-q", "-m", "no privacy page");
  return cwd;
}

describe("recipes/analytics-tag, the /privacy preflight", () => {
  it("refuses a site with no /privacy page, names the fix, and writes nothing", async () => {
    const cwd = await siteWithoutPrivacy();
    const head = git(cwd, "rev-parse", "HEAD");
    const res = await run(cwd);
    expect(res.status).toBe("failed");
    expect(res.notes).toContain("no /privacy page");
    expect(res.notes).toContain("reddoor-starter");
    expect(res.notes).toContain("src/routes/privacy");
    expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(false);
    expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
  });

  it("refuses even when the same ID is already installed", async () => {
    const cwd = await site();
    expect((await run(cwd)).status).toBe("applied");
    git(cwd, "rm", "-q", PRIVACY_PAGE);
    git(cwd, "commit", "-q", "-m", "drop privacy");
    const head = git(cwd, "rev-parse", "HEAD");
    const again = await run(cwd);
    expect(again.status).toBe("failed");
    expect(again.notes).toContain("no /privacy page");
    expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
    expect(git(cwd, "status", "--porcelain")).toBe("");
  });

  it("does not count a catch-all, an endpoint, a redirect, a non-page or a deeper folder", async () => {
    for (const rel of [
      "src/routes/[lang]/privacy/+page.svelte",
      "src/routes/privacy/+page.server.ts",
      "src/routes/privacy/+page.ts",
      "src/routes/privacy/+page.css",
      "src/routes/[[preview=preview]]/[uid]/+page.svelte",
      "src/routes/privacy/+server.ts",
      "src/routes/legal/privacy/+page.svelte",
      "src/routes/privacy-policy/+page.svelte",
    ]) {
      const res = await run(await siteWithoutPrivacy({ [rel]: "x\n" }));
      expect(res.status, rel).toBe("failed");
      expect(res.notes, rel).toContain("no /privacy page");
    }
  });

  it("finds the page through route groups, optional segments and any +page file", async () => {
    for (const rel of [
      "src/routes/(legal)/privacy/+page.svelte",
      "src/routes/[[preview=preview]]/privacy/+page.svelte",
      "src/routes/privacy/+page@.svelte",
      "src/routes/privacy/+page.md",
      "src/routes/[...rest]/privacy/+page.svelte",
      "src/routes/privacy/[...rest]/+page.svelte",
    ]) {
      const res = await run(await siteWithoutPrivacy({ [rel]: "export {};\n" }));
      expect(res.status, rel).toBe("applied");
    }
  });
});

describe("recipes/analytics-tag, the /privacy preflight on unusual layouts", () => {
  it("follows a symlinked route folder, as SvelteKit does", async () => {
    const cwd = await siteWithoutPrivacy({ "src/pages/privacy/+page.svelte": "<h1>P</h1>\n" });
    await mkdir(join(cwd, "src/routes"), { recursive: true });
    await symlink(join(cwd, "src/pages/privacy"), join(cwd, "src/routes/privacy"));
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "symlink");
    expect((await run(cwd)).status).toBe("applied");
  });

  it("refuses with its own note when svelte.config.js moves the routes", async () => {
    const config = `export default { kit: { files: { routes: "src/pages" } } };\n`;
    const res = await run(await site({ "svelte.config.js": config }));
    expect(res.status).toBe("failed");
    expect(res.notes).toContain("kit.files.routes");
    expect(res.notes).not.toContain("no /privacy page");
  });
});

describe("recipes/analytics-tag, run for real", () => {
  it("writes the hook, commits only it, and the audit reads back what it wrote", async () => {
    const cwd = await site();
    const res = await run(cwd);
    expect(res.status).toBe("applied");
    expect(res.commits).toHaveLength(1);
    expect(await readFile(join(cwd, HOOKS_CLIENT_RELATIVE), "utf8")).toBe(
      hooksClientTemplate({ measurementId: ID, productionHost: HOST, kitMajor: 2 }),
    );
    expect(headFiles(cwd)).toEqual([HOOKS_CLIENT_RELATIVE]);

    const audit = await analyticsAudit({
      site: { path: cwd, deployedUrl: `https://${HOST}/` },
      analyticsDeps: { propertyId: "123456789" },
    });
    expect(audit.status).toBe("pass");
    expect(audit.summary).toContain(`${ID} is declared, paired with property 123456789`);
  });

  it("is a noop only when the same ID already runs on the same host", async () => {
    const cwd = await site();
    expect((await run(cwd)).status).toBe("applied");
    const again = await run(cwd);
    expect(again.status).toBe("noop");
    expect(again.notes).toContain(`already starts ${ID} on ${HOST}`);
  });

  it("refuses a re-run with a DIFFERENT ID, naming both, instead of a silent noop", async () => {
    const cwd = await site();
    await run(cwd);
    const other = await run(cwd, "G-ZZZZZZZZZZ");
    expect(other.status).toBe("failed");
    expect(other.notes).toContain(ID);
    expect(other.notes).toContain("G-ZZZZZZZZZZ");
  });

  it("refuses an existing hook that does not start GA4, in every extension SvelteKit reads", async () => {
    // A hooks.client.ts written beside a hooks.client.js is ignored by
    // SvelteKit, while the recipe said applied and the audit passed.
    for (const rel of ["src/hooks.client.js", "src/hooks.client.ts", "src/hooks.client.mjs"]) {
      const cwd = await site({ [rel]: "export const handleError = () => {};\n" });
      const res = await run(cwd);
      expect(res.status).toBe("failed");
      expect(res.notes).toContain(rel);
      expect(res.notes).toContain(`initAnalytics({ measurementId: "${ID}"`);
      expect(git(cwd, "status", "--porcelain")).toBe("");
      if (rel !== HOOKS_CLIENT_RELATIVE) {
        expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(false);
      }
    }
  });

  it("refuses a site whose layout already calls initAnalytics with another ID", async () => {
    const cwd = await site({
      "src/routes/+layout.svelte": `<script>import { initAnalytics } from "@reddoorla/maintenance/client";\ninitAnalytics({ measurementId: "G-OLDOLDOLDX", productionHost: "${HOST}" });</script>`,
    });
    const res = await run(cwd);
    expect(res.status).toBe("failed");
    expect(res.notes).toContain("src/routes/+layout.svelte");
    expect(res.notes).toContain("G-OLDOLDOLDX");
  });

  it("does not count test, spec or declaration files as a tag the site already runs", async () => {
    // The starter ships src/lib/privacy/services.test.ts, whose fixtures call
    // initAnalytics and name a gtag loader. None of these files reaches the
    // browser; counting them refused 29 Navy's install (2026-10-05).
    const cwd = await site({
      "src/lib/privacy/services.test.ts": `initAnalytics({ measurementId: "G-ABCDEFGHIJ" });\n`,
      "src/lib/x.spec.ts": `const s = "https://www.googletagmanager.com/gtag/js?id=G-X";\n`,
      "src/global.d.ts": `declare function initAnalytics(o: unknown): void; initAnalytics({});\n`,
    });
    const res = await run(cwd);
    expect(res.status).toBe("applied");
    expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(true);
  });

  it("still counts the same call in a shipped file", async () => {
    const cwd = await site({
      "src/lib/privacy/services.ts": `initAnalytics({ measurementId: "G-ABCDEFGHIJ" });\n`,
    });
    const res = await run(cwd);
    expect(res.status).toBe("failed");
    expect(res.notes).toContain("src/lib/privacy/services.ts");
  });

  it("refuses a site that already loads a tag, names the file, and writes nothing", async () => {
    const rel = "src/lib/components/Analytics.svelte";
    const cwd = await site({
      [rel]: '<script>script.src = "https://www.googletagmanager.com/gtag/js?id=" + ID;</script>\n',
    });
    const res = await run(cwd);
    expect(res.status).toBe("failed");
    expect(res.notes).toContain(rel);
    expect(res.notes).toContain("commit the removal");
    expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(false);
    expect(git(cwd, "status", "--porcelain")).toBe("");
  });

  it("refuses when it could not scan all of src/, rather than installing beside a loader it missed", async () => {
    const cwd = await site({
      "src/a.ts": "export {};\n",
      "src/b.ts": "export {};\n",
      "src/z.ts": "window.dataLayer = [];\n",
    });
    const res = await analyticsTag(
      { path: cwd },
      { measurementId: ID, productionHost: HOST },
      { spawn: recordingSpawn().spawn, resolvePrettier: noPrettier, scanCap: 1 },
    );
    expect(res.status).toBe("failed");
    expect(res.notes).toContain("could not rule out a loader");
    expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(false);
  });

  it("refuses a production host that is a URL, not a host", async () => {
    for (const bad of [
      "https://www.example.com",
      "www.example.com/",
      "www.example.com:443",
      "localhost",
    ]) {
      const res = await run(await site(), ID, bad);
      expect(res.status).toBe("failed");
      expect(res.notes).toContain("not a bare hostname");
    }
  });

  it("refuses a site whose packages cannot run the hook, and says what to bump", async () => {
    const old = await run(await site({}, { "@reddoorla/maintenance": "^0.101.0" }));
    expect(old.status).toBe("failed");
    expect(old.notes).toContain("0.102.0");
    const kit = await run(
      await site({}, { "@reddoorla/maintenance": "^0.102.0", "@sveltejs/kit": "^2.9.0" }),
    );
    expect(kit.status).toBe("failed");
    expect(kit.notes).toContain("2.10.0");
    const unreadable = await run(await site({}, { "@reddoorla/maintenance": "workspace:*" }));
    expect(unreadable.status).toBe("failed");
    expect(unreadable.notes).toContain("not one this recipe can read");
    expect(rangeFloor("^0.102.3")).toEqual([0, 102, 3]);
    expect(rangeFloor(">=1.2")).toEqual([1, 2, 0]);
  });

  it("never falls back to `pnpm exec prettier`, with the REAL resolver", async () => {
    // _prettier.ts documents the hazard. The recipe commits with `git add -A`.
    const cwd = await site();
    const { spawn, calls } = recordingSpawn();
    const res = await analyticsTag(
      { path: cwd },
      { measurementId: ID, productionHost: HOST },
      { spawn },
    );
    expect(res.status).toBe("applied");
    expect(calls).toEqual([]);
    expect(res.notes).toContain(PRETTIER_FLAG_NOTE);
  });

  it("runs the site's own prettier by absolute path, under a timeout, with the REAL resolver", async () => {
    const cwd = await site({ "node_modules/.bin/prettier": "#!/bin/sh\nexit 0\n" }, undefined, [
      "node_modules/.bin/prettier",
    ]);
    const { spawn, calls } = recordingSpawn();
    await analyticsTag({ path: cwd }, { measurementId: ID, productionHost: HOST }, { spawn });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe(join(cwd, "node_modules/.bin/prettier"));
    expect(calls[0]?.args).toEqual(["--write", HOOKS_CLIENT_RELATIVE]);
    expect(calls[0]?.opts?.timeoutMs).toBe(60_000);
  });

  it("puts back a hook the site's .gitignore would keep out of the commit (#741)", async () => {
    const cwd = await site({ ".gitignore": "node_modules\nsrc/hooks.client.ts\n" });
    const res = await run(cwd);
    expect(res.status).toBe("failed");
    expect(res.notes).toContain(RESTORED_NOTE);
    expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(false);
  });

  it("turns the analytics hosts on for a createSvelteConfig csp, in the same commit", async () => {
    const cwd = await site({
      "svelte.config.js":
        'import { createSvelteConfig } from "@reddoorla/maintenance/configs/svelte";\n\nexport default createSvelteConfig({ csp: true });\n',
    });
    const res = await run(cwd);
    expect(res.status).toBe("applied");
    expect(await readFile(join(cwd, "svelte.config.js"), "utf8")).toContain(
      "createSvelteConfig({ csp: { analytics: true } })",
    );
    expect(headFiles(cwd)).toEqual([HOOKS_CLIENT_RELATIVE, "svelte.config.js"].sort());
    expect(res.notes).toContain("analytics hosts enabled");
  });

  it("formats the edited svelte.config.js too, with the site's own prettier", async () => {
    const cwd = await site(
      {
        "svelte.config.js":
          'import { createSvelteConfig } from "@reddoorla/maintenance/configs/svelte";\n\nexport default createSvelteConfig({ csp: true });\n',
        "node_modules/.bin/prettier": "#!/bin/sh\nexit 0\n",
      },
      undefined,
      ["node_modules/.bin/prettier"],
    );
    const { spawn, calls } = recordingSpawn();
    const res = await analyticsTag(
      { path: cwd },
      { measurementId: ID, productionHost: HOST },
      { spawn },
    );
    expect(res.status).toBe("applied");
    expect(calls[0]?.args).toEqual(["--write", HOOKS_CLIENT_RELATIVE, "svelte.config.js"]);
  });

  it("leaves a native kit.csp alone and gives every host to add by hand", async () => {
    const config =
      'import adapter from "@sveltejs/adapter-netlify";\n\nexport default {\n  kit: { adapter: adapter(), csp: { mode: "auto", directives: { "script-src": ["self"] } } },\n};\n';
    const cwd = await site({ "svelte.config.js": config });
    const res = await run(cwd);
    expect(res.status).toBe("applied");
    expect(await readFile(join(cwd, "svelte.config.js"), "utf8")).toBe(config);
    expect(headFiles(cwd)).toEqual([HOOKS_CLIENT_RELATIVE]);
    expect(res.notes).toContain("CSP NOT CHANGED");
    expect(res.notes).toContain("The browser refuses the loader");
    expect(res.notes).toContain(HAND_ADD_HOSTS);
  });

  it("on roalson's shape (a regex before kit.csp) still gives the hosts, and only says 'if'", async () => {
    const config = `const re = /^\\/properties\\/([^/]+)\\/?$/;\nexport default {\n  kit: { csp: { mode: "auto", directives: { "script-src": ["self"] } } },\n};\n`;
    const res = await run(await site({ "svelte.config.js": config }));
    expect(res.status).toBe("applied");
    expect(res.notes).toContain(HAND_ADD_HOSTS);
    expect(res.notes).toContain("If svelte.config.js sets a Content-Security-Policy");
    expect(res.notes).toContain("`analytics: true`");
  });

  it("does not say a site with no CSP refuses the loader, regex or not", async () => {
    const res = await run(
      await site({ "svelte.config.js": "const re = /x/g;\nexport default { kit: {} };\n" }),
    );
    expect(res.status).toBe("applied");
    expect(res.notes).not.toContain("refuses the loader until");
    expect(res.notes).toContain("no `csp` option in svelte.config.js");
    expect(res.notes).toContain(HAND_ADD_HOSTS);
  });
});

describe("reddoor-maint analytics-tag", () => {
  it("applies on the happy path and exits 0", async () => {
    const cwd = await site();
    const out = await runAnalyticsTagCommand(cwd, { measurementId: ID, productionHost: HOST });
    expect(out.code).toBe(0);
    expect(out.output).toContain("applied: 1 commit(s)");
    expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(true);
  });

  it("exits 1 on a refusal", async () => {
    const cwd = await site({
      "src/app.html":
        '<script async src="https://www.googletagmanager.com/gtag/js?id=G-X"></script>',
    });
    const out = await runAnalyticsTagCommand(cwd, { measurementId: ID, productionHost: HOST });
    expect(out.code).toBe(1);
    expect(out.output).toContain("failed:");
  });

  it("requires --production-host, because a checkout path carries no deployed URL", async () => {
    const cwd = await site();
    const out = await runAnalyticsTagCommand(cwd, { measurementId: ID });
    expect(out.code).toBe(2);
    expect(out.output).toContain("--production-host");
    expect(out.output).not.toContain("site row");
    expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(false);
  });

  it("refuses the numeric property ID, which cac hands over as a number, with exit 2", async () => {
    const cwd = await site();
    const out = await runAnalyticsTagCommand(cwd, {
      measurementId: 556916505,
      productionHost: HOST,
    });
    expect(out.code).toBe(2);
    expect(out.output).toContain("--measurement-id must be a GA4 web-stream ID");
    expect(out.output).toContain('"556916505"');
    expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(false);
  });

  it("refuses a numeric --production-host with exit 2 rather than throwing", async () => {
    const cwd = await site();
    const out = await runAnalyticsTagCommand(cwd, {
      measurementId: ID,
      productionHost: 8080,
    });
    expect(out.code).toBe(2);
    expect(out.output).toContain('"8080"');
    expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(false);
  });

  it("refuses a URL as --production-host with exit 2", async () => {
    const cwd = await site();
    const out = await runAnalyticsTagCommand(cwd, {
      measurementId: ID,
      productionHost: "https://www.example.com",
    });
    expect(out.code).toBe(2);
    expect(out.output).toContain("bare hostname");
    expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(false);
  });

  it("the hook it writes names the audit command that actually exists", () => {
    const hook = hooksClientTemplate({ measurementId: ID, productionHost: HOST, kitMajor: 2 });
    // `audit analytics` reads "analytics" as a site path, and a bare-checkout
    // audit has no row to pair with, so the hook names the roster form.
    expect(hook.replace(/\s*\n\s*\*\s*/g, " ")).toContain(
      "reddoor-maint audit --fleet turso --only analytics",
    );
    expect(hook).not.toContain("reddoor-maint audit analytics");
  });
});

// SvelteKit 3 keeps the site's CSP in the options passed to sveltekit(...)
// (reddoor-starter: sveltekit.config.js), and imports ClientInit from
// @sveltejs/kit/hooks. The recipe writes the hook on kit 3 and never edits a
// kit 3 config: the CSP is a note, and the hook is checked the same way as kit 2.
describe("recipes/analytics-tag on a SvelteKit 3 site", () => {
  const KIT3 = { "@reddoorla/maintenance": "^0.102.0", "@sveltejs/kit": "^3.0.0" };
  /** Kit 3 refuses to start beside the fixture's svelte.config.js. */
  const kit3Site = async (files: Record<string, string>) => {
    const cwd = await site(files, KIT3);
    git(cwd, "rm", "-q", "svelte.config.js");
    git(cwd, "commit", "-q", "-m", "kit 3");
    return cwd;
  };

  it("writes the hook from @sveltejs/kit/hooks, and never from @sveltejs/kit", async () => {
    const cwd = await kit3Site({
      "sveltekit.config.js": "export default { csp: { directives: {} } };\n",
    });
    const res = await run(cwd);
    expect(res.status).toBe("applied");
    const hook = await readFile(join(cwd, HOOKS_CLIENT_RELATIVE), "utf8");
    expect(hook).toContain('import type { ClientInit } from "@sveltejs/kit/hooks";');
    expect(hook).not.toContain('from "@sveltejs/kit";');
    expect(hook).toBe(
      hooksClientTemplate({ measurementId: ID, productionHost: HOST, kitMajor: 3 }),
    );
  });

  it("notes every host to add by hand and names sveltekit.config.js where the CSP lives", async () => {
    const cwd = await kit3Site({
      "sveltekit.config.js": "export default { csp: { directives: {} } };\n",
    });
    const res = await run(cwd);
    expect(res.notes).toContain("CSP NOT CHANGED");
    expect(res.notes).toContain("sveltekit.config.js mentions csp");
    expect(res.notes).toContain("sveltekit(...)");
    expect(res.notes).toContain(HAND_ADD_HOSTS);
  });

  it("says 'possible' and names every candidate file when no config mentions csp", async () => {
    const cwd = await kit3Site({ "vite.config.ts": "export default {};\n" });
    const res = await run(cwd);
    expect(res.status).toBe("applied");
    expect(res.notes).toContain(
      "If sveltekit.config.js, vite.config.ts or vite.config.js sets a Content-Security-Policy",
    );
    expect(res.notes).not.toContain("refuses the loader until these are added to that policy");
    expect(res.notes).toContain(HAND_ADD_HOSTS);
  });

  it("leaves every kit 3 config file on disk exactly as it was", async () => {
    const files = {
      "sveltekit.config.js": "export default { csp: { directives: {} } };\n",
      "vite.config.ts": "export default { plugins: [] };\n",
    };
    const cwd = await kit3Site(files);
    const res = await run(cwd);
    expect(res.status).toBe("applied");
    for (const [rel, body] of Object.entries(files)) {
      expect(await readFile(join(cwd, rel), "utf8"), rel).toBe(body);
    }
    expect(headFiles(cwd)).toEqual([HOOKS_CLIENT_RELATIVE]);
  });

  it("refuses a custom files.routes or hooks.client in a kit 3 config, and names the file", async () => {
    const cases: Array<[string, string, RegExp]> = [
      [
        "sveltekit.config.js",
        'export default { files: { routes: "src/pages" } };\n',
        /sets files\.routes/,
      ],
      [
        "vite.config.ts",
        'export default { files: { routes: "src/pages" } };\n',
        /sets files\.routes/,
      ],
      [
        "sveltekit.config.js",
        'export default { files: { hooks: { client: "src/h.ts" } } };\n',
        /sets files\.hooks\.client/,
      ],
      [
        "vite.config.ts",
        'export default { files: { hooks: { client: "src/h.ts" } } };\n',
        /sets files\.hooks\.client/,
      ],
    ];
    for (const [file, body, want] of cases) {
      const cwd = await kit3Site({ [file]: body });
      const res = await run(cwd);
      expect(res.status, file).toBe("failed");
      expect(res.notes, file).toMatch(want);
      expect(res.notes, file).toContain(file);
      expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE)), file).toBe(false);
    }
  });

  it.each([
    ["a nonce is not a policy", 'export default { html: { cspNonce: "x" } };\n'],
    ["a policy switched off", "export default createKitConfig({ adapter, csp: false });\n"],
  ])("never says the browser refuses the tag over %s", async (_name, body) => {
    const res = await run(await kit3Site({ "vite.config.ts": body }));
    expect(res.status).toBe("applied");
    expect(res.notes).toContain("sets a Content-Security-Policy, the browser refuses");
    expect(res.notes).not.toContain("mentions csp");
  });

  it("asks for `analytics: true`, not the hosts, where createKitConfig builds the policy", async () => {
    // A `script-src` written out there replaces the baseline's own sources.
    const res = await run(
      await kit3Site({
        "sveltekit.config.js":
          "export default createKitConfig({ adapter: adapter(), csp: true });\n",
      }),
    );
    expect(res.status).toBe("applied");
    expect(res.notes).toContain("CSP NOT CHANGED");
    expect(res.notes).toContain("`csp: { analytics: true }` in the options of createKitConfig");
    expect(res.notes).not.toContain(HAND_ADD_HOSTS);
  });

  it("does not ask for what a kit 3 policy already has", async () => {
    const on = await run(
      await kit3Site({
        "sveltekit.config.js": "export default createKitConfig({ csp: { analytics: true } });\n",
      }),
    );
    expect(on.notes).toContain("CSP: already had `analytics: true`.");
    const directives = JSON.stringify(ANALYTICS_CSP);
    const listed = await run(
      await kit3Site({
        "sveltekit.config.js": `export default { csp: { directives: ${directives} } };\n`,
      }),
    );
    expect(listed.notes).toContain("sveltekit.config.js already names every analytics host");
    expect(listed.notes).not.toContain("CSP NOT CHANGED");
  });

  it("still reads as done on a kit 3 site that already runs the same tag", async () => {
    const cwd = await site(
      {},
      { "@reddoorla/maintenance": "^0.102.0", "@sveltejs/kit": "^2.61.1" },
    );
    expect((await run(cwd)).status).toBe("applied");
    const pkgPath = join(cwd, "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
      devDependencies: Record<string, string>;
    };
    pkg.devDependencies["@sveltejs/kit"] = "^3.0.0";
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2));
    git(cwd, "commit", "-q", "-am", "kit 3");
    expect((await run(cwd)).status).toBe("noop");
  });

  it("refuses a kit spec it cannot read, the same way as before", async () => {
    const cwd = await site(
      {},
      { "@reddoorla/maintenance": "^0.102.0", "@sveltejs/kit": "catalog:" },
    );
    const res = await run(cwd);
    expect(res.status).toBe("failed");
    expect(res.notes).toContain("sveltekit(...)");
    expect(await exists(join(cwd, HOOKS_CLIENT_RELATIVE))).toBe(false);
  });

  it("applies on kit 4 the same way it applies on kit 3", async () => {
    const cwd = await site({}, { "@reddoorla/maintenance": "^0.102.0", "@sveltejs/kit": "^4.0.0" });
    expect((await run(cwd)).status).toBe("applied");
    expect(await readFile(join(cwd, HOOKS_CLIENT_RELATIVE), "utf8")).toContain(
      'from "@sveltejs/kit/hooks"',
    );
  });

  it("still installs on the same site declared on kit 2 (control)", async () => {
    const cwd = await site(
      {},
      { "@reddoorla/maintenance": "^0.102.0", "@sveltejs/kit": "^2.61.1" },
    );
    expect((await run(cwd)).status).toBe("applied");
    expect(await readFile(join(cwd, HOOKS_CLIENT_RELATIVE), "utf8")).toContain(
      'from "@sveltejs/kit";',
    );
  });
});

describe("recipes/analytics-tag, a comment that names initAnalytics", () => {
  // The starter's privacy port documents its GA switch in a JSDoc block. Its
  // prose mentions `initAnalytics(`, and the recipe used to refuse the site as
  // already tagged. A real call still counts, and so does anything the scan
  // cannot classify, so the refusal stays closed.
  const POLICY_DOC = [
    "/**",
    " * The GA4 switch. `./services.ts` finds an `initAnalytics(` call in this file",
    " * and reads its IDs from there.",
    " */",
    "export const SERVICES = [];",
    "",
  ].join("\n");
  const CALL = `initAnalytics({ measurementId: "${ID}", productionHost: "${HOST}" });`;

  it("applies on a site whose only mention is a JSDoc line in policy.ts", async () => {
    const res = await run(await site({ "src/lib/privacy/policy.ts": POLICY_DOC }));
    expect(res.status).toBe("applied");
    expect(res.notes).not.toContain("already call");
  });

  it("still counts a real call after a block comment on the same line", async () => {
    const res = await run(await site({ "src/lib/thing.ts": `/* note */ ${CALL}\n` }));
    expect(res.status).toBe("noop");
    expect(res.notes).toContain("src/lib/thing.ts");
  });

  it("still counts a real call in a file that also has the comment", async () => {
    const res = await run(
      await site({
        "src/lib/privacy/policy.ts": `${POLICY_DOC}\nexport const init = () => ${CALL}\n`,
      }),
    );
    expect(res.status).toBe("noop");
    expect(res.notes).toContain("src/lib/privacy/policy.ts");
  });

  it("still refuses a mention after code on the same line, failing closed", async () => {
    const res = await run(await site({ "src/lib/thing.ts": "foo(); // initAnalytics(\n" }));
    expect(res.status).toBe("failed");
    expect(res.notes).toContain("src/lib/thing.ts");
  });

  it("still refuses a comment-only mention in a .svelte file, which keeps its raw text", async () => {
    const res = await run(
      await site({ "src/lib/Thing.svelte": "<script>\n// initAnalytics(\n</script>\n" }),
    );
    expect(res.status).toBe("failed");
    expect(res.notes).toContain("src/lib/Thing.svelte");
  });
});
