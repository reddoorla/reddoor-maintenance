---
"@reddoorla/maintenance": minor
---

`blux freeze` leaves a text slot's HTML source as it is, entities included, and says so: the manifest's `text` is still the source, so a seed that already decodes it is not changed by a re-freeze. A seed that writes slot text into Prismic decodes it with `decodeSlotText`, exported from the light `@reddoorla/maintenance/blux` subpath, which decodes once with the decoder the HTML parser uses. `blux freeze` prints a note with the count of slots that hold entities.
