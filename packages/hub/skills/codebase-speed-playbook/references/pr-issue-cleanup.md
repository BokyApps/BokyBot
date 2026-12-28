# Parallel PR & Issue Cleanup

Reference material for `codebase-speed-playbook`. Safely triage and clean up
large PR and issue backlogs in parallel while protecting active work, respecting
host & GitHub limits, and requiring explicit human approval before closing a
single item.

## Step 1 — Guardrails & resource limits

Before fetching or fanning out workers:

1. **Respect CPU/RAM & GitHub API rate limits:**
   - Check remaining GraphQL/REST quota (`gh api rate_limit`) before starting.
   - Use bounded concurrency (e.g., 3–6 parallel read-only workers max; never spawn dozens of simultaneous `gh`/API calls that trigger secondary rate limits).
   - Batch metadata queries via GraphQL where possible and back off cleanly on `403`/`429` or `Retry-After`.
2. **Strict 7-day maintainer touch rule (hard skip):**
   - Resolve the repo's maintainer/collaborator list first.
   - **Strictly skip** ANY PR or issue touched by a maintainer in the last **7 days** (comment, review, commit, push, label change, assignment, milestone, or reopen). Never include these in close candidates.
3. **Read-only until approved:**
   - Triage is 100% read-only. Never post comments, add labels, or close any PR/issue before explicit user approval.

## Step 2 — Cheap-model parallel triage

Shard open PRs and issues into bounded batches and route read-only
classification to fast, low-cost models (`task_brains` + `task_spawn`
`brainOverride`). For each non-skipped item, inspect title, body, recent
comments, linked commits/PRs, CI/mergeability state, and current `main` code,
then classify into one bucket with a confidence score (`0.0–1.0`):

- **`close-duplicate`**: Exact duplicate of an open or already-merged PR/issue (cite canonical `#id`).
- **`close-superseded`**: Already fixed on `main` or replaced by a newer PR/architecture (cite commit/PR).
- **`close-stale`**: Abandoned draft/request with no author response after explicit follow-up, unresolved conflicts on obsolete code, or out-of-scope spam/noise.
- **`needs-triage`**: Ambiguous, potentially valid, or partially relevant — do **not** close; queue for human review.
- **`keep-open`**: Valid active bug, feature, or reviewable PR — leave untouched.

Run a **Defender check** on low-confidence (`< 0.85`) close candidates and any
item touching security, auth, data loss, or billing — default to `needs-triage`
or `keep-open` whenever in doubt.

## Step 3 — Mandatory approval package (before ANY close or comment)

Never ask "should I close these?" with a vague summary. Always present:

1. **Totals by bucket** (separate counts for PRs vs. Issues, plus how many were skipped under the 7-day maintainer rule).
2. **20 concrete examples** drawn from the proposed close list — **explicitly including the least-confident items** (lowest confidence scores first, alongside representative clear-cut items) with `#id`, title, bucket, confidence, and 1-line evidence.
3. **3 sample closing comments** (e.g., duplicate, superseded/already fixed, stale/abandoned) — polite, specific, respectful, and noting the author is welcome to reopen with updated context.
4. **Win Size + Risk ranking** of the cleanup batch (`Low` / `Medium` / `High` risk).

Wait for explicit user approval (and any exclusions/edits to the list or comment templates).

## Step 4 — Freshness recheck right before closing (mandatory)

Between triage and execution, humans keep commenting and pushing. Immediately
before closing **each** approved PR or issue:

1. Re-fetch its live state (`updatedAt`, latest comments, latest commits, labels, reviews).
2. **Abort and skip** that item if:
   - Any maintainer touched it (7-day rule)
   - Any new comment, review, or commit arrived since triage
   - Its state already changed
3. Pace mutations conservatively to stay well under GitHub secondary rate limits.
4. Report exact totals: closed, skipped due to fresh activity, and any errors.
