# 2026-12-26 — Agents may no longer read `.env` or `/proc` (#1431)

The operator took options (a) and (d) on 10-26 and neither was built until today: three `Read` deny rules, and "5.5" out of the `sweep` agent's prose, because its `model: haiku` is an alias.

**The issue's own spelling would have done nothing.** It asked for `Read(/proc/**)`. In a permission rule one leading slash anchors at the project folder and two at the filesystem root (https://code.claude.com/docs/en/permissions, "How path patterns match"), so that rule covers `<project>/proc` and nothing else. The rule here is `Read(//proc/**)`. Probed on Claude Code 2.1.358 with two throwaway projects that differ only in that slash, the Read tool, and a file no rule covers as the control:

| Path                                   | `//proc/**` | `/proc/**` |
| -------------------------------------- | ----------- | ---------- |
| `./.env`, `./.env.local`, `./sub/.env` | denied      | denied     |
| `./.env.example`                       | denied      | denied     |
| `./plain.txt` (control)                | read        | read       |
| `/proc/version`                        | denied      | **read**   |

The 10-20 probe on the issue had already shown that settings deny rules bind a subagent, so that was not repeated.

**What the rules cost.** `.env.example` is tracked, holds no secret, and is the only `.env.*` file this repo has, and `Read(./.env.*)` hides it too. A `Read` deny also stops the Edit and Write tools on that path. He approved the three rules as listed, so they are in as listed, and the PR says this where he will read it. Claude Code also applies these rules to the Bash file commands it recognises (`cat`, `head`, `sed`), so `cat /proc/meminfo` is refused in a session that starts here. A script that opens the file itself still can: this is a guard against copying a secret into output, not a wall.

The issue's two nits: `tools: Read, Grep, Glob,` with a trailing comma loads as the same three tools as without it (the init event of `claude -p --agent`, against 36 tools for a session with no agent), so the test that tolerates it is right. The higher-priority same-named agent needs no work, since only the operator or an org admin can add one.
