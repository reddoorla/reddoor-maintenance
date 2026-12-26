---
"@reddoorla/maintenance": patch
---

`match-harness` names what it leaves out. `next.mjs` now gives the reason for every run it refuses, with the page and the re-run command, instead of "no parseable gate run" for a scroll-page-time or threshold refusal. When a flag such as `--scroll-page-time` asks for a value the site's own `matching/harness.json` does not hold, the run says so and says to set it by hand; before, the flag did nothing and nothing was said. `--scroll-page-time 0` writes no key on a new install, and `--matrix` and `--scroll-page-time` are refused before a `--fleet` run clones any site.
