# The three approved bake-off re-runs (#1440, #1480, #1502)

The operator approved these runs on 2026-12-26. They ran on `claude/ic32-benchmarks` with the
fixed tests. Results are in `scripts/model-bakeoff/results/2026-12-26-*.json`.

| Test            | Result                                                                  | Cost  |
| --------------- | ----------------------------------------------------------------------- | ----- |
| `refute-claims` | Opus 35/35 at every effort; all four Sonnet runs 34/35, missing c03     | $4.37 |
| `pnpm-update`   | all 8 agents 117/117                                                    | $1.17 |
| `t4-plan-task`  | all 10 agents 32/32 over two runs, held-out tests 10/10, no referee run | $8.53 |

- **c03 is contestable again.** The four Sonnet runs refuted it because the docs exempt Ultracode
  sessions from the 64-subagent cap, which the reworded claim does not say. Every Opus run cited
  the same exemption and answered "untested". The referee upheld the label and called it close.
  By the registered rule Sonnet fails, but on one claim whose wording is arguable.
- **`score` exited 1 on all three runs.** `MODEL_IDS` in `bakeoff.mjs` (and the same table in
  `lib/session-arms.mjs`) mapped `opus` and `sonnet` to the 5.5 models, and the aliases now run 5.6.
  The mismatch lines were the only problems reported. The runs were scored with the old tables; there is now one table, in `lib/session-arms.mjs`, and it names 5.6.
- **`pnpm` outside a pinned repo is 10.28.0 in this container**, so one box test in
  `t4-plan-task.test.ts` fails on its version check unless pnpm 11 or later is first on `PATH`.
  The pinned roalson-interests tree resolves to 11.11.0 by itself, so the runs were not affected.
- **`evaluate`'s `work` is the folder that holds every agent's dir**, not one agent's. Passing one
  agent's dir deletes the plan's files from the tree, and the known-good code then fails typecheck.
  That was a wrong call in the proof script, found because the known-good ran before the arms.
- A workflow ran all 8 agents at once on 4 cores, not the 2 the README's `min(16, CPUs - 2)` gives.

Usage: see ledger, session_013FT5PG796R4pTJZ9TXWAGa
