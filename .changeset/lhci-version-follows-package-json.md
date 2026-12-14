---
"@reddoorla/maintenance": patch
---

The Lighthouse audit's `@lhci/cli` range (`LHCI_VERSION`) is now read from this package's own `package.json` at load, instead of being written out a second time by hand. Before this, a Renovate bump of `@lhci/cli` left the hand-written range behind: the installed copy fell outside it, and every run went to `npx` instead of the version this package installs. If `package.json` cannot be read, the audit now reports an error for that site, where it would have run whatever `npx` resolves.

Renovate's #2339 (`^0.16.0` to `^0.17.0`) failed `build` four nights running on this.
