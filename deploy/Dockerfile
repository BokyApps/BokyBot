# syntax=docker/dockerfile:1
#
# The Hub, as a container (D-02). This is the primary install (PLAN.md §4): the operator runs
# `docker compose up` from `deploy/`, not this file directly.
#
# Three stages. The single glibc build stage (`oven/bun:1.4.2-slim`) installs workspace deps
# once, cross-compiles all glibc/Windows/macOS device node binaries in parallel using a shared
# BuildKit/Buildah cache mount (so downloaded Bun runtimes persist across builds and never bloat
# OCI layers), and bundles the Hub + Vite UI into `/out`. The android stage picks up optional
# APKs. The Alpine runtime stage gets only the staged bundles, UI, and node binaries — no
# `node_modules`, no sources, no dev dependencies, and no install step.
#
# The base is pinned to a version rather than a digest on purpose: a digest pins one platform's
# manifest, and this image is built for more than one architecture. D-12 pins and signs release
# images; until then, a version tag is the honest floor.

FROM oven/bun:1.4.2-slim AS build
WORKDIR /app

# Manifests first, so `bun install` is the cached layer that only changes with the lockfile.
# Every workspace manifest is needed: the lockfile resolves the whole workspace at once. Copy
# ONLY the `package.json` manifests under `apps/` (never `apps/android/**` or native sources),
# so Android/desktop/mobile source edits do not bust the `bun install` layer.
COPY package.json bun.lock tsconfig.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/client/package.json packages/client/
COPY packages/hub/package.json packages/hub/
COPY packages/node/package.json packages/node/
COPY packages/ui/package.json packages/ui/
COPY apps/android/package.json apps/android/
COPY apps/desktop/package.json apps/desktop/
COPY apps/mobile/package.json apps/mobile/
# Keep Bun's download cache in a cache mount (reused across builds, never committed into layers)
# and drop ~725 MB of build-unused packages (native claude-agent-sdk & biome binaries and
# test/typecheck packages) inside the same RUN so the cached node_modules layer stays compact
# and commits in seconds instead of minutes.
RUN --mount=type=cache,id=boky-bun-cache,target=/root/.bun/install/cache \
    echo "[boky-build] phase: deps" \
 && bun install --frozen-lockfile \
 && rm -rf \
      node_modules/.bun/@anthropic-ai+claude-agent-sdk-linux-* \
      node_modules/.bun/@biomejs+cli-* \
      node_modules/.bun/happy-dom@* \
      node_modules/.bun/typescript@*

# Node + protocol sources first so Hub/UI-only local builds can reuse compiled node binaries
# whenever BOKY_VERSION/BOKY_COMMIT are unchanged.
COPY packages/protocol ./packages/protocol
COPY packages/node ./packages/node

# The node, for the Hub to hand to devices (D-11: `curl <hub>/install/node.sh | sh` on Linux
# and `irm <hub>/install/node.ps1 | iex` on Windows). Built on Debian slim (glibc): on a musl
# host Bun compiles for musl, and the laptops and Steam Decks it's for use glibc. x64 "baseline"
# also runs on CPUs without AVX2; arm64 covers ARM boards.
#
# Playwright stays out (it can't run from inside a single file); the browser tool loads it
# from the device when it's installed there. The grep worker goes in as a second entrypoint,
# with `--root` at its folder so the binary can find it (S-03 FINDINGS, "The compile
# command"); the probe in packages/node/src/files then fails the build if a compiled
# `files_grep` can't load its worker.
ARG BOKY_VERSION=dev
ARG BOKY_COMMIT=
ARG BOKY_GZIP_LEVEL=3
ARG BOKY_NODE_TARGETS="bun-linux-x64-baseline:bokybot-node-linux-x64 bun-linux-arm64:bokybot-node-linux-arm64 bun-windows-x64:bokybot-node-windows-x64.exe bun-windows-arm64:bokybot-node-windows-arm64.exe bun-darwin-arm64:bokybot-node-darwin-arm64 bun-darwin-x64:bokybot-node-darwin-x64"
RUN --mount=type=cache,id=boky-bun-cache,target=/root/.bun/install/cache \
    set -eu; \
    echo "[boky-build] phase: nodes"; \
    bun build --compile --root packages/node/src/files --outfile=/tmp/grep-probe \
      packages/node/src/files/grep-probe.ts packages/node/src/files/grep-worker.ts; \
    /tmp/grep-probe; \
    rm -f /tmp/grep-probe; \
    mkdir -p /app/node; \
    ver_json="$(bun -e 'process.stdout.write(JSON.stringify(process.env.BOKY_VERSION ?? "dev"))')"; \
    commit_json="$(bun -e 'process.stdout.write(JSON.stringify(process.env.BOKY_COMMIT ?? ""))')"; \
    cpus="$(nproc 2>/dev/null || echo 2)"; \
    mem_mb="$(awk '/MemTotal:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 4096)"; \
    max_jobs=4; \
    if [ "$mem_mb" -lt 3500 ]; then max_jobs=2; elif [ "$mem_mb" -lt 6000 ]; then max_jobs=3; fi; \
    if [ "$cpus" -lt "$max_jobs" ]; then max_jobs="$cpus"; fi; \
    [ "$max_jobs" -ge 1 ] || max_jobs=1; \
    pids=""; \
    running=0; \
    fail=0; \
    for spec in $BOKY_NODE_TARGETS; do \
      target="${spec%%:*}"; \
      name="${spec#*:}"; \
      out="/app/node/${name}"; \
      ( \
        set -eu; \
        win_flags=""; \
        case "$target" in bun-windows-*) win_flags="--windows-hide-console" ;; esac; \
        bun build --compile --target="$target" $win_flags --external playwright \
          --external playwright-core --root packages/node/src/files \
          --define "__BOKY_NODE_VERSION__=${ver_json}" \
          --define "__BOKY_NODE_COMMIT__=${commit_json}" \
          --outfile="$out" \
          packages/node/src/cli.ts packages/node/src/files/grep-worker.ts; \
        [ -f "$out" ] || { echo "missing compiled output: $out" >&2; exit 1; }; \
        sum="$(sha256sum "$out" | cut -d' ' -f1)"; \
        printf '%s  bokybot-node\n' "$sum" > "/app/node/${name}.sha256"; \
        gzip "-${BOKY_GZIP_LEVEL}" -c "$out" > "/app/node/${name}.gz"; \
        rm -f "$out"; \
      ) & \
      pids="$pids $!"; \
      running=$((running + 1)); \
      if [ "$running" -ge "$max_jobs" ]; then \
        for p in $pids; do wait "$p" || fail=1; done; \
        pids=""; \
        running=0; \
        [ "$fail" -eq 0 ] || exit 1; \
      fi; \
    done; \
    for p in $pids; do wait "$p" || fail=1; done; \
    [ "$fail" -eq 0 ]

