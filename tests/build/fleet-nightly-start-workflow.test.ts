import { describe, it, expect, beforeAll } from "vitest";
import { readFile } from "node:fs/promises";
import yaml from "js-yaml";
import {
  stepEnv,
  stepRunScript,
  workflowPath,
  workflowSteps,
  workflowUses,
  withoutComments,
} from "./_helpers/workflow-source.js";

/**
 * #2087: fleet-nightly-start.yml records the conductor run's real start. It is a workflow of
 * its own so the conductor holds no Turso secret, and nothing it does may delay or fail the
 * conductor: it runs on the conductor's `in_progress` event, and only its script step sees the
 * Turso secrets.
 */

const WRITE_STEP = "Record the run's start when its first nightly was dispatched";

let workflow: string;
let fleetDaily: string;
let parsed: {
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean; queue?: string };
  jobs?: Record<string, { "timeout-minutes"?: number }>;
  [key: string]: unknown;
};

beforeAll(async () => {
  workflow = await readFile(workflowPath("fleet-nightly-start.yml"), "utf-8");
  fleetDaily = await readFile(workflowPath("fleet-daily.yml"), "utf-8");
  parsed = yaml.load(workflow) as typeof parsed;
});

describe("fleet-nightly-start workflow: its trigger", () => {
  it("runs on the conductor's in_progress event and on no schedule", () => {
    // js-yaml reads a bare `on:` key as the boolean true (YAML 1.1).
    const on = (parsed.on ?? parsed["true"]) as Record<string, unknown>;
    expect(Object.keys(on)).toEqual(["workflow_run"]);
    expect(on.workflow_run).toEqual({ workflows: ["fleet-nightly"], types: ["in_progress"] });
  });
});

describe("fleet-nightly-start workflow: its permissions and queue", () => {
  it("reads contents and actions only, and writes nothing", () => {
    expect(parsed.permissions).toEqual({ contents: "read", actions: "read" });
  });

  it("has its own concurrency group, which never cancels a running one", () => {
    expect(parsed.concurrency?.group).toBe("fleet-nightly-start");
    expect(parsed.concurrency?.["cancel-in-progress"]).toBe(false);
  });

  it("queues up to 100 pending runs, as fleet-daily does, so a third run does not cancel one waiting", () => {
    expect(parsed.concurrency?.queue).toBe("max");
  });

  it("caps the job at 15 minutes", () => {
    const jobs = Object.values(parsed.jobs ?? {});
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!["timeout-minutes"]).toBe(15);
  });
});

describe("fleet-nightly-start workflow: where the Turso secrets are", () => {
  it("gives the Turso secrets to the script step and to no other step", () => {
    const withTurso = workflowSteps(workflow).filter((s) => /TURSO_/.test(s.source));
    expect(withTurso.map((s) => s.label)).toEqual([WRITE_STEP]);
  });

  it("holds no Turso secret at the workflow or job level, only in the script step's env", () => {
    const job = Object.values(parsed.jobs ?? {})[0] as { env?: Record<string, unknown> };
    for (const env of [parsed.env, job.env]) {
      expect(Object.keys(env ?? {}).filter((k) => /^TURSO_/.test(k))).toEqual([]);
    }
  });

  it("gives the Turso secrets to the script step", () => {
    const env = stepEnv(workflow, WRITE_STEP);
    expect(env.TURSO_DATABASE_URL).toBe("${{ secrets.TURSO_DATABASE_URL }}");
    expect(env.TURSO_AUTH_TOKEN).toBe("${{ secrets.TURSO_AUTH_TOKEN }}");
  });
});

describe("fleet-nightly-start workflow: event values reach the script through env", () => {
  it("passes no event value inline in the run block", () => {
    expect(withoutComments(stepRunScript(workflow, WRITE_STEP))).not.toMatch(/\$\{\{/);
  });

  it("passes the run's id, start and branch through the step's env", () => {
    const env = stepEnv(workflow, WRITE_STEP);
    expect(env.RUN_ID).toBe("${{ github.event.workflow_run.id }}");
    expect(env.RUN_STARTED_AT).toBe("${{ github.event.workflow_run.run_started_at }}");
    expect(env.RUN_HEAD_BRANCH).toBe("${{ github.event.workflow_run.head_branch }}");
  });

  it("passes the run's attempt, so the script can read the conduct job of this attempt", () => {
    expect(stepEnv(workflow, WRITE_STEP).RUN_ATTEMPT).toBe(
      "${{ github.event.workflow_run.run_attempt }}",
    );
  });

  it("runs the start script", () => {
    expect(stepRunScript(workflow, WRITE_STEP)).toMatch(/pnpm tsx scripts\/nightly-start\.mts/);
  });
});

describe("fleet-nightly-start workflow: pinned actions, as fleet-daily's", () => {
  it("pins every action to a full commit SHA, each one fleet-daily also uses", () => {
    const uses = workflowUses(workflow);
    const daily = workflowUses(fleetDaily);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) {
      expect(u).toMatch(/@[0-9a-f]{40}$/);
      expect(daily).toContain(u);
    }
  });
});

describe("fleet-nightly-start workflow: its header says why it is separate", () => {
  it("names the conductor and the Turso secrets it does not hold", () => {
    const header = workflow.split("\non:")[0]!;
    expect(header).toMatch(/conductor/);
    expect(header).toMatch(/Turso/);
  });
});
