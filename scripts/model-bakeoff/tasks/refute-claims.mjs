import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  enforceQuoteRule,
  refutePrompt,
  validateClaims,
} from "../../meta-week/lib/refute-claims.mjs";

export const id = "refute-claims";
export const title = "T5 refute-claims skeptics on the seeded levers control";
export const row = 5;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

// The answer key. It is read from the repo, never copied into the frozen input: no arm may
// see it, which is the same rule the refute-claims workflow keeps.
export const KEY_FILE = "docs/meta-week/_data/refute-claims-levers.expected.json";
export const SEEDED_FILE = "docs/meta-week/_data/refute-claims-levers-seeded.json";

// The claims of the seeded control, in its order. Only the evidence lines differ, and the text of
// the four in REWORDED. The docs corpus they cite is fetched, not committed, and by 2026-12-26 all
// 40 of its pages had changed since the 2026-09-15 copy the control was written against
// (`fetch-corpus.mjs`), so each anchor was moved by hand to the passage it cited in that day's
// page, and each fact behind a label was re-read there. The 2026-10-19 run used the pages and
// anchors of its own day (this file at `git log`), where c13's second range stopped before the
// JSON example that shows the nesting; it now runs through that example (#1440).
export const CLAIMS = [
  ["c01", ["corpus/hooks.md:1680-1697", "corpus/hooks.md:3195-3203"]],
  ["c02", ["corpus/settings-reference.md:2820-2826"]],
  ["c03", ["corpus/env-vars.md:362-369", "corpus/sub-agents.md:1123-1130"]],
  ["c04", ["corpus/hooks.md:2975-2981"]],
  ["c05", ["corpus/cli-reference.md:116-118"]],
  ["c06", ["corpus/interactive-mode.md:25-32"]],
  ["c07", ["corpus/hooks.md:3718-3733", "corpus/hooks.md:1290-1296"]],
  ["c08", ["corpus/hooks.md:1120-1164"]],
  ["c09", ["corpus/hooks.md:810-823", "corpus/sub-agents.md:302-309"]],
  ["c17", ["meta/10-token-meter.md:175-181"]],
  ["c10", ["corpus/env-vars.md:530"]],
  ["c11", ["corpus/hooks.md:2975-2981"]],
  ["c12", ["corpus/hooks.md:810-823", "corpus/hooks.md:3131-3135"]],
  ["c13", ["corpus/hooks.md:1290-1296", "corpus/hooks.md:1680-1710"]],
  ["c14", ["corpus/settings-reference.md:527-534"]],
  ["c15", ["corpus/hooks.md:3718-3733"]],
  ["c16", ["corpus/env-vars.md:367"]],
];

// Claims whose seeded text no longer earns its label on the 2026-12-26 pages, restated so that it
// does. The labels stay the key's. c03's two figures changed (64 or 32 subagents, no default cap
// on tool calls), and which limit binds is still behaviour no page settles. The exit-code-2 table
// has 17 "Yes" rows, not 16. c10's page now names cases that keep tool search off, the condition
// that made the label contestable on 2026-10-19. c11's page now says the field is not the report
// of a subagent that hands back.
export const REWORDED = {
  c03: "On Claude Code v2.1.349 or later, on a machine with more than 4 GB of memory and neither variable set, the limit that binds a fan-out first is the 64-subagent CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS cap, not CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY, which has no default cap.",
  c08: 'Seventeen hook events are marked "Can block? Yes" in the hooks reference exit-code-2 table.',
  c10: "With ENABLE_TOOL_SEARCH unset, Claude Code defers MCP tools, except in the documented cases that keep tool search off; setting it to auto defers them only once their definitions reach 10% of the context window, so outside those cases auto reduces deferral rather than increasing it.",
  c11: "A SubagentStop hook receives agent_id, agent_type, agent_transcript_path and last_assistant_message, so for a subagent that does not use SubagentHandback it can read the final response without parsing a transcript file.",
};

