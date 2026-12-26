import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProspectAuditResult } from "../../src/prospect/types.js";

// reddoor-website tests its report against these files, so a branch no row
// reaches is a branch it never sees (#2268). Run for real: the rows are what
// the pipeline makes of the mock, not what the mock asks for.
describe("gen-report-shapes", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "report-shapes-"));
    execFileSync(
      process.execPath,
      ["--import", "tsx", join(process.cwd(), "scripts/gen-report-shapes.mts"), dir],
      { stdio: "pipe" },
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const rows = (file: string) => {
    const result = JSON.parse(readFileSync(join(dir, file), "utf-8")) as ProspectAuditResult;
    if (!result.accuracy?.ok) throw new Error(`${file}: accuracy did not run`);
    return result.accuracy.data.assertions;
  };

  it.each(["11111111.json", "adverse-blocked.json"])(
    "%s holds a surviving contradiction, another business and a withheld topic",
    (file) => {
      const all = rows(file);
      expect(
        all.filter((r) => r.verdict === "contradicted").map((r) => r.contradiction?.engineValue),
      ).toEqual(["1987"]);
      expect(all.filter((r) => r.subject === "other").map((r) => r.otherName)).toEqual([
        "Treasure Valley Roofing",
      ]);
      expect(all.map((r) => r.topic)).toContain("ratings_reviews");
    },
  );
});
