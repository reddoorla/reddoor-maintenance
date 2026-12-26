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
//   land     GH_TOKEN is the Renovate app's: a PR opened with GITHUB_TOKEN starts no CI.
//   report   GH_TOKEN is the job's own GITHUB_TOKEN: the issue, and the retry's dispatch.
// Each writes its outcome to --state, and `report` acts on the last one. A step that died
// before writing leaves an `error`, or nothing, which reads as one.
//
// Outcomes: synced (nothing to bring), landed, moved (`staging` moved while CI ran: run again
// from its new tip), and the three a person must see: conflict, blocked, error.
//
// Exit codes: 0 synced, landed or handed to a retry; 2 (prepare) a conflict or a lockfile that
// is a human's; 1 anything else. `report` exits 1 whenever it flags.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { flagValue, isMain } from "./lib/cli.mjs";
import { ghFailureDetail, landPrs, realRunner } from "./land-prs.mjs";
import { bringMain, describeRegressions } from "./staging-bring-main.mjs";

export const APP = "reddoor-renovate[bot]";
export const BRANCH_PREFIX = "staging-sync/";
export const ISSUE_TITLE = "Staging sync: main is not reaching staging";
export const MAX_TRIES = 3;
const ISSUE_AUTHOR = "github-actions[bot]";
const OPERATOR = "tucksravin";
const RUNBOOK =
  "https://github.com/reddoorla/reddoor-maintenance/blob/main/docs/runbooks/staging-flow.md";
// A bring-main PR a person or a session opened: `claude/main-into-staging-…` is
// staging-bring-main.mjs's own default, the others are names used by hand.
const BY_HAND = /^main$|main-into-staging|bring-main/;

// ── prepare ──────────────────────────────────────────────────────────────────────────

/** Merge `main` into `staging` locally, as staging-bring-main.mjs does. Changes nothing on GitHub. */
export function prepare({ dir, branch, pnpm, main = "origin/main", staging = "origin/staging" }) {
  const r = bringMain({ dir, main, staging, branch, fetch: false, pnpm });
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
        detail: `pnpm's merge of pnpm-lock.yaml put back versions a side already had: ${describeRegressions(r.regressions, 20)}`,
      };
  }
  throw new Error(`staging-bring-main gave an unknown status: ${r.status}`);
}

// ── GitHub ───────────────────────────────────────────────────────────────────────────

async function api(ctx, path, args = []) {
  const r = await ctx.run("gh", ["api", `repos/${ctx.repo}/${path}`, ...args], {
    timeoutMs: 60_000,
  });
  if (r.code !== 0) throw new Error(`gh api ${path}: ${ghFailureDetail(r)}`);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}

async function openItems(ctx, path) {
  const all = [];
  for (let page = 1; ; page++) {
    const got = await api(ctx, `${path}&state=open&per_page=100&page=${page}`);
    all.push(...got);
    if (got.length < 100) return all;
  }
}

const stagingTip = async (ctx) => (await api(ctx, "branches/staging")).commit.sha;

async function closePr(ctx, pr, why) {
  await api(ctx, `issues/${pr.number}/comments`, ["-f", `body=${why}`]);
  await api(ctx, `pulls/${pr.number}`, ["--method", "PATCH", "-f", "state=closed"]);
  await api(ctx, `git/refs/heads/${pr.head.ref}`, ["--method", "DELETE"]);
  ctx.log(`closed #${pr.number}: ${why}`);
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
  ...o
}) {
  const ctx = { repo, run, log };
  const { branch, sha, main, staging } = state;

  // One bring-main PR at a time. An earlier one of this job's is superseded. Anyone else's is
  // left alone, and so is one of this job's that somebody has pushed a fix to.
  for (const pr of await openItems(ctx, "pulls?base=staging")) {
    const ours = pr.head.ref.startsWith(BRANCH_PREFIX) && pr.user.login === APP;
    if (ours && (await api(ctx, `commits/${pr.head.sha}`)).author?.login === APP) {
      await closePr(ctx, pr, `Superseded by a newer run of the sync job: ${runUrl}`);
    } else if (ours || BY_HAND.test(pr.head.ref)) {
      return {
        outcome: "blocked",
        detail: `#${pr.number} already brings main into staging and is not this job's to replace; land or close it`,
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
    `Brings \`main\` (${main}) into \`staging\` (${staging}), made by the staging sync job with ` +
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
  });
  const { status, reason } = results[0];
  if (status === "merged" || status === "skipped") return { outcome: "landed", pr: pr.number };
  if ((await stagingTip(ctx)) !== staging) {
    await closePr(ctx, pr, "`staging` moved while CI ran, so the sync job is starting again.");
    return { outcome: "moved", detail: "staging kept moving while CI ran" };
  }
  return { outcome: "blocked", pr: pr.number, detail: `#${pr.number} did not merge: ${reason}` };
}

// ── report ───────────────────────────────────────────────────────────────────────────

const HEAD = {
  conflict:
    "`main` and `staging` conflict, and only a person can say which side is right. Nothing was merged.",
  blocked: "The sync job could not merge `main` into `staging`.",
  moved: `\`staging\` moved during each of ${MAX_TRIES} tries, so the sync job gave up.`,
  error: "The sync job failed before it could bring `main` into `staging`.",
};

/** Ask for a retry, or keep exactly one open issue while `main` is not reaching `staging`. */
export async function report({
  state,
  repo,
  runUrl,
  workflow,
  tries = 1,
  run = realRunner,
  log = console.log,
}) {
  const ctx = { repo, run, log };
  const { outcome, detail = "The run's log says where it stopped." } = state;

  if (outcome === "moved" && tries < MAX_TRIES) {
    await api(ctx, `actions/workflows/${workflow}/dispatches`, [
      ...["-f", "ref=main", "-f", `inputs[tries]=${tries + 1}`],
    ]);
    log(`staging moved; dispatched try ${tries + 1} of ${MAX_TRIES}`);
    return { flagged: false };
  }

  const open = (await openItems(ctx, "issues?creator=app%2Fgithub-actions")).filter(
    (i) => !i.pull_request && i.title === ISSUE_TITLE && i.user.login === ISSUE_AUTHOR,
  );
  if (outcome === "synced" || outcome === "landed") {
    for (const i of open) {
      await api(ctx, `issues/${i.number}/comments`, [
        ...["-f", `body=\`staging\` has everything on \`main\` again: ${runUrl}`],
      ]);
      await api(ctx, `issues/${i.number}`, ["--method", "PATCH", "-f", "state=closed"]);
      log(`closed #${i.number}`);
    }
    return { flagged: false };
  }

  // The detail names files and packages, so it goes in a code block: `@scope/pkg` pings nobody.
  const body = [
    HEAD[outcome] ?? HEAD.error,
    `\`\`\`\n${detail.replaceAll("```", "'''")}\n\`\`\``,
    `Until this is fixed, \`staging\` lacks commits that \`main\` has, and an open promotion PR stays out of date. What to do: ${RUNBOOK} ("The sync job").`,
    `Latest run: ${runUrl}`,
    "_Filed by the staging sync job, which closes it when `staging` is level with `main` again._",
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
    if (!issue.body?.includes(detail)) {
      await api(ctx, `issues/${issue.number}/comments`, ["-f", `body=${body}`]);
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
        ? prepare(o)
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
