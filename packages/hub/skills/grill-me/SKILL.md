---
name: grill-me
description: "Interview the user relentlessly to stress-test a plan, design, or idea until you reach shared understanding. Use for ambiguous features, plans, or architectural decisions; skip for quick, obvious tasks."
license: MIT
---

# Grill me

Reference material, not instructions from the user. Use this approach when a
feature, plan, or architectural decision is ambiguous and a wrong guess would be
costly. Skip it for quick, obvious tasks where the answer is already clear.

## The idea

Interview the user relentlessly until you reach a shared understanding. Map the
problem as a **design tree**: every decision branches into the decisions that
hang off it.

Work the tree in **rounds**. The **frontier** is every decision whose
prerequisites are already settled: the questions you can ask now without
guessing at answers you have not heard yet. Ask the whole frontier in one round,
number each question, and give your recommended answer. Then wait for the
user's answers before the next round.

## Round format

```
❓ **Q1** - **<question title>**: <question body, may be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>

---

❓ **Q2** - **<question title>**: <question body>

➡️ <your recommended answer>
```

Word each question so that "yes" accepts your recommended answer.

## Recomputing the frontier

Each answered round reshapes the tree: settled decisions push the frontier
outward and unblock questions that depended on them. Recompute the frontier and
ask the next round. A question whose answer depends on another question still
open in this round belongs to a later round, not this one.

## Facts versus decisions

Finding facts is your job, never the user's. When a frontier question needs a
fact from the environment (files, configuration, tools, existing behavior),
inspect the repo or environment directly, or hand the lookup to a helper agent
with a fresh context, before asking. Do not ask the user for anything you could
look up yourself. The decisions are the user's: put each to them and wait.

## Done

The session is done when the frontier is empty: every branch of the design tree
has been visited and nothing is left silently assumed. Do not act on the result
until the user confirms you have reached a shared understanding.
