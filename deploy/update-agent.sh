#!/usr/bin/env bash
# Zero-socket host updater for BokyBot Hub (1-click in-app updates).
#
# Runs on the host (never inside the Hub container). Coordinates exclusively via
# regular files inside the Hub's persistent `<dataDir>/updates/` directory:
#   - Hub reads  `host.json`   (mode, capabilities, progress, errors)
#   - Hub writes `request.json` ({ id, requestedAt }) when the owner clicks Update
#
# Security invariants:
#   - No container socket (`docker.sock`) is ever exposed to containers.
#   - Symlinked or oversized `request.json` files are ignored and deleted.
#   - Only a strict UUID/slug `id` (`^[A-Za-z0-9_-]{8,64}$`) is read from `request.json`
#     for status reporting; no field from `request.json` is ever passed to git, docker,
#     podman, curl, systemd, or shell commands.
#   - Serialized via `flock` so concurrent triggers never race.
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd)
DEPLOY_DIR="$SCRIPT_DIR"
REPO_DIR=$(dirname -- "$SCRIPT_DIR")
MODE=""
DATA_DIR=""
VOLUME_NAME="bokybot-hub-data"
SERVICE_NAME="bokybot-hub"
TARGET_IMAGE=""
CONTAINER_NAME=""
HEALTH_URL=""
PORT=""
BRANCH="main"
CHANNEL=""
STATE_DIR="${BOKY_STATE_DIR:-/var/lib/bokybot}"
ACTION=""

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      MODE="${2:?--mode needs a value}"
      shift 2
      ;;
    --deploy-dir)
      DEPLOY_DIR="${2:?--deploy-dir needs a value}"
      shift 2
      ;;
    --repo-dir)
      REPO_DIR="${2:?--repo-dir needs a value}"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="${2:?--data-dir needs a value}"
      shift 2
      ;;
    --volume)
      VOLUME_NAME="${2:?--volume needs a value}"
      shift 2
      ;;
    --service)
      SERVICE_NAME="${2:?--service needs a value}"
      shift 2
      ;;
    --image)
      TARGET_IMAGE="${2:?--image needs a value}"
      shift 2
      ;;
    --health-url)
      HEALTH_URL="${2:?--health-url needs a value}"
      shift 2
      ;;
    --port)
      PORT="${2:?--port needs a value}"
      shift 2
      ;;
    --branch)
      BRANCH="${2:?--branch needs a value}"
      shift 2
      ;;
    --channel)
      CHANNEL="${2:?--channel needs a value}"
      shift 2
      ;;
    --state-dir)
      STATE_DIR="${2:?--state-dir needs a value}"
      shift 2
      ;;
    --init)
      ACTION="init"
      shift
      ;;
    --once)
      ACTION="once"
      shift
      ;;
    --watch)
      ACTION="watch"
      shift
      ;;
    *)
      echo "bokybot-update-agent: unknown option: $1" >&2
      exit 2
      ;;
  esac
done

case "$MODE" in
  docker-compose | podman-quadlet) ;;
  "")
    if [ -f "$DEPLOY_DIR/docker-compose.yml" ] && command -v docker >/dev/null 2>&1; then
      MODE="docker-compose"
    elif command -v podman >/dev/null 2>&1; then
      MODE="podman-quadlet"
    else
      echo "bokybot-update-agent: specify --mode docker-compose|podman-quadlet" >&2
      exit 2
    fi
    ;;
  *)
    echo "bokybot-update-agent: invalid --mode '$MODE'" >&2
    exit 2
    ;;
esac

if [ -z "$CHANNEL" ]; then
  if [ "$MODE" = "podman-quadlet" ]; then
    CHANNEL="branch"
  else
    CHANNEL="release"
  fi
fi
case "$CHANNEL" in
  release | branch) ;;
  *)
    echo "bokybot-update-agent: --channel must be release or branch" >&2
    exit 2
    ;;
esac
if [ -z "$ACTION" ]; then
  ACTION="once"
fi

if ! printf '%s' "$BRANCH" | grep -Eq '^[A-Za-z0-9._/-]{1,100}$'; then
  echo "bokybot-update-agent: invalid --branch" >&2
  exit 2
fi

say() {
  printf '%s\n' "$*"
}

resolve_port() {
  if [ -n "$PORT" ]; then
    printf '%s' "$PORT"
    return
  fi
  local found=""
  if [ -f "$DEPLOY_DIR/.env" ]; then
    found=$(sed -n 's/^BOKY_HOST_PORT=//p' "$DEPLOY_DIR/.env" 2>/dev/null | tail -n 1 | tr -d '"\r')
  fi
  if [ -z "$found" ] && [ -f "${HOME:-}/deploy/bokybot/hub.env" ]; then
    found=$(sed -n 's/^BOKY_PORT=//p' "${HOME}/deploy/bokybot/hub.env" 2>/dev/null | tail -n 1 | tr -d '"\r')
  fi
  found="${found:-8080}"
  printf '%s' "$found"
}

