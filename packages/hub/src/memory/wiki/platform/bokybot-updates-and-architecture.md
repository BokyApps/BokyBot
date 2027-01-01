---
title: "Hub updates and deployment architecture"
summary: "How BokyBot builds slim Hub images, runs pre-flight migration checks, snapshots rollbacks, streams live update progress, and ships decoupled node binaries"
updated: "2027-01-01"
sources: []
---
# Hub updates and deployment architecture

BokyBot separates the Hub server container from platform-specific device-node binaries so
routine Hub updates stay small, fast (typically under 60 seconds), and safe to roll back.

## Slim 3-stage Hub container image

The Hub container (`deploy/Dockerfile`) is built in three stages:

1. **`build` (`oven/bun` slim):** Installs workspace dependencies once from the lockfile
   (copying only `package.json` manifests so Android/desktop edits never bust dependency
   caches), trims build-only native binaries and test packages, and bundles the minified Hub,
   Vite web UI, MCP bridge, hooks, embedded hub-node, and grep worker into `/out`.
2. **`android`:** Picks up optional release Android APKs when staged for a release build.
3. **`runtime` (`oven/bun` alpine):** Places rarely-changing OS packages (`bubblewrap`,
   `socat`, `git`, `openssh-client`, etc.), trimmed CLI tools, and static container metadata
   **above** a single `COPY --from=build /out/ /` layer.

Because heavy OS packages and device-node binaries are kept out of the app layer, normal code
updates rebuild and transfer only the tiny minified app layer (~18 MB uncompressed, ~5 MB
compressed).

## Safe Hub updates (`update-agent.sh`)

When updating a deployed Hub (from prebuilt GHCR images or a local fallback build), the update
agent follows a strict safety sequence:

- **Rollback snapshot:** Captures the currently running image ID before staging the new image
  so any failure restores the previous working container automatically.
- **Pre-flight migration check:** Hub images carry the `org.bokybot.preflight=1` label. Before
  stopping the live Hub, the updater runs an isolated pre-flight container check against the
  Hub data volume and SQLite migrations (including atomic staged-migration reconciliation). If
  the pre-flight check fails, the update aborts before touching the live service.
- **Cutover and health verification:** Once pre-flight passes, the container restarts on the
  new image and the updater polls `/healthz` until the Hub answers healthy (rolling back to
  the snapshot image if health verification fails).
- **Live update progress:** Update progress streams monotonically across five ordered phases —
  `check` → `snapshot` → `transfer` → `restart` → `verify` — with a 90-second stall threshold.
  Progress lines are sanitized to strip ANSI escapes/control characters and redact URL
  credentials, bearer tokens, and secret key-value pairs before reaching the UI.

## Decoupled node binary distribution

Device-node binaries (`linux`, `windows`, and `darwin` for `x64` and `arm64`) are no longer
baked into the Hub container image:

- **GitHub Releases + rolling edge:** CI builds and publishes node binaries independently to
  GitHub Releases under tagged releases (`vx.y.z.a`, with legacy `vX.Y.Z` compatibility) and
  a rolling `node-edge` release for `main`, accompanied by a release manifest listing SHA-256
  checksums for every target.
- **SHA-256 verification & Hub proxy cache:** The Linux (`/install/node.sh`) and Windows
  (`/install/node.ps1`) installers and node self-updates verify every downloaded binary
  against its expected SHA-256 digest. Devices can fetch binaries directly from GitHub
  Releases or through the Hub's on-demand `/data/node-cache` proxy (`/install/node/...`),
  so nodes on restricted networks still update cleanly without bloating the Hub image.
- **Persistent offline node update queue:** Triggering **Push update to nodes** from
  **Settings > Devices** updates online outdated owned nodes immediately and stores durable
  pending updates in SQLite (`device_pending_updates`) for offline self-updatable nodes.
  Pending updates survive Hub restarts, auto-apply on reconnect once the node completes its
  handshake, clear automatically if the node connects on the target version or newer, and
  enforce a retry cap + cooldown so a failing node never enters an infinite update loop.

## Release versioning (`vx.y.z.a`)

BokyBot versions releases with a 4-part Git tag (`vx.y.z.a`):

- **`x`** — Complete app redesign (currently `0`).
- **`y`** — New feature added or an existing feature considerably improved/overhauled.
- **`z`** — Minor updates and bug fixes.
- **`a`** — Single tiny update that does not affect usability (such as copy or spelling tweaks).

`z` and `a` updates are batched before rolling out rather than cutting many tiny `a`-level
releases in a day. Because `a`-only updates (`x`, `y`, and `z` unchanged, treating legacy
`vx.y.z` as `vx.y.z.0`) are tiny maintenance changes, passive in-app update reminders — sidebar
buttons, badges, auto-open prompts, and Android background update notifications — are
suppressed (`bumpLevel: "a"`, `notifyInApp: false`) so users are not nagged for trivial
changes. They roll in automatically with the next `z`, `y`, or `x` release, and users can
still find and install them on demand by clicking **Check for updates** in **Settings >
Software updates** (or Android **Phone Controls**). Regular `z`, `y`, and `x` releases (as well
as `branch`-channel `main` tracking installs) continue to show passive reminders normally.

Hub, node, and release verifiers accept both 4-part `vx.y.z.a` tags and legacy 3-part
`vx.y.z` tags (compared as `x.y.z.0`). For 3-part-only desktop manifests (Tauri 2), the
release pipeline maps `x.y.z.0` to `x.y.z` and `x.y.z.a` (`a > 0`) to `x.y.z+a` while keeping
4-part Windows MSI `ProductVersion` values.

The Hub owner can see the running version at a glance in the subtle **bottom-left version
indicator** (at the foot of the sidebar on desktop and tucked cleanly above the bottom tab bar
on mobile); clicking or tapping it jumps directly to **Settings > Software updates**.

## Related

- [[bokybot-overview]]
- [[bokybot-devices-and-remote-agent]]
- [[bokybot-android-app]]
- [[bokybot-faq]]
