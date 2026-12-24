---
"@reddoorla/maintenance": minor
---

`launch-check` no longer passes a site that is not ready. `url` needs Netlify to have served the page, and refuses a `*.netlify.app` address unless the row accepts `no custom domain`. `privacy` refuses a page whose visible text says "draft" or holds a bracketed placeholder. `ga-property` and `search-console` always ask as `reports@reddoorla.com` as well as `GA_SUBJECT`'s accounts. A new `canonical` step fails when the home page's canonical or `og:url` is not on the site's own address, which is what a missing rebuild after the domain is added looks like.
