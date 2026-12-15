import { readFileSync } from "node:fs";
import { MAIN_GATE_TEMPLATE_PATH, type WorkflowRun } from "../../../src/audits/actions-gate.js";

/** reddoorla/espada's real main-gate runs, every one on pull_request_target
 *  (see espada-main-gate-runs.json's `source`), in the reader's shape. */
export const ESPADA_MAIN_GATE_RUNS: WorkflowRun[] = (
  JSON.parse(readFileSync(new URL("./espada-main-gate-runs.json", import.meta.url), "utf8")) as {
    workflow_runs: Array<{
      created_at: string;
      conclusion: string;
      html_url: string;
      head_branch: string;
    }>;
  }
).workflow_runs.map((r) => ({
  conclusion: r.conclusion,
  createdAt: r.created_at,
  url: r.html_url,
  headBranch: r.head_branch,
}));

/** The runbook's main-gate template, as maintenance holds it. */
export const MAIN_GATE_TEMPLATE_TEXT = readFileSync(
  new URL(`../../../${MAIN_GATE_TEMPLATE_PATH}`, import.meta.url),
  "utf8",
);
