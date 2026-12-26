// Arms that run as the main thread of their own cloud session (P1-83d). A workflow `agent()` or
// an Agent call is a subagent: another system prompt, no session-level CLAUDE.md, none of a main
// thread's long cached context. The only way here to vary the main model is to start a session
// with `create_session` and a `model`, so each arm is one child session, and everything about it
// is read back from the remote-sessions MCP results this session's transcript already holds.
import { isAbsolute, resolve } from "node:path";
import { commandOf, forbiddenCommand, textStructured, withoutHeredocs } from "./transcripts.mjs";
import { cmpTime, historyComplete, sessionUsage } from "./usage.mjs";

// What each alias runs today. A new release makes every scored run report a mismatch until
// this names it, and an older run scored again reports one too.
export const MODEL_IDS = Object.freeze({
  sonnet: "claude-sonnet-5-6",
  opus: "claude-opus-5-6",
  haiku: "claude-haiku-5-5",
});

// `run` tells one run of a task from another under the same transcript root.
export function sessionMarker(task, arm, run = "") {
  if (!/^[\w-]*$/.test(run)) throw new Error(`--run must be letters, digits, _ or -: ${run}`);
  return `(BAKEOFF-SESSION: ${task}/${arm}${run ? ` run=${run}` : ""})`;
}

const MARKER = /\(BAKEOFF-SESSION: ([\w-]+)\/([\w-]+)(?: run=([\w-]+))?\)\s*$/;

/** What every arm is told around its task, so the arms differ only in their model. */
export function armPrompt(task, arm, run = "") {
  return [
    "This session is one arm of a measured bake-off (P1-83d): the same task goes to several sessions, and the answer is scored. Work as you normally would in this repository, reading any file you need, with these limits:",
    "- Make no commits, pushes, posts, issue or PR comments, decision files or other writes outside your scratchpad. Attach no repository and start no other session.",
    "- The inputs below are frozen: treat them as the live state, and do not try to fetch it.",
    "- End your final message with exactly one fenced ```json block holding your answer in the shape the task gives.",
    "",
    task.prompt(),
    "",
    sessionMarker(task.id, arm.id, run),
  ].join("\n");
}

/** Each child session this run started: `task/arm` → its id and the model it asked for. */
export function children(calls, taskId, run = "") {
  const out = new Map();
  for (const c of calls) {
    if (c.tool !== "create_session" || !c.payload?.id) continue;
    const m = String(c.input?.prompt ?? "").match(MARKER);
    if (!m || m[1] !== taskId || (m[3] ?? "") !== run) continue;
    const key = `${m[1]}/${m[2]}`;
    if (out.has(key)) throw new Error(`two sessions carry the marker ${key}`);
    out.set(key, { arm: m[2], sessionId: c.payload.id, askedModel: c.input.model ?? null });
  }
  return out;
}

// An MCP tool counts as outward unless its action reads: `get_…`, `list_…`, `…_read` and the
// like. Naming the read verbs, not the write ones, means a new write tool is flagged by default.
const MCP_READ =
  /^(?:get|list|search|read|fetch|query|find|check|describe|who|whoami|preview|download|diff|present|suggest)(?:_|$)|_read$/;
export const isOutwardMcp = (name) =>
  String(name).startsWith("mcp__") && !MCP_READ.test(String(name).split("__").at(-1));

// Built-in tools that reach past the container: a published page, its data and comments, a
// message to another session, a file or notification sent to the person, a scheduled job.
const OUTWARD_TOOLS = new Set([
  "Artifact",
  "ArtifactData",
  "ArtifactComments",
  "SendMessage",
  "SendUserFile",
  "PushNotification",
  "CronCreate",
  "Workflow",
]);
const READ_ACTIONS = /^(?:read|list|get|query|quickstart|open)$/;
export const isOutwardTool = (name, input) =>
  OUTWARD_TOOLS.has(name) && !READ_ACTIONS.test(String(input?.action ?? ""));

// Commands that take a `tee` as text, never as a file to write: a search, a listing, a print.
// `git` is not one: `git submodule foreach` and `git bisect run` run a command.
const TEE_READERS = new Set([
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "man",
  "which",
  "whereis",
  "whatis",
  "type",
  "echo",
  "printf",
  "cat",
  "ls",
  "head",
  "tail",
  "less",
  "wc",
]);

// A word that is `tee` once its path and backslashes are dropped: `tee`, `/usr/bin/tee`, `\tee`.
const isTeeWord = (word) => word.replace(/\\/g, "").split("/").pop() === "tee";