# Remaining workspace packages and desktop auto-pairing helpers imported by `@bokybot/ui`.
COPY packages/client ./packages/client
COPY packages/hub ./packages/hub
COPY packages/ui ./packages/ui
# `@bokybot/ui` imports auto-pairing TypeScript helpers from `@bokybot/desktop` (`apps/desktop/src`).
COPY apps/desktop/src ./apps/desktop/src

# Build the Vite UI in parallel with the Hub, MCP, hook, node, and grep-worker bundles, then
# stage all runtime files into `/out` so the runtime stage copies them in a single fast layer.
RUN set -eu; \
    echo "[boky-build] phase: bundle"; \
    ver_json="$(bun -e 'process.stdout.write(JSON.stringify(process.env.BOKY_VERSION ?? "dev"))')"; \
    commit_json="$(bun -e 'process.stdout.write(JSON.stringify(process.env.BOKY_COMMIT ?? ""))')"; \
    mkdir -p /out/app; \
    bun run --filter @bokybot/ui build & \
    ui_pid=$!; \
    bun build packages/hub/src/main.ts --target=bun --external better-sqlite3 --external sharp --external jimp --external audio-decode --external link-preview-js --outfile=/out/app/hub.js \
      && bun build packages/hub/src/runtimes/boky-mcp.ts --target=bun --outfile=/out/app/boky-mcp.js \
      && bun build packages/hub/src/runtimes/commandcode-hook.ts --target=bun --outfile=/out/app/commandcode-hook.js \
      && bun build packages/node/src/cli.ts --target=bun --external playwright --external playwright-core \
           --define "__BOKY_NODE_VERSION__=${ver_json}" \
           --define "__BOKY_NODE_COMMIT__=${commit_json}" \
           --outfile=/out/app/boky-node.js \
      && bun build packages/node/src/files/grep-worker.ts --target=bun --outfile=/out/app/grep-worker.js & \
    js_pid=$!; \
    wait "$ui_pid"; \
    wait "$js_pid"; \
    cp -r packages/ui/dist /out/app/ui; \
    cp -r packages/hub/skills /out/skills; \
    cp -r packages/hub/registry /out/registry; \
    cp -r packages/hub/src/memory/wiki/platform /out/app/platform; \
    bun -e 'import{cpSync}from"node:fs";import{dirname,join}from"node:path";const b=Bun.resolveSync("baileys/package.json","/app/packages/hub");const c=dirname(Bun.resolveSync("baileys-core/package.json",dirname(b)));cpSync(join(c,"dist/wasm"),"/out/app/wasm",{recursive:true});cpSync(join(c,"THIRD_PARTY_LICENSES.md"),"/out/app/wasm/THIRD_PARTY_LICENSES.md");'

