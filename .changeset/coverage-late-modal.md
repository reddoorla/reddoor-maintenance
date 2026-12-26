---
"@reddoorla/maintenance": patch
---

The Turnstile coverage pass now judges a form in a modal that opens a moment after its click. On a site whose content security policy refuses `eval`, which the starter's does, the wait for that modal failed at once and the page read as a plain pass. The pass also clicks one trigger per distinct `data-inquire` value, judges a native `<dialog>` once it is open and not while it is closed, and names in the summary any modal it could not open.
