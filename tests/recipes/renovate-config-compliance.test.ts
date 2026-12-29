import { describe, it, expect } from "vitest";
import { renovateConfigCompliant } from "../../src/recipes/sync-configs/renovate-config.js";
import { templatesByName } from "../../src/recipes/sync-configs/templates.js";

const SCHEMA = "https://docs.renovatebot.com/renovate-schema.json";
const ORG = "github>reddoorla/.github:renovate-config";
const STAGING = "github>reddoorla/.github:renovate-staging-flow";
const file = (extendsList: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ $schema: SCHEMA, extends: extendsList, ...extra }, null, 2) + "\n";

describe("renovateConfigCompliant", () => {
  it("accepts the template itself", () => {
    expect(renovateConfigCompliant(templatesByName(["renovate-config"])[0]!.contents)).toBe(true);
  });

  it("accepts a staging-flow site's file, in either order (reddoorla/mantis-landscaping#102)", () => {
    expect(renovateConfigCompliant(file([ORG, STAGING]))).toBe(true);
    expect(renovateConfigCompliant(file([STAGING, ORG]))).toBe(true);
  });

  // The rule docs/runbooks/staging-flow.md "Adding it to a site" has every sync-job site add.
  const SYNC_RULE = {
    matchManagers: ["github-actions"],
    matchPackageNames: ["reddoorla/reddoor-maintenance"],
    enabled: false,
  };
  const withRules = (packageRules: unknown, presets = [ORG, STAGING]) =>
    renovateConfigCompliant(file(presets, { packageRules }));

  it("accepts the staging sync job's no-pin rule, with or without a description", () => {
    expect(withRules([SYNC_RULE])).toBe(true);
    expect(withRules([{ description: "Do not pin it.", ...SYNC_RULE }])).toBe(true);
    expect(withRules([SYNC_RULE], [ORG])).toBe(true); // a site without the staging-flow preset
  });

  it("is still drift for any other packageRules", () => {
    expect(withRules([])).toBe(false);
    expect(withRules(SYNC_RULE)).toBe(false); // not an array
    expect(withRules([null])).toBe(false);
    expect(withRules([SYNC_RULE, SYNC_RULE])).toBe(false);
    expect(withRules([{ ...SYNC_RULE, enabled: true }])).toBe(false);
    expect(withRules([{ ...SYNC_RULE, automerge: true }])).toBe(false);
    expect(withRules([{ ...SYNC_RULE, matchManagers: ["npm"] }])).toBe(false);
    expect(withRules([{ ...SYNC_RULE, matchPackageNames: ["satori"] }])).toBe(false);
    expect(
      withRules([{ ...SYNC_RULE, matchPackageNames: ["reddoorla/reddoor-maintenance", "x"] }]),
    ).toBe(false);
    expect(withRules([SYNC_RULE], ["config:recommended"])).toBe(false);
    expect(
      renovateConfigCompliant(file([ORG], { packageRules: [SYNC_RULE], automerge: true })),
    ).toBe(false);
  });

  it("is still drift for anything else", () => {
    expect(renovateConfigCompliant(file([STAGING]))).toBe(false); // org preset missing
    expect(renovateConfigCompliant(file([ORG, "config:recommended"]))).toBe(false);
    expect(renovateConfigCompliant(file([ORG, STAGING, "config:recommended"]))).toBe(false);
    expect(renovateConfigCompliant(file([ORG, ORG]))).toBe(false);
    expect(renovateConfigCompliant(file([ORG], { automerge: true }))).toBe(false);
    expect(renovateConfigCompliant(file(ORG))).toBe(false); // not an array
    expect(renovateConfigCompliant(JSON.stringify({ extends: [ORG] }))).toBe(false); // no $schema
    expect(renovateConfigCompliant("{ not json")).toBe(false);
    expect(renovateConfigCompliant("[]")).toBe(false);
  });
});
