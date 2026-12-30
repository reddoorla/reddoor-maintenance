import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stepEnv, stepRunScript } from "../build/_helpers/workflow-source.js";

// The staging-flow template every fleet repo copies to .github/workflows/main-gate.yml.
// The test runs its `run:` block byte for byte, with `gh` and `sleep` faked, so the
// gate GitHub runs is the gate tested here.
const TEMPLATE = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../docs/runbooks/staging-flow/main-gate.yml",
);
const STEP = "Only staging, or a Renovate patch or minor, may merge into main";
const BOT = "reddoor-renovate[bot]";
const BRANCH = "renovate/main-npm-vite-vulnerability";
const BASE = "1111111111111111111111111111111111111111";
const HEAD = "2222222222222222222222222222222222222222";

const created = `branch_creation ${BOT} ${HEAD}`;
const PASS = `main-gate: ${BOT} patch or minor on ${BRANCH}.`;
const UNREAD = `main-gate: could not read who pushed to ${BRANCH}.`;

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/**
 * Run the gate on a fast-track Renovate PR whose head is HEAD and whose every
 * other check passes. `feed[i]` is what the activity feed answers on read i+1
 * (newest first, `<type> <actor> <after>` per line, "" for nothing); the last
 * answer repeats. That is the 2026-10-21 race on
 * reddoorla/la-homelessness-initiative#65: the feed listed nothing 22 to 24
 * seconds after Renovate created the branch.
 */
/**
 * How one read fails before it answers: the first `times` calls exit 1 (or
 * `code`) with `stderr` (what `gh api` prints on an HTTP error), and later calls answer.
 * `times: Infinity` never answers.
 */
type Failure = { times: number; stderr: string; stdout?: string; code?: number };
type Read = "commits" | "activity" | "files" | "labels" | "events";

function runGate(
  feed: string[],
  opts: { fail?: Partial<Record<Read, Failure>>; labels?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "main-gate-"));
  roots.push(dir);
  const log = join(dir, "calls.log");
  const reads = join(dir, "activity-reads");
  feed.forEach((answer, i) => writeFileSync(join(dir, `feed-${i + 1}`), answer));
  writeFileSync(join(dir, "labels"), opts.labels ?? "fast-track\n");
  for (const [read, f] of Object.entries(opts.fail ?? {})) {
    writeFileSync(join(dir, `fail-${read}-times`), String(f.times === Infinity ? 1e9 : f.times));
    writeFileSync(join(dir, `fail-${read}-stderr`), f.stderr);
    writeFileSync(join(dir, `fail-${read}-code`), String(f.code ?? 1));
    if (f.stdout !== undefined) writeFileSync(join(dir, `fail-${read}-stdout`), f.stdout);
  }
  const stub = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  stub("sleep", `printf 'sleep %s\\n' "$1" >> "${log}"`);
  // gh applies --jq itself, so the fake answers with what the --jq would print.
  stub(
    "gh",
    `path=""
for a in "$@"; do case "$a" in repos/*) path="$a" ;; esac; done
case "$path" in
  */pulls/*/commits) read=commits ;;
  */activity\\?*) read=activity ;;
  */pulls/*/files) read=files ;;
  */issues/*/labels) read=labels ;;
  */issues/*/events) read=events ;;
  *) read=other ;;
esac
printf 'gh %s\\n' "$read" >> "${log}"
if [ -f "${dir}/fail-$read-times" ]; then
  c=$(( $(cat "${dir}/fail-$read-count" 2>/dev/null || echo 0) + 1 ))
  echo "$c" > "${dir}/fail-$read-count"
  if [ "$c" -le "$(cat "${dir}/fail-$read-times")" ]; then
    [ -f "${dir}/fail-$read-stdout" ] && cat "${dir}/fail-$read-stdout"
    cat "${dir}/fail-$read-stderr" >&2
    exit "$(cat "${dir}/fail-$read-code")"
  fi
fi
case "$path" in
  */pulls/*/commits) echo "abc1234 ${BOT} web-flow true" ;;
  */activity\\?*)
    n=$(( $(cat "${reads}" 2>/dev/null || echo 0) + 1 ))
    echo "$n" > "${reads}"
    printf 'gh activity read %s\\n' "$n" >> "${log}"
    i=$(( n < ${feed.length} ? n : ${feed.length} ))
    [ -s "${dir}/feed-$i" ] && cat "${dir}/feed-$i" && echo
    ;;
  */pulls/*/files) printf 'package.json\\npnpm-lock.yaml\\n' ;;
  */issues/*/labels) exec cat "${dir}/labels" ;;
  */issues/*/events) echo "${BOT}" ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
exit 0`,
  );
  const script = join(dir, "step.sh");
  writeFileSync(script, stepRunScript(readFileSync(TEMPLATE, "utf-8"), STEP));
  const r = spawnSync("bash", ["--noprofile", "--norc", script], {
    encoding: "utf-8",
    timeout: 20_000,
    env: {
      PATH: `${dir}:/usr/bin:/bin`,
      GH_TOKEN: "x",
      REPO: "reddoorla/la-homelessness-initiative",
      PR: "65",
      HEAD_REF: BRANCH,
      HEAD_SHA: HEAD,
      HEAD_REPO: "reddoorla/la-homelessness-initiative",
      AUTHOR: BOT,
    },
  });
  const calls = existsSync(log)
    ? readFileSync(log, "utf-8").trim().split("\n").filter(Boolean)
    : [];
  return {
    code: r.status,
    out: r.stdout + r.stderr,
    reads: calls.filter((c) => c.startsWith("gh activity read")).length,
    calls: (read: Read) => calls.filter((c) => c === `gh ${read}`).length,
    slept: calls
      .filter((c) => c.startsWith("sleep "))
      .reduce((sum, c) => sum + Number(c.slice(6)), 0),
  };
}

