import { LEVEL_RANK, type Level } from "./ladder.js";

export const DIGEST_HEARTBEAT_DAYS = 7;

export const LIGHTHOUSE_WORSE_POINTS = 5;

export const NOISY_MEMORY_DAYS = 28;

export type SentItem = {
  metric: number;
  gone?: string;
  critical?: boolean;
  tolerance?: number;
  /** P1-78d: the ladder level the key was last mailed at, so a rise is news. */
  level?: Level;
  /** #1776: the key as the last email carried it, for the badge. `metric` cannot say:
   *  it keeps the highest value mailed, so a noisy score is not mailed twice. Absent
   *  when the last email left the key out. */
  mailed?: { metric: number; critical: boolean; exhausted?: boolean };
};

export type DigestSendLog = {
  sentOn: string | null;
  sent: Record<string, SentItem>;
  readySince: Record<string, string>;
};

export const EMPTY_SEND_LOG: DigestSendLog = { sentOn: null, sent: {}, readySince: {} };

export type DigestLine = {
  key: string;
  metric: number;
  asks?: readonly string[];
  tolerance?: number;
  critical?: boolean;
  /** #1776: Renovate has given up on the item. The badge only: it triggers no send. */
  exhausted?: boolean;
  /** P1-78d: the item's ladder level (Broken or Attention; Watch is never mailed). */
  level?: Level;
};

export type SendDecision =
  | { send: true; reason: "first" | "added" | "worse" | "heartbeat" }
  | { send: false; reason: "unchanged" };

export function daysBetween(fromDay: string, toDay: string): number {
  const from = Date.parse(`${fromDay.slice(0, 10)}T00:00:00Z`);
  const to = Date.parse(`${toDay.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return Math.max(0, Math.round((to - from) / 86_400_000));
}

export function ageLabel(days: number | undefined): string {
  if (days === undefined || days < 1) return "";
  return days === 1 ? "1 day" : `${days} days`;
}

type Flat = {
  metric: number;
  tolerance: number;
  critical: boolean;
  exhausted?: boolean;
  level?: Level;
};

export function flattenLines(lines: readonly DigestLine[]): Map<string, Flat> {
  const out = new Map<string, Flat>();
  for (const l of lines) {
    out.set(l.key, {
      metric: l.metric,
      tolerance: l.tolerance ?? 0,
      critical: l.critical ?? false,
      ...(l.exhausted ? { exhausted: true } : {}),
      ...(l.level !== undefined ? { level: l.level } : {}),
    });
    for (const a of l.asks ?? []) {
      out.set(`${l.key}#${a}`, { metric: 1, tolerance: 0, critical: false });
    }
  }
  return out;
}

export type DigestChanges = { added: string[]; worse: string[] };

/** #2157: a due-date move's ask (`moved:<from>→<to>@<takenBackAt>`, set by the
 *  digest's ready lines) gets no one-run grace. A key back the night after it
 *  left means the row moved away and back again (06-01 → 06-02, → 06-01,
 *  → 06-02 on three nights, under one take-back), and the last mail named the
 *  other date. That holds only while the row itself stayed on the list: a row that
 *  left with its ask and came back is a flap like any other. Every other key keeps
 *  the grace a flap needs. */
const MOVE_ASK = "#moved:";

function movedAway(key: string, was: SentItem, log: DigestSendLog): boolean {
  const at = key.indexOf(MOVE_ASK);
  if (at < 0 || was.gone === undefined) return false;
  return log.sent[key.slice(0, at)]?.gone !== was.gone;
}

export function digestChanges(lines: readonly DigestLine[], log: DigestSendLog): DigestChanges {
  const added: string[] = [];
  const worse: string[] = [];
  for (const [k, f] of flattenLines(lines)) {
    const was = log.sent[k];
    if (was === undefined || movedAway(k, was, log)) added.push(k);
    else if (f.metric > was.metric + f.tolerance) worse.push(k);
    // P1-78d: a rise in level is news though the key and its count are unchanged.
    // No key can rise between two mailed levels on today's ladder (Renovate leaves
    // Watch, which is never mailed, so it arrives as added); this keeps a future
    // two-level signal, such as a certificate, from rising silently.
    else if (
      f.level !== undefined &&
      was.level !== undefined &&
      LEVEL_RANK[f.level] < LEVEL_RANK[was.level]
    )
      worse.push(k);
  }
  return { added, worse };
}

/** #1776: the keys the last email already carried at least as bad as they are now: no
 *  higher count, not turned critical since, and not given up on by Renovate since. */
export function carriedByLastMail(lines: readonly DigestLine[], log: DigestSendLog): Set<string> {
  const out = new Set<string>();
  for (const [k, f] of flattenLines(lines)) {
    const mailed = log.sent[k]?.mailed;
    if (
      mailed &&
      f.metric <= mailed.metric &&
      (mailed.critical || !f.critical) &&
      (mailed.exhausted || !f.exhausted)
    )
      out.add(k);
  }
  return out;
}

