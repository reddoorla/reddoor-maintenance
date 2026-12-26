import { describe, expect, it } from "vitest";
import { readerReportJson } from "../../src/prospect/reader-report.js";

describe("readerReportJson (#2283)", () => {
  it.each([
    ["nothing to drop", '{"url": "https://acme.example/", "score": 1.50}'],
    [
      "a branded answer",
      '{"probes": {"ok":true,"data":{"answers":[{"kind":"branded","fullAnswer":"x"}]}}}',
    ],
    ["a failed probes stage", '{"probes": {"ok":false,"error":"x"}}'],
    ["not an object", "[1, 2]"],
    ["not JSON", '{"url": '],
  ])("returns the stored bytes for %s", (_label, stored) => {
    expect(readerReportJson(stored)).toBe(stored);
  });

  it("drops run on its own", () => {
    expect(readerReportJson('{"a": 1, "run": {"totalCostUsd": 2}}')).toBe('{"a":1}');
  });
});
