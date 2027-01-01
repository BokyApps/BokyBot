# syntax=docker/dockerfile:1
#
# The Hub, as a container (D-02). This is the primary install (PLAN.md §4): the operator runs
# `docker compose up` from `deploy/`, not this file directly.
#
# Three stages, optimized for <= 60s updates (both GHCR pulls and local fallback builds):
#   1. `build` (`oven/bun:1.4.2-slim`): installs workspace deps once (cached on lockfile),
#      then bundles the minified Hub + Vite UI + embedded hub-node into `/out`. Device-node
#      platform binaries (~600 MB raw / ~216 MB gzipped) are NOT compiled or baked into the
#      Hub image; they ship independently via GitHub Releases (`vX.Y.Z` + rolling `node-edge`)
#      with SHA-256 verification and an on-demand `/data/node-cache` Hub proxy.
#   2. `android` (`oven/bun:1.4.2-alpine`): picks up optional release Android APKs.
#   3. `runtime` (`oven/bun:1.4.2-alpine`): puts all rarely-changing OS packages, trimmed CLI
#      tools, and static container metadata (`USER`, `VOLUME`, `EXPOSE`, `HEALTHCHECK`,
#      `ENTRYPOINT`) ABOVE `COPY --from=build /out/ /` so normal code updates rebuild and
#      transfer ONLY the tiny minified app layer (~18 MB uncompressed / ~5 MB compressed).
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

# Copy rarely-changing desktop TS helpers BEFORE `packages/` so normal Hub/UI edits hit cache
# on `apps/desktop/src`, leaving only `COPY packages ./packages` uncached.
COPY apps/desktop/src ./apps/desktop/src
COPY packages ./packages
COPY deploy/get.sh ./deploy/get.sh

# Build the Vite UI in parallel with minified Hub, MCP, hook, embedded hub-node, and grep-worker
# bundles, then stage all runtime files into `/out` so the runtime stage copies them in a single
# compact layer. Move (not copy) `packages/ui/dist` so the build layer diff stays minimal.
ARG BOKY_VERSION=dev BOKY_COMMIT=
RUN set -eu; \
    echo "[boky-build] phase: bundle"; \
    app_ver="$(sed -nE 's/^VERSION="(v?[0-9]+\.[0-9]+\.[0-9]+(\.[0-9]+)?(-[0-9A-Za-z.-]+)?)"$/\1/p' deploy/get.sh 2>/dev/null | head -n 1 || true)"; \
    if [ -n "$app_ver" ] && [ "${app_ver#v}" = "$app_ver" ]; then app_ver="v${app_ver}"; fi; \
    eff_ver="${BOKY_VERSION:-dev}"; \
    case "$eff_ver" in ""|dev|0.0.0|dev-*) if [ -n "$app_ver" ]; then eff_ver="$app_ver"; fi ;; esac; \
    ver_json="$(BOKY_EFF_VER="$eff_ver" bun -e 'process.stdout.write(JSON.stringify(process.env.BOKY_EFF_VER ?? "dev"))')"; \
    app_ver_json="$(BOKY_APP_VER="$app_ver" bun -e 'process.stdout.write(JSON.stringify(process.env.BOKY_APP_VER ?? ""))')"; \
    commit_json="$(bun -e 'process.stdout.write(JSON.stringify(process.env.BOKY_COMMIT ?? ""))')"; \
    mkdir -p /out/app; \
    bun run --filter @bokybot/ui build & \
    ui_pid=$!; \
    bun build packages/hub/src/main.ts --target=bun --minify --define "__BOKY_APP_VERSION__=${app_ver_json}" --external better-sqlite3 --external sharp --external jimp --external audio-decode --external link-preview-js --outfile=/out/app/hub.js \
      && bun build packages/hub/src/runtimes/boky-mcp.ts --target=bun --minify --outfile=/out/app/boky-mcp.js \
      && bun build packages/hub/src/runtimes/commandcode-hook.ts --target=bun --minify --outfile=/out/app/commandcode-hook.js \
      && bun build packages/node/src/cli.ts --target=bun --minify --external playwright --external playwright-core \
           --define "__BOKY_NODE_VERSION__=${ver_json}" \
           --define "__BOKY_NODE_COMMIT__=${commit_json}" \
           --outfile=/out/app/boky-node.js \
      && bun build packages/node/src/files/grep-worker.ts --target=bun --minify --outfile=/out/app/grep-worker.js & \
    js_pid=$!; \
    wait "$ui_pid"; \
    wait "$js_pid"; \
    mv packages/ui/dist /out/app/ui; \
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

