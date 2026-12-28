# 2026-12-26: `report --test-verdict` refuses every word it would drop

Landed in the PR that closes #1931.

`report --test-verdict <id> clean -- except the footer` recorded "clean": cac keeps the words after `--` apart from the positionals, and nothing read them. They are refused now, a lone word included. `--test-streak extra` printed the streak, because cac makes `extra` the flag's value; it says "takes no argument" now.

The guard against unquoted words had a unit test, but nothing drove the line in `bin.ts` that feeds it. The new test runs the real command. It needs no database, because every case is refused before one opens.
