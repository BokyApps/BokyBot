# syntax=docker/dockerfile:1
#
# The Hub, as a container (D-02). This is the primary install (PLAN.md §4): the operator runs
# `docker compose up` from `deploy/`, not this file directly.
#
# Two stages. The build stage needs the whole workspace, because the UI is a Vite build; the
# runtime stage gets one bundled JavaScript file and the built UI, and nothing else — no
# `node_modules`, no sources, no dev dependencies, and no install step. (`bun` itself is still
# there — it is the runtime — so it can also act as a package manager if someone execs into the
# container. Nothing at run time uses it that way.)
#
# The base is pinned to a version rather than a digest on purpose: a digest pins one platform's
# manifest, and this image is built for more than one architecture. D-12 pins and signs release
# images; until then, a version tag is the honest floor.

FROM oven/bun:1.4.2-alpine AS build
WORKDIR /app

# Manifests first, so `bun install` is the slow layer that only changes with the lockfile.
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
RUN bun install --frozen-lockfile

COPY packages ./packages
# `@bokybot/ui` imports auto-pairing TypeScript helpers from `@bokybot/desktop` (`apps/desktop/src`).
COPY apps/desktop/src ./apps/desktop/src
# The Hub and its runtime MCP child (DF-34), plus the UI served from BOKY_UI_DIR.
# Also bundle the Hub's own node (DF-16) and grep worker so the containerized Hub
# registers "Hub (this server)" without needing workspace node_modules.
ARG BOKY_VERSION=dev
ARG BOKY_COMMIT=
RUN bun run --filter @bokybot/ui build \
 && bun build packages/hub/src/main.ts --target=bun --outfile=/app/hub.js \
 && bun build packages/hub/src/runtimes/boky-mcp.ts --target=bun --outfile=/app/boky-mcp.js \
 && bun build packages/hub/src/runtimes/commandcode-hook.ts --target=bun --outfile=/app/commandcode-hook.js \
 && bun build packages/node/src/cli.ts --target=bun --external playwright --external playwright-core --define "__BOKY_NODE_VERSION__=$(bun -e 'process.stdout.write(JSON.stringify(process.env.BOKY_VERSION ?? "dev"))')" \
      --define "__BOKY_NODE_COMMIT__=$(bun -e 'process.stdout.write(JSON.stringify(process.env.BOKY_COMMIT ?? ""))')" \
      --outfile=/app/boky-node.js \
 && bun build packages/node/src/files/grep-worker.ts --target=bun --outfile=/app/grep-worker.js

# The node, for the Hub to hand to devices (D-11: `curl <hub>/install/node.sh | sh` on Linux
# and `irm <hub>/install/node.ps1 | iex` on Windows). Built on
# the Debian image, not Alpine: on a musl host Bun compiles for musl, and the laptops and
# Steam Decks it's for use glibc. x64 "baseline" also runs on CPUs without AVX2; arm64 covers
# ARM boards. Cross-compiling fetches Bun's runtime per target, so this step needs the network.
FROM oven/bun:1.4.2-debian AS nodes
WORKDIR /app
COPY --from=build /app/package.json /app/tsconfig.json /app/
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/packages/protocol /app/packages/protocol
COPY --from=build /app/packages/node /app/packages/node
# Playwright stays out (it can't run from inside a single file); the browser tool loads it
# from the device when it's installed there. The grep worker goes in as a second entrypoint,
# with `--root` at its folder so the binary can find it (S-03 FINDINGS, "The compile
# command"); the probe in packages/node/src/files then fails the build if a compiled
# `files_grep` can't load its worker.
ARG BOKY_VERSION=dev
ARG BOKY_COMMIT=
RUN bun build --compile --root packages/node/src/files --outfile=/tmp/grep-probe \
      packages/node/src/files/grep-probe.ts packages/node/src/files/grep-worker.ts \
 && /tmp/grep-probe && rm /tmp/grep-probe \
 && mkdir -p /app/node \
 && for spec in \
      bun-linux-x64-baseline:bokybot-node-linux-x64 \
      bun-linux-arm64:bokybot-node-linux-arm64 \
      bun-windows-x64:bokybot-node-windows-x64.exe \
      bun-windows-arm64:bokybot-node-windows-arm64.exe \
      bun-darwin-arm64:bokybot-node-darwin-arm64 \
      bun-darwin-x64:bokybot-node-darwin-x64; do \
      target="${spec%%:*}"; \
      name="${spec#*:}"; \
      out="/app/node/${name}"; \
      bun build --compile --target="$target" --external playwright \
        --external playwright-core --root packages/node/src/files \
        --define "__BOKY_NODE_VERSION__=$(bun -e 'process.stdout.write(JSON.stringify(process.env.BOKY_VERSION ?? "dev"))')" \
        --define "__BOKY_NODE_COMMIT__=$(bun -e 'process.stdout.write(JSON.stringify(process.env.BOKY_COMMIT ?? ""))')" \
        --outfile="$out" \
        packages/node/src/cli.ts packages/node/src/files/grep-worker.ts || exit 1; \
      [ -f "$out" ] || { echo "missing compiled output: $out" >&2; exit 1; }; \
      sum="$(sha256sum "$out" | cut -d' ' -f1)"; \
      printf '%s  bokybot-node\n' "$sum" > "/app/node/${name}.sha256"; \
      gzip -9 -c "$out" > "/app/node/${name}.gz" || exit 1; \
      rm -f "$out"; \
    done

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
RUN apk upgrade --no-cache \
 && apk add --no-cache tini nodejs npm bubblewrap socat bash git curl jq openssh-client libjpeg-turbo-utils \
 && npm install -g --ignore-scripts command-code@1.100.0 \
 && npm cache clean --force \
 && mkdir -p /data && chown bun:bun /data

