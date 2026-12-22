---
"@reddoorla/maintenance": patch
---

`self-updating --fleet turso --workdir <dir>` now passes `--workdir` to the roster lookup, as every other fleet command does. Before, it failed asking for a `workdir` the caller had already given.
