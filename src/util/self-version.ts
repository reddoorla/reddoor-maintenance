import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Read this package's own version at runtime so recipe defaults don't go
 * stale at each minor bump.
 *
 * Pass `import.meta.url` from the calling file. Walks UP from the caller
 * looking for the first `package.json` whose `name` matches this package
 * (`@reddoorla/maintenance`). The older "two levels up" shortcut held for
 * `src/X/Y.ts` and `dist/cli/bin.js` (both happen to be 2 dirs deep) but
 * broke for `dist/index.js` (only 1 dir deep) — silently returned "0.0.0"
 * and pinned consumers to `^0.0.0`. Same bug class as the 0.10.1 bundled-
 * assets ENOENT (2026-05-27). Walk-up is robust regardless of bundling
 * layout.
 *
 * Returns "0.0.0" if no matching package.json is reachable (defensive
 * fallback; callers should treat that as a signal to either override
 * explicitly or fail loudly).
 */
export function selfPackageVersion(callerImportMetaUrl: string): string {
  return readSelfPackageJson(callerImportMetaUrl)?.version ?? "0.0.0";
}

type SelfPackageJson = {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

/** This package's own package.json, found by the walk-up described above, or
 *  undefined when none is reachable or it cannot be read. */
function readSelfPackageJson(callerImportMetaUrl: string): SelfPackageJson | undefined {
  try {
    let dir = dirname(fileURLToPath(callerImportMetaUrl));
    while (true) {
      const candidate = join(dir, "package.json");
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, "utf-8")) as SelfPackageJson;
        // Only accept OUR package.json — keep walking past random ancestor
        // package.jsons (the consumer's own, anything in node_modules) that
        // happen to sit above the bundle.
        if (pkg.name === "@reddoorla/maintenance") return pkg;
      }
      const parent = dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
  } catch {
    return undefined;
  }
}

/** The range this package's own package.json declares for `name`, from
 *  `dependencies` or `devDependencies`, or undefined when it declares none or
 *  is unreachable. Lets a pin in code follow the one Renovate bumps, instead of
 *  restating it by hand (P1-155: `LHCI_VERSION` drifted at the 0.17 minor). */
export function selfDependencyRange(callerImportMetaUrl: string, name: string): string | undefined {
  const pkg = readSelfPackageJson(callerImportMetaUrl);
  const range = pkg?.dependencies?.[name] ?? pkg?.devDependencies?.[name];
  return typeof range === "string" ? range : undefined;
}

/** Caret-pinned range against this package's own version: e.g. "^0.6.2". */
export function selfCaretRange(callerImportMetaUrl: string): string {
  return `^${selfPackageVersion(callerImportMetaUrl)}`;
}