# The Hub keeps its own secure defaults: it binds loopback unless it is *told* how it is
# exposed, and `BOKY_TLS_TERMINATED_UPSTREAM` is that acknowledgement (see config.ts). A
# deployment sets both, deliberately. Nothing here does, so this image on its own is reachable
# only from inside its own container until someone says otherwise.
ARG BOKY_VERSION=dev
ARG BOKY_COMMIT=
# Disable built-in CLI auto-updaters container-wide so even `podman exec` and manual
# invocations inherit the flags and managed binaries cannot self-update in place and fail
# Hub SHA-256 verification.
ENV BOKY_UI_DIR=/app/ui \
    BOKY_NODE_DIR=/app/node \
    BOKY_ANDROID_DIR=/app/android \
    BOKY_DATA_DIR=/data \
    BOKY_PORT=8080 \
    BOKY_VERSION=${BOKY_VERSION} \
    BOKY_COMMIT=${BOKY_COMMIT} \
    AGY_CLI_DISABLE_AUTO_UPDATE=1 \
    DISABLE_AUTOUPDATER=1 \
    COMMANDCODE_SKIP_UPDATES=1

COPY --from=build /app/hub.js /app/hub.js
COPY --from=build /app/boky-mcp.js /app/boky-mcp.js
# OB-29: Command Code's approval hook; without it every tool would run unasked (Sol, #408).
COPY --from=build /app/commandcode-hook.js /app/commandcode-hook.js
COPY --from=build /app/boky-node.js /app/boky-node.js
COPY --from=build /app/grep-worker.js /app/grep-worker.js
COPY --from=build /app/packages/ui/dist /app/ui
COPY --from=nodes /app/node /app/node
COPY --from=android /app/android /app/android
# The starter skills the Hub seeds into /data/skills on first start (K-02, I-01). In the
# bundle, `BUNDLED_DIR` (`import.meta.dir/../../skills`) resolves from /app to /skills.
COPY --from=build /app/packages/hub/skills /skills
# The signed registry index the Hub verifies at startup (H-52). `BUNDLED_REGISTRY_FILE`
# (`import.meta.dir/../../registry`) resolves from /app to /registry the same way.
COPY --from=build /app/packages/hub/registry /registry
# OB-51: the read-only BokyBot wiki pages. In the bundle, `PLATFORM_DIR`
# (`new URL("./platform/", import.meta.url)`) resolves from /app/hub.js to /app/platform.
COPY --from=build /app/packages/hub/src/memory/wiki/platform /app/platform

USER bun

# Everything the Hub owns lives here: the database now, the event log and vault later (H-02,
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