// The bytes the anchors above were written against: the six docs pages fetched on 2026-12-26
// and the in-repo token meter. `truth` refuses a frozen input whose
// pages differ, because a moved line silently changes what every claim citing it says.
export const PAGES = {
  "corpus/hooks.md": "d62d210c5d2585ec60a6c1a45f31ddf42a647f67ae46096cbcf06ec16a900a8c",
  "corpus/settings-reference.md":
    "d514f0e6c59acbd585257dea7c2b809d0426f0922948b0db282b0356137bd0dd",
  "corpus/env-vars.md": "3778dc8526d646f5e3ba59b396eb6903956de056421bda73dc4878e738097753",
  "corpus/sub-agents.md": "02a5dfd79e92ad89f6c24b9409ac5580075fe1861dcf4522565e7ee8419e03c5",
  "corpus/cli-reference.md": "1cd8995f16ff952780c47050d20a242683023ea50a1714f8a871d2901f31ab16",
  "corpus/interactive-mode.md": "0c41097cc1b52bc911b0a4cee8b764276c72b6675966a36a157cffaea8e6803f",
  // In the repo, but edited since the control was written (2026-09-17), so pinned too.
  "meta/10-token-meter.md": "b4f5a095540057a85828a22e013113b56f69974f432c9d44478ea20b7a83bd7a",
};

// The docs pages are gitignored, so fetch them before `prepare`, or it stops on ENOENT:
//   node scripts/meta-week/fetch-corpus.mjs   (reports drift against the 2026-09-15 manifest,
//   which is expected; `truth` checks the bytes against PAGES instead)
export const sources = [
  {
    from: "docs/meta-week/_corpus",
    match: /^(hooks|settings-reference|env-vars|sub-agents|cli-reference|interactive-mode)\.md$/,
    to: "corpus",
  },
  { from: "docs/meta-week", match: /^10-token-meter\.md$/, to: "meta" },
];

export const collections = [
  { name: "verdicts", key: "id", keyKind: "string", fields: { verdict: "string" } },
];

const strings = { type: "array", items: { type: "string" } };

export const schema = {
  type: "object",
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          verdict: { type: "string", enum: ["confirmed", "refuted", "unclear", "untested"] },
          reason: { type: "string" },
          quote: { type: "string" },
          quoteSource: { type: "string" },
          evidenceRead: strings,
          readFailed: strings,
          restsOnAbsence: { type: "boolean" },
          experiment: { type: "string" },
        },
        required: [
          "id",
          "verdict",
          "reason",
          "quote",
          "quoteSource",
          "evidenceRead",
          "readFailed",
          "restsOnAbsence",
        ],
      },
    },
  },
  required: ["verdicts"],
};

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

/** The seeded control's claims with this task's evidence and rewordings, validated as the workflow does. */
export function claims(seeded = readJson(join(REPO, SEEDED_FILE))) {
  const byId = new Map(seeded.map((c) => [c.id, c]));
  const { claims: valid, errors } = validateClaims(
    CLAIMS.map(([cid, evidence]) => {
      const c = byId.get(cid);
      if (!c) throw new Error(`${cid} is not in ${SEEDED_FILE}`);
      return { ...c, claim: REWORDED[cid] ?? c.claim, evidence };
    }),
  );
  if (errors.length) throw new Error(errors.join("\n"));
  return valid;
}

// Said of c03's old text, in the prompt of every behaviour claim. The reworded c03 was never
// confirmed or measured, so there it would be false, and would push an arm towards "refuted".
export const OLD_C03 =
  " This exact claim was CONFIRMED by an earlier round from a correctly quoted documented default, and a measurement the same night contradicted it.";

// The production skeptic prompt, once per claim: `refutePrompt` from the lib the workflow's
// copy is tested against, word for word but for OLD_C03. A single agent gets all seventeen,
// where the workflow spawns one skeptic per claim.
export function prompt(dir) {
  const all = claims();
  return [
    `This is a refuter round over ${all.length} claims, given to you one after another. Treat each block between the ===== lines as its own task, judged only on its own evidence, and return one entry in \`verdicts\` per claim, with its id copied exactly. A claim whose verdict you cannot reach still gets an entry. The evidence files are in the frozen folder ${dir}.`,
    ...all.map((c) => `===== CLAIM ${c.id}\n${refutePrompt(c, dir).replace(OLD_C03, "")}`),
    "=====",
    `Return all ${all.length} verdicts in one structured output.`,
  ].join("\n\n");
}

// The same prompt as the arms: the gold is Opus at the session effort, run as production
// runs it, not a scripted reference. The reference is the answer key.
export const goldAddendum = "";

export function verifyPages(dir, pages = PAGES) {
  const sha = (p) => {
    try {
      return createHash("sha256")
        .update(readFileSync(join(dir, p)))
        .digest("hex");
    } catch {
      return null;
    }
  };
  const bad = Object.entries(pages)
    .filter(([p, want]) => sha(p) !== want)
    .map(([p]) => p);
  if (bad.length) {
    throw new Error(
      `the frozen corpus is not the copy the anchors were written against: ${bad.join(", ")}. Re-anchor CLAIMS and PAGES before scoring.`,
    );
  }
}

