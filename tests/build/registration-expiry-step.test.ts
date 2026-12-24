import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import yaml from "js-yaml";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

type Step = {
  name?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean;
};

describe("fleet-lighthouse › Check domain registration expiry to Turso (R26)", () => {
  const wf = yaml.load(
    readFileSync(join(repoRoot, ".github/workflows/fleet-lighthouse.yml"), "utf-8"),
  ) as { jobs: Record<string, { steps: Step[] }> };
  const steps = Object.values(wf.jobs).flatMap((j) => j.steps);
  const step = steps.find((s) => s.name === "Check domain registration expiry to Turso");

  it("runs the fleet write-back every night, whatever the audit's verdict", () => {
    expect(step?.run).toBe("node dist/cli/bin.js registration-expiry --fleet --write-back");
    expect(step?.if).toBe("${{ !cancelled() }}");
    expect(Object.keys(step?.env ?? {}).sort()).toEqual(["TURSO_AUTH_TOKEN", "TURSO_DATABASE_URL"]);
    expect(step?.["timeout-minutes"]).toBe(12);
    expect(step?.["continue-on-error"]).toBe(true);
    expect(steps.findIndex((s) => s.run?.includes("pnpm build"))).toBeLessThan(
      steps.indexOf(step!),
    );
  });

  it("passes both flags through to the command", () => {
    const bin = readFileSync(join(repoRoot, "src/cli/bin.ts"), "utf-8");
    const rest = bin.slice(bin.indexOf('"registration-expiry"'));
    const block = rest.slice(0, rest.indexOf("\ncli\n") >>> 0);
    expect(block).toContain('.option("--write-back"');
    expect(block).toMatch(/fleet:\s*opts\.fleet,/);
    expect(block).toMatch(/writeBack:\s*opts\.writeBack,/);
  });
});