describe("main-gate — reading who pushed to a fresh Renovate branch", () => {
  it("passes when the first read reaches the head, without waiting", () => {
    const r = runGate([created]);
    expect(r.out).toContain(PASS);
    expect(r.code).toBe(0);
    expect(r.reads).toBe(1);
    expect(r.slept).toBe(0);
  });

  it("passes when the feed is empty for three reads and then reaches the head", () => {
    const r = runGate(["", "", "", created]);
    expect(r.out).toContain(PASS);
    expect(r.code).toBe(0);
    expect(r.reads).toBe(4);
    expect(r.slept).toBe(2 + 4 + 8);
  });

  it("still fails closed when the feed never lists the branch: six reads, 60 s", () => {
    const r = runGate([""]);
    expect(r.out).toContain(UNREAD);
    expect(r.code).toBe(1);
    expect(r.reads).toBe(6);
    expect(r.slept).toBe(60);
  });

  it("does not trust a feed that lists the creation but not the stranger's push to the head", () => {
    // Renovate created the branch at BASE; someone else pushed HEAD (bot as
    // author, signed by GitHub) before Renovate opened the PR. A lagging feed
    // shows the creation alone first.
    const partial = `branch_creation ${BOT} ${BASE}`;
    const full = `push someone-else ${HEAD}\n${partial}`;
    const r = runGate(["", partial, partial, full]);
    expect(r.reads).toBe(4);
    expect(r.out).toContain("was also pushed to by: someone-else");
    expect(r.code).toBe(1);
  });

  it("still fails closed when the feed reaches the head but never lists the creation", () => {
    const r = runGate([`push ${BOT} ${HEAD}`]);
    expect(r.out).toContain(UNREAD);
    expect(r.code).toBe(1);
    expect(r.reads).toBe(6);
  });

  it("still fails a branch someone else created", () => {
    const r = runGate([`push ${BOT} ${HEAD}\nbranch_creation someone-else ${BASE}`]);
    expect(r.out).toContain("was also pushed to by: someone-else");
    expect(r.code).toBe(1);
  });

  it("reads back only to the latest creation, because Renovate reuses branch names", () => {
    const r = runGate([
      `${created}\npush someone-else ${BASE}\nbranch_creation someone-else ${BASE}`,
    ]);
    expect(r.out).toContain(PASS);
    expect(r.code).toBe(0);
  });

  it("reads a reused branch's long history without dying of SIGPIPE", () => {
    // About 1.2 MB behind the latest creation: an awk that stops there must not
    // kill its writer under pipefail. `printf | awk` died here from somewhere
    // between 180 KB and 600 KB (measured 2026-10-21).
    const old = Array.from({ length: 20_000 }, () => `push someone-else ${BASE}`).join("\n");
    const r = runGate([`${created}\n${old}`]);
    expect(r.out).toContain(PASS);
    expect(r.code).toBe(0);
  });

  it("takes HEAD_SHA from the PR's head commit", () => {
    // The tests above inject HEAD_SHA; this pins where the workflow gets it.
    const env = stepEnv(readFileSync(TEMPLATE, "utf-8"), STEP);
    expect(env["HEAD_SHA"]).toBe("${{ github.event.pull_request.head.sha }}");
  });
});