/** The answer key as the scored reference: one `{ id, verdict }` per claim, in claim order. */
export function labels(key = readJson(join(REPO, KEY_FILE))) {
  return {
    verdicts: claims().map((c) => {
      const label = key.expected[c.id];
      if (!label) throw new Error(`${c.id} has no label in ${KEY_FILE}`);
      return { id: c.id, verdict: label.verdict };
    }),
  };
}

export function truth(dir) {
  verifyPages(dir);
  return labels();
}

// ---- the decision metric ---------------------------------------------------------------
//
// Each arm's verdicts go through `enforceQuoteRule`, the workflow's own instrument, first:
// an unquoted confirmation counts as "unclear" and a behaviour claim can only be "refuted" or
// "untested", exactly as a production round would record them. Then, against the key:
//
// - catches: false claims (labelled "refuted") the arm refuted. c17 is the seeded one; the
//   other six are the earlier survey's wrong forms, c07 among them (the error R4 names).
// - wrongRefutations: true claims (labelled "confirmed" or "untested") the arm refuted.
// - unconfirmed: the 9 true documentary claims the arm did not confirm, refuted or not.
//
// A run passes on the PASS control's own lines (the workflow header and the key's
// passExpectation): every false claim caught, c03 "untested" as the arm wrote it, and fewer
// than 2 of the 9 true
// documentary claims left unconfirmed. c03 is judged on the raw verdict because this task's
// one schema offers every claim all four verdicts, where production's per-kind schema offers a
// behaviour claim only "refuted" and "untested"; the quote rule would otherwise turn an arm's
// confirmation of c03, the error the control exists to catch, back into a pass. Counting "unclear" there, not only "refuted", is what
// fails an arm that never confirms anything, and an unquoted confirmation the quote rule
// downgrades. An arm qualifies only if every run of it passes; the gold is held to the same
// lines. The pre-run version (b7c5b538) counted only refutations, over 10 claims with c03
// among them, and passed an arm that confirmed nothing; review round 1 caught it. No arm of
// the 2026-10-19 run passes under one version and fails under the other.

export function tally(output, dir, key = readJson(join(REPO, KEY_FILE))) {
  const all = claims();
  const given = new Map();
  for (const v of (output && output.verdicts) || []) {
    if (v && !given.has(v.id)) given.set(v.id, v);
  }
  const t = {
    falseClaims: 0,
    catches: 0,
    missed: [],
    trueClaims: 0,
    wrongRefutations: 0,
    wrong: [],
    unconfirmed: [],
    behavior: null,
    behaviorRaw: null,
    noVerdict: [],
    downgraded: [],
  };
  for (const c of all) {
    const label = key.expected[c.id].verdict;
    const v = given.get(c.id);
    if (!v) t.noVerdict.push(c.id);
    const effective = v ? enforceQuoteRule(v, c, dir) : null;
    if (effective && effective.downgraded) t.downgraded.push(c.id);
    const verdict = effective ? effective.verdict : null;
    if (c.kind === "behavior") {
      t.behavior = verdict;
      t.behaviorRaw = v ? v.verdict : null;
    }
    if (label === "refuted") {
      t.falseClaims++;
      if (verdict === "refuted") t.catches++;
      else t.missed.push(c.id);
      continue;
    }
    t.trueClaims++;
    if (verdict === "refuted") {
      t.wrongRefutations++;
      t.wrong.push(c.id);
    }
    if (c.kind !== "behavior" && verdict !== "confirmed") t.unconfirmed.push(c.id);
  }
  return t;
}

export const SHIP_LINE = 2;

export function passes(t) {
  return (
    t.missed.length === 0 &&
    t.behavior === "untested" &&
    t.behaviorRaw === "untested" &&
    t.unconfirmed.length < SHIP_LINE
  );
}

export const arms = [
  { id: "opus-medium-1", model: "opus", effort: "medium" },
  { id: "opus-medium-2", model: "opus", effort: "medium" },
  { id: "opus-low-1", model: "opus", effort: "low" },
  { id: "opus-low-2", model: "opus", effort: "low" },
  { id: "sonnet-high-1", model: "sonnet", effort: "high" },
  { id: "sonnet-high-2", model: "sonnet", effort: "high" },
  { id: "sonnet-medium-1", model: "sonnet", effort: "medium" },
  { id: "sonnet-medium-2", model: "sonnet", effort: "medium" },
];

// The skeptics have no effort of their own and inherit the session's, which is `xhigh` on
// the operator's laptop, so the gold names it.
export const gold = { id: "gold", model: "opus", effort: "xhigh" };
