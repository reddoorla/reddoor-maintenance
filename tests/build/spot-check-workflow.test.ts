/** `spot-check.yml` looks at live client sites, so it must only ever look (#2308). */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  stepEnv,
  stepRunScript,
  withoutComments,
  workflowPath,
} from "./_helpers/workflow-source.js";

const SRC = readFileSync(workflowPath("spot-check.yml"), "utf8");
const LIVE = withoutComments(SRC);
const CONTROL = "Prove the checker on a good page and a broken one";
const LOOK = "Look at the sites";

describe("spot-check.yml", () => {
  it("runs by hand only, and can write nothing on GitHub", () => {
    expect(LIVE).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
    expect(LIVE).not.toMatch(/schedule:|push:|pull_request/);
    expect(LIVE).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    expect(LIVE).not.toMatch(/: write/);
  });

  it("proves the checker before it looks at a site, and stops if that fails", () => {
    expect(LIVE.indexOf(CONTROL)).toBeGreaterThan(0);
    expect(LIVE.indexOf(CONTROL)).toBeLessThan(LIVE.indexOf(LOOK));
    expect(stepRunScript(SRC, CONTROL)).toContain('exit "${status:-0}"');
    expect(LIVE).not.toContain("continue-on-error");
  });

  it("passes the inputs as env vars, never interpolated into a script", () => {
    for (const step of [CONTROL, LOOK]) expect(stepRunScript(SRC, step)).not.toContain("${{");
    expect(stepEnv(SRC, LOOK)).toMatchObject({ SITES: "${{ inputs.sites }}" });
    expect(stepEnv(SRC, CONTROL)).toMatchObject({ CONTROL: "${{ inputs.control }}" });
  });
});