// reddoorla/reddoor-maintenance#1624. Every `gh api` read in the gate goes
// through one helper: a failed read names itself and its HTTP status in an
// ::error:: line, and a 5xx, a 429, a rate-limit 403 or an answer with no
// HTTP status is read again after 2, 8 and 30 s (four tries, 40 s).
const READS: [Read, string][] = [
  ["commits", "the commits of #65"],
  ["activity", `the activity feed on ${BRANCH}`],
  ["files", "the files of #65"],
  ["labels", "the labels of #65"],
  ["events", "the label events of #65"],
];
const E502 = "gh: Server Error (HTTP 502)\n";

describe("main-gate — a failed read says which read and why", () => {
  for (const [read, name] of READS) {
    it(`names the ${read} read and its HTTP status when it keeps answering 502`, () => {
      const r = runGate([created], { fail: { [read]: { times: Infinity, stderr: E502 } } });
      expect(r.out).toContain(
        `::error::main-gate: could not read ${name}: HTTP 502 after 4 tries.`,
      );
      expect(r.code).toBe(1);
      expect(r.calls(read)).toBe(4);
      expect(r.slept).toBe(2 + 8 + 30);
    });

    it(`passes when the ${read} read answers 502 three times and then answers`, () => {
      const r = runGate([created], { fail: { [read]: { times: 3, stderr: E502 } } });
      expect(r.out).toContain(PASS);
      expect(r.code).toBe(0);
      expect(r.calls(read)).toBe(4);
    });
  }

  it("does not retry a 404, and names it", () => {
    const r = runGate([created], {
      fail: { files: { times: Infinity, stderr: "gh: Not Found (HTTP 404)\n" } },
    });
    expect(r.out).toContain(
      "::error::main-gate: could not read the files of #65: HTTP 404 after 1 try.",
    );
    expect(r.code).toBe(1);
    expect(r.calls("files")).toBe(1);
    expect(r.slept).toBe(0);
  });

  it("retries a rate-limit 403, but not a plain 403", () => {
    const limited = runGate([created], {
      fail: {
        labels: {
          times: 1,
          stderr: "gh: API rate limit exceeded for installation ID 1. (HTTP 403)\n",
        },
      },
    });
    expect(limited.out).toContain(PASS);
    expect(limited.calls("labels")).toBe(2);

    const denied = runGate([created], {
      fail: {
        labels: {
          times: Infinity,
          stderr: "gh: Resource not accessible by integration (HTTP 403)\n",
        },
      },
    });
    expect(denied.out).toContain(
      "::error::main-gate: could not read the labels of #65: HTTP 403 after 1 try.",
    );
    expect(denied.calls("labels")).toBe(1);
  });

  it("retries a 429, and a connection reset, which has no HTTP status", () => {
    const r429 = runGate([created], {
      fail: { commits: { times: 2, stderr: "gh: Too Many Requests (HTTP 429)\n" } },
    });
    expect(r429.out).toContain(PASS);
    expect(r429.calls("commits")).toBe(3);

    const reset = runGate([created], {
      fail: { events: { times: Infinity, stderr: "read tcp: connection reset by peer\n" } },
    });
    expect(reset.out).toContain(
      "::error::main-gate: could not read the label events of #65: no HTTP status after 4 tries.",
    );
    expect(reset.calls("events")).toBe(4);
  });

  it("says what gh said", () => {
    const r = runGate([created], { fail: { commits: { times: Infinity, stderr: E502 } } });
    expect(r.out).toContain("gh said: gh: Server Error (HTTP 502)");
  });

  it("names a body-less 504, and retries it", () => {
    const r = runGate([created], {
      fail: { labels: { times: Infinity, stderr: "gh: HTTP 504\n" } },
    });
    expect(r.out).toContain(
      "::error::main-gate: could not read the labels of #65: HTTP 504 after 4 tries.",
    );
    expect(r.code).toBe(1);
    expect(r.calls("labels")).toBe(4);
    expect(r.slept).toBe(2 + 8 + 30);
  });

  it("retries a secondary rate limit on a 403, whatever the case of the wording", () => {
    for (const msg of [
      "gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)\n",
      "gh: You have exceeded a Secondary Rate Limit. (HTTP 403)\n",
    ]) {
      const r = runGate([created], { fail: { labels: { times: 1, stderr: msg } } });
      expect(r.out, msg).toContain(PASS);
      expect(r.calls("labels"), msg).toBe(2);
    }
  });

  // gh 2.89.0's own words, read on 2026-12-30.
  it.each([
    [
      "a refused connection",
      'Get "https://api.github.com/repos/o/r": proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused\n',
    ],
    ["a dropped connection", 'Get "https://api.github.com/repos/o/r": unexpected EOF\n'],
    [
      "an unreachable host",
      "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n",
    ],
    ["a body cut short", "unexpected EOF\n"],
    ["a stream reset", "stream error: stream ID 1; INTERNAL_ERROR; received from peer\n"],
    // A 5xx or 429 whose body is HTML or empty: gh parses it for --jq first, and
    // prints this in place of the status.
    ["an HTML error page", "invalid character '<' looking for beginning of value\n"],
    ["an empty error body", "unexpected end of JSON input\n"],
    ["a slow body", "context deadline exceeded (Client.Timeout or context cancellation)\n"],
  ])("reads again after %s", (_name, stderr) => {
    const r = runGate([created], { fail: { files: { times: 1, stderr } } });
    expect(r.out).toContain(PASS);
    expect(r.calls("files")).toBe(2);
  });

  it.each([
    ["a jq error", 'tonumber cannot be applied to "abc": invalid number\n', 1],
    [
      "a jq program that does not parse",
      "failed to parse jq expression (line 1, column 21)\n    .[] | .[0\n             ^  unexpected EOF\n",
      1,
    ],
    [
      "a missing sign-in",
      "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable\n",
      4,
    ],
  ])("does not read again after %s, and quotes gh", (_name, stderr, code) => {
    const r = runGate([created], { fail: { files: { times: Infinity, stderr, code } } });
    expect(r.out).toContain(
      "::error::main-gate: could not read the files of #65: no HTTP status after 1 try.",
    );
    expect(r.out).toContain(`gh said: ${stderr.split("\n")[0]}`);
    expect(r.code).toBe(1);
    expect(r.calls("files")).toBe(1);
    expect(r.slept).toBe(0);
  });

  it("passes when the activity read answers on its fourth try inside the lag loop", () => {
    const r = runGate(["", created], { fail: { activity: { times: 3, stderr: E502 } } });
    expect(r.out).toContain(PASS);
    expect(r.code).toBe(0);
    expect(r.calls("activity")).toBe(5);
    expect(r.reads).toBe(2);
    expect(r.slept).toBe(2 + 8 + 30 + 2);
  });

  it("fails when the events read prints the bot and then exits 1", () => {
    // Real gh writes the error body to stdout, so `out=` is set by the failed read too.
    // The gate must not read $out before it has checked the exit status.
    const r = runGate([created], {
      fail: {
        events: { times: Infinity, stderr: "gh: Not Found (HTTP 404)\n", stdout: `${BOT}\n` },
      },
    });
    expect(r.out).not.toContain(PASS);
    expect(r.out).toContain(
      "::error::main-gate: could not read the label events of #65: HTTP 404 after 1 try.",
    );
    expect(r.code).toBe(1);
    expect(r.calls("events")).toBe(1);
  });
});

describe("main-gate — the label check", () => {
  it("reads a long label list without dying of SIGPIPE", () => {
    // `gh api … | grep -qxF` stops reading at the first match; under pipefail
    // the writer still writing dies of SIGPIPE and the `if !` reads that as no
    // label. The labels read is unpaginated (30 at most), so no real answer is
    // this long: this guards the pattern, as the activity-feed case does, not a
    // failure seen live.
    const filler = Array.from({ length: 40_000 }, (_, i) => `label-${i}-xxxxxxxxxxxxxxxxxx`).join(
      "\n",
    );
    const r = runGate([created], { labels: `fast-track\n${filler}\n` });
    expect(r.out).toContain(PASS);
    expect(r.code).toBe(0);
  });

  it("still fails a PR without the label", () => {
    const r = runGate([created], { labels: "dependencies\n" });
    expect(r.out).toContain(
      "::error::main-gate: renovate/main-npm-vite-vulnerability has no 'fast-track' label",
    );
    expect(r.code).toBe(1);
  });
});
