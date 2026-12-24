# 2026-12-24: launch-check stops passing sites that are not ready

Landed in reddoorla/reddoor-maintenance (this PR). Roadmap row R36 of the Reddoor-wide review, findings C04-08 and F09-02.

**What it passed.** `url ok` on any host that answered, so a domain still on its old server and a bare `*.netlify.app` address both read as cut over. `privacy ok` on a page that opened "DRAFT: this policy has not yet been reviewed by a lawyer". `ga-property` and `search-console` `ok` for whoever `GA_SUBJECT` names, which in the cloud container is one person and not the account the reports read as. And no step at all for a canonical left on the netlify.app mirror, which happened at Julia Johnson's cutover.

**Measured on the live fleet, read-only.** Before the change Hedloc read `url ok` on `hedloc.netlify.app`; the Tower no longer reproduces that finding, because it cut over to Netlify on 12-22. After it, Mantis, Julia Johnson, MSOT and Data Dynamiq read READY, 10 of 10, and the Pinnacle reads `url missing` (its domain is still on another host).

**A belief corrected on contact.** The first version of the placeholder rule failed MSOT, whose "Contact Us" button is drawn as `[`, the label and `]` in three blocks. A placeholder now has to sit on one line of the rendered text. That page is a test case.

**What it found.** Roalson's live `/privacy` still opens with "DRAFT: this policy has not yet been reviewed". And the reports account cannot read the Search Console properties of 1836dig and Roalson, while the person in the container's `GA_SUBJECT` can: the old check read both `ok` there.

**A choice worth knowing.** A home page with no canonical and no `og:url` is `ok`, and the line says so. Several launched sites have neither. The step catches an address that is wrong, not one that is absent.

**Review round 1** found no false pass left on a live site, and one real gap: the two lines that wire the new header check and the reports account into the real IO could be reverted with every test green. `defaultLaunchCheckDeps` itself is now under test. It also corrected this entry, which first said Williamson's cutover had the stale canonical.

**Round 2** found the runbook's new row wrong: it said to rebuild before DNS moves. The Tower's cutover on 12-22 showed Netlify reporting `http://` until the certificate exists, and the sites build that address in as given. The row now says to rebuild after the certificate. The failure message had grown two remedies; it has one again.

**Not covered.** C04-08 also notes that the launch audit once ran on a clone three commits stale. That is `launch`, not `launch-check`, and is not changed here.

Usage: recorded in the workspace journal entry for this session.
