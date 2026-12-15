---
"@reddoorla/maintenance": minor
---

`video-pipeline`: the relay can dispatch `video-encode` through an org GitHub App instead of a personal access token. `RelayConfig` takes an optional `app: { appId, privateKey }` (the variables `VIDEO_DISPATCH_APP_ID` and `VIDEO_DISPATCH_APP_KEY`); when either is set, the relay signs an RS256 JWT with `node:crypto`, looks up the App's installation on the site's repo, and mints one installation token per webhook narrowed to that repo and `actions: write`. A half-set App, an id that is not an id, or a key that does not parse is a 500 naming the variable, never echoing its value. `dispatchToken` (the PAT) still works when no App variable is set. New exports: `appJwt`, `installationToken`, `parsePrivateKey`, `normalizePrivateKey`, `APP_ID`.
