/** Browser-safe (no imports): the cockpit's leads trend and the report's analytics
 *  trend both word a change between two periods with this one function. */
export type PercentChange =
  | { kind: "none" }
  | { kind: "new" }
  | { kind: "flat" }
  | { kind: "up"; pct: number }
  | { kind: "down"; pct: number };

/** The change from `prev` to `cur` as a whole percent, rounded with Math.round.
 *  A zero `prev` has no percent: "new" when `cur` is above it, "none" otherwise. */
export function percentChange(cur: number, prev: number): PercentChange {
  if (prev === 0) return cur > 0 ? { kind: "new" } : { kind: "none" };
  const pct = Math.round(((cur - prev) / prev) * 100);
  if (pct > 0) return { kind: "up", pct };
  if (pct < 0) return { kind: "down", pct: Math.abs(pct) };
  return { kind: "flat" };
}
