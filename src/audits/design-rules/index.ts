import type { Browser } from "@playwright/test";
import { headingLevelsRule } from "./heading-levels.js";
import { reducedMotionRule } from "./reduced-motion.js";
import type { DesignRule, DesignRuleId, RuleOutcome } from "./types.js";

export type { DesignRule, DesignRuleId, RuleFinding, RuleOutcome, RuleStatus } from "./types.js";

/** The rules from `docs/design-review-rules-2026-09.md` that have a page check,
 *  encoded in the order the operator chose on 2026-10-20: the ones no reviewer
 *  catches by eye first. R4 and R12 moved to the written guide instead (the
 *  operator, 2026-10-21). */
export const DESIGN_RULES: Record<DesignRuleId, DesignRule> = {
  R2: reducedMotionRule,
  R9: headingLevelsRule,
};

/**
 * Check each url against each rule. Each check opens its own contexts, so one
 * rule's emulation (reduced motion, JS off) never leaks into another's. A page
 * that fails to load, or a check that throws, is `unmeasured`, never a pass.
 * Not a gate: it fails nothing on its own. `reddoor-maint design-rules` runs
 * it from the package, for a site's CI (meant for a report-only job in
 * reddoor-starter that never blocks a merge, the operator's 2026-12-01 call);
 * this repo runs it with `scripts/design-rules.mts`.
 */
export async function runDesignRules(
  urls: string[],
  rules: DesignRule[],
  browser: Browser,
): Promise<RuleOutcome[]> {
  const outcomes: RuleOutcome[] = [];
  for (const url of urls) {
    for (const rule of rules) {
      try {
        outcomes.push(await rule.check(browser, url));
      } catch (error) {
        outcomes.push({
          rule: rule.id,
          url,
          status: "unmeasured",
          findings: [],
          note: `the check threw: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
        });
      }
    }
  }
  return outcomes;
}