PORT=$(resolve_port)
if ! printf '%s' "$PORT" | grep -Eq '^[0-9]{1,5}$'; then
  echo "bokybot-update-agent: invalid port '$PORT'" >&2
  exit 2
fi

resolve_data_dir() {
  if [ -n "$DATA_DIR" ]; then
    printf '%s' "$DATA_DIR"
    return
  fi
  if [ "$MODE" = "podman-quadlet" ]; then
    podman volume inspect "$VOLUME_NAME" --format '{{.Mountpoint}}'
    return
  fi
  local cid=""
  if [ -f "$DEPLOY_DIR/docker-compose.yml" ]; then
    cid=$(docker compose -f "$DEPLOY_DIR/docker-compose.yml" ps -q hub 2>/dev/null || true)
  fi
  if [ -n "$cid" ]; then
    local src=""
    src=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' "$cid" 2>/dev/null || true)
    if [ -n "$src" ]; then
      printf '%s' "$src"
      return
    fi
  fi
  if docker volume inspect "$VOLUME_NAME" >/dev/null 2>&1; then
    docker volume inspect "$VOLUME_NAME" --format '{{.Mountpoint}}'
    return
  fi
  local compose_vol=""
  compose_vol=$(docker volume ls --format '{{.Name}}' 2>/dev/null | grep -E '(^|_)hub[-_]?data$' | head -n 1 || true)
  if [ -n "$compose_vol" ]; then
    docker volume inspect "$compose_vol" --format '{{.Mountpoint}}'
    return
  fi
  echo "bokybot-update-agent: could not locate Hub data directory; pass --data-dir" >&2
  exit 1
}

DATA_DIR=$(resolve_data_dir)
UPDATES_DIR="${DATA_DIR%/}/updates"

run_vol_sh() {
  if [ "$MODE" = "podman-quadlet" ]; then
    podman unshare sh -s -- "$@"
  else
    sh -s -- "$@"
  fi
}

json_escape() {
  printf '%s' "$1" | tr '\r\n\t' '   ' | sed 's/\\/\\\\/g; s/"/\\"/g' | cut -c1-480
}

json_str_or_null() {
  if [ -z "${1:-}" ]; then
    printf 'null'
  else
    printf '"%s"' "$(json_escape "$1")"
  fi
}

write_host_json() {
  local status="$1"
  local req_id="${2:-}"
  local progress="${3:-}"
  local error_msg="${4:-}"
  local applied_ver="${5:-}"
  local applied_commit="${6:-}"
  local now_ms
  now_ms=$(($(date +%s) * 1000))

  local payload
  payload=$(printf '{\n  "mode": "%s",\n  "channel": "%s",\n  "branch": "%s",\n  "canApply": true,\n  "updaterReady": true,\n  "updatedAt": %s,\n  "status": "%s",\n  "requestId": %s,\n  "progressMessage": %s,\n  "error": %s,\n  "appliedVersion": %s,\n  "appliedCommit": %s\n}\n' \
    "$MODE" \
    "$CHANNEL" \
    "$BRANCH" \
    "$now_ms" \
    "$status" \
    "$(json_str_or_null "$req_id")" \
    "$(json_str_or_null "$progress")" \
    "$(json_str_or_null "$error_msg")" \
    "$(json_str_or_null "$applied_ver")" \
    "$(json_str_or_null "$applied_commit")")

  run_vol_sh "$DATA_DIR" "$UPDATES_DIR" "$payload" <<'EOF'
set -eu
data_dir="$1"
dir="$2"
content="$3"
owner=$(stat -c '%u:%g' "$data_dir" 2>/dev/null || true)
mkdir -p "$dir"
chmod 755 "$dir"
if [ -n "$owner" ]; then chown "$owner" "$dir" 2>/dev/null || true; fi
tmp="$dir/host.json.tmp.$$"
printf '%s' "$content" >"$tmp"
chmod 644 "$tmp"
if [ -n "$owner" ]; then chown "$owner" "$tmp" 2>/dev/null || true; fi
mv -f "$tmp" "$dir/host.json"
EOF
}

