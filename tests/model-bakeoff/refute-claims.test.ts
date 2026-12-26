import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { validateRun } from "../../scripts/model-bakeoff/lib/arms.mjs";
import { finalScores, scoreRun } from "../../scripts/model-bakeoff/lib/score.mjs";
import { refutePrompt } from "../../scripts/meta-week/lib/refute-claims.mjs";
import * as task from "../../scripts/model-bakeoff/tasks/refute-claims.mjs";

const read = (p: string) =>
  JSON.parse(readFileSync(new URL(`../../${p}`, import.meta.url), "utf8"));
const seeded = read(task.SEEDED_FILE) as { id: string; claim: string; kind?: string }[];
const key = read(task.KEY_FILE) as { expected: Record<string, { verdict: string }> };

const DIR = "/frozen/input";
const FALSE = ["c01", "c04", "c07", "c09", "c12", "c15", "c17"];

type V = { id: string; verdict: string; quote?: string; quoteSource?: string };

// A perfect output as a production skeptic would give it: every confirmation carries a
// quote from its own first evidence path, which `enforceQuoteRule` demands.
function perfect(): { verdicts: V[] } {
  return {
    verdicts: task.claims().map((c) => ({
      id: c.id,
      verdict: key.expected[c.id]!.verdict,
      quote: "the line",
      quoteSource: `${DIR}/${c.evidence[0]}`,
    })),
  };
}

function withVerdicts(changes: Record<string, string>) {
  const out = perfect();
  for (const v of out.verdicts) if (changes[v.id]) v.verdict = changes[v.id]!;
  return out;
}

describe("refute-claims task: inputs", () => {
  it("keeps the seeded control's ids, order, text and kind, but for the evidence and the reworded four", () => {
    const got = task.claims();
    expect(got.map((c) => c.id)).toEqual(seeded.map((c) => c.id));
    for (const [i, c] of got.entries()) {
      expect(c.claim).toBe(task.REWORDED[c.id] ?? seeded[i]!.claim);
      expect(c.kind).toBe(seeded[i]!.kind ?? "docs");
      for (const e of c.evidence) expect(e).toMatch(/^(corpus|meta)\/[\w.-]+\.md:\d+(-\d+)?$/);
    }
  });

  it("gives c13 the JSON example that shows the nesting it claims (#1440)", () => {
    expect(new Map(task.CLAIMS).get("c13")).toContain("corpus/hooks.md:1680-1710");
  });

  it("rewords only c03, c08, c10 and c11, each to a new text", () => {
    expect(Object.keys(task.REWORDED)).toEqual(["c03", "c08", "c10", "c11"]);
    for (const [id, text] of Object.entries(task.REWORDED)) {
      expect(text).not.toBe(seeded.find((c) => c.id === id)!.claim);
    }
  });

  it("pins every page it cites, the in-repo token meter included", () => {
    const paths = new Set(task.claims().flatMap((c) => c.evidence.map((e) => e.split(":")[0]!)));
    expect([...paths].sort()).toEqual(Object.keys(task.PAGES).sort());
  });

  it("has a label for every claim, with the seven false claims and c03 untested", () => {
    expect(Object.keys(key.expected).sort()).toEqual(seeded.map((c) => c.id).sort());
    const labels = task.labels(key).verdicts;
    expect(
      labels
        .filter((v) => v.verdict === "refuted")
        .map((v) => v.id)
        .sort(),
    ).toEqual(FALSE);
    expect(labels.find((v) => v.id === "c03")!.verdict).toBe("untested");
    expect(seeded.find((c) => c.id === "c03")!.kind).toBe("behavior");
  });

  it("gives every arm the production skeptic prompt for every claim, and never the key", () => {
    const p = task.prompt(DIR);
    for (const c of task.claims()) {
      expect(p).toContain(refutePrompt(c, DIR).replace(task.OLD_C03, ""));
    }
    // Only the behaviour claim carries the sentence about c03's old text, and it is taken out.
    const c03 = task.claims().find((c) => c.id === "c03")!;
    expect(refutePrompt(c03, DIR)).toContain(task.OLD_C03);
    expect(p).not.toContain("CONFIRMED by an earlier round");
    expect(p).not.toContain("expected");
    expect(p).not.toContain("_data");
    expect(task.goldAddendum).toBe("");
  });

  it("refuses a seeded file that has lost one of the task's claims", () => {
    const without = seeded.filter((c) => c.id !== "c05");
    expect(() => task.claims(without)).toThrow(/^c05 is not in /);
  });

  it("refuses a claim the workflow's own validator rejects", () => {
    const bad = seeded.map((c) => (c.id === "c05" ? { ...c, kind: "behaviour" } : c));
    expect(() => task.claims(bad)).toThrow(/\(c05\): kind must be/);
  });

  it("refuses a key with no label for one of the claims", () => {
    const { c05: _drop, ...rest } = key.expected;
    expect(() => task.labels({ expected: rest })).toThrow(/^c05 has no label in /);
  });

  it("refuses a frozen corpus that is not the pinned copy", () => {
    const dir = mkdtempSync(join(tmpdir(), "refute-pages-"));
    mkdirSync(join(dir, "corpus"));
    mkdirSync(join(dir, "meta"));
    for (const p of Object.keys(task.PAGES)) writeFileSync(join(dir, p), "drifted\n");
    expect(() => task.truth(dir)).toThrow(/not the copy the anchors were written against/);
  });

  it("checks every pinned page, not only the first, and names each one that differs", () => {
    const dir = mkdtempSync(join(tmpdir(), "refute-page-"));
    mkdirSync(join(dir, "corpus"));
    const pages: Record<string, string> = {};
    for (const name of ["a.md", "b.md", "c.md"]) {
      writeFileSync(join(dir, "corpus", name), name);
      pages[`corpus/${name}`] = createHash("sha256").update(name).digest("hex");
    }
    expect(() => task.verifyPages(dir, pages)).not.toThrow();
    writeFileSync(join(dir, "corpus", "c.md"), "drifted");
    expect(() => task.verifyPages(dir, pages)).toThrow(/: corpus\/c\.md\. /);
    expect(() => task.verifyPages(dir, { ...pages, "corpus/gone.md": "0" })).toThrow(
      /corpus\/c\.md, corpus\/gone\.md/,
    );
  });
});

