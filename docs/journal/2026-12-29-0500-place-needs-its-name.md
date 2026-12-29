# A claim about where a business is needs a passage that names the place

reddoorla/reddoor-website#399, item 4. A prospect report printed "based in Boise, Idaho" under "What your
site backs up", beside a passage from the site that never mentions Boise.

- **Why.** `quoteSupportsClaim` asks for two distinctive words in common. An assistant's sentence often says
  the trade and the town together, and any passage about the trade supplies both words.
- **The rule.** When the claim says based, located or headquartered in a capitalised place, the passage must
  name it: a word of the town, or its initials ("LA"). The word must be capitalised unless the passage has no
  capitals at all. Failing it gives `unverified`.
- **Kept small on purpose.** An earlier round removed place comparison from contradictions because it kept
  excusing wrong pairs. This one never compares two places, and never makes a verdict stronger.
- **What it does not check.** "Boise-based", "based out of Boise", "with an office in Boise", and a claim whose
  place ends in a state, New York City or D.C. ("Texas", "Southern California"). Those behave as before. The
  first version did check states, and read "Austin, TX" as not Texas; the review counted that as printing a
  false sentence to a prospect.
- **Wrong three times on a business named after its town.** The words after a business's name are dropped as part
  of it, so "Acme Medical, Boise, ID" had no Boise in it. Then "Portland Dental, Portland, OR" had no Portland,
  because the name is stored as "portland". Then "our Portland dental office" had none either. Now the town is
  taken out only where a capitalised "Dental" follows it in the same sentence.

The fixtures in reddoor-website do not change: they carry verdicts, not the test that made them.

Usage: see ledger, session_013FT5PCuARhnh4y2JA4dLyz
