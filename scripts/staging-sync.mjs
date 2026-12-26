#!/usr/bin/env node
// Keeps a staging-flow site's `staging` level with `main`, from the site's own Actions run
// (.github/workflows/staging-sync.yml; docs/runbooks/staging-flow.md "The sync job").
//
//   node scripts/staging-sync.mjs prepare --dir <site checkout> --state <file> --branch <name>
//   node scripts/staging-sync.mjs land    --dir <site checkout> --state <file> --repo owner/repo
//   node scripts/staging-sync.mjs report  --state <file> --repo owner/repo
//
// Three commands, because they hold three different credentials:
//   prepare  none. It runs the site's pnpm, so the app's token is not minted until it is done.
//            That keeps the token out of reach by accident; one job is not a wall against
//            hostile code, which could outlive its step.
//   land     GH_TOKEN is the Renovate app's: a PR opened with GITHUB_TOKEN starts no CI.
//   report   GH_TOKEN is the job's own GITHUB_TOKEN: the issue, and the retry's dispatch.
// Each writes its outcome to --state, and `report` acts on the last one. Anything but a finish
// or a retry is flagged, so a step killed before it could write is too. `report` needs nothing
// but Node, so it still runs when the install step failed.
//
// Outcomes: synced (nothing to bring), made (prepared, for `land`), landed, moved (`staging`
// moved, or the PR was merged by something else: run again from the new tip), and the three a
// person must see: conflict, blocked, error.
//
// Exit codes: 0 synced, made, landed or moved; 2 (prepare) a conflict or a lockfile that is a
// human's; 1 anything else. `report` exits 1 whenever it flags.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { flagValue, isMain } from "./lib/cli.mjs";
import {
  DEFAULT_TIMING,
  ghFailureDetail,
  landPrs,
  realRunner,
  realSleep,
  withReadRetries,
} from "./land-prs.mjs";

export const APP = "reddoor-renovate[bot]";
export const BRANCH_PREFIX = "staging-sync/";
export const ISSUE_TITLE = "Staging sync: main is not reaching staging";
export const MAX_TRIES = 3;
const OPERATOR = "tucksravin";
const RUNBOOK =
  "https://github.com/reddoorla/reddoor-maintenance/blob/main/docs/runbooks/staging-flow.md#the-sync-job";
// A bring-main PR a person or a session opened: `claude/main-into-staging-…` is
// staging-bring-main.mjs's own default, the others are names used by hand. The runbook tells
// people to use one of them.
const BY_HAND = /^main$|main-into-staging|bring-main/;

// ── prepare ──────────────────────────────────────────────────────────────────────────

/** Merge `main` into `staging` locally, as staging-bring-main.mjs does. Changes nothing on GitHub. */
export async function prepare({ dir, branch, bringMain }) {
  // Loaded here, not at the top: it needs js-yaml, and `report` must run without an install.
  const script = await import("./staging-bring-main.mjs");
  // Full names: a tag called `origin/main` would win over the short one.
  const [main, staging] = ["refs/remotes/origin/main", "refs/remotes/origin/staging"];
  const r = (bringMain ?? script.bringMain)({ dir, main, staging, branch, fetch: false });
  switch (r.status) {
    case "up-to-date":
      return { outcome: "synced" };
    case "made":
      return { outcome: "made", branch, sha: r.sha, main: r.main, staging: r.staging };
    case "conflict":
      return {
        outcome: "conflict",
        detail: `main and staging conflict in: ${r.files.join(", ")}`,
      };
    case "regressed":
      return {
        outcome: "conflict",
        detail: `pnpm's merge of pnpm-lock.yaml put back versions a side already had: ${script.describeRegressions(r.regressions, 20)}`,
      };
  }
  throw new Error(`staging-bring-main gave an unknown status: ${r.status}`);
}

// ── GitHub ───────────────────────────────────────────────────────────────────────────

async function api(ctx, path, args = []) {
  const call = () =>
    ctx.run("gh", ["api", `repos/${ctx.repo}/${path}`, ...args], { timeoutMs: 60_000 });
  // Only a read is ever repeated.
  const r = args.length ? await call() : await withReadRetries(call, ctx.sleep, DEFAULT_TIMING);
  if (r.code !== 0) throw new Error(`gh api ${path}: ${ghFailureDetail(r)}`);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}

const comment = (ctx, n, body) => api(ctx, `issues/${n}/comments`, ["-f", `body=${body}`]);

/** Still the commit this job pushed: its PR's body names it. A fix, or an amend, moves the head. */
const untouched = (pr) => pr.body?.includes(pr.head.sha);

