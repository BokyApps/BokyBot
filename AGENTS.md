# BokyBot Repository Guidelines

This file sets repository-wide conventions for humans and coding agents working in BokyBot.

## Toolchain & Verification

- **Package manager / runtime:** Bun workspaces (`packages/*`, `apps/*`), strict TypeScript, Biome formatting/linting.
- **Required checks before merging:**
  - `bun run fix` (or `bun run check` — runs `biome check . && NODE_OPTIONS=--max-old-space-size=4096 tsc --noEmit`)
  - `bun test` (or targeted test suites for the changed packages plus `bun test packages/hub/src/memory/wiki/platform.test.ts` whenever built-in docs change)
  - `bun test tests/security` when modifying approvals, auth, wiki, vault, sandbox, or update/deploy code

## Release Versioning & Batching Policy (`vx.y.z.a`)

BokyBot uses a **4-part release version format** (`vx.y.z.a`) derived from Git tags:

- **`x`** — Complete app redesign (currently `0`).
- **`y`** — New feature added or an existing feature considerably improved/overhauled (e.g., going live with multi-user, or the API-brain harness overhaul).
- **`z`** — Minor updates and bug fixes.
- **`a`** — Single tiny update that does not affect usability (e.g., changing a word, spelling fix).

### Release rules

1. **Batch `z` and `a` updates:** Batch `z`-level and `a`-level updates together before rolling out — never push a flood of tiny `a`-level releases (like 7 in a day).
2. **No passive in-app reminders for `a`-only updates:** When only `a` increases (`vx.y.z.a` with identical `x`, `y`, and `z`, treating legacy `vx.y.z` as `vx.y.z.0`), the Hub marks `bumpLevel: "a"` and `notifyInApp: false` so passive update reminders, sidebar badges, auto-open prompts, and Android background update notifications stay suppressed. Users can still discover and install `a`-level maintenance updates manually via **Check for updates** (in **Settings > Software updates** or Android **Phone Controls**), or let them roll in automatically with the next `z`/`y`/`x` release. Passive reminders stay active for `z`, `y`, `x`, and `branch`-channel (`main`) updates.
3. **Ask when unsure:** If unsure which version level bump (`x`, `y`, `z`, or `a`) applies for a release, always ask the user first before tagging or bumping.
4. **Backward compatibility & 3-part manifests:**
   - Git tags (`vx.y.z.a`) are the canonical release version source of truth. Hub, Node, and release verifiers treat legacy 3-part tags (`vx.y.z`) identically to `vx.y.z.0`.
   - Workspace `package.json` files and `apps/desktop/src-tauri/Cargo.toml` stay at `"0.0.0"` in source because npm and Cargo enforce 3-part SemVer.
   - `apps/android/app/build.gradle.kts` accepts 4-part `versionName` strings directly (always pair with a monotonically increasing integer `versionCode`).
   - `.github/workflows/release.yml` maps 4-part tags for Tauri 2 desktop builds via `scripts/release.ts tauri-config` (`x.y.z.0` → `x.y.z`; `x.y.z.a` with `a > 0` → `x.y.z+a`, plus 4-part Windows WiX `ProductVersion` `x.y.z.a`), and updates `deploy/get.sh` `VERSION="vx.y.z.a"` before tagging.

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
