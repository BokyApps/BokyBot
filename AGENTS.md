# BokyBot Repository Guidelines

This file sets repository-wide conventions for humans and coding agents working in BokyBot.

## Toolchain & Verification

- **Package manager / runtime:** Bun workspaces (`packages/*`, `apps/*`), strict TypeScript, Biome formatting/linting.
- **Required checks before merging:**
  - `bun run fix` (or `bun run check` — runs `biome check . && NODE_OPTIONS=--max-old-space-size=4096 tsc --noEmit`)
  - `bun test` (or targeted test suites for the changed packages plus `bun test packages/hub/src/memory/wiki/platform.test.ts` whenever built-in docs change)
  - `bun test tests/security` when modifying approvals, auth, wiki, vault, sandbox, or update/deploy code

## Mandatory Documentation Sync Rule (Prevent Doc Drift)

Every bot on a BokyBot Hub answers questions about how BokyBot works by reading the shipped,
trusted `bokybot-*` platform wiki pages in `packages/hub/src/memory/wiki/platform/`.

**Whenever a PR or merge changes BokyBot's architecture, inner workings, tools, settings, or
security/operational behavior, you MUST update the corresponding built-in `bokybot-*` docs in
the same change:**

- Background tasks, queues, lanes, check-ins, watchdogs, progress bars, or recovery →
  `packages/hub/src/memory/wiki/platform/bokybot-tasks.md`
- Approval modes, Approval brain, taint tracking, sandboxes, or shell risk →
  `packages/hub/src/memory/wiki/platform/bokybot-approvals-and-sandboxes.md`
- Brains, runtimes, live model discovery, subtask guardrails, Backup Brain failover, or bots →
  `packages/hub/src/memory/wiki/platform/bokybot-bots-and-brains.md`
- Memory, curated wiki, pinned hot cache, or cross-chat FTS5 history →
  `packages/hub/src/memory/wiki/platform/bokybot-memory-and-wiki.md`
- Devices, Windows tray / Linux / macOS nodes, installers, or Computer Use →
  `packages/hub/src/memory/wiki/platform/bokybot-devices-and-remote-agent.md`
- Hub container image, `update-agent.sh`, pre-flight migrations, rollbacks, or node releases →
  `packages/hub/src/memory/wiki/platform/bokybot-updates-and-architecture.md`
- Chat threads, UI navigation, mobile header, group chats, or steering →
  `packages/hub/src/memory/wiki/platform/bokybot-chat.md`
- Settings screens, gateways, connectors, Android app, vault, or FAQ →
  update the matching `bokybot-*.md` page(s) and `bokybot-overview.md` / `bokybot-faq.md`

### Built-in platform doc contract

1. Keep frontmatter exact: `title`, `summary` (<= 200 chars), `updated` (`YYYY-MM-DD`), and
   `sources: []`.
2. Start the body with `# <exact title>` and keep it under `WIKI_LIMITS.page` (32,000 chars).
3. Every `[[slug]]` link outside code blocks must point to a built-in `bokybot-*` page listed
   in `EXPECTED` inside `packages/hub/src/memory/wiki/platform.test.ts`.
4. If adding or removing a `bokybot-*` page, update `EXPECTED` in
   `packages/hub/src/memory/wiki/platform.test.ts` in alphabetical order and run
   `bun test packages/hub/src/memory/wiki/platform.test.ts tests/security/wiki-platform.test.ts`.
5. When working against a live Hub whose deployed image has not yet picked up the `main`
   change, also refresh any corresponding user-wiki reference pages so live bots stay accurate
   until the next Hub deploy.
