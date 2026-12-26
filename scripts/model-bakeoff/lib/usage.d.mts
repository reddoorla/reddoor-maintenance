export type LedgerRow = Record<string, string | number>;
export interface SessionRef {
  id: string;
  created_at?: string;
  environment?: string;
}
export interface McpCall {
  tool: string;
  input: Record<string, unknown>;
  payload: Record<string, unknown> | null;
  file: string;
  /** When the tool result arrived, from its transcript line. */
  at: string;
}
export interface Transcripts {
  main: string;
  agents: { id: string; meta: { agentType?: string; effort?: string }; text: string }[];
}
export interface ResultRecord {
  session_id: string;
  uuid: string;
  created_at: string;
  total_cost_usd: number | null;
  modelUsage: Record<string, Record<string, unknown>>;
}
export interface Run {
  from: string;
  fromTotal: number | undefined;
  end: { created_at: string; result: unknown };
}
export interface TranscriptMessage {
  message_id: string;
  session_id: string;
  session_created_at: string;
  environment: string;
  agent_id: string;
  agent_type: string;
  effort: string;
  model: string;
  timestamp: string;
  unfinished: boolean;
  usage: Record<string, number | boolean>;
  thinking: number;
  webSearch: number;
}
/**
 * One assistant message from the server's events: no text, and the stream-start usage. `agent_id`,
 * `parent_tool_use_id` and `agent_type` are the server's own, or "" where it gave none; the owning
 * agent is resolved when rows are built (`eventRows`).
 */
export interface EventRecord {
  message_id: string;
  session_id?: string;
  agent_id: string;
  parent_tool_use_id: string;
  agent_type: string;
  model: string;
  timestamp: string;
  usage: Record<string, number | boolean>;
  thinking: number;
  webSearch: number;
}
export interface Store {
  results: ResultRecord[];
  events: EventRecord[];
  messages: TranscriptMessage[];
  rows: LedgerRow[];
  sessions: LedgerRow[];
}
export const COLUMNS: readonly string[];
export const SESSION_COLUMNS: readonly string[];
export function cmpTime(a: string | undefined, b: string | undefined): number;
export function sessionUsage(
  events: unknown[],
): { runs: Run[]; segments: number; total: number; as_of: string; last: unknown } | null;
export function modelUsageRows(
  session: SessionRef,
  ev: unknown,
  run?: { from: string; fromTotal?: number },
): LedgerRow[];
export function transcriptRows(
  session: SessionRef,
  t: Transcripts,
  as_of?: string,
  seen?: Set<string>,
): LedgerRow[];
export function transcriptMessages(session: SessionRef, t: Transcripts): TranscriptMessage[];
export function mergeMessages(
  stored: TranscriptMessage[],
  incoming: TranscriptMessage[],
): TranscriptMessage[];
export function messageRows(messages: TranscriptMessage[]): LedgerRow[];
export function eventMessages(events: unknown[]): Omit<EventRecord, "session_id">[];
export function eventRecords(calls: McpCall[]): EventRecord[];
export function mergeEvents(stored: EventRecord[], incoming: EventRecord[]): EventRecord[];
export function eventRows(
  events: EventRecord[],
  sessions: { session_id: string; created_at?: string; environment?: string }[],
  transcribed?: Set<string>,
): LedgerRow[];
export function assistantEventRows(session: SessionRef, events: unknown[]): LedgerRow[];
export function readSessionTranscripts(dir: string, cliSessionId: string): Transcripts;
export function transcriptId(
  uuid: string,
  env: Record<string, string | undefined>,
  opts?: { id?: string },
): string;
export function ccrPayload(text: string): unknown;
export function mcpCalls(root: string): McpCall[];
export function listedSessions(calls: McpCall[]): Record<string, unknown>[];
export function historyComplete(pages: McpCall[]): boolean;
export function resultRecords(calls: McpCall[]): ResultRecord[];
export function mergeResults(stored: ResultRecord[], incoming: ResultRecord[]): ResultRecord[];
export function serverRows(results: ResultRecord[], sessions: LedgerRow[]): LedgerRow[];
export function harvestSessions(calls: McpCall[]): LedgerRow[];
export function mergeSessions(stored: LedgerRow[], incoming: LedgerRow[]): LedgerRow[];
export function mergeRows(stored: LedgerRow[], incoming: LedgerRow[]): LedgerRow[];
export function finalize(
  rows: LedgerRow[],
  sessions: LedgerRow[],
  results: ResultRecord[],
): { rows: LedgerRow[]; sessions: LedgerRow[] };
export function ingest(
  store: Partial<Store>,
  harvest?: { calls?: McpCall[]; messages?: TranscriptMessage[]; local?: LedgerRow[] },
): Store;
export function reconcile(
  rows: LedgerRow[],
  sessions: LedgerRow[],
): {
  sessions: number;
  mismatches: { session_id: string; run: string; rows: number; total: number }[];
};
export function staleSessions(listed: Record<string, unknown>[], stored: LedgerRow[]): string[];
export interface WeeklyReport {
  since: string;
  until: string;
  cloud: {
    total: number;
    byModel: { model: string; cost_usd: number; share: number }[];
    opusShare: number;
    personal: { cost_usd: number; share: number; sessions: number };
  };
  top: { session_id: string; title: string; hours: number | null; cost_usd: number }[];
  agents: {
    byModel: { model: string; main: number; subagent: number }[];
    subagentTotal: number;
    opusSubagent: number;
    opusSubagentShare: number;
    /** The event rows' share of the split: output is a floor, so cost and requests are lower bounds. */
    floor: { cost_usd: number; requests: number };
  };
  opusTokens: {
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
    total: number;
    /** The rows' own cost_usd, beside which `total` is a split. */
    serverCost: number;
    unpriced: string[];
  };
  /** Models whose rows used tokens and have no card in PRICES, so each cost $0 above. */
  unpriced: { model: string; rows: number; requests: number }[];
}
export function weeklyReport(
  store: Pick<Store, "rows" | "sessions">,
  opts?: { since?: string; until?: string },
): WeeklyReport;
export function formatReport(r: WeeklyReport): string;
export function toCsv(rows: LedgerRow[], columns: readonly string[]): string;
export function parseCsv(text: string): LedgerRow[];
