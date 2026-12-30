# 2026-12-30 — The prospect check holds the wordings the website already holds

Landed as the PR that closes #2284. Issue cleanup package 30.

The accuracy check keeps a copy of the website's list of wordings for topics it does not check (ratings, complaints, headcount and so on). reddoorla/reddoor-website#523 widened that list on 12-29, and this copies it: "complained that", "40 full-time employees", "a staff of twelve", LLP, PLLC and P.C., "annual sales", a letter grade, "office is 1200 Broadway". Before it, "Acme has 12 full-time employees" against a site saying 40 was stored as a contradiction about the client.

**The issue named only the word list. Two more things the website does were missing here, and are copied too.** It reads each text a second time without its Markdown emphasis, because "a staff of **twelve**" matches nothing with the stars in. And it puts a sentence break between the claim and the quote, because "opened in 2001" followed by "People work there on Sundays" read as "2001 People work", a headcount.

**One old test changed its fixture, not its assertion.** "has thirty staff" against "has 30 staff" pinned how a word number and a digit compare. That sentence is now a withheld headcount, so it never reaches the comparison. It says "branches" now.

**Still missed, on the website too:** a hyphenated number word ("twenty-five staff"), because the shared number list has no compounds. The website is the source, so it goes there first.
