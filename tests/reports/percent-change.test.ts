import { describe, it, expect } from "vitest";
import { percentChange } from "../../src/reports/percent-change.js";

describe("percentChange", () => {
  it("has no percent when both sides are zero", () => {
    expect(percentChange(0, 0)).toEqual({ kind: "none" });
  });

  it("is new when the previous period was zero and this one has something", () => {
    expect(percentChange(5, 0)).toEqual({ kind: "new" });
  });

  it("is flat when the rounded percent is zero", () => {
    // -0.4975% rounds to 0.
    expect(percentChange(200, 201)).toEqual({ kind: "flat" });
    expect(percentChange(7, 7)).toEqual({ kind: "flat" });
  });

  it("rounds to the nearest whole percent, half up, as Math.round did", () => {
    // +0.5% rounds up to 1, the old inline Math.round's answer.
    expect(percentChange(201, 200)).toEqual({ kind: "up", pct: 1 });
    // 66.67% is 67, not the 66 a floor would give.
    expect(percentChange(5, 3)).toEqual({ kind: "up", pct: 67 });
  });

  it("reports up with a positive whole percent", () => {
    expect(percentChange(4, 3)).toEqual({ kind: "up", pct: 33 });
  });

  it("reports down with a positive whole percent", () => {
    expect(percentChange(3, 4)).toEqual({ kind: "down", pct: 25 });
    expect(percentChange(0, 5)).toEqual({ kind: "down", pct: 100 });
  });
});