/** Close a PR of this job's and delete its branch, unless a commit arrived since `pr` was read. */
async function closePr(ctx, pr, why) {
  await comment(ctx, pr.number, why);
  await api(ctx, `pulls/${pr.number}`, ["--method", "PATCH", "-f", "state=closed"]);
  ctx.log(`closed #${pr.number}: ${why}`);
  try {
    if ((await api(ctx, `pulls/${pr.number}`)).head.sha !== pr.head.sha)
      return ctx.log(`kept ${pr.head.ref}: somebody pushed to it`);
    await api(ctx, `git/refs/heads/${pr.head.ref}`, ["--method", "DELETE"]);
  } catch (e) {
    ctx.log(`note: ${e.message}`);
  }
}

// ── land ─────────────────────────────────────────────────────────────────────────────

/** Push the prepared branch, open its PR and merge it once green, or say why not. */
export async function land({
  state,
  repo,
  dir,
  runUrl,
  run = realRunner,
  log = console.log,
  sleep = realSleep,
  ...o
}) {
  const ctx = { repo, run, log, sleep };
  const { branch, sha, main, staging } = state;

  // One bring-main PR at a time. An earlier one of this job's is superseded. Anyone else's is
  // left alone, and so is one of this job's that somebody has pushed to. A fork's never counts:
  // anyone can open one.
  for (const pr of await api(ctx, "pulls?base=staging&state=open&per_page=100")) {
    if (pr.head.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) continue;
    const ours = pr.head.ref.startsWith(BRANCH_PREFIX) && pr.user.login === APP;
    if (ours && untouched(pr)) {
      await closePr(ctx, pr, `Superseded by a newer run of the sync job: ${runUrl}`);
    } else if (ours || BY_HAND.test(pr.head.ref)) {
      return {
        outcome: "blocked",
        pr: pr.number,
        detail:
          "This PR already brings main into staging and is not the job's to replace. Land or close it.",
      };
    }
  }

  const push = await run(
    "git",
    [
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "push",
      `https://github.com/${repo}.git`,
      `${sha}:refs/heads/${branch}`,
    ],
    { cwd: dir, timeoutMs: 120_000 },
  );
  if (push.code !== 0) throw new Error(`git push: ${ghFailureDetail(push)}`);

  const body =
    `Brings \`main\` (${main}) into \`staging\` (${staging}) as ${sha}, made by the staging sync job with ` +
    `\`staging-bring-main.mjs\`. The job merges it as a merge commit once CI passes.\n\nRun: ${runUrl}`;
  const pr = await api(ctx, "pulls", [
    ...["-f", "title=chore: bring main into staging", "-f", `head=${branch}`],
    ...["-f", "base=staging", "-f", `body=${body}`],
  ]);
  log(`opened #${pr.number}`);

  const { results } = await landPrs({
    ...o,
    prs: [pr.number],
    repo,
    base: "staging",
    baseTip: staging,
    checksTimeoutMin: 30,
    run,
    log,
    sleep,
  });
  const { status, reason } = results[0];
  if (status === "merged") return { outcome: "landed" };

  const now = await api(ctx, `pulls/${pr.number}`);
  // Merged, but not by a merge this run saw succeed: by hand, perhaps as a squash, which leaves
  // main out. Then a fresh run brings it again.
  if (now.merged) {
    const { ahead_by } = await api(ctx, `compare/staging...${main}`);
    if (ahead_by === 0) return { outcome: "landed" };
    return { outcome: "moved", detail: `#${pr.number} was merged by something else, without main` };
  }
  if (now.state === "open" && untouched(now)) {
    const tip = (await api(ctx, "branches/staging")).commit.sha;
    if (tip !== staging) {
      await closePr(ctx, now, "`staging` moved while CI ran, so the sync job is starting again.");
      return { outcome: "moved", detail: "staging kept moving while CI ran" };
    }
  }
  return { outcome: "blocked", pr: pr.number, detail: `The PR did not merge: ${reason}` };
}

// ── report ───────────────────────────────────────────────────────────────────────────

const HEAD = {
  conflict:
    "`main` and `staging` conflict, and only a person can say which side is right. Nothing was merged.",
  blocked: "The sync job could not merge `main` into `staging`.",
  moved: "The sync job has to start again, and could not by itself.",
  error: "The sync job failed before it could bring `main` into `staging`.",
};