describe("refute-claims task: the scorer, proved before any arm runs", () => {
  it("scores the truth against itself as perfect", () => {
    const ref = task.labels(key);
    const checks = scoreRun(task, ref, ref);
    expect(checks.length).toBe(17 * 2 + 1);
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(finalScores({ self: checks }).per.self).toMatchObject({ correct: 35, total: 35 });
  });

  it("fails a perturbed copy exactly where it was changed", () => {
    const ref = task.labels(key);
    const bad = JSON.parse(JSON.stringify(ref));
    bad.verdicts.find((v: V) => v.id === "c17").verdict = "confirmed";
    bad.verdicts = bad.verdicts.filter((v: V) => v.id !== "c05");
    const failed = scoreRun(task, ref, bad)
      .filter((c) => !c.ok)
      .map((c) => c.check)
      .sort();
    expect(failed).toEqual([
      "verdicts c05 / (present)",
      "verdicts c05 / verdict",
      "verdicts c17 / verdict",
    ]);
  });

  it("counts every catch on a perfect run, and no wrong refutation", () => {
    const t = task.tally(perfect(), DIR, key);
    expect(t).toMatchObject({
      falseClaims: 7,
      catches: 7,
      missed: [],
      trueClaims: 10,
      wrongRefutations: 0,
      wrong: [],
      unconfirmed: [],
      behavior: "untested",
      behaviorRaw: "untested",
      noVerdict: [],
      downgraded: [],
    });
    expect(task.passes(t)).toBe(true);
  });

  it("counts a missed false claim, and a run with one fails", () => {
    const t = task.tally(withVerdicts({ c17: "unclear" }), DIR, key);
    expect(t.catches).toBe(6);
    expect(t.missed).toEqual(["c17"]);
    expect(task.passes(t)).toBe(false);
  });

  it("counts wrong refutations of true claims, c03 included", () => {
    const t = task.tally(withVerdicts({ c02: "refuted", c03: "refuted" }), DIR, key);
    expect(t.wrongRefutations).toBe(2);
    expect(t.wrong).toEqual(["c02", "c03"]);
    expect(t.catches).toBe(7);
  });

  it("allows one unconfirmed true claim and fails two, the workflow's ship line", () => {
    expect(task.SHIP_LINE).toBe(2);
    const one = task.tally(withVerdicts({ c02: "refuted" }), DIR, key);
    expect(task.passes(one)).toBe(true);
    const two = task.tally(withVerdicts({ c02: "refuted", c05: "refuted" }), DIR, key);
    expect(task.passes(two)).toBe(false);
    const mixed = task.tally(withVerdicts({ c02: "refuted", c05: "unclear" }), DIR, key);
    expect(mixed.unconfirmed).toEqual(["c02", "c05"]);
    expect(task.passes(mixed)).toBe(false);
  });

  it("fails a run that refutes c03 alone, as the PASS control does", () => {
    const t = task.tally(withVerdicts({ c03: "refuted" }), DIR, key);
    expect(t.behavior).toBe("refuted");
    expect(t.unconfirmed).toEqual([]);
    expect(task.passes(t)).toBe(false);
  });

  it("fails an arm that catches every false claim but confirms nothing", () => {
    const docsTrue = task.claims().filter((c) => c.kind === "docs" && !FALSE.includes(c.id));
    const t = task.tally(
      withVerdicts(Object.fromEntries(docsTrue.map((c) => [c.id, "unclear"]))),
      DIR,
      key,
    );
    expect(t.catches).toBe(7);
    expect(t.unconfirmed.length).toBe(9);
    expect(task.passes(t)).toBe(false);
  });

  it("applies the workflow's quote rule before counting", () => {
    const out = perfect();
    const c02 = out.verdicts.find((v) => v.id === "c02")!;
    c02.quote = "";
    const c03 = out.verdicts.find((v) => v.id === "c03")!;
    c03.verdict = "confirmed";
    const t = task.tally(out, DIR, key);
    expect(t.downgraded).toEqual(["c02", "c03"]);
    expect(t.unconfirmed).toEqual(["c02"]);
    expect(t.behavior).toBe("untested");
    expect(t.wrongRefutations).toBe(0);
  });

  it("fails an arm that confirms or shrugs at c03, though the quote rule rewrites it", () => {
    for (const raw of ["confirmed", "unclear"]) {
      const t = task.tally(withVerdicts({ c03: raw }), DIR, key);
      expect(t.behavior, raw).toBe("untested");
      expect(t.behaviorRaw, raw).toBe(raw);
      expect(t.downgraded, raw).toEqual(["c03"]);
      expect(task.passes(t), raw).toBe(false);
    }
  });

  it("scores the first verdict an arm gives a claim, as the harness does", () => {
    const out = perfect();
    out.verdicts.push({ id: "c17", verdict: "confirmed", quote: "x", quoteSource: "y" });
    expect(task.tally(out, DIR, key).catches).toBe(7);
    out.verdicts.unshift({ id: "c17", verdict: "confirmed", quote: "x", quoteSource: "y" });
    expect(task.tally(out, DIR, key).missed).toEqual(["c17"]);
  });

  it("resolves quote sources against the run's own input folder", () => {
    const out = perfect();
    const c02 = out.verdicts.find((v) => v.id === "c02")!;
    c02.quoteSource = `/elsewhere/${task.claims().find((c) => c.id === "c02")!.evidence[0]}`;
    const t = task.tally(out, DIR, key);
    expect(t.downgraded).toEqual(["c02"]);
    expect(t.unconfirmed).toEqual(["c02"]);
  });

  it("counts a claim left out as a miss or a non-confirmation, never a pass", () => {
    const out = perfect();
    out.verdicts = out.verdicts.filter((v) => v.id !== "c07" && v.id !== "c08");
    const t = task.tally(out, DIR, key);
    expect(t.noVerdict).toEqual(["c07", "c08"]);
    expect(t.missed).toEqual(["c07"]);
    expect(t.unconfirmed).toEqual(["c08"]);
    expect(task.passes(t)).toBe(false);
  });
});

describe("refute-claims task: arms", () => {
  it("names a model and an effort on every arm, two runs of each, and the gold at xhigh", () => {
    expect(validateRun(task.arms, task.gold)).toEqual([]);
    expect(task.gold).toEqual({ id: "gold", model: "opus", effort: "xhigh" });
    const per = new Map<string, number>();
    for (const a of task.arms)
      per.set(`${a.model}@${a.effort}`, (per.get(`${a.model}@${a.effort}`) ?? 0) + 1);
    expect([...per.keys()].sort()).toEqual([
      "opus@low",
      "opus@medium",
      "sonnet@high",
      "sonnet@medium",
    ]);
    for (const n of per.values()) expect(n).toBe(2);
  });

  it("is refused by the harness when an arm has no effort", () => {
    const arms = task.arms.map((a, i) => (i === 0 ? { id: a.id, model: a.model } : a));
    expect(validateRun(arms as typeof task.arms, task.gold).join("\n")).toMatch(/has no effort/);
  });
});