# Optional pre-built Android APKs (AA-07a): release builds may drop bokybot.apk (or legacy
# bokybot-play.apk / bokybot-foss.apk) into deploy/android/. When none are present (dev builds),
# /app/android is an empty directory so builds succeed and /install/android.json reports unavailable.
FROM oven/bun:1.4.2-alpine AS android
COPY deploy/android /tmp/android-src
RUN mkdir -p /app/android \
 && for apk in bokybot.apk bokybot-play.apk bokybot-foss.apk; do \
      if [ -f "/tmp/android-src/$apk" ] && [ ! -L "/tmp/android-src/$apk" ]; then \
        cp "/tmp/android-src/$apk" "/app/android/$apk"; \
      fi; \
    done \
 && rm -rf /tmp/android-src

FROM oven/bun:1.4.2-alpine AS runtime
WORKDIR /app
LABEL org.bokybot.preflight="1"

# The base image already has an unprivileged `bun` user (uid 1000). Give it the data directory
# here, in the image, so a fresh named volume inherits that ownership instead of root's.
#
# `apk upgrade` first: the base tag is fixed, but Alpine ships security fixes for its packages
# (OpenSSL above all) between bun releases, and the nightly Trivy scan (SEC-12) fails on any
# High finding that already has a fix. Upgrading in place picks those up on every build.
#
# `bubblewrap` and `socat`: the Claude Code runtime (DF-35) starts its sandbox with
# `failIfUnavailable`, and on Linux that sandbox needs both, so without them it never answers.
# `bash`, `git`, `curl`, `jq`: Antigravity (`run_command`), Claude Code (`Bash`), Codex, and
# SysAdmin bots expect `bash` and standard CLI utilities in `$PATH`.
# `openssh-client`: provides `ssh` and `ssh-keygen` for Secret Vault SSH keys (`ssh_key`, `vault_ssh`).
# `libjpeg-turbo-utils`: provides `djpeg`, `jpegtran`, and `cjpeg` for strict JPEG validation and lossless/tolerant auto-repair.
RUN --mount=type=cache,id=boky-npm-cache,target=/root/.npm \
    echo "[boky-build] phase: runtime" \
 && apk upgrade --no-cache \
 && apk add --no-cache tini nodejs npm bubblewrap socat bash git curl jq openssh-client libjpeg-turbo-utils \
 && npm install -g --ignore-scripts command-code@1.100.0 --no-audit --no-fund \
 && npm cache clean --force \
 && mkdir -p /data && chown bun:bun /data

# The Hub keeps its own secure defaults: it binds loopback unless it is *told* how it is
# exposed, and `BOKY_TLS_TERMINATED_UPSTREAM` is that acknowledgement (see config.ts). A
# deployment sets both, deliberately. Nothing here does, so this image on its own is reachable
# only from inside its own container until someone says otherwise.
#
# Disable built-in CLI auto-updaters container-wide so even `podman exec` and manual
# invocations inherit the flags and managed binaries cannot self-update in place and fail
# Hub SHA-256 verification.
ENV BOKY_UI_DIR=/app/ui \
    BOKY_NODE_DIR=/app/node \
    BOKY_ANDROID_DIR=/app/android \
    BOKY_DATA_DIR=/data \
    BOKY_PORT=8080 \
    AGY_CLI_DISABLE_AUTO_UPDATE=1 \
    DISABLE_AUTOUPDATER=1 \
    COMMANDCODE_SKIP_UPDATES=1

COPY --from=android /app/android /app/android
COPY --from=build /app/node /app/node
# All Hub bundles (`/app/hub.js`, `/app/boky-mcp.js`, `/app/commandcode-hook.js`,
# `/app/boky-node.js`, `/app/grep-worker.js`), built UI (`/app/ui`), starter skills (`/skills`),
# signed registry (`/registry`), and platform wiki (`/app/platform`) in a single fast layer.
COPY --from=build /out/ /

ARG BOKY_VERSION=dev
ARG BOKY_COMMIT=
ENV BOKY_VERSION=${BOKY_VERSION} \
    BOKY_COMMIT=${BOKY_COMMIT}

USER bun

# Everything the Hub owns lives here: the database now, the event log and the vault later (H-02,
# H-03, H-15). It is the one thing worth backing up.
VOLUME ["/data"]
EXPOSE 8080

# `bun -e` rather than curl: the image has no HTTP client, and this needs none.
#
# This is not liveness only. Nothing writes `/data` at boot — the storage layer is wired in
# later (H-03, H-15) — so an unwritable data directory would otherwise look healthy until the
# first write, which is exactly the silent failure a bind mount produces. Check it here.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const fs = await import('node:fs'); try { fs.accessSync(process.env.BOKY_DATA_DIR ?? '/data', fs.constants.W_OK); } catch { throw new Error('the data directory is not writable'); } const r = await fetch(`http://127.0.0.1:${process.env.BOKY_PORT ?? 8080}/healthz`); process.exit(r.ok ? 0 : 1);"]

ENTRYPOINT ["/sbin/tini", "--", "bun", "run", "/app/hub.js"]
