/**
 * A stored report without what no reader is shown (#2283): `run`, our own model
 * cost and timings, and the `fullAnswer` of every category and competitor answer,
 * 15 to 70 KB a report that no page reads. The row keeps both.
 *
 * A branded answer keeps its `fullAnswer`: it is the text the accuracy section
 * quotes. Returns the stored string itself when there is nothing to drop or it
 * does not parse.
 */
export function readerReportJson(resultJson: string): string {
  let report: unknown;
  try {
    report = JSON.parse(resultJson);
  } catch {
    return resultJson;
  }
  if (!isRecord(report)) return resultJson;
  let dropped = dropKey(report, "run");
  const probes = report.probes;
  const data = isRecord(probes) ? probes.data : null;
  const answers = isRecord(data) && Array.isArray(data.answers) ? data.answers : [];
  for (const answer of answers) {
    if (isRecord(answer) && (answer.kind === "category" || answer.kind === "competitor")) {
      dropped = dropKey(answer, "fullAnswer") || dropped;
    }
  }
  return dropped ? JSON.stringify(report) : resultJson;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function dropKey(from: Record<string, unknown>, key: string): boolean {
  if (!(key in from)) return false;
  delete from[key];
  return true;
}