export function decideDigestSend(
  lines: readonly DigestLine[],
  log: DigestSendLog,
  today: string,
): SendDecision {
  if (log.sentOn === null) return { send: true, reason: "first" };
  const changes = digestChanges(lines, log);
  if (changes.added.length > 0) return { send: true, reason: "added" };
  if (changes.worse.length > 0) return { send: true, reason: "worse" };
  if (daysBetween(log.sentOn, today) >= DIGEST_HEARTBEAT_DAYS) {
    return { send: true, reason: "heartbeat" };
  }
  return { send: false, reason: "unchanged" };
}

function baseline(was: SentItem, f: Flat, sending: boolean): number {
  if (sending) return Math.max(was.metric, f.metric);
  return f.critical ? Math.min(was.metric, f.metric) : was.metric;
}

function stillRemembered(was: SentItem, today: string): boolean {
  if (was.critical) return false;
  if (was.gone === undefined || was.gone === today) return true;
  return (was.tolerance ?? 0) > 0 && daysBetween(was.gone, today) < NOISY_MEMORY_DAYS;
}

export function nextSent(
  prior: Record<string, SentItem>,
  lines: readonly DigestLine[],
  today: string,
  sending: boolean,
): Record<string, SentItem> {
  const now = flattenLines(lines);
  const out: Record<string, SentItem> = {};
  for (const [k, f] of now) {
    const was = prior[k];
    const mailed = sending
      ? { metric: f.metric, critical: f.critical, ...(f.exhausted ? { exhausted: true } : {}) }
      : was?.mailed;
    out[k] = {
      ...(mailed ? { mailed } : {}),
      metric: was ? baseline(was, f, sending) : f.metric,
      ...(f.critical ? { critical: true } : {}),
      ...(f.tolerance > 0 ? { tolerance: f.tolerance } : {}),
      // The level last MAILED: a skipped night keeps it, as the metric keeps its
      // mailed baseline, so a dip and return to the same level is not news.
      ...(sending
        ? f.level !== undefined
          ? { level: f.level }
          : {}
        : was?.level !== undefined
          ? { level: was.level }
          : f.level !== undefined
            ? { level: f.level }
            : {}),
    };
  }
  for (const [k, was] of Object.entries(prior)) {
    if (now.has(k) || !stillRemembered(was, today)) continue;
    const { mailed, ...rest } = was;
    out[k] = { ...rest, ...(mailed && !sending ? { mailed } : {}), gone: was.gone ?? today };
  }
  return out;
}

/** The day each ready report began waiting: the first digest that listed it, or the
 *  day its approval was last taken back (`backOn`, by the nightly or the operator) when
 *  that is later (#2228). Approved between two digests and taken back before the next,
 *  it never left the list, so its first day alone would count days it was not waiting. */
export function nextReadySince(
  readyKeys: readonly string[],
  prior: Record<string, string>,
  today: string,
  backOn: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of readyKeys) {
    const since = prior[k] ?? today;
    const back = backOn[k];
    out[k] = back !== undefined && back > since && back <= today ? back : since;
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function coerceSendLog(raw: unknown): DigestSendLog {
  if (!isRecord(raw)) return EMPTY_SEND_LOG;
  const sentOn = typeof raw.sentOn === "string" ? raw.sentOn : null;
  const sent: Record<string, SentItem> = {};
  if (isRecord(raw.sent)) {
    for (const [k, v] of Object.entries(raw.sent)) {
      if (!isRecord(v) || typeof v.metric !== "number" || !Number.isFinite(v.metric)) continue;
      sent[k] = {
        metric: v.metric,
        ...(typeof v.gone === "string" ? { gone: v.gone } : {}),
        ...(v.critical === true ? { critical: true } : {}),
        ...(typeof v.tolerance === "number" && Number.isFinite(v.tolerance) && v.tolerance > 0
          ? { tolerance: v.tolerance }
          : {}),
        ...(v.level === "broken" || v.level === "attention" || v.level === "watch"
          ? { level: v.level }
          : {}),
        ...(isRecord(v.mailed) &&
        typeof v.mailed.metric === "number" &&
        Number.isFinite(v.mailed.metric)
          ? {
              mailed: {
                metric: v.mailed.metric,
                critical: v.mailed.critical === true,
                ...(v.mailed.exhausted === true ? { exhausted: true } : {}),
              },
            }
          : {}),
      };
    }
  }
  const readySince: Record<string, string> = {};
  if (isRecord(raw.readySince)) {
    for (const [k, v] of Object.entries(raw.readySince)) {
      if (typeof v === "string") readySince[k] = v;
    }
  }
  return { sentOn, sent, readySince };
}
