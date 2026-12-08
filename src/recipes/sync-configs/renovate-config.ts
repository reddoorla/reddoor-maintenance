import type { ConfigName } from "../../types.js";

/** The `ConfigName` for `renovate.json`. Exported once here so `sync-configs.ts`
 *  and `self-updating/index.ts` can't drift apart. */
export const RENOVATE_CONFIG: ConfigName = "renovate-config";

const SCHEMA = "https://docs.renovatebot.com/renovate-schema.json";
const ORG_PRESET = "github>reddoorla/.github:renovate-config";
/** The staging-flow sites' second preset: Renovate's PRs target `staging`
 *  instead of `main` (`docs/runbooks/staging-flow.md`). */
const STAGING_FLOW_PRESET = "github>reddoorla/.github:renovate-staging-flow";

/**
 * Is a site's `renovate.json` one the template would accept as is? True for the
 * template itself (`extends` the org preset alone), and for a staging-flow
 * site's file, which extends the org preset AND `renovate-staging-flow`.
 *
 * Without this, both recipes byte-matched the template, so every staging-flow
 * site read as drifted: `launch mantis-landscaping` opened
 * reddoorla/mantis-landscaping#102 (2026-12-07), which dropped the staging-flow
 * preset and would have pointed Renovate's PRs at `main`.
 *
 * Deliberately narrow: any other key, any other preset, a missing org preset
 * or unparseable JSON is still drift, and the template is written.
 */
export function renovateConfigCompliant(contents: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || obj.$schema !== SCHEMA || !Array.isArray(obj.extends)) return false;
  const presets = obj.extends;
  if (presets.some((p) => typeof p !== "string")) return false;
  if (new Set(presets).size !== presets.length) return false;
  if (presets.length === 1) return presets[0] === ORG_PRESET;
  return (
    presets.length === 2 && presets.includes(ORG_PRESET) && presets.includes(STAGING_FLOW_PRESET)
  );
}
