import { describe, it, expect } from "vitest";
import { buildSubmissionRowView } from "../../src/lib/submission/view.js";
import { SNAPSHOT_FIELD_MAX } from "../../../src/dashboard/submission-rules.js";
import { makeSubmissionRow } from "../../../tests/_helpers/submission-row.js";

const NOW = new Date("2026-06-20T12:00:00Z");
const source = (sourceUrl: string) =>
  buildSubmissionRowView(makeSubmissionRow({ sourceUrl }), NOW).details.find(
    (d) => d.kind === "source",
  );

// #2300: a cut page address carries the cockpit's note, so it must not be linked as it stands.
describe("a lead's Source link", () => {
  const page = "https://acme.example.com/contact?";

  it("links a whole address, up to the cap, as it is", () => {
    const whole = page.padEnd(SNAPSHOT_FIELD_MAX, "a");
    expect(source(whole)).toEqual({ kind: "source", href: whole, text: whole });
  });

  it("links a cut address to its site, and keeps the text", () => {
    const cut = `${page.padEnd(SNAPSHOT_FIELD_MAX, "a")} … [500 more characters cut by the cockpit]`;
    expect(source(cut)).toEqual({ kind: "source", href: "https://acme.example.com/", text: cut });
  });

  it("links nothing for an address that is not a web page", () => {
    expect(source(`javascript:${"a".repeat(SNAPSHOT_FIELD_MAX)}`)).toMatchObject({ href: "#" });
  });
});
