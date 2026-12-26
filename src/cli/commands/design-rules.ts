import type { Browser } from "@playwright/test";
import { DESIGN_RULES, runDesignRules } from "../../audits/design-rules/index.js";
import {
  exitCodeFor,
  formatOutcome,
  pickDesignRules,
  resolveDesignRulesUrls,
} from "../../audits/design-rules/cli.js";
import { readSiteConfig } from "../../audits/util/site-config.js";
import { launchBrowser } from "../../util/analytics-block.js";

export type DesignRulesCommandOptions = {
  /** `--rule R2`, once or more; none means every rule. */
  rule?: string | string[];
  /** Resolve path targets against this url, and add the site's
   *  `package.json#reddoor.a11yRoutes`. */
  base?: string;
  json?: boolean;
  cwd?: string;
};

export type DesignRulesDeps = {
  launch: () => Promise<Browser>;
  run: typeof runDesignRules;
  /** The site's `reddoor.a11yRoutes`, `[]` when it has none. */
  readRoutes: (cwd: string) => Promise<string[]>;
};

const defaultDeps: DesignRulesDeps = {
  launch: async () => launchBrowser((await import("@playwright/test")).chromium),
  run: runDesignRules,
  // Paths alone: these rules read the page as a first-time visitor gets it.
  readRoutes: async (cwd) =>
    ((await readSiteConfig(cwd)).a11yRoutes ?? []).map((r) => (typeof r === "string" ? r : r.path)),
};

const usage = (message: string) => Object.assign(new Error(message), { exitCode: 64 });

/**
 * `reddoor-maint design-rules [target…] [--base <url>] [--rule R2] [--json]`:
 * the encoded design-review rules (R2 reduced motion, R9 heading levels) on
 * each page, the same checks as `scripts/design-rules.mts`. Exit 1 when any
 * page fails a rule, 2 when nothing failed but something was unmeasured (no
 * page to check, the browser not launching, a page answering 404), 0 when
 * every check passed, 64 on a usage error.
 */
export async function runDesignRulesCommand(
  targets: string[],
  opts: DesignRulesCommandOptions,
  deps: DesignRulesDeps = defaultDeps,
): Promise<{ output: string; code: number }> {
  // cac hands a flag given twice over as an array, and a bare number as a
  // number; --base is one http(s) url.
  if (opts.base !== undefined && typeof opts.base !== "string") {
    throw usage("--base takes one http(s) url");
  }
  const named = opts.rule === undefined ? [] : [opts.rule].flat().map(String);
  const picked = pickDesignRules(named);
  if ("error" in picked) throw usage(picked.error);
  if (targets.length === 0 && opts.base === undefined) {
    throw usage(
      "usage: reddoor-maint design-rules <url|path…> [--base <url>] [--rule R2] [--json]",
    );
  }
  const siteRoutes =
    opts.base === undefined ? [] : await deps.readRoutes(opts.cwd ?? process.cwd());
  const resolved = resolveDesignRulesUrls(targets.map(String), opts.base, siteRoutes);
  if ("error" in resolved) throw usage(resolved.error);
  if (resolved.urls.length === 0) {
    return {
      code: 2,
      output: "UNMEASURED: no page to check: name one, or list reddoor.a11yRoutes in package.json",
    };
  }

  let browser: Browser;
  try {
    browser = await deps.launch();
  } catch (error) {
    return {
      code: 2,
      output: `UNMEASURED: the browser did not launch: ${String(error).split("\n")[0]}`,
    };
  }
  try {
    const outcomes = await deps.run(
      resolved.urls,
      picked.rules.map((id) => DESIGN_RULES[id]),
      browser,
    );
    const output = opts.json
      ? JSON.stringify(outcomes, null, 2)
      : outcomes.flatMap(formatOutcome).join("\n");
    return { output, code: exitCodeFor(outcomes) };
  } catch (error) {
    // The checks did not finish, so nothing was judged: unmeasured, never the
    // 1 that runOrExit gives a thrown error, which would read as a fail.
    return { code: 2, output: `UNMEASURED: the run stopped: ${String(error).split("\n")[0]}` };
  } finally {
    // The verdict is already made; a browser that will not close changes none.
    await browser.close().catch(() => {});
  }
}
