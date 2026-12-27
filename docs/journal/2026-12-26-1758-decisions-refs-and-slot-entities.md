# 2026-12-26 — Decision refs read slugs and path segments; blux slot text decodes for seeds

Lands in the PR for the issues #1984, #1985, #2116 (decisions) and #2390 (blux freeze).

**Decision refs.** A heading slug after a document (`plan.md#1-scope`, `docs/x.md#2026-12-26--title`) is a link. The name before `#` must end in a known document extension (md, mdx, markdown, html, htm, txt, pdf, json, yml, yaml, any case). Any other name fails: `o/r#12-abc`, `reddoorla/.github#12-abc`, `o/next.js#12-abc`, `#12-abc`. A number is a path only when `-` or `.word` follows it: `briefs/reports/issues/2026-11-01-x.md`, `notes/game/pull/3-review.md`, `issues/12.md`, and the prose form `github.com/o/r/pull/12-review.md`, which `URL_REF` read as PR 12 before. `o/r/pull/12)`, `o/r/pull/12.`, `o/r/pull/12a` and `https://github.com/o/r/pull/12/files` fail as refs. The lookahead excludes a digit as well, so the number cannot backtrack into a shorter one. `.../issues/3#issuecomment-1` is pinned as the GitHub URL form and the bare `o/r/issues/3#…` form, since the three-dot owner reads as a link under the old code too.

**Symlinked images.** A symlink named `images` is still reported as not a regular file. The new test fails if the check follows the link.

**Slot text.** The manifest keeps `text` as the export's HTML source, because installed sites' seeds already decode it, and a changed manifest would double-decode there. `decodeSlotText` decodes once with node-html-parser's `TextNode` decoder, so no table is hand-written and no dependency is added. `blux freeze` prints one note line with the count of slots that hold entities, with "holds" for one slot.

**Why the decoder is on its own subpath, not the package root.** It first went on the root (`src/index.ts`). The root loads `google-auth-library`, a devDependency a fleet site does not install, so a site importing it failed on load. The decoder now lives on `@reddoorla/maintenance/blux`, a light entry that imports only node-html-parser. `smoke-dist` checks that it loads with the central-only deps blocked and decodes `&amp;` once. A packed install in a scratch folder imports it, and the root fails there on `google-auth-library`, which is the reason for the move.

The four other frozen seeds: three already decode their slot text, by the triage's reading, which this branch did not re-check. The fourth is handed to the package that owns its site.

Usage: see ledger, session_013FT5PBnhxfAawUbij3fMTC
