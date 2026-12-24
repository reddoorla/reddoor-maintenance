import type { FleetEvent } from "../db/fleet-events.js";

/**
 * R22: the work done on a site inside its Maintenance report's own period, counted from
 * the fleet's recorded events when the report is drafted and stored on its row
 * (`reports.work_done`). It is not `commentary`: a report with a note keeps the approval
 * click, and this must not count as one.
 */
export type WorkDone = {
  /** First and last day counted, `YYYY-MM-DD`. `from` is later than the period's start
   *  when the events on record begin after it, so the email never claims days nobody
   *  counted. */
  from: string;
  to: string;
  /** Merged update PRs, the security ones apart. One PR can carry many packages. */
  updates: number;
  /** Merged update PRs that Renovate marked `[security]`. */
  securityUpdates: number;
  certRenewed: boolean;
};

/** The event types a {@link WorkDone} counts. Deploys are left out: they are recorded once
 *  a night at most, and a client's own publish is one too. So is `vuln_cleared`: an alert
 *  someone dismissed, or one failed read of the alerts, records it just as a fix does. */
export const WORK_DONE_EVENTS = ["pr_automerged", "cert_renewed"] as const;

/** Count one site's events between two days, both included. `recordStart` is the oldest
 *  event on record, or null when there is none. PURE. */
export function countWorkDone(
  events: Array<Pick<FleetEvent, "ts" | "type" | "summary">>,
  period: { start: string; end: string },
  recordStart: string | null,
): WorkDone {
  const inPeriod = events.filter((e) => {
    const day = e.ts.slice(0, 10);
    return day >= period.start && day <= period.end;
  });
  const recordDay = recordStart?.slice(0, 10) ?? period.start;
  // Where Renovate targets both branches of a site, an update merges once on each: the
  // "(staging)" one is not yet work a visitor has.
  const merged = inPeriod.filter(
    (e) => e.type === "pr_automerged" && !/\(staging\)$/.test(e.summary),
  );
  const securityUpdates = merged.filter((e) => /\[security\]/i.test(e.summary)).length;
  return {
    from: recordDay > period.start ? recordDay : period.start,
    to: period.end,
    updates: merged.length - securityUpdates,
    securityUpdates,
    certRenewed: inPeriod.some((e) => e.type === "cert_renewed"),
  };
}

/** Parse the stored cell. Null when it is absent or not a {@link WorkDone}, which leaves the
 *  block out rather than break a render. PURE. */
export function parseWorkDone(raw: string | null): WorkDone | null {
  if (raw === null) return null;
  try {
    const w = JSON.parse(raw) as Partial<WorkDone> | null;
    return !Number.isNaN(Date.parse(w?.from ?? "")) &&
      !Number.isNaN(Date.parse(w?.to ?? "")) &&
      typeof w?.updates === "number" &&
      typeof w.securityUpdates === "number"
      ? { ...(w as WorkDone), certRenewed: w.certRenewed === true }
      : null;
  } catch {
    return null;
  }
}

/** The block's rows, one per kind of work that happened. Empty when nothing did. PURE. */
export function workDoneRows(w: WorkDone): string[] {
  const { updates, securityUpdates } = w;
  return [
    ...(updates > 0
      ? [`${updates} ${updates === 1 ? "round" : "rounds"} of software updates`]
      : []),
    ...(securityUpdates > 0
      ? [`${securityUpdates} security ${securityUpdates === 1 ? "update" : "updates"}`]
      : []),
    ...(w.certRenewed ? ["Security certificate renewed"] : []),
  ];
}