# Stable OS + runtime base layer (cached across every normal code update on both GHCR pulls and
# local fallback builds):
# - `apk upgrade` picks up Alpine security fixes (OpenSSL, etc.) for Trivy (SEC-12).
# - `bubblewrap` and `socat`: required by the Claude Code Linux sandbox (DF-35).
# - `bash`, `git`, `curl`, `jq`, `openssh-client`, `libjpeg-turbo-utils`: standard runtime tools.
# - `command-code@1.100.0`: pinned with `--ignore-scripts`; source maps, `.d.ts` declarations,
#   and markdown docs are stripped inside the same layer to shave ~70+ MB of dead weight.
# - `/data` is chowned to `bun:bun` (uid 1000) so fresh named volumes inherit non-root ownership.
RUN --mount=type=cache,id=boky-npm-cache,target=/root/.npm,sharing=locked \
    echo "[boky-build] phase: runtime" \
 && apk upgrade --no-cache \
 && apk add --no-cache tini nodejs npm bubblewrap socat bash git curl jq openssh-client libjpeg-turbo-utils \
 && npm install -g --ignore-scripts command-code@1.100.0 --no-audit --no-fund \
 && find "$(npm root -g)/command-code" -type f \( \
      -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \
      -o -name 'CHANGELOG*' -o -name 'README*' \
    \) -delete \
 && mkdir -p /data && chown bun:bun /data

# Static environment, optional Android APKs, and unchanging container metadata sit ABOVE
# `COPY --from=build /out/ /` so Podman/Buildah and Docker BuildKit reuse every single cached
# layer and never spend minutes committing 6+ separate metadata steps after each code update.
#
# Note: `COPY --from=build /out/ /` after `USER bun` still creates `/app`, `/skills`, and
# `/registry` owned by `root:root` (read-only to `bun`), preserving container immutability.
#
# Disable built-in CLI auto-updaters container-wide so managed binaries cannot self-update in
# place and fail Hub SHA-256 verification.
ENV BOKY_UI_DIR=/app/ui \
    BOKY_ANDROID_DIR=/app/android \
    BOKY_DATA_DIR=/data \
    BOKY_PORT=8080 \
    AGY_CLI_DISABLE_AUTO_UPDATE=1 \
    DISABLE_AUTOUPDATER=1 \
    COMMANDCODE_SKIP_UPDATES=1

COPY --from=android /app/android /app/android

USER bun

# Everything the Hub owns lives here: the database, event log, vault, runtimes, and on-demand
# `/data/node-cache` proxy cache. It is the one thing worth backing up.
VOLUME ["/data"]
EXPOSE 8080

# `bun -e` checks both `/data` writability and `/healthz` liveness against `BOKY_PORT`.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const fs = await import('node:fs'); try { fs.accessSync(process.env.BOKY_DATA_DIR ?? '/data', fs.constants.W_OK); } catch { throw new Error('the data directory is not writable'); } const r = await fetch(`http://127.0.0.1:${process.env.BOKY_PORT ?? 8080}/healthz`); process.exit(r.ok ? 0 : 1);"]

ENTRYPOINT ["/sbin/tini", "--", "bun", "run", "/app/hub.js"]

# Changing app layer ONLY: minified Hub bundles (`/app/hub.js`, `/app/boky-mcp.js`,
# `/app/commandcode-hook.js`, `/app/boky-node.js`, `/app/grep-worker.js`), built UI (`/app/ui`),
# starter skills (`/skills`), signed registry (`/registry`), WASM (`/app/wasm`), and platform
# wiki (`/app/platform`) in a single compact layer (~18 MB uncompressed / ~5 MB compressed).
COPY --from=build /out/ /

ARG BOKY_VERSION=dev BOKY_COMMIT=
ENV BOKY_VERSION=${BOKY_VERSION} \
    BOKY_COMMIT=${BOKY_COMMIT}
