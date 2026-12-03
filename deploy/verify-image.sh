#!/bin/sh
# D-02's real check: build the Hub image, run it, and talk to it.
#
#   ./deploy/verify-image.sh
#
# Not part of `bun test`: it needs a Docker daemon, which a dev machine or CI runner may not
# have (D-01 adds it to the matrix). The properties that can be checked without Docker are in
# `tests/deploy/docker.test.ts`, and they run on every `bun test`.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PORT=${BOKY_VERIFY_PORT:-18090}
NAME=bokybot-hub-verify
UNWRITABLE_NAME=bokybot-hub-unwritable
VOLUME=bokybot-hub-verify-data
IMAGE=bokybot/hub:dev
COMPOSE_PROJECT=bokybot-verify
# A string only this build serves: this host already runs other containers that answer
# `/healthz` with `{"status":"ok"}`, and a bare curl would happily accept one of those.
MARKER=viewport-fit=cover

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker rm -f "$UNWRITABLE_NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  docker compose -p "$COMPOSE_PROJECT" -f "$ROOT/deploy/docker-compose.yml" down -v \
    >/dev/null 2>&1 || true
  rmdir "$ROOT/.verify-unwritable" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

if curl -s -m 2 -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null; then
  echo "port $PORT already answers /healthz — something else is there; set BOKY_VERIFY_PORT" >&2
  exit 1
fi

cleanup
echo "building $IMAGE from deploy/Dockerfile"
docker build -q -f "$ROOT/deploy/Dockerfile" -t "$IMAGE" "$ROOT" >/dev/null

echo "starting it on 127.0.0.1:$PORT"
docker run -d --name "$NAME" \
  -p "127.0.0.1:$PORT:8080" \
  -e BOKY_HOST=0.0.0.0 \
  -e BOKY_TLS_TERMINATED_UPSTREAM=1 \
  -e "BOKY_ALLOWED_ORIGINS=http://localhost:$PORT,http://127.0.0.1:$PORT" \
  -v "$VOLUME:/data" \
  --security-opt no-new-privileges:true \
  "$IMAGE" >/dev/null

wait_healthy() {
  i=0
  while [ "$(docker inspect -f '{{.State.Health.Status}}' "$NAME" 2>/dev/null || echo starting)" != "healthy" ]; do
    i=$((i + 1))
    if [ "$i" -gt 60 ]; then
      echo "never became healthy:" >&2
      docker logs "$NAME" >&2
      exit 1
    fi
    sleep 1
  done
}

echo "waiting for the image's own health check"
wait_healthy

fail=0
check() { # description expected actual
  if [ "$2" = "$3" ]; then
    echo "ok   $1"
  else
    echo "FAIL $1: expected [$2], got [$3]"
    fail=1
  fi
}

inside() { docker exec "$NAME" "$@"; }

check "runs as an unprivileged user (uid)" "1000" "$(inside id -u)"
check "that user is not root" "no" "$(inside sh -c 'id -u | grep -qx 0 && echo yes || echo no')"
check "the UI is baked into the image" "1" \
  "$(inside bun -e "const h = await (await fetch('http://127.0.0.1:8080/')).text(); console.log(h.includes('$MARKER') ? 1 : 0)")"
check "healthz answers inside the container" '{"status":"ok"}' \
  "$(inside bun -e "console.log(await (await fetch('http://127.0.0.1:8080/healthz')).text())")"
check "/data is writable by that user" "writable" \
  "$(inside sh -c 'touch /data/probe && echo writable')"
# DF-33: exercise the real package manager and Node runtime, not a fixture executable.
CLAUDE_VERSION=$(docker exec -i "$NAME" bun -e "console.log((await Bun.stdin.json())['claude-code'].version)" \
  < "$ROOT/packages/hub/src/runtimes/runtimes.lock.json")
inside sh -eu -c '
  prefix=$(mktemp -d /data/claude-verify-XXXXXX)
  trap '\''rm -rf "$prefix"'\'' EXIT
  HOME="$prefix" npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund \
    "@anthropic-ai/claude-code@$1"
  # npm fetched the pinned optional native package, but --ignore-scripts leaves
  # its launcher unprepared. Run only the Claude package hook, not dependency hooks.
  HOME="$prefix" node "$prefix/node_modules/@anthropic-ai/claude-code/install.cjs"
  actual=$(HOME="$prefix" "$prefix/node_modules/.bin/claude" --version)
  test "$actual" = "$1 (Claude Code)"
' sh "$CLAUDE_VERSION"
check "no node_modules in the runtime image" "0" \
  "$(inside sh -c 'ls -d /app/node_modules 2>/dev/null | wc -l' | tr -d ' ')"
check "the runtime image carries no sources" "0" \
  "$(inside sh -c 'ls -d /app/packages 2>/dev/null | wc -l' | tr -d ' ')"
check "the token is generated and printed once" "1" \
  "$(docker logs "$NAME" 2>&1 | grep -c 'BOKY_TOKEN was not set')"