extract_request_id() {
  local raw="$1"
  local id=""
  if command -v jq >/dev/null 2>&1; then
    id=$(printf '%s' "$raw" | jq -r 'if type == "object" and (.id | type == "string") then .id else "" end' 2>/dev/null || true)
  elif command -v python3 >/dev/null 2>&1; then
    id=$(printf '%s' "$raw" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    if isinstance(data, dict) and isinstance(data.get("id"), str):
        print(data["id"])
except Exception:
    pass
' 2>/dev/null || true)
  else
    id=$(printf '%s' "$raw" | tr -d '\r\n' | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([A-Za-z0-9_-]*\)".*/\1/p' | head -n 1)
  fi
  if printf '%s' "$id" | grep -Eq '^[A-Za-z0-9_-]{8,64}$'; then
    printf '%s' "$id"
  fi
}

pop_request() {
  # Returns:
  #   0 + echoes REQ_ID when a valid regular file request.json was popped
  #   1 when no request.json exists
  #   2 when request.json is invalid/symlink/oversized (deleted safely)
  local raw=""
  local rc=0
  raw=$(run_vol_sh "$UPDATES_DIR" <<'EOF'
set -eu
req="$1/request.json"
[ -e "$req" ] || [ -L "$req" ] || exit 10
if [ -L "$req" ] || [ ! -f "$req" ]; then
  rm -f "$req"
  exit 11
fi
bytes=$(wc -c <"$req" | tr -d '[:space:]')
if [ -z "$bytes" ] || [ "$bytes" -gt 4096 ]; then
  rm -f "$req"
  exit 11
fi
cat "$req"
rm -f "$req"
EOF
  ) || rc=$?

  if [ "$rc" -eq 10 ]; then
    return 1
  fi
  if [ "$rc" -ne 0 ]; then
    return 2
  fi
  local id=""
  id=$(extract_request_id "$raw")
  if [ -z "$id" ]; then
    return 2
  fi
  printf '%s' "$id"
  return 0
}

wait_health() {
  local i=0
  while [ "$i" -le 45 ]; do
    if [ "$MODE" = "podman-quadlet" ]; then
      if [ -n "$HEALTH_URL" ]; then
        if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
          return 0
        fi
      else
        if podman exec "$CONTAINER_NAME" bun -e 'const r = await fetch("http://127.0.0.1:8080/healthz"); process.exit(r.ok ? 0 : 1)' >/dev/null 2>&1; then
          return 0
        fi
      fi
    else
      if curl -fsS "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
        return 0
      fi
    fi
    i=$((i + 1))
    sleep 2
  done
  return 1
}

resolve_quadlet_targets() {
  local quadlet="${HOME:-}/.config/containers/systemd/${SERVICE_NAME}.container"
  if [ -z "$TARGET_IMAGE" ] && [ -f "$quadlet" ]; then
    TARGET_IMAGE=$(sed -n 's/^Image=//p' "$quadlet" 2>/dev/null | head -n 1 | tr -d '\r')
  fi
  TARGET_IMAGE="${TARGET_IMAGE:-localhost/bokybot-hub:latest}"
  if [ -f "$quadlet" ]; then
    CONTAINER_NAME=$(sed -n 's/^ContainerName=//p' "$quadlet" 2>/dev/null | head -n 1 | tr -d '\r')
  fi
  CONTAINER_NAME="${CONTAINER_NAME:-$SERVICE_NAME}"
}

apply_podman_quadlet() {
  local req_id="$1"
  resolve_quadlet_targets
  write_host_json "applying" "$req_id" "Fetching latest BokyBot updates..."

  local dirty
  dirty=$(git -C "$REPO_DIR" status --porcelain 2>/dev/null || true)
  if [ -n "$dirty" ]; then
    write_host_json "failed" "$req_id" "" "Working tree has local changes; refusing automatic update."
    return 1
  fi

  local old_commit
  old_commit=$(git -C "$REPO_DIR" rev-parse HEAD)
  local old_image_id=""
  old_image_id=$(podman image inspect "$TARGET_IMAGE" --format '{{.Id}}' 2>/dev/null || true)

  if ! git -C "$REPO_DIR" fetch --prune origin "$BRANCH" >/dev/null 2>&1; then
    write_host_json "failed" "$req_id" "" "Failed to fetch updates from origin."
    return 1
  fi

  if ! git -C "$REPO_DIR" merge-base --is-ancestor HEAD FETCH_HEAD >/dev/null 2>&1; then
    write_host_json "failed" "$req_id" "" "Current branch has unpushed local commits; cannot fast-forward automatically."
    return 1
  fi

  local target_commit
  target_commit=$(git -C "$REPO_DIR" rev-parse FETCH_HEAD)
  if [ "$old_commit" = "$target_commit" ]; then
    write_host_json "updated" "$req_id" "Already up to date." "" "dev-${old_commit:0:7}" "$old_commit"
    return 0
  fi

  if ! git -C "$REPO_DIR" merge --ff-only FETCH_HEAD >/dev/null 2>&1; then
    write_host_json "failed" "$req_id" "" "Could not fast-forward repository cleanly."
    return 1
  fi

  local new_commit
  new_commit=$(git -C "$REPO_DIR" rev-parse HEAD)
  local new_short="${new_commit:0:7}"
  local new_ver="dev-${new_short}"

  if [ -n "$old_image_id" ]; then
    podman tag "$TARGET_IMAGE" localhost/bokybot-hub:rollback-prev >/dev/null 2>&1 || true
  fi

  write_host_json "applying" "$req_id" "Building updated BokyBot image (${new_short})..."

  local reg_conf
  reg_conf=$(mktemp)
  cleanup_reg_conf() {
    rm -f "$reg_conf"
  }
  cat >"$reg_conf" <<'EOF'
unqualified-search-registries = ["docker.io"]

[aliases]
"oven/bun" = "docker.io/oven/bun"
EOF

  local build_ok=0
  if CONTAINERS_REGISTRIES_CONF="$reg_conf" podman build \
    -f "$REPO_DIR/deploy/Dockerfile" \
    --build-arg "BOKY_VERSION=${new_ver}" \
    --build-arg "BOKY_COMMIT=${new_commit}" \
    -t "$TARGET_IMAGE" \
    -t "localhost/bokybot-hub:${new_short}" \
    "$REPO_DIR"; then
    build_ok=1
  fi
  cleanup_reg_conf

  if [ "$build_ok" -ne 1 ]; then
    git -C "$REPO_DIR" reset --hard "$old_commit" >/dev/null 2>&1 || true
    write_host_json "failed" "$req_id" "" "Container build failed; kept running version."
    return 1
  fi

  write_host_json "restarting" "$req_id" "Restarting BokyBot..."
  if ! systemctl --user restart "$SERVICE_NAME" || ! wait_health; then
    if podman image exists localhost/bokybot-hub:rollback-prev >/dev/null 2>&1; then
      podman tag localhost/bokybot-hub:rollback-prev "$TARGET_IMAGE" >/dev/null 2>&1 || true
    fi
    git -C "$REPO_DIR" reset --hard "$old_commit" >/dev/null 2>&1 || true
    systemctl --user restart "$SERVICE_NAME" >/dev/null 2>&1 || true
    wait_health || true
    write_host_json "failed" "$req_id" "" "Updated Hub failed healthcheck and rolled back cleanly."
    return 1
  fi

  write_host_json "updated" "$req_id" "" "" "$new_ver" "$new_commit"
  return 0
}

apply_docker_compose() {
  local req_id="$1"
  write_host_json "applying" "$req_id" "Verifying and pulling signed update..."

  local rc=0
  /bin/sh "$DEPLOY_DIR/install.sh" --unattended || rc=$?
  if [ "$rc" -ne 0 ]; then
    write_host_json "failed" "$req_id" "" "Update verification or restart failed; previous Hub kept running."
    return 1
  fi

  write_host_json "restarting" "$req_id" "Waiting for updated BokyBot..."
  if ! wait_health; then
    write_host_json "failed" "$req_id" "" "Updated Hub failed healthcheck."
    return 1
  fi

  local ver=""
  if [ -s "$STATE_DIR/release-version" ]; then
    ver=$(head -n 1 "$STATE_DIR/release-version" 2>/dev/null | tr -d '\r')
  fi
  write_host_json "updated" "$req_id" "" "" "$ver" ""
  return 0
}

process_one() {
  local req_id=""
  local rc=0
  req_id=$(pop_request) || rc=$?
  if [ "$rc" -eq 1 ]; then
    return 0
  fi
  if [ "$rc" -ne 0 ]; then
    write_host_json "failed" "" "" "Ignored invalid or symlinked update request."
    return 0
  fi

  say "bokybot-update-agent: processing request $req_id ($MODE / $CHANNEL)"
  if [ "$MODE" = "podman-quadlet" ]; then
    apply_podman_quadlet "$req_id" || true
  else
    apply_docker_compose "$req_id" || true
  fi
  return 0
}

LOCK_DIR="${XDG_RUNTIME_DIR:-/tmp}"
LOCK_FILE="$LOCK_DIR/bokybot-update-agent-${MODE}.lock"

acquire_lock() {
  mkdir -p "$LOCK_DIR"
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    say "bokybot-update-agent: another updater instance is already active"
    exit 0
  fi
}

case "$ACTION" in
  init)
    acquire_lock
    write_host_json "idle"
    ;;
  once)
    acquire_lock
    if ! run_vol_sh "$UPDATES_DIR" <<'EOF'
test -e "$1/host.json" && test ! -L "$1/host.json"
EOF
    then
      write_host_json "idle"
    fi
    process_one
    ;;
  watch)
    acquire_lock
    write_host_json "idle"
    STOP=0
    trap 'STOP=1' INT TERM
    while [ "$STOP" -eq 0 ]; do
      process_one || true
      sleep 3 &
      wait $! 2>/dev/null || true
    done
    ;;
esac
