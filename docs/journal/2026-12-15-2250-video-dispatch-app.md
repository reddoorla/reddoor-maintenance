# 2026-12-15 — The video relay dispatches through an org GitHub App

Landed as the PR on `claude/video-dispatch-app`, ahead of a `chore(release)` the operator merges.

**Why.** Every site's Prismic webhook relay dispatches `video-encode.yml` with `VIDEO_DISPATCH_TOKEN`, a fine-grained PAT tied to the operator that expires. On 12-15 he picked an org GitHub App instead (the workspace's `decisions/2026-12-15-1945-video-r2-fleet-shared-secrets.md`, pick 2(b), "GitHub App now"): its key lives in one Netlify team shared variable, so adding a site to the fleet rollout is only adding the repo to the App's installation, about 30 seconds of his time, and nothing lapses on a date. The fleet rollout of R2 video waits on this release.

**What it does.** `app-token.ts` signs an RS256 JWT with `node:crypto` (`iat` back-dated 60 s, `exp` 9 minutes on; GitHub refuses more than 10), calls `GET /repos/{repo}/installation`, then `POST /app/installations/{id}/access_tokens` with `repositories: [<name>]` and `permissions: {actions: "write"}`, so the token can dispatch on the one site repo and nothing else. The relay mints it lazily, once per webhook, on the first video that needs a dispatch: a webhook whose videos are all on R2 makes no GitHub call at all. When either App variable is set the App wins and the PAT is not read, so reddoorla.com keeps its PAT until the operator sets the App variables, and a half-set App is a 500 naming the missing variable rather than a silent fall-back to a PAT that may be about to be revoked.

**Netlify and newlines.** A PEM pasted into a single-line field arrives with its newlines as the two characters `\n`. `normalizePrivateKey` turns those back when the value has no real newline; PKCS#1 (what GitHub hands out) and PKCS#8 both parse.

**The key never reaches an error.** The 500s are fixed strings. Node's own parse error is dropped, because nothing promises it omits key bytes. Errors from GitHub carry the status and GitHub's `message`, never the JWT or a token.

**Mutations, named in the brief, each run against the suite with a no-op control first (control green):** dropping `repositories` turned 2 tests red; signing with RS512 turned 3 red; using a fixed installation id turned 2 red; putting the key into the invalid-key 500 turned 1 red.

**Found on contact.** `REPO_NAME` (`^[\w.-]+\/[\w.-]+$`) accepts `../evil`, because `.` is in the class. `installationToken` now refuses a `.` or `..` segment; `dispatchEncode` has the same gap and is left as it was (the repo comes from a site's own constant, never from a webhook), noted here rather than widened into this PR.
