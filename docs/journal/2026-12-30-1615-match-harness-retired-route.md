# 2026-12-30: a site that retired its `/dev/match` route keeps it retired

Landed in the PR that adds this file.

mantis-landscaping removed `/dev/match/[uid]` (reddoorla/mantis-landscaping#27): the page had answered 500 since the site's photos moved to Prismic, and its harness compares the real pages instead. The note left for this repo said a recipe upgrade "could bring its `.prettierignore` lines back". Those lines only name files and do no harm. The recipe would also have brought back the route itself, because it writes any file it finds missing, and then refuses a commit that lacks one.

A site that has `matching/harness.mjs` and neither route file is now read as having retired the route. The recipe leaves the route out, says so, and still upgrades the rest. With only one of the two files missing it repairs the route as before.

The rule is inferred from the files instead of from a new setting in `harness.json`, because that file belongs to the site and the recipe never writes to it after the first install. The cost: a site that lost both files by accident gets a note and no repair.

Three mutations fail: not checking that the harness was there, counting one missing file as retired, and asking the commit for the route anyway.
