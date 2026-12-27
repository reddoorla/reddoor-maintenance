---
"@reddoorla/maintenance": minor
---

`content-check` never turns a warn-mode site's CI red over the literal scan: in GitHub Actions a settings or baseline file it cannot read is an error annotation and exit 0 (still exit 2 in fail mode and on a local run), and the workflow `--init` writes tries npm three times, then skips the check with a warning. That workflow also runs when a pull request's base branch changes, so one retargeted to `main` meets the privacy gate. A TypeScript enum's string values are now judged by the member's name.
