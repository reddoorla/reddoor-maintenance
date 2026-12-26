# CLAUDE.md

> **Operator directives: `reddoorla/reddoor-workspace` `CLAUDE.md`.** That file holds every rule that is not about this repo (proving instruments, the fleet, asking and finishing, cloud sessions, journals' style, Discord). Read it first; this file holds only this repo's rules. The stories behind the rules moved to that repo's `directives/`.

The autonomy and merge contract lives in [AUTONOMY.md](AUTONOMY.md) — read it before merging
anything. What to work on is the workspace's `BACKLOG.md`. It is a derived
view: re-verify an item before starting it. A PR says what it changes there on
a `Backlog:` line in its body. `docs/BACKLOG.md` here is frozen.

## Concurrent sessions

Several sessions can work this repo at once; the collisions on record are in
the workspace's `directives/sessions.md`.

- **Never commit from the main checkout.** Before your first commit, move to
  your own git worktree (`git worktree add` / EnterWorktree) and work there.
  Treat the main checkout itself as read-only plus human editing: a concurrent
  `/loop` clobbered its HEAD on 2026-07-08.
- **Look at fresh branches, not only open PRs.** Before your first edit, list
  every `claude/*` and `fix/*` branch by age and open anything under a day old
  (#932 duplicated #933 on 2026-09-29 by skipping this):

  ```sh
  git fetch -q origin 'refs/heads/claude/*:refs/remotes/origin/claude/*' 'refs/heads/fix/*:refs/remotes/origin/fix/*'
  git for-each-ref --sort=-committerdate --format='%(committerdate:iso-strict) %(refname:short)' refs/remotes/origin/claude refs/remotes/origin/fix | head
  git diff --stat origin/main...origin/claude/<name>
  ```

  `git ls-remote --heads` prints no dates, and this repo carries dozens of
  months-old `fix/*` branches, so "under a day old" cannot be read off it. A
  fresh branch that touches your files belongs to that session.

- **Land PRs with `node scripts/land-prs.mjs <pr> …`** — serial, head-SHA gated,
  refuses release PRs; `--dry-run` shows the plan first. From a session whose
  cwd is another repo, pass `--repo reddoorla/reddoor-maintenance`.

## Worker sessions ask a blocking question once, with all its context

A worker started from a backlog item or a brief (`docs/worker-brief.md`)
follows these rules. Why each exists: the workspace's `directives/sessions.md`.

- **At a stop condition, write the question down, then ask it with the
  AskUserQuestion tool** (the operator, 2026-10-05). The question stands alone
  (the workspace `CLAUDE.md` says what it holds). Any of `AUTONOMY.md`'s stop
  conditions, or a fork the brief did not settle, becomes a decision file in
  the workspace: the exact ask on its first line, your pick and why, and the
  branch or PR holding the work. `docs/BACKLOG.md` is frozen since the
  2026-10-20 cutover. Offer an option only after checking it can be done (the
  operator, 2026-12-23): he once chose a bypass merge that the ruleset made
  impossible (O03-03). AskUserQuestion has no timeout in a cloud session, so do
  it in this order:
  1. Attach `reddoorla/reddoor-workspace` (push) if this session did not start
     there. Write the ask with
     `node scripts/decisions.mjs new <workspace>/decisions <slug>`, which
     fills in `asked` and `from` (the format is its `decisions/README.md`).
     Commit it, `git pull --rebase`, and push it to the workspace's `main`
     (#1143's ask sat on a held branch for 13 hours).
  2. Push the work branch.
  3. Ask with AskUserQuestion.
  4. If an answer came, write it under the file's `## Answer`, set
     `status: answered`, and push again. If AskUserQuestion is not available,
     end the session: the morning pass reads the file.
- **Seven forks a worker takes on its own pick, and no others** (the
  operator; i to iii on 2026-11-10, the workspace's
  `decisions/2026-11-10-2007-prioritization-rule-edits-read-the-diff.md`; iv
  to vii on 2026-12-23, Q20 of its
  `decisions/2026-12-23-1643-reddoor-wide-review-answers.md`).
  Defaulted: (i) how often a worker re-checks something it is waiting on; (ii) one more test
  submission from a Reddoor address to a site that is not yet `maintained`
  and whose form notifications go only to Reddoor addresses; (iii) keeping
  existing code in place, when the choice has no effect a client or visitor
  can see; (iv) a reversible pin or override of a dev-only dependency that
  changes no rendered output; (v) a free, read-only re-check; (vi) a condition
  he already answered, applied when it is met; (vii) an infrastructure-only
  change on `staging`, which rides the next promotion. The worker records
  each in a decision file with `status: answered` and "defaulted" on its
  first line. Anything else asks. A fork that departs from the brief always
  asks. None of the seven overrides `AUTONOMY.md`'s six stop conditions. Why: about 15 of 60 sampled asks could
  have gone without taking a decision from him, some of them by the budget
  answer below (O03-03 in the workspace's
  `audits/2026-12-22-reddoor-wide-review/O03/findings.md`).
- **Five dirty review rounds, then stop; a minors-only round is clean**
  (the operator, 2026-10-12, Operator decisions 107(a)). Label every finding
  `blocker`, `critical`, `major`, `minor` or `nit`, or `decision` (below); a
  minor is `minor` or `nit`, and anything else but `decision`, unlabelled
  included, is a real defect. A
  minors-only round is clean: add the minors to the area's rolling list
  (next rule), link it from the PR body, and stop reviewing. A minor in a file
  the PR already touches, whose fix needs no new test, is folded in instead
  (the operator, 2026-10-20). A reproduced behaviour
  defect is never a minor. If the fifth round still finds a real defect, the
  PR goes to a decision file with each round's findings, unless the next
  paragraph's one exception sends it to a sixth round first; a PR held under
  the old two-round stop stays with the operator unless he says to resume.
  The decision file written at the stop, after round five or after a dirty
  unasked sixth round, states the measured list-price cost of the rounds so
  far (from `get_session` or the usage ledger, summed across the sessions
  that ran them; where those sessions did other work, it names that work
  and marks the per-round figure inferred) and an estimate for one more
  round (the operator, 2026-11-22, the workspace's
  `decisions/2026-11-22-1922-p1-118-token-saving-picks.md`). P1-118 put a
  round at $9 to $13 all in on #2216, inferred from its sessions' totals,
  and none of the stop questions on #2216 or #2082 said what a round cost.

  **The one sixth round a worker may run unasked** (the operator,
  2026-11-10, the "narrow rule"). At the fifth dirty round, when the
  worker's own pick is another round, it runs one more round without asking,
  and asks only if that round is dirty too. It does this only when the sixth
  round looks at the round-five fix alone, and that fix changes no behaviour
  and drops no scope. In every other case it asks, as now. A 🟡 PR does not
  land after an unasked sixth round; it waits for him. Every unasked round is
  recorded in the PR body and the journal.

  **His answer at a round-stop may set a budget** (the operator, 2026-12-23,
  Q21 of the workspace's
  `decisions/2026-12-23-1643-reddoor-wide-review-answers.md`): "up to N more
  fix-scoped rounds or $X, then land or cut". The worker returns only when the
  budget is spent or a design choice appears. Why: P1-140 was asked at rounds
  10, 11, 12, 13 and 14 inside sixteen hours (O03-04).

  At the hold your pick may not be "land as is"
  while a reproduced behaviour defect is unfixed (a concrete input and the
  wrong output it gives, through the entry point production uses); the
  operator can still choose it.

- **Minors go on one rolling open issue per area, never an issue each** (the
  operator, 2026-12-26, the workspace's
  `decisions/2026-12-26-1554-issue-cleanup-scope.md`). A minor that is not
  folded into its PR is one unticked checklist line in the body of the issue
  titled `<area>: minors`, in the PR's repo: what is wrong, the file, and the
  PR it came from. Search the open issues for that exact title first and open
  the list only when there is none. An edit replaces the whole body, and other
  sessions edit these lists too, so read it again just before you write and
  check afterwards that your line and theirs are there. An issue of its own is
  for a real defect, or for the content case under `decision` below. When a
  fix lands on `main` (on `staging` where the site has one), its worker ticks
  the line, and closes the list when no unticked line is left; the next minor
  opens a new one. A PR refers to the list as `Refs #N`, never `Closes #N`,
  which would close it over the lines still open. The areas here are
  `cockpit`, `reports`, `forms`, `audits`, `nightlies`, `prospect` and
  `scripts`; anything else goes in `scripts`, and no area is added. Every
  other repo has one list, titled `minors`. Why: on 2026-12-26 this repo had
  370 open issues, 332 of them review follow-ups and minors, and closed about
  one for every ten filed.

- **Every open issue sits in a backlog item, with a priority** (the operator,
  2026-12-26: "issues should get wrapped in a backlog item, they should always
  be in a priority"). A session that files an issue names, in the issue and in
  its report, the item it belongs to in the workspace's `BACKLOG.md`: an
  existing ID, or a new item with a proposed tier (P0, P1 or later). A rolling
  `<area>: minors` issue sits in an item too. Only the morning pass and the
  cockpit write `BACKLOG.md`; the full rule is the workspace's `CLAUDE.md`.
- **From round 3, a round reviews the previous fix; when that fix caused the
  finding, offer a cut first** (the operator, 2026-12-14: "take all 3", R1 of
  the workspace's `audits/2026-12-14-agent-review-practice/report.md`).
  Rounds 3 onward review the previous round's fix diff and the code that
  calls it, with the lenses that diff needs, not the whole PR again; a fix
  that reaches code outside the PR's earlier diff widens the round to that
  code. When rounds 1 and 2 were full three-lens rounds, a clean fix-scoped
  round closes `AUTONOMY.md`'s 3-lens review. When a round's real findings
  were introduced by the previous round's fix, say so in the PR body, and
  prefer a redesign within the brief's scope (remove the mechanism, narrow
  the input, rewrite over a library) to patching the patch. A cut that
  removes an earlier round's fix reopens that finding: name it in the PR
  body, and the next round checks it. A cut that drops scope the brief asked
  for is a fork: it is asked, never taken. At a stop, list your pick first;
  if it is not the cut or redesign, that is the next option, before "fix and
  another round". The unasked sixth round above looks at the round-five fix
  as this rule scopes it. Why: in 9 of the 20 reviewed PRs
  the audit sampled, later rounds were regressions of the last fix (#2319's
  rounds 3 to 5 ended with a password printed in an error), and every chain
  in the sample that ended, ended on a cut or a redesign
  (reddoorla/julia-johnson#10, #2346 round 9, reddoorla/reddoor-website#380
  round 8).

- **`decision` is a label outside the severity scale** (the operator,
  2026-12-14, R2 of the same report). It covers two kinds of finding, and
  neither makes a round dirty:
  - **A re-rated settled choice**: the finding would reopen a choice the
    brief, a decision file or the operator already made. The PR body records
    it with the line that settled it, and the PR can land.
  - **An open choice**: the finding raises a product or design choice no one
    has made, or a case that needs site content no live page has today. A
    choice no one has made is a fork (`AUTONOMY.md` stop condition 1): it
    goes to a decision file, is asked, and the PR waits for the answer. A
    content case no live page has is filed as an issue and does not hold
    the PR.

  The content case covers only content a site renders, never a security,
  credential or data-loss finding, nor input from a site visitor, a form
  submitter, the network or a CLI argument. A defect reproduced with live content or user input is never
  a `decision`; one reproducible only with content no live page has can be.
  When the worker relabels a reviewer's finding as `decision`, the PR body
  quotes the reviewer's label beside the reason. Every lens prompt lists the
  brief's settled choices under "Settled; do not re-rate". The shepherd
  plugin's labels map in: MUST is `blocker` to `major`, SHOULD is `major`
  unless the reviewer's own text calls it cosmetic or non-behavioural, and
  ASK and OUTSIDE are `decision`. Why: reddoorla/roalson-interests#413's
  round 1 rated "major" the prices still readable in Prismic, a choice its
  brief made, while calling it "not a code defect"; and
  reddoorla/julia-johnson#10's rounds 6 to 8 (about $24) chased a caption
  case no photo has.

- **The mutations are named before the code.** A brief lists the mutations the
  worker commits to running against its own tests. Run each, record whether a
  test went red, and put the table in the PR body. A test no mutation turns
  red is not yet evidence (the workspace `CLAUDE.md`, "Prove the instrument").
  If the task is unreasonable or infeasible, or any test looks incorrect, say
  so with AskUserQuestion. Do not hard-code test cases, or edit, skip or weaken
  an existing assertion, to make a test pass; change one only where the brief's
  Done-when changes the behaviour it pins, and say which under Test changes
  (the operator, 2026-10-27).

## Before a fleet sweep, ask which repos can receive a push

```sh
scripts/fleet-repos.sh            # table: pushable / ARCHIVED / NO-REMOTE / UNKNOWN
scripts/fleet-repos.sh --pushable # names to iterate
scripts/fleet-repos.sh --skipped  # what to leave alone, and why
```

Iterate `--pushable` and **report** the rest in the summary; do not discover
them at push time. The script answers "of the repos you have cloned", never
"of the org": `reddoorla/the-tower` is archived with no checkout, so it never
appears. For org-wide claims, and in a cloud session where the other checkouts
are not here, enumerate from the GitHub API and attach each repo before cloning.

- **An archived repo is invisible from inside its clone.** Remote, `ls-remote`
  and `fetch` all look normal; only the push fails, after every commit is
  written. Do not unarchive a repo to finish a sweep; that is the operator's.
- **The script maps by remote, not by directory name**: the checkout
  `welcome-to-the-flower-court` is `tucksravin/invitations`.

The stories: the workspace's `directives/fleet.md`.

## Cloud sessions (Claude Code on the web)

The cloud rules for every repo are in the workspace `CLAUDE.md`. Three are this
repo's own:

- **Setup is `.claude/hooks/cloud-session-setup.sh`**, which runs on startup
  and resume, only when `CLAUDE_CODE_REMOTE=true`. It unshallows the clone (the harness
  clones `--depth 50` with no tags, which `check-match-harness-snapshots.mjs`
  refuses), puts `.nvmrc`'s Node on `PATH` (the image ships 22), runs
  `pnpm install`, writes the GA key from `GA_SA_KEY_B64`, installs the pinned
  Playwright browsers and `gh`, exports Playwright's Chromium as `CHROME_PATH`
  when no Chrome is on `PATH` (lhci cannot find one otherwise; the lighthouse
  audit adds `--no-sandbox` itself when it runs as root), and adds the egress proxy's CA to Chromium's
  NSS store. It is silent when all of that worked; anything it could not do
  arrives as a `cloud-session-setup:` message (unless the 900 s hook timeout
  killed it first). It installs into the main
  checkout, so a worktree needs its own `pnpm install --frozen-lockfile`. When
  this repo is attached to a session that started elsewhere, no hook runs it:
  run it yourself.
- **A binary (PDF, image) goes into Dropbox with
  `node scripts/dropbox.mjs upload <folder> <file…>`**, not through a file
  request. The script mints a token from `DROPBOX_APP_KEY`,
  `DROPBOX_APP_SECRET` and `DROPBOX_REFRESH_TOKEN`, resolves paths in the team
  space, and checks each file's `content_hash`. `<folder>` is a team-space path
  (`/Design Resources/…` or `/Tucker Lemos/…`, counted from the team root,
  not from your home folder) and must already exist unless `--mkdir` is
  given; the `ok` line says when it replaced a different file, with the old
  rev. Run `check` first: it names the
  account and proves the token holds both write scopes. Only when the API
  cannot upload (`check` fails before naming the account, or prints `MISSING`
  for `files.content.write`) is a file request the fallback:
  `scripts/dropbox-file-request-upload.mjs`, with its steps in
  `docs/runbooks/dropbox-file-request-upload.md` (Operator decisions 128). The
  connector writes only text, and `DROPBOX_ACCESS_TOKEN` is a dead short-lived
  token.
- **Land PRs from the cloud with `node scripts/land-prs.mjs`.** It is REST-only,
  with the same gates as on the laptop. The proxy refuses branch deletes, so it
  checks whether GitHub already removed the branch and prints a `note:` only
  when it is still there. Attach a fleet repo with `add_repo` before landing
  in it. It picks the merge method per base branch (squash where the repo and
  every ruleset allow, else merge, else rebase) and stops when none is
  allowed; reddoor-website's `main` allows only `merge`. A bring-main PR into
  `staging` (its head carries a commit of `main` that `staging` lacks) always merges with a merge
  commit, or stops. `--dry-run` prints
  the method. The proof that it works live: the workspace's `directives/cloud.md`.
- **`tests/prismic/models/write.test.ts` skips its one refusal case under
  root**, because the container runs as root; CI, which is not, still runs it.

## The work journal

**Every working session writes a dated entry as its own file in `docs/journal/`**,
named `<YYYY-MM-DD-HHMM>-<slug>.md` from `date -u`, in the same PR as the code it
describes. `ls docs/journal | tail` shows the newest. Entries before 2026-10-07
are in `docs/workJournal.md`, which is frozen: `tests/docs/journal-frozen.test.ts`
fails if it takes any change but a forward pointer. One file per entry exists
because the shared file was in 183 of 230 conflicted merges in the week after
2026-09-29. What an entry holds and the never-edit rule are in the workspace
`CLAUDE.md` "Journals".

## Stored column names

Turso is the only store. The FieldSet builders in `src/fleet/site-fields.ts`
and `src/reports/report-fields.ts` are keyed by legacy column names
(`"maintenence freq"`, `"Report recipients (To)"`, …), and
`src/db/field-map.ts` maps them to Turso columns.
