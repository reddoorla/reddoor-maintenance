---
"@reddoorla/maintenance": minor
---

`launch-check`'s `url` step now asks Netlify whether the row's own project (`netlify_id`) answers for the domain: a domain on another Netlify project is `missing`, and with no `NETLIFY_PAT` or no `netlify_id` the step is `unverified`. `privacy` also catches `{{company}}`, `[____]`, `TBD` and a placeholder that wraps a line, and no longer trips on `[sic]`, a form's prompts or a bracket-styled button. `canonical` honours `<base href>` and refuses an address with no scheme. A `git_repo` stored with spaces around it is trimmed for every reader.
