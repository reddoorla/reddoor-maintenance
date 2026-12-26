/**
 * Tripwire for `$app/server`'s read() on Netlify (P1-69, #1745). The installed
 * adapter-netlify's serverless shim reads server assets from
 * `.netlify/server/<file>`, but the adapter writes the server under
 * `.netlify/v1/server`, so read() would not find its files there. The cockpit
 * uses no read() today, and no cockpit source may import `$app/server` until the
 * shim reads the right directory. When a later adapter fixes the path, the
 * guard retires itself: the test passes whatever is imported.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cockpitSrc = join(repoRoot, "cockpit/src");

/** True when the shim reads server assets from the directory the adapter does not write them to. */
function readsWrongServerDir(shim: string): boolean {
  return /`\.netlify\/server\/\$\{file\}`/.test(shim);
}

/** True when a source file imports anything from `$app/server`. */
function importsAppServer(source: string): boolean {
  return /from\s+["']\$app\/server["']/.test(source);
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(ts|js|svelte|mjs|mts)$/.test(e.name))
    .map((e) => join(e.parentPath, e.name));
}

const adapterDir = dirname(require.resolve("@sveltejs/adapter-netlify/package.json"));
const shim = readFileSync(join(adapterDir, "files/serverless.js"), "utf8");
const WHY =
  "adapter-netlify's serverless shim reads server assets from .netlify/server/, not .netlify/v1/server, " +
  "so $app/server read() would miss its files on Netlify. Keep cockpit/src free of $app/server " +
  "until the installed adapter reads the right directory.";

describe("$app/server tripwire (#1745)", () => {
  it("no cockpit source imports $app/server while the installed adapter reads the wrong directory", () => {
    if (!readsWrongServerDir(shim)) return;
    const offenders = sourceFiles(cockpitSrc)
      .filter((f) => importsAppServer(readFileSync(f, "utf8")))
      .map((f) => relative(repoRoot, f));
    expect(offenders, WHY).toEqual([]);
  });

  it("the control fixture with the import is caught", () => {
    expect(importsAppServer(`import { read } from "$app/server";\n`)).toBe(true);
    expect(importsAppServer(`import { read } from '$app/server'\n`)).toBe(true);
    expect(importsAppServer(`import { page } from "$app/state";\n`)).toBe(false);
  });

  it("the shim check tells the old directory from a fixed one, so the guard can retire", () => {
    expect(readsWrongServerDir("read: (file) => s(`.netlify/server/${file}`)")).toBe(true);
    expect(readsWrongServerDir("read: (file) => s(`.netlify/v1/server/${file}`)")).toBe(false);
  });
});
