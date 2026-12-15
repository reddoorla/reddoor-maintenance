# 2026-12-01 — The gate's vite server under vite 8.4's command lock (P1-137)

Landed in reddoorla/reddoor-maintenance#2315, for #2312.

vite 8.4.0 keeps a per-project command lock. A second `vite dev`, or a second `vite preview`, for the same root, command, config file and mode exits at once with "Found another Vite dev process for this project ... Pass --bypass-lock". Port is not part of the match. The shared gate config allocates its own port precisely so that a developer's `pnpm dev` keeps running beside it. Under 8.4 that promise broke: the gate's server died at once whenever `pnpm dev` was open. vite 8.3.x rejects `--bypass-lock` as an unknown option, so the flag follows the installed version, as Roalson's spec does after reddoorla/roalson-interests#405.

**A belief corrected on contact.** The first `viteHasCommandLock` used `createRequire(<site>/package.json).resolve("vite/package.json")`. The test for a site with no vite at all came back `true`. Under vitest, `NODE_PATH` points into maintenance's own `node_modules/.pnpm`, where vite is 8.4.0, and `require.resolve` falls back to it. pnpm's bin shims set `NODE_PATH` the same way for any `pnpm exec playwright`, so in the field a site could have read whichever vite launched Playwright. The helper now walks `node_modules/vite/package.json` from the site root upward, nearest first, which is how `npm run` finds the `vite` binary. A plain `node -e` from `/tmp` could not find vite at all; only the in-vitest run showed the leak, so the test caught a defect a manual check would have missed.

**The proof.** One test drives real vite (maintenance's own 8.4.0) in a throwaway project. It starts a developer's `vite dev`, shows that the pre-fix command exits with "Pass --bypass-lock" (the negative control), and then brings the config's own command up beside it on another port. Of the brief's two mutations, passing the flag unconditionally turned the 8.3 case red (1 test), and dropping it turned 9 red, the real-vite case among them with `expected 'exited' to be 'up'`. Six existing exact-command assertions load the config from maintenance's root, so they now expect the flag. That is the behaviour the brief's done-when changes.

**Census.** A shallow-checkout sweep of the 27 non-archived site repos found exactly one spec that starts its own vite CLI server: Roalson's, already fixed on its `staging`. la-homelessness-initiative's `privacy-render.spec.ts` uses vite's in-process `createServer`, and the lock is added only by the CLI's `dev`/`preview`/`build` actions, so it is not exposed. Two things reach beyond #2312 and were reported on the issue, not fixed. First, 11 sites define their own `webServer` and so do not inherit this fix. Second, maintenance's own audits (`a11y.ts`, `lighthouse.ts`, `configs/lighthouse.ts`) start the site's vite unflagged, and a local all-audits run on one checkout uses `Promise.all`, so it would lose all but one dev server to the lock. CI is not affected, because the nightly runs each of those audits as its own job in its own workdir. vite also locks `build`, which the issue did not say.

The census ran on Haiku through the Explore agent with the `sweep` agent's settings. That agent lives in maintenance's `.claude/agents/` and does not load in a session that starts in the workspace.

**Review.** One round, on Opus, came back minors-only. Every finding sat in a file the PR already touched and needed no new test, so all were folded in:

- the build lock is now named in the comment and the changeset, which had overclaimed for the preview path;
- the real-vite test also asserts that the developer's server is still serving;
- `afterEach` waits for vite's asynchronous SIGTERM close before removing the root;
- `loadConfigIn` clears an outer `REDDOOR_GATE_SERVER`, which had turned the dev cases into preview;
- the double config load is gone.

The reviewer checked the betas: `8.4.0-beta.1` already has the lock, so `>= 8.4` holding for prereleases is right. It also named one adjacent problem the census had seen from the site side. maintenance's own smoke-suite recipe template (`src/recipes/smoke-suite/template.ts`) replaces the base `webServer` whenever `REDDOOR_SMOKE_PORT` is set, which is why 11 sites do not inherit this fix.