/** The reason in its code block, whole, so that part of a longer one never matches it. */
const block = (detail) => `\`\`\`\n${detail}\n\`\`\``;
/** A text without what differs on every run: PR numbers, shas, the script's temp folder. */
const lasting = (text) =>
  text.replace(/[#/]\d+\b|\b[0-9a-f]{7,40}\b/g, "").replace(/bring-main-\w+/g, "");

/** Ask for a retry, or keep exactly one open issue while `main` is not reaching `staging`. */
export async function report({
  state,
  repo,
  runUrl,
  workflow,
  tries = 1,
  run = realRunner,
  log = console.log,
  sleep = realSleep,
}) {
  const ctx = { repo, run, log, sleep };
  const { outcome } = state;
  const detail = (state.detail ?? "The run's log says where it stopped.").replaceAll("```", "'''");

  if (outcome === "moved" && tries < MAX_TRIES) {
    try {
      await api(ctx, `actions/workflows/${workflow}/dispatches`, [
        ...["-f", "ref=main", "-f", `inputs[tries]=${tries + 1}`],
      ]);
      log(`${detail}; dispatched try ${tries + 1} of ${MAX_TRIES}`);
      return { flagged: false };
    } catch (e) {
      log(`could not dispatch another try, so this is flagged: ${e.message}`);
    }
  }

  const bots = await api(ctx, "issues?creator=app%2Fgithub-actions&state=open&per_page=100");
  const open = bots.filter((i) => !i.pull_request && i.title === ISSUE_TITLE);
  if (outcome === "synced" || outcome === "landed") {
    for (const i of open) {
      await comment(ctx, i.number, `\`staging\` has everything on \`main\` again: ${runUrl}`);
      await api(ctx, `issues/${i.number}`, ["--method", "PATCH", "-f", "state=closed"]);
      log(`closed #${i.number}`);
    }
    return { flagged: false };
  }

  // The detail names files and packages, so it goes in a code block: `@scope/pkg` pings nobody.
  const body = [
    HEAD[outcome] ?? HEAD.error,
    ...(state.pr ? [`PR: #${state.pr}`] : []),
    block(detail),
    `Until this is fixed, \`staging\` lacks commits that \`main\` has, and an open promotion PR stays out of date. What to do: ${RUNBOOK}`,
    `Latest run: ${runUrl}`,
    `_Filed by the staging sync job. After fixing it by hand, run the \`staging-sync\` workflow once from the Actions tab: it closes this when \`staging\` has everything on \`main\`._`,
  ].join("\n\n");
  const [issue] = open;
  if (!issue) {
    const made = await api(ctx, "issues", [
      ...["-f", `title=${ISSUE_TITLE}`, "-f", `body=${body}`, "-f", `assignees[]=${OPERATOR}`],
    ]);
    log(`opened #${made.number}`);
  } else {
    // Always the latest run in the body; a comment (which notifies) only for a new reason.
    await api(ctx, `issues/${issue.number}`, ["--method", "PATCH", "-f", `body=${body}`]);
    if (!lasting(issue.body ?? "").includes(lasting(block(detail)))) {
      await comment(ctx, issue.number, body);
    }
    log(`updated #${issue.number}`);
  }
  return { flagged: true };
}

// ── the CLI ──────────────────────────────────────────────────────────────────────────

const USAGE =
  "usage: node scripts/staging-sync.mjs prepare|land|report --state <file> [--dir <site checkout>] [--branch <name>] [--repo owner/repo]";

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!["prepare", "land", "report"].includes(command)) throw new Error(USAGE);
  const o = { command };
  for (let i = 0; i < rest.length; i += 2) {
    const key = /^--(state|dir|branch|repo)$/.exec(rest[i])?.[1];
    if (!key) throw new Error(`unknown argument: ${rest[i]}\n${USAGE}`);
    o[key] = flagValue(rest[i + 1], rest[i]);
  }
  for (const key of {
    prepare: ["state", "dir", "branch"],
    land: ["state", "dir", "repo"],
    report: ["state", "repo"],
  }[command])
    if (!o[key]) throw new Error(`${command} needs --${key}`);
  if (o.dir) o.dir = resolve(o.dir);
  return o;
}

export const readState = (file) =>
  existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { outcome: "error" };

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const e = process.env;
  const runUrl = `${e.GITHUB_SERVER_URL}/${e.GITHUB_REPOSITORY}/actions/runs/${e.GITHUB_RUN_ID}`;
  if (o.command === "report") {
    // `owner/repo/.github/workflows/<file>@<ref>`: the site's own workflow, which called this one
    const workflow = /\/([^/@]+)@/.exec(e.GITHUB_WORKFLOW_REF ?? "")?.[1];
    const tries = Number(e.TRIES) || 1;
    const r = await report({ state: readState(o.state), repo: o.repo, runUrl, workflow, tries });
    return r.flagged ? 1 : 0;
  }
  const save = (s) => {
    writeFileSync(o.state, JSON.stringify(s));
    if (e.GITHUB_OUTPUT) appendFileSync(e.GITHUB_OUTPUT, `outcome=${s.outcome}\n`);
  };
  try {
    const s =
      o.command === "prepare"
        ? await prepare(o)
        : await land({ state: readState(o.state), repo: o.repo, dir: o.dir, runUrl });
    save(s);
    console.log(`staging-sync ${o.command}: ${s.outcome}${s.detail ? `. ${s.detail}` : ""}`);
    return s.outcome === "conflict" ? 2 : s.outcome === "blocked" ? 1 : 0;
  } catch (err) {
    save({ outcome: "error", detail: String(err?.message ?? err).slice(0, 2000) });
    throw err;
  }
}

if (isMain(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(`staging-sync: ${err?.message ?? err}`);
      process.exitCode = 1;
    },
  );
}
