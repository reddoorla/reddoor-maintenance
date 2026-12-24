import type { FleetEvent } from "../db/fleet-events.js";
import type { ReportFrequency } from "./types.js";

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
  /** Update PRs merged to the live branch. One PR can carry many packages. */
  updates: number;
  /** Critical and high vulnerabilities cleared. */
  securityFixes: number;
  certRenewed: boolean;
};

/** The event types a {@link WorkDone} counts. Deploys are left out: they are recorded once
 *  a night at most, and a client's own publish is one too. */
export const WORK_DONE_EVENTS = ["pr_automerged", "vuln_cleared", "cert_renewed"] as const;

/** Count one site's events between two days, both included. `recordStart` is the oldest
 *  event on record, or null when there is none. PURE. */
export function countWorkDone(
  events: Array<Pick<FleetEvent, "ts" | "type" | "summary" | "data">>,
  period: { start: string; end: string },
  recordStart: string | null,
): WorkDone {
  const inPeriod = events.filter((e) => {
    const day = e.ts.slice(0, 10);
    return day >= period.start && day <= period.end;
  });
  const recordDay = recordStart?.slice(0, 10) ?? period.start;
  return {
    from: recordDay > period.start ? recordDay : period.start,
    to: period.end,
    // A site with a staging branch gets each update twice, once on each branch. Only the
    // live one is work a visitor has.
    updates: inPeriod.filter((e) => e.type === "pr_automerged" && !/\(staging\)$/.test(e.summary))
      .length,
    securityFixes: inPeriod
      .filter((e) => e.type === "vuln_cleared")
      .reduce((n, e) => n + (Number((e.data as { from?: unknown } | null)?.from) || 0), 0),
    certRenewed: inPeriod.some((e) => e.type === "cert_renewed"),
  };
}

/** Parse the stored cell. Null when it is absent or not a {@link WorkDone}, which leaves the
 *  block out rather than break a render. PURE. */
export function parseWorkDone(raw: string | null): WorkDone | null {
  if (raw === null) return null;
  try {
    const w = JSON.parse(raw) as Partial<WorkDone> | null;
    return typeof w?.from === "string" &&
      typeof w.to === "string" &&
      typeof w.updates === "number" &&
      typeof w.securityFixes === "number"
      ? { ...(w as WorkDone), certRenewed: w.certRenewed === true }
      : null;
  } catch {
    return null;
  }
}

/** The block's rows, one per kind of work that happened. Empty when nothing did. PURE. */
export function workDoneRows(w: WorkDone): string[] {
  const { updates, securityFixes } = w;
  return [
    ...(updates > 0
      ? [`${updates} ${updates === 1 ? "round" : "rounds"} of software updates`]
      : []),
    ...(securityFixes > 0
      ? [`${securityFixes} security ${securityFixes === 1 ? "issue" : "issues"} found and fixed`]
      : []),
    ...(w.certRenewed ? ["Security certificate renewed"] : []),
  ];
}

const HEADINGS: Record<ReportFrequency, string> = {
  Monthly: "THIS MONTH",
  Quarterly: "THIS QUARTER",
  Yearly: "THIS YEAR",
  None: "WORK DONE",
};

/** The block's heading for a site's report frequency. PURE. */
export function workDoneHeading(frequency: ReportFrequency | undefined): string {
  return HEADINGS[frequency ?? "None"];
}
