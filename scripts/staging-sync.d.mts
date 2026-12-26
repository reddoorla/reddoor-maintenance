import type { LandOptions, Runner } from "./land-prs.mjs";

export type Outcome = "synced" | "made" | "landed" | "moved" | "conflict" | "blocked" | "error";

/** What one command leaves for the next in the --state file. */
export interface State {
  outcome: Outcome;
  detail?: string;
  branch?: string;
  sha?: string;
  main?: string;
  staging?: string;
  pr?: number;
}

export const APP: string;
export const BRANCH_PREFIX: string;
export const ISSUE_TITLE: string;
export const MAX_TRIES: number;

export function prepare(o: {
  dir: string;
  branch: string;
  pnpm?: string;
  main?: string;
  staging?: string;
}): State;

export function land(
  o: {
    state: State;
    repo: string;
    dir: string;
    runUrl: string;
    run?: Runner;
    log?: (line: string) => void;
  } & Pick<LandOptions, "sleep" | "now" | "timing">,
): Promise<State>;

export function report(o: {
  state: State;
  repo: string;
  runUrl: string;
  workflow: string | undefined;
  tries?: number;
  run?: Runner;
  log?: (line: string) => void;
}): Promise<{ flagged: boolean }>;

export function parseArgs(argv: string[]): {
  command: "prepare" | "land" | "report";
  state: string;
  dir?: string;
  branch?: string;
  repo?: string;
};
export function readState(file: string): State;