check "published on loopback only" "1" \
  "$(docker port "$NAME" 8080/tcp | grep -c '^127\.0\.0\.1:')"

# From the host, over the published port: what the operator actually uses.
check "the host reaches the published UI" "1" \
  "$(curl -s -m 5 "http://127.0.0.1:$PORT/" | grep -c "$MARKER")"
check "the host reaches healthz" "1" \
  "$(curl -s -m 5 "http://127.0.0.1:$PORT/healthz" | grep -c '"status":"ok"')"

# State lives on the volume, not in the container.
inside sh -c 'echo kept > /data/persist-probe'
docker restart "$NAME" >/dev/null
wait_healthy
check "the volume survives a restart" "kept" "$(inside cat /data/persist-probe)"

# The failure the health check exists to catch. Nothing writes /data at boot, so without this
# an unwritable data directory would look healthy until the first write — which is exactly what
# a bind mount does when nobody chowns it. Run the image's own health command, taken from the
# image, so this cannot drift from the Dockerfile.
echo
echo "an unusable /data must be reported, not hidden"
mkdir -p "$ROOT/.verify-unwritable"
# Let Docker itself evaluate the image's health check, with the timings tightened so the
# verdict arrives in seconds instead of a minute.
docker rm -f "$UNWRITABLE_NAME" >/dev/null 2>&1 || true
docker run -d --name "$UNWRITABLE_NAME" \
  -v "$ROOT/.verify-unwritable:/data" \
  --health-interval=1s --health-retries=2 --health-start-period=0s --health-timeout=2s \
  "$IMAGE" >/dev/null
state=starting
i=0
while [ "$state" != "unhealthy" ]; do
  i=$((i + 1))
  if [ "$i" -gt 30 ]; then break; fi
  sleep 1
  state=$(docker inspect -f '{{.State.Health.Status}}' "$UNWRITABLE_NAME" 2>/dev/null || echo missing)
done
if [ "$state" = "unhealthy" ]; then
  echo "ok   an unwritable /data is reported unhealthy"
else
  echo "FAIL an unwritable /data reported [$state], not unhealthy"
  fail=1
fi
docker rm -f "$UNWRITABLE_NAME" >/dev/null 2>&1 || true
rmdir "$ROOT/.verify-unwritable" >/dev/null 2>&1 || true

if [ "$fail" = 0 ]; then
  echo
  echo "IMAGE VERIFIED"
else
  echo
  echo "IMAGE VERIFICATION FAILED" >&2
  docker logs "$NAME" >&2
  exit 1
fi

# ── The path an operator actually takes ─────────────────────────────────────────
# The checks above drive the image directly. This drives the compose file itself, because a
# mistake there — a volume that never gets mounted, an environment name that does not match the
# config module, a published port that disagrees with the allowed origins — passes every check
# above and still fails for the operator.
echo
echo "the compose path: docker compose up"

# Release the port the direct run above is still holding.
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker volume rm "$VOLUME" >/dev/null 2>&1 || true

export BOKY_HOST_PORT="$PORT"
COMPOSE="docker compose -p $COMPOSE_PROJECT -f $ROOT/deploy/docker-compose.yml"

$COMPOSE config -q || {
  echo "the compose file is not valid" >&2
  exit 1
}
$COMPOSE up -d --no-build >/dev/null

hub_id() { $COMPOSE ps -q hub; }
i=0
until [ "$(docker inspect -f '{{.State.Health.Status}}' "$(hub_id)" 2>/dev/null || echo starting)" = "healthy" ]; do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then
    echo "the compose service never became healthy:" >&2
    $COMPOSE logs >&2
    exit 1
  fi
  sleep 1
done

compose_fail=0
check_compose() {
  if [ "$2" = "$3" ]; then
    echo "ok   $1"
  else
    echo "FAIL $1: expected [$2], got [$3]"
    compose_fail=1
  fi
}

check_compose "compose serves the baked-in UI on the published port" "1" \
  "$(curl -s -m 5 "http://127.0.0.1:$PORT/" | grep -c "$MARKER")"
check_compose "compose answers healthz" "1" \
  "$(curl -s -m 5 "http://127.0.0.1:$PORT/healthz" | grep -c '"status":"ok"')"
check_compose "compose publishes on loopback only" "1" \
  "$(docker port "$(hub_id)" 8080/tcp | grep -c '^127\.0\.0\.1:')"
check_compose "compose mounts a volume at /data" "1" \
  "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}1{{end}}{{end}}' "$(hub_id)")"
check_compose "the allowed origins follow the port the operator published" "1" \
  "$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(hub_id)" | grep -c "http://localhost:$PORT")"

$COMPOSE down -v >/dev/null 2>&1 || true

if [ "$compose_fail" = 0 ]; then
  echo
  echo "COMPOSE VERIFIED"
else
  echo
  echo "COMPOSE VERIFICATION FAILED" >&2
  exit 1
fi
