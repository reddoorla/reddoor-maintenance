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
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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
  return /(?:from\s+|import\s*\(\s*)["']\$app\/server["']/.test(source);
}

/** The adapter's read() shim. A missing file names what the adapter ships now. */
function readShim(adapterDir: string): string {
  const shimPath = join(adapterDir, "files/serverless.js");
  if (existsSync(shimPath)) return readFileSync(shimPath, "utf8");
  const filesDir = join(adapterDir, "files");
  const holds = existsSync(filesDir) ? readdirSync(filesDir).join(", ") : "no files/ directory";
  throw new Error(
    `files/serverless.js is gone from @sveltejs/adapter-netlify: files/ now holds ${holds}. ` +
      "The read() shim has moved; point this tripwire at the file that now holds it.",
  );
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(ts|js|svelte|mjs|mts)$/.test(e.name))
    .map((e) => join(e.parentPath, e.name));
}

const adapterDir = dirname(require.resolve("@sveltejs/adapter-netlify/package.json"));
let shim = "";
let shimError: string | undefined;
try {
  shim = readShim(adapterDir);
} catch (e) {
  shimError = (e as Error).message;
}
const WHY =
  "adapter-netlify's serverless shim reads server assets from .netlify/server/, not .netlify/v1/server, " +
  "so $app/server read() would miss its files on Netlify. Keep cockpit/src free of $app/server " +
  "until the installed adapter reads the right directory.";

describe("$app/server tripwire (#1745)", () => {
  it("no cockpit source imports $app/server while the installed adapter reads the wrong directory", () => {
    if (shimError !== undefined) throw new Error(shimError);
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

  it("the control fixture with a dynamic import is caught too", () => {
    expect(importsAppServer(`const { read } = await import("$app/server");\n`)).toBe(true);
    expect(importsAppServer(`const m = await import("$app/state");\n`)).toBe(false);
  });

  it("a missing shim fails naming what the adapter ships now, not a bare ENOENT", () => {
    const fixture = mkdtempSync(join(tmpdir(), "adapter-fixture-"));
    mkdirSync(join(fixture, "files"));
    writeFileSync(join(fixture, "files/edge.js"), "export {};\n");
    expect(() => readShim(fixture)).toThrow(/files\/ now holds edge\.js/);
    expect(() => readShim(fixture)).not.toThrow(/ENOENT/);
  });

  it("the shim check tells the old directory from a fixed one, so the guard can retire", () => {
    expect(readsWrongServerDir("read: (file) => s(`.netlify/server/${file}`)")).toBe(true);
    expect(readsWrongServerDir("read: (file) => s(`.netlify/v1/server/${file}`)")).toBe(false);
  });
});
