import { describe, it, expect } from "vitest";
import { buildSubmissionRowView } from "../../src/lib/submission/view.js";
import { makeSubmissionRow } from "../../../tests/_helpers/submission-row.js";

const NOW = new Date("2026-06-20T12:00:00Z");

function kvRows(extraFields: string) {
  const view = buildSubmissionRowView(makeSubmissionRow({ extraFields }), NOW);
  return view.details.flatMap((d) => (d.kind === "kv" ? [[d.label, d.value] as const] : []));
}

describe("submission row, site-composed duplicate scan", () => {
  it("shows one 'Duplicate scan' row in place of composedMessage and visitorText", () => {
    const rows = kvRows(
      JSON.stringify({
        piece: "Untitled (2025)",
        composedMessage: true,
        visitorText: "a pitch the visitor typed",
      }),
    );
    expect(rows).toContainEqual(["piece", "Untitled (2025)"]);
    expect(rows).toContainEqual(["Duplicate scan", "visitor text only"]);
    expect(rows.map(([label]) => label)).not.toContain("composedMessage");
    expect(rows.map(([label]) => label)).not.toContain("visitorText");
    expect(rows.filter(([label]) => label === "Duplicate scan")).toHaveLength(1);
  });

  it("keeps composedMessage and visitorText as ordinary rows unless the flag is exactly true", () => {
    const rows = kvRows(
      JSON.stringify({ composedMessage: "true", visitorText: "a pitch the visitor typed" }),
    );
    expect(rows).toContainEqual(["composedMessage", "true"]);
    expect(rows).toContainEqual(["visitorText", "a pitch the visitor typed"]);
    expect(rows.map(([label]) => label)).not.toContain("Duplicate scan");
  });
});
