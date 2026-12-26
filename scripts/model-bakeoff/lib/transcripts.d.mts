export function withoutHeredocs(command: string): string;
export function heredocs(command: string): {
  text: string;
  bodies: { opener: string; body: string }[];
};
export function substitutions(text: string): string[];
export function segments(command: string): string[][];
export function commandOf(tokens: string[]): { name: string; args: string[] } | null;
export const ALLOWED_TOOLS: readonly string[];
export function lex(text: string): string[][];
export function forbiddenCommand(command: string, depth?: number): boolean;
export interface AgentTranscript {
  marker: { kind: "arm" | "referee"; id: string; item?: string } | null;
  markerError: string | null;
  structured: unknown;
  models: string[];
  efforts: string[];
  requests: number;
  /**
   * Requests whose usage is only the stream-start figure, so `cost` is a lower bound. Absent
   * from a runs.json collected before #1435.
   */
  unfinished?: number;
  repeats: number;
  cost: number | null;
  longPrompt: number;
  bash: string[];
  /** The working directory of each `bash` command, null where the transcript records none. */
  bashCwd?: (string | null)[];
  /** The tool name of each `reads` entry. */
  readTools?: string[];
  /** The working directory of each `reads` entry, null where the transcript records none. */
  readCwd?: (string | null)[];
  writes: string[];
  reads?: string[];
  otherTools: string[];
  prompt: string;
  /** The text of the last assistant message that has any. Absent before explore-questions. */
  finalText?: string;
  forbidden: string[];
}
export function readAgentTranscript(text: string): AgentTranscript;
export function textStructured(text: string | undefined): Record<string, unknown> | null;
