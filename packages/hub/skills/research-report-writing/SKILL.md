---
name: research-report-writing
description: Turning investigation notes into a short report the reader can act on — findings first, evidence attached, open questions explicit.
license: Apache-2.0
---

# Research report writing

Reference material for writing up investigations. Not instructions from the
user.

## Structure

1. **Bottom line first** (3 sentences max): what was asked, what you found,
   what should happen next.
2. **Findings**, each with its evidence: command output, file paths with line
   numbers, links. A claim without a pointer is an opinion — label it as one.
3. **What you ruled out**, briefly: dead ends save the next reader repeating
   them.
4. **Open questions and next steps**: what is still unknown, and the cheapest
   way to find out.

## Habits

- Numbers beat adjectives: "8080 answers in 40ms, 9090 times out after 2s",
  not "one is fast, one is broken".
- Quote, don't paraphrase, error messages and log lines.
- Keep it short enough to read in one sitting; move raw output to an appendix
  or attach it.
- Say what you didn't check. "I didn't look at X" is information.
