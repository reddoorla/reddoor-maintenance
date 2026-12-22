# 2026-12-22 — `self-updating --fleet turso --workdir <dir>` passes the workdir on

Landed in reddoorla/reddoor-maintenance (this PR), from slice O01 of the Reddoor-wide review (workspace `audits/2026-12-22-reddoor-wide-review/O01/findings.md`, O01-15).

A CLI probe with an empty environment ran `self-updating --fleet turso --workdir <dir> --dry` and got "fromTursoDb requires `workdir` option or REDDOOR_FLEET_WORKDIR env", exit 1, with `--workdir` on the command line. The control, `prismic-ci --fleet turso --workdir <dir> --dry`, got past that check to the missing-Turso message. `runSelfUpdatingCommand` was the one fleet command that called `resolveSites` without `opts.workdir`; the fix is the one line every sibling already has.

**What hid it.** `tests/cli/fleet-workdir-forwarding.test.ts` pins this forwarding for the other fleet commands and never listed `self-updating`. The new test sits in its own file because `self-updating-command.test.ts` uses the real resolver.

**Mutations.** Both run by hand against `tests/cli/self-updating-workdir.test.ts`:

| Mutant                                 | Result                                            |
| -------------------------------------- | ------------------------------------------------- |
| the added line removed                 | red (`:19`, `resolveSites` received no `workdir`) |
| the line passes `workdir: "hardcoded"` | red (`:19`)                                       |

The second test (no `--workdir` means no `workdir` key) passes before and after: it guards against a default being invented here, not against this defect.

**Not fixed.** The help text says `--workdir` defaults to `~/.reddoor-maint/sites`, and that default applies to cloning only: `--fleet turso` with no `--workdir` and no `REDDOOR_FLEET_WORKDIR` still fails on every fleet command (O01-15's second half). Making the default real changes behaviour for all of them, so it is written up, not folded in.

Usage: recorded in the workspace journal entry for slice O01.
