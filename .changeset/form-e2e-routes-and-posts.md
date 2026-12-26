---
"@reddoorla/maintenance": minor
---

The nightly form probe looks harder before it gives a verdict.

- A site whose contact route, or every sitemap route, failed to load is no longer recorded as having no form. The run is a skip that writes nothing and is listed as uncovered.
- Every route a site declares in `forms.paths` is loaded, also when `/contact` works, and a lost form fails. A declared route is looked at twice before that.
- Route discovery stops after 90 seconds a site.
- An email field named `Email` counts. The probe does not click on a page that moved to another host.
- A 307 or 308 is judged by the answer it leads to. An unrelated upload, a consent form or a session recorder is no longer read as the form's own POST.
- A consent dialog that reloads the page is answered and the form filled again before the click. One that keeps coming back is named.
- An analytics beacon no longer stops the retry after a refused click, and a missing field costs 5 seconds, not 30.
