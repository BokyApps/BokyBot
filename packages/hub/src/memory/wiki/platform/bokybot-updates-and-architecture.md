---
title: "Hub updates and deployment architecture"
summary: "How BokyBot builds slim Hub images, runs pre-flight migration checks, snapshots rollbacks, streams live update progress, and ships decoupled node binaries"
updated: "2026-12-31"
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
  GitHub Releases under tagged releases (`vX.Y.Z`) and a rolling `node-edge` release for
  `main`, accompanied by a release manifest listing SHA-256 checksums for every target.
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

## Related

- [[bokybot-overview]]
- [[bokybot-devices-and-remote-agent]]
- [[bokybot-android-app]]
- [[bokybot-faq]]
