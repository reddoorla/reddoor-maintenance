# 2026-12-26 — Decision refs read slugs and path segments; blux slot text decodes for seeds

Lands in the PR for the issues #1984, #1985, #2116 (decisions) and #2390 (blux freeze).

**Decision refs.** A heading slug on a file (`plan.md#1-scope`, `docs/plan.md#2-the-model`) is a link now. An issue ref that only looks like a slug (`o/r#12-abc`) still fails, because the part before `#` has a slash and no file extension. A number that runs on into a name is a path, not a PR: `briefs/reports/issues/2026-11-01-x.md`, `notes/game/pull/3-review.md`, and the prose form `github.com/o/r/pull/12-review.md`, which `URL_REF` read as PR 12 before. `.../issues/3#issuecomment-1` is pinned as the GitHub URL form and the bare `o/r/issues/3#…` form, since the three-dot owner reads as a link under the old code too.

**Symlinked images.** A symlink named `images` is still reported as not a regular file. The new test fails if the check follows the link.

**Slot text.** The manifest keeps `text` as the export's HTML source, because installed sites' seeds already decode it, and a changed manifest would double-decode there. `decodeSlotText` decodes once with node-html-parser's `TextNode` decoder, so no table is hand-written and no dependency is added. `blux freeze` prints one note line with the count of slots that hold entities.

Usage: see ledger, session_013FT5PBnhxfAawUbij3fMTC
