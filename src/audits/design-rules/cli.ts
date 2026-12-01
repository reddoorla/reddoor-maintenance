import { DESIGN_RULES } from "./index.js";
import type { DesignRuleId, RuleOutcome } from "./types.js";

/** What `scripts/design-rules.mts` was asked to do, or why it cannot. */
export type DesignRulesArgs =
  { urls: string[]; rules: DesignRuleId[]; json: boolean } | { error: string };

/** `<url…> [--rule R2]… [--json]`. No `--rule` means every rule. PURE. */
export function parseDesignRulesArgs(argv: string[]): DesignRulesArgs {
  const urls: string[] = [];
  const named: (string | undefined)[] = [];
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") json = true;
    else if (arg === "--rule") named.push(argv[++i]);
    else if (arg.startsWith("--")) return { error: `unknown option ${arg}` };
    else urls.push(arg);
  }
  const rules = pickDesignRules(named);
  if ("error" in rules) return rules;
  if (urls.length === 0) return { error: "usage: design-rules.mts <url…> [--rule R2] [--json]" };
  return { urls, rules: rules.rules, json };
}

/** The rules `--rule` named, in order, or every rule when it named none.
 *  Shared by the script and `reddoor-maint design-rules`. PURE. */
export function pickDesignRules(
  named: (string | undefined)[],
): { rules: DesignRuleId[] } | { error: string } {
  for (const id of named) {
    if (!id || !Object.hasOwn(DESIGN_RULES, id)) {
      return {
        error: `unknown rule ${id ?? "(none)"}; known: ${Object.keys(DESIGN_RULES).join(", ")}`,
      };
    }
  }
  const rules =
    named.length > 0
      ? [...new Set(named as DesignRuleId[])]
      : (Object.keys(DESIGN_RULES) as DesignRuleId[]);
  return { rules };
}

const isHttpUrl = (value: string): boolean => {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};

/**
 * The pages `reddoor-maint design-rules` checks: each target, then each of the
 * site's `reddoor.a11yRoutes`, every path resolved against `base`, each url
 * once. A target that is an http(s) url is taken as it is; anything else is
 * a path, with or without its leading slash, as the site's routes are. A
 * path keeps `base`'s own path (`--base http://h/sub` checks `/contact`
 * at `http://h/sub/contact`), and `//host` is a path under it
 * too. A path that would resolve anywhere outside `base`'s path (a `..` that
 * climbs out, a backslash a browser reads as `/`, another scheme) is refused. PURE.
 */
export function resolveDesignRulesUrls(
  targets: string[],
  base: string | undefined,
  siteRoutes: string[],
): { urls: string[] } | { error: string } {
  if (base !== undefined && !isHttpUrl(base)) {
    // This message does not echo --base: it may carry a password (round 5).
    // Every later message runs after the user/password check below.
    return { error: "--base must be an http(s) url" };
  }
  const urls: string[] = [];
  const add = (url: string) => {
    if (!urls.includes(url)) urls.push(url);
  };
  // Normalised by the parser first (default port, case, encoding, dot
  // segments), so the containment check below compares like with like.
  let root: string | undefined;
  if (base !== undefined) {
    const parsed = new URL(base);
    if (parsed.username || parsed.password) {
      return { error: "--base takes no user or password: they would be printed in every result" };
    }
    if (parsed.search || parsed.hash || base.includes("?") || base.includes("#")) {
      return { error: `--base takes no ?query or #hash, got ${base}` };
    }
    if (!parsed.pathname.endsWith("/")) parsed.pathname += "/";
    root = parsed.href;
  }
  const onBase = (path: string, at: string): string | undefined => {
    const url = new URL(path.replace(/^\/+/, ""), at).href;
    return url.startsWith(at) ? url : undefined;
  };
  const outside = (path: string) => ({ error: `${path} is not a path under --base ${root}` });
  for (const target of targets) {
    if (isHttpUrl(target)) add(target);
    else if (root === undefined) {
      return { error: `${target} is not an http(s) url; for a path, pass --base <url>` };
    } else {
      const url = onBase(target, root);
      if (url === undefined) return outside(target);
      add(url);
    }
  }
  if (root !== undefined) {
    for (const route of siteRoutes) {
      const url = onBase(route, root);
      if (url === undefined) return outside(route);
      add(url);
    }
  }
  return { urls };
}

/** 1 when any page failed a rule, 2 when nothing failed but something was
 *  unmeasured, 0 when every check passed. PURE. */
export function exitCodeFor(outcomes: RuleOutcome[]): 0 | 1 | 2 {
  if (outcomes.some((o) => o.status === "fail")) return 1;
  if (outcomes.length === 0 || outcomes.some((o) => o.status === "unmeasured")) return 2;
  return 0;
}

/** Motion a reader sees now first, then what waits, then what a reset fixes. */
function severity(problem: string): number {
  if (/still running|paused short|moved by script|playing video|smooth scrolling/.test(problem))
    return 0;
  if (/-delay /.test(problem)) return 1;
  return 2;
}

/**
 * One outcome as the CLI prints it: the verdict line, then each distinct
 * problem once, with how many elements have it and up to three of their
 * paths. A page with no reset has hundreds of findings that are one fix;
 * `--json` keeps every one. PURE.
 */
export function formatOutcome(o: RuleOutcome): string[] {
  const lines = [`${o.status.toUpperCase()} ${o.rule} ${o.url}: ${o.note}`];
  const groups = new Map<string, string[]>();
  for (const f of o.findings) groups.set(f.problem, [...(groups.get(f.problem) ?? []), f.target]);
  const ordered = [...groups.entries()].sort(
    ([a, x], [b, y]) => severity(a) - severity(b) || y.length - x.length,
  );
  for (const [problem, targets] of ordered) {
    const more = targets.length > 3 ? ` (+${targets.length - 3} more)` : "";
    lines.push(`  - ${targets.length > 1 ? `${targets.length}× ` : ""}${problem}`);
    for (const t of targets.slice(0, 3)) lines.push(`      ${t}`);
    if (more) lines.push(`     ${more}`);
  }
  return lines;
}