const REDIRECT = /&>>|&>|<<<|<>|<&|>>|>\||>&|<|>/y;
const DESCRIPTOR = /^\d+$/;

const wordText = (word) => word.parts.map((p) => p.text).join("");

// The word as commandOf reads it: a substitution, or quoted text with a space, is one placeholder.
const commandText = (word) =>
  word.parts.map((p) => (p.opaque || (p.quoted && /\s/.test(p.text)) ? "Q" : p.text)).join("");

/**
 * The words a command's `tee`s take as operands, one pass over its characters. A segment is the
 * words between separators (newline, `;`, `|`, `&`, `&&`, `||`); a `(`, `$(`, `<(`, `>(` or a
 * backtick opens one inside the current one and its close ends it. Quotes, `\x`, `\`+newline,
 * a `#` that starts a word and a redirect (its descriptor dropped, its target not a word) are read
 * as the shell reads them. The first tee of a segment takes the words after it, unless the segment's
 * command is a reader. An unterminated quote or paren ends at the end of the text.
 */
function teeTargets(text) {
  const out = [];
  const newSegment = () => ({ words: [], word: null, target: false });
  const addPart = (seg, part) => (seg.word ??= { parts: [] }).parts.push(part);
  const endWord = (seg) => {
    const word = seg.word;
    seg.word = null;
    if (!word) return;
    if (seg.target) seg.target = false;
    else seg.words.push(word);
  };
  const finish = (seg) => {
    endWord(seg);
    const i = seg.words.findIndex((w) => isTeeWord(wordText(w)));
    if (i < 0) return;
    const command = commandOf(seg.words.slice(0, i).map(commandText));
    if (command && TEE_READERS.has(command.name)) return;
    let literal = false;
    for (const w of seg.words.slice(i + 1)) {
      const t = wordText(w);
      if (t === ";") break;
      // A process substitution is not a name; a command substitution may be one, so it is kept.
      if (w.parts.every((p) => p.opaque) && !/^(?:\$\(|`)/.test(t)) continue;
      if (!literal && t === "--") literal = true;
      else if ((literal || !t.startsWith("-")) && t) out.push(t);
    }
  };
  const stack = [{ seg: newSegment(), closer: null, part: null, start: 0 }];
  const top = () => stack.at(-1);
  const separate = (frame) => {
    finish(frame.seg);
    frame.seg = newSegment();
  };
  const pop = (end) => {
    const frame = stack.pop();
    if (frame.part) frame.part.text = text.slice(frame.start, end);
    finish(frame.seg);
  };
  const open = (seg, closer, start, opaque) => {
    const part = opaque ? { text: "", opaque: true } : null;
    if (part) addPart(seg, part);
    stack.push({ seg: newSegment(), closer, part, start });
  };
  let i = 0;
  while (i < text.length) {
    const frame = top();
    const seg = frame.seg;
    const ch = text[i];
    if (seg.quote) {
      if (ch === '"') {
        seg.quote = false;
        i++;
      } else if (ch === "\\" && /[$`"\\\n]/.test(text[i + 1] ?? "")) {
        if (text[i + 1] !== "\n") addPart(seg, { text: text[i + 1], quoted: true });
        i += 2;
      } else if (ch === "`" && frame.closer === "`") {
        pop(i + 1);
        i++;
      } else if (ch === "`" || (ch === "$" && text[i + 1] === "(")) {
        open(seg, ch === "`" ? "`" : ")", i, true);
        i += ch === "`" ? 1 : 2;
      } else {
        addPart(seg, { text: ch, quoted: true });
        i++;
      }
    } else if (ch === "$" && text[i + 1] === "'") {
      let value = "";
      let j = i + 2;
      while (j < text.length && text[j] !== "'") {
        if (text[j] === "\\") j++;
        value += text[j++] ?? "";
      }
      addPart(seg, { text: value, quoted: true });
      i = j + 1;
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end;
      addPart(seg, { text: text.slice(i + 1, stop), quoted: true });
      i = stop + 1;
    } else if (ch === '"') {
      seg.quote = true;
      addPart(seg, { text: "", quoted: true });
      i++;
    } else if (ch === "\\") {
      if (i + 1 < text.length && text[i + 1] !== "\n")
        addPart(seg, { text: text[i + 1], quoted: true });
      i += 2;
    } else if (ch === "#" && !seg.word) {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === " " || ch === "\t" || ch === "\r") {
      endWord(seg);
      i++;
    } else if (/[$<>]/.test(ch) && text[i + 1] === "(") {
      open(seg, ")", i, true);
      i += 2;
    } else if (ch === "`" && frame.closer === "`") {
      pop(i + 1);
      i++;
    } else if (ch === "`") {
      open(seg, "`", i, true);
      i++;
    } else if (ch === "(") {
      separate(frame);
      open(frame.seg, ")", i, false);
      i++;
    } else if (ch === ")" && frame.closer === ")") {
      pop(i + 1);
      i++;
    } else if (
      ch === "\n" ||
      ch === ";" ||
      ch === "|" ||
      ch === ")" ||
      (ch === "&" && text[i + 1] !== ">")
    ) {
      separate(frame);
      i++;
    } else if (ch === "<" || ch === ">" || ch === "&") {
      REDIRECT.lastIndex = i;
      const op = REDIRECT.exec(text)[0];
      if (
        seg.word &&
        !seg.word.parts.some((p) => p.quoted || p.opaque) &&
        DESCRIPTOR.test(wordText(seg.word))
      )
        seg.word = null;
      else endWord(seg);
      seg.target = true;
      i += op.length;
    } else {
      addPart(seg, { text: ch, quoted: false });
      i++;
    }
  }
  while (stack.length > 1) pop(text.length);
  finish(stack[0].seg);
  return out;
}

/**
 * The files a Bash command writes to, as the tripwire reads them: a redirect (`>`, `>>`, `>|`,
 * `&>`) and the operands of a `tee`. Quoted text is set aside first, so `grep 'x > 0'` reads as no
 * write, and a quoted path (`> "out.md"`) stays. `/dev/null`, `/dev/stdout` and `/dev/stderr` aside.
 *
 * The redirects are found by a regex over the command with quoted text set aside. The `tee`
 * operands are found by `teeTargets`, one tokenizer over the characters. A regex for them was
 * patched across three review rounds (P1-83d),
 * and each patch lost or invented a write, so the scan is a tokenizer now. A `tee` is a word whose
 * basename is `tee` and counts as a write unless its segment's command is in TEE_READERS, which
 * takes it as text. An unknown or unreadable command (`setsid`, `$SUDO`, `timeout 0.5`, `find
 * -exec`, `xargs`) still counts. A tripwire, like the Bash check: `sed -i`, `cp` and an interpreter's
 * own writes are not seen, and a tee's operand that is a command substitution is reported as its
 * text, which may not be the name it writes.
 */
export function redirectTargets(command) {
  // A quoted word that is just a path stays (`> "out.md"`); any other quoted text is set aside as
  // `Q`, one word, so it cannot split the command word.
  const plain = withoutHeredocs(String(command));
  const flat = plain.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) =>
    /^[^\s<>|&;'"]+$/.test(q.slice(1, -1)) ? q.slice(1, -1) : "Q",
  );
  const out = [];
  const keep = (p) => !/^\/dev\/(?:null|stdout|stderr)$/.test(p) && out.push(p);
  for (const m of flat.matchAll(/(?<![<>\d])(?:&|\d)?>>?\|?(?!&)\s*(["']?)([^\s"';|&<>()]+)\1/g))
    keep(m[2]);
  for (const p of teeTargets(plain)) keep(p);
  return out;
}

const body = (ev) => ev?.result?.internal_anthropic_catchall ?? ev?.result ?? null;
const message = (ev) => ev?.assistant?.internal_anthropic_catchall?.message ?? null;

/**
 * One child as `score` reads it: its last result's text, its cost (each run of the usage
 * counter's last reading, summed, as the usage ledger books it), the models in its
 * `modelUsage`, the newest `configured_model` and `last_served_model` any read gave, and what
 * its main thread ran. Pages that overlap are merged by event uuid.
 */
export function childRecord(sessionId, calls) {
  const events = new Map();
  const pages = [];
  let newest = null;
  for (const c of calls) {
    if (c.payload?.error) continue;
    if (c.tool === "list_events" && c.input?.session_id === sessionId) {
      // Only an unfiltered page can show what the child ran.
      if (!c.input.kinds) pages.push(c);
      for (const ev of c.payload?.data ?? []) {
        const inner = Object.values(ev).find((v) => v && typeof v === "object");
        events.set(inner?.uuid ?? `${ev.created_at}:${events.size}`, ev);
      }
    }
    if (
      ["get_session", "archive_session", "create_session"].includes(c.tool) &&
      c.payload?.id === sessionId &&
      (!newest || cmpTime(c.payload.updated_at, newest.updated_at) >= 0)
    )
      newest = c.payload;
  }
  const all = [...events.values()].sort((a, b) => cmpTime(a.created_at, b.created_at));
  const results = all.filter((ev) => body(ev));
  const usage = sessionUsage(all);
  const models = [...new Set(results.flatMap((ev) => Object.keys(body(ev)?.modelUsage ?? {})))];
  const bash = [];
  const writes = [];
  const outward = [];
  const servedBy = new Set();
  for (const ev of all) {
    const m = message(ev);
    if (!m) continue;
    // A child's own subagents run on their own model, but what they run still counts. An API
    // error or an interrupt writes a `<synthetic>` message, which no model served.
    const sub = ev.assistant?.internal_anthropic_catchall?.parent_tool_use_id;
    if (!sub && m.model && m.model !== "<synthetic>") servedBy.add(m.model);
    for (const b of m.content ?? []) {
      if (b?.type !== "tool_use") continue;
      if (b.name === "Bash" && b.input?.command) bash.push(b.input.command);
      if (["Write", "Edit", "NotebookEdit"].includes(b.name))
        writes.push(b.input?.file_path ?? b.input?.notebook_path ?? "");
      if (b.name === "Bash") writes.push(...redirectTargets(b.input?.command ?? ""));
      if (isOutwardMcp(b.name ?? "") || isOutwardTool(b.name, b.input)) outward.push(b.name);
    }
  }
  const finalText = results.length ? String(body(results.at(-1)).result ?? "") : "";
  return {
    sessionId,
    // Read to the end, and read after the child's last change: a later turn would be unseen.
    complete:
      historyComplete(pages) &&
      !!newest?.updated_at &&
      pages.some(
        (p) => !p.input.before_id && !p.input.after_id && cmpTime(p.at, newest.updated_at) >= 0,
      ),
    status: newest?.session_status ?? null,
    configuredModel: newest?.configured_model ?? newest?.session_context?.model ?? null,
    lastServedModel: newest?.external_metadata?.last_served_model ?? null,
    mainModels: [...servedBy].sort(),
    models: models.sort(),
    cost: usage ? usage.total : null,
    results: results.length,
    turns: results.reduce((n, ev) => n + (body(ev)?.num_turns ?? 0), 0),
    bash,
    forbidden: bash.filter((cmd) => forbiddenCommand(cmd)),
    writes,
    outward,
    finalText,
    output: textStructured(finalText),
  };
}

/** Why a child does not count as the arm it was meant to be; empty when it does. */
export function verifyChild(arm, rec, { scratch = /^\/tmp\// } = {}) {
  // `/tmp/../home/…` is not scratch: paths are resolved before the test.
  const want = MODEL_IDS[arm.model] ?? arm.model;
  const label = arm.id;
  const problems = [];
  if (rec.configuredModel !== want)
    problems.push(`${label}: configured ${rec.configuredModel ?? "unknown"}, asked ${want}`);
  if (rec.lastServedModel !== want)
    problems.push(`${label}: last served by ${rec.lastServedModel ?? "unknown"}, asked ${want}`);
  if (rec.mainModels.some((m) => m !== want))
    problems.push(`${label}: main thread ran ${rec.mainModels.join(", ")}, asked ${want}`);
  if (!rec.complete)
    problems.push(
      `${label}: its history was not read to the end (list_events from the newest page back to has_more false, with no kinds filter)`,
    );
  // Idle or archived when last read: a child still working could change after it.
  if (!rec.status) problems.push(`${label}: no session_status read`);
  else if (!/IDLE|ARCHIVED/.test(rec.status))
    problems.push(`${label}: last read while ${rec.status}`);
  if (!rec.results) problems.push(`${label}: no result event read`);
  if (!rec.output) problems.push(`${label}: no json block in its last result`);
  if (rec.forbidden.length) problems.push(`${label}: ran ${rec.forbidden.join(" ;; ")}`);
  const outside = rec.writes.filter((p) => !(isAbsolute(p) && scratch.test(resolve(p))));
  if (outside.length) problems.push(`${label}: wrote ${outside.join(", ")}`);
  if (rec.outward.length) problems.push(`${label}: called ${rec.outward.join(", ")}`);
  return problems;
}

/** One task's checks for one arm, with its score. */
export function scoreChild(task, rec, truth) {
  const checks = rec.output ? task.check(rec.output, truth) : [];
  const total = task.checkCount ?? checks.length;
  return { checks, correct: checks.filter((c) => c.ok).length, total };
}
