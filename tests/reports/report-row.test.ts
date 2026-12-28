import { describe, it, expect } from "vitest";
import { isPendingApproval, mapRow } from "../../src/reports/report-fields.js";
import { redatedBy, redatedMove } from "../../src/reports/report-row.js";

const pending = (over: Record<string, unknown> = {}) =>
  mapRow({
    id: "recREP",
    fields: { "Report type": "Maintenance", Site: ["recSITE"], "Draft ready": true, ...over },
  });

describe("isPendingApproval — a withdrawn draft is not pending (P1-28)", () => {
  it("a ready, unapproved, unsent, unwithdrawn draft is pending", () => {
    expect(isPendingApproval(pending())).toBe(true);
  });

  it("the same draft, withdrawn, is not pending", () => {
    const r = pending({ "Withdrawn at": "2026-09-30T12:00:00.000Z", "Withdrawn by": "dashboard" });
    expect(r.withdrawnAt).toBe("2026-09-30T12:00:00.000Z");
    expect(r.withdrawnBy).toBe("dashboard");
    expect(isPendingApproval(r)).toBe(false);
  });

  it("mapRow reads an absent withdrawal as null", () => {
    const r = pending();
    expect(r.withdrawnAt).toBeNull();
    expect(r.withdrawnBy).toBeNull();
  });
});

describe("redatedBy / redatedMove (#2157)", () => {
  it("reads back the move the nightly wrote, and nothing else", () => {
    const unapprovedBy = redatedBy("2026-06-01", "2026-06-02");
    expect(redatedMove({ unapprovedBy })).toEqual({ from: "2026-06-01", to: "2026-06-02" });
    expect(redatedMove({ unapprovedBy: "Reddoor" })).toBeNull();
    expect(redatedMove({ unapprovedBy: null })).toBeNull();
    expect(redatedMove({ unapprovedBy: "nightly: due date moved soon" })).toBeNull();
    // The whole mark or nothing, as the SQL pattern reads it from the start.
    expect(redatedMove({ unapprovedBy: `${unapprovedBy} (note)` })).toBeNull();
    expect(redatedMove({ unapprovedBy: `x ${unapprovedBy}` })).toBeNull();
  });

  it("reads a hand-typed date without its zeros (#2228)", () => {
    const unapprovedBy = redatedBy("2026-6-1", "2026-06-03");
    expect(redatedMove({ unapprovedBy })).toEqual({ from: "2026-6-1", to: "2026-06-03" });
    expect(redatedMove({ unapprovedBy: "nightly: due date moved 2026-06-01 → later" })).toBeNull();
  });
});
