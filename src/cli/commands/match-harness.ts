import { resolve } from "node:path";
import { matchHarness } from "../../recipes/match-harness/index.js";
import { resolveSites } from "../fleet/resolve-sites.js";
import { prepareFleetSites, appendSkipNotice, type SkippedSite } from "../fleet/prepare-sites.js";
import { runRecipeOverSites } from "../fleet/run-recipe-over-sites.js";
import { fleetWorkdir } from "../../util/fleet-workdir.js";
import { formatRecipeResult } from "../fleet/format-recipe-result.js";

export type MatchHarnessCommandOptions = {
  ref?: string;
  cand?: string;
  /** cac type-coerces a numeric option value, so this arrives as a NUMBER for
   *  `--matrix 1440` and a string only when it contains a comma or a letter. */
  matrix?: string | number;
  /** Arrives as a NUMBER from cac for `--scroll-page-time 250`. */
  scrollPageTime?: string | number;
  fleet?: string;
  workdir?: string;
  cwd?: string;
};

export async function runMatchHarnessCommand(
  site: string | undefined,
  opts: MatchHarnessCommandOptions,
): Promise<{ output: string; code: number }> {
  const cwd = opts.cwd ? resolve(opts.cwd) : process.cwd();

  let sites = await resolveSites({
    ...(site !== undefined ? { site } : {}),
    ...(opts.fleet !== undefined ? { fleet: opts.fleet } : {}),
    ...(opts.workdir !== undefined ? { workdir: opts.workdir } : {}),
    cwd,
  });

  // NOTHING RESOLVED IS NOT AN INSTALLED FLEET — the same refusal
  // `prismic-ci` opens with, for the same reason. `runRecipeOverSites` over an
  // empty list joins zero rows into the empty string and this command returned
  // it with code 0: a blank line and a success exit, which is indistinguishable
  // from "every site already had the harness". Measured on this branch before
  // the fix, `match-harness --ref … --fleet <inventory naming nobody>` printed
  // one empty line and exited 0.
  //
  // An empty fleet roster, an empty JSON file, or a dynamic inventory
  // returning [] all produce exactly that, and none of them is a run.
  if (sites.length === 0) {
    return {
      output:
        `the inventory resolved NO SITES, so the matching harness was installed nowhere.` +
        ` This is not an installed fleet — check the inventory (an empty fleet roster, an` +
        ` empty JSON file, a dynamic inventory returning []). Do NOT read this exit as a` +
        ` rollout.`,
      code: 1,
    };
  }

  // A bad --matrix must not silently become [NaN]: the matrix is the gate's
  // denominator, and a NaN viewport would produce a score nobody could read.
  //
  // Two things force the shape below. cac COERCES a numeric option value, so
  // `--matrix 1440` arrives as the number 1440 (`.split` would throw) and
  // `--matrix 0` as the number 0 — which is FALSY, so a truthiness test drops it
  // and the recipe silently applies the default [1440,834,390] and exits 0. So:
  // normalise to a string, and branch on PRESENCE, never on truthiness.
  const rawMatrix = opts.matrix === undefined ? undefined : String(opts.matrix);
  const matrix =
    rawMatrix === undefined ? undefined : rawMatrix.split(",").map((v) => Number(v.trim()));
  if (matrix !== undefined && matrix.some((v) => !Number.isFinite(v) || v <= 0)) {
    return {
      output: `match-harness: --matrix "${rawMatrix}" is not a list of viewports`,
      code: 1,
    };
  }

  // Same shape as --matrix: branch on presence, and refuse a value that is not
  // a number of ms rather than write it, since harness.mjs would refuse the
  // site's whole gate at load.
  const rawSpt = opts.scrollPageTime === undefined ? undefined : String(opts.scrollPageTime);
  const scrollPageTime = rawSpt === undefined ? undefined : Number(rawSpt);
  if (
    scrollPageTime !== undefined &&
    (rawSpt?.trim() === "" || !Number.isFinite(scrollPageTime) || scrollPageTime < 0)
  ) {
    return {
      output: `match-harness: --scroll-page-time "${rawSpt}" is not a number of ms`,
      code: 1,
    };
  }

  // Both refusals above come before the fleet clone: a bad value must not cost
  // a clone of every site before it is reported (#2382).
  let skipped: SkippedSite[] = [];
  if (opts.fleet) {
    const workdir = opts.workdir ?? fleetWorkdir();
    const prep = await prepareFleetSites(sites, { workdir });
    sites = prep.prepared;
    skipped = prep.skipped;
  }

  const results = await runRecipeOverSites("match-harness", sites, (s) =>
    matchHarness(s, {
      ref: opts.ref ?? "",
      ...(opts.cand !== undefined ? { cand: opts.cand } : {}),
      ...(matrix !== undefined ? { matrix } : {}),
      ...(scrollPageTime !== undefined ? { scrollPageTime } : {}),
    }),
  );

  const output = results.map((r) => formatRecipeResult(r)).join("\n");
  const code = results.some((r) => r.status === "failed") ? 1 : 0;
  return { output: appendSkipNotice(output, skipped), code };
}
