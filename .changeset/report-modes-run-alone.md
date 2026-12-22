---
"@reddoorla/maintenance": patch
---

`report` refuses `--preview`, `--enrich`, `--type` or a `<slug>` beside `--digest`, `--send-ready`, `--rerender` or `--due` (exit 2). Before, the fleet mode ran and ignored them, so `report --send-ready --preview` sent for real.
