# A claim about where a business is needs a passage that names the place

reddoorla/reddoor-website#399, item 4. A prospect report printed "based in Boise, Idaho" under "What your
site backs up", beside a passage from the site that never mentions Boise.

- **Why.** `quoteSupportsClaim` asks for two distinctive words in common. An assistant's sentence often says
  the trade and the town together, and any passage about the trade supplies both words.
- **The rule.** When the claim says based, located or headquartered in a capitalised place, the passage must
  name it: a word of the town, capitalised, or its initials ("LA"). Failing it gives `unverified`.
- **Kept small on purpose.** An earlier round removed place comparison from contradictions because it kept
  excusing wrong pairs. This one never compares two places, and never makes a verdict stronger.
- **What it misses.** "Boise-based", "with an office in Boise", a state written "TX" for Texas, and "NYC". The
  first two are not checked and behave as before; the last two read as not named.
- **Nearly shipped wrong.** The words after a business's name are dropped as part of it, so "Acme Medical,
  Boise, ID", the ordinary footer, had no Boise in it. The place check leaves out the name alone.

The fixtures in reddoor-website do not change: they carry verdicts, not the test that made them.

Usage: see ledger, session_013FT5PCuARhnh4y2JA4dLyz
