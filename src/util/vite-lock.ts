import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Whether the site's installed vite keeps the per-project command lock (#2312).
 *
 * vite 8.4.0 refuses a second `vite dev`, or a second `vite preview`, for the
 * same root, command, config file and mode: "Found another Vite dev process
 * for this project ... Pass --bypass-lock". Port is not part of the match, so
 * the gate's server died whenever a developer already had `pnpm dev`
 * open for the site. vite 8.3.x rejects `--bypass-lock` as an unknown option
 * (`CACError: Unknown option --bypassLock`), so the flag follows the version
 * the site actually has installed, never a guess.
 *
 * vite 8.4 locks `build` too (`dist/node/cli.js`), and the preview command's
 * `npm run build` gets no flag: a site's build script can chain other
 * commands, so appending one there is not safe. Two gate builds of one
 * checkout at once (a local all-audits run on a preview site) still collide.
 *
 * Looked up the way `npm run vite:dev` finds the binary: `node_modules` in
 * the site root, then in each parent, nearest first (pnpm's symlink and npm's
 * hoisting alike). Not `require.resolve`, which falls back to NODE_PATH, and
 * pnpm's bin shims point NODE_PATH at whatever tree launched Playwright, so a
 * site without vite read maintenance's own. Evaluated at config load in every
 * Playwright worker, so it never throws: no vite, or a version it cannot
 * read, is `false`, which leaves the command exactly as it was before 8.4.
 */
export function viteHasCommandLock(root: string): boolean {
  let dir = resolve(root);
  for (;;) {
    let version: unknown;
    try {
      ({ version } = JSON.parse(
        readFileSync(join(dir, "node_modules", "vite", "package.json"), "utf-8"),
      ) as { version?: unknown });
    } catch {
      version = undefined;
    }
    if (version !== undefined) {
      const match = typeof version === "string" ? /^(\d+)\.(\d+)\./.exec(version) : null;
      if (!match) return false;
      const major = Number(match[1]);
      const minor = Number(match[2]);
      return major > 8 || (major === 8 && minor >= 4);
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}
