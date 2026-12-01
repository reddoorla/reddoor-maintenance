# 2026-12-01 — The audits' own vite servers under the 8.4 lock (P1-137, part 2)

Landed in the second P1-137 PR, after reddoorla/reddoor-maintenance#2315, for #2312.

The census for #2315 found two more places where vite 8.4's lock reaches. The operator chose "maintenance only" for both, after an earlier answer of "all 11 sites too" turned out to rest on a wrong premise (see the workspace's `decisions/2026-12-01-1650-p1-137-vite-lock-beyond-the-issue.md`).

**The audits.** `runAudits` runs a site's audits with `Promise.all`, and the a11y audit's hydration-smoke `vite dev`, the lighthouse audit's checkout-mode `vite dev` and the smoke gate's all start on one checkout, so a local all-audits run on a vite 8.4 site loses every dev server after the first. Both audits now take `viteHasCommandLock(site.path)`. It moved to `src/util/vite-lock.ts` because the gate config allocates a port and writes `REDDOOR_SMOKE_PORT` at load, and the audits must not run that inside the CLI process. The gate config re-exports it. The nightly is untouched by any of this: it runs each of these audits as its own job.

**The smoke-suite template.** It replaces the shared base's `webServer` whenever `REDDOOR_SMOKE_PORT` is set, the central smoke audit's path, so it now carries the flag itself. The first draft imported the check from the package. That was wrong: the recipe writes the file into a checkout whose installed `@reddoorla/maintenance` may predate the export, and an ESM import of a missing name fails at load, which would break the site's whole suite. The check is now inline, like Roalson's spec, and a test evaluates the template's own function against fixture versions.

**Left alone, with reasons.** `src/configs/lighthouse.ts` pins port 5173, so beside a running dev server it fails on the port whatever the lock does, and the flag would buy nothing. The 11 existing sites whose configs came from that template keep their unflagged override, so the central smoke audit run locally beside `pnpm dev` still hits the lock there. They are filed as their own issue rather than swept. vite also locks `build`, and no `npm run build` is flagged, because a build script can chain other commands.

**Mutations**, run in pairs. With the flag dropped in the a11y audit and made unconditional in lighthouse, 2 tests went red, one in each file. With it made unconditional in the a11y audit and dropped in lighthouse, 5 went red.

**Review.** One round, on Opus, came back minors-only, and the minors were folded in:

- the changeset now says that `build` and the 11 old configs are still unflagged;
- the template's destructuring takes defaults, so it type-checks under `noUncheckedIndexedAccess`;
- the template says it reads only the site's own `node_modules`, while the base also walks parents.

The reviewer also noted that vite's bypass skips both checking for the lock and writing one. So flagging one of two colliding servers is enough, and the audits' flags alone make an all-audits run work even on the 11 unflagged sites. The template's flag matters only beside a developer's `pnpm dev`.
