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
SCRIPT_PATH="$SCRIPT_DIR/$(basename -- "$0")"
ORIG_ARGS=("$@")
DEPLOY_DIR="$SCRIPT_DIR"
REPO_DIR=$(dirname -- "$SCRIPT_DIR")
REPO_URL=""
MODE=""
DATA_DIR=""
DATA_DIR_EXPLICIT=0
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
    --repo-url)
      REPO_URL="${2:?--repo-url needs a value}"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="${2:?--data-dir needs a value}"
      DATA_DIR_EXPLICIT=1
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

declare -a CLEANUP_PATHS=()
ACTIVE_CHILD_PID=""

register_cleanup() {
  CLEANUP_PATHS+=("$1")
}

unregister_cleanup() {
  local target="$1"
  local -a kept=()
  local p
  for p in "${CLEANUP_PATHS[@]}"; do
    if [ "$p" != "$target" ]; then
      kept+=("$p")
    fi
  done
  CLEANUP_PATHS=("${kept[@]}")
}

cleanup_path() {
  local target="${1:-}"
  [ -n "$target" ] || return 0
  rm -rf "$target" 2>/dev/null || true
  unregister_cleanup "$target"
}

make_private_fifo() {
  local dir=""
  dir=$(mktemp -d "${TMPDIR:-/tmp}/bokybot-fifo.XXXXXX") || return 1
  chmod 700 "$dir" 2>/dev/null || true
  if ! mkfifo -m 0600 "$dir/pipe"; then
    rm -rf "$dir" 2>/dev/null || true
    return 1
  fi
  printf '%s' "$dir"
}

run_cleanup() {
  exec 7<&- 2>/dev/null || true
  if [ -n "$ACTIVE_CHILD_PID" ]; then
    kill "$ACTIVE_CHILD_PID" 2>/dev/null || true
    ACTIVE_CHILD_PID=""
  fi
  if [ "${#CLEANUP_PATHS[@]}" -gt 0 ]; then
    local p
    for p in "${CLEANUP_PATHS[@]}"; do
      [ -n "$p" ] && rm -rf "$p" 2>/dev/null || true
    done
    CLEANUP_PATHS=()
  fi
}

trap 'run_cleanup' EXIT

now_ms() {
  local raw=""
  raw=$(date +%s%3N 2>/dev/null || true)
  case "$raw" in
    [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]*)
      printf '%s' "$raw"
      return
      ;;
  esac
  printf '%s' "$(($(date +%s) * 1000))"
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
  printf '%s' "$1" \
    | tr '\r\n\t' '   ' \
    | tr -d '\000-\010\013\014\016-\037\177' \
    | cut -c1-360 \
    | sed 's/\\/\\\\/g; s/"/\\"/g'
}

# Strip ANSI escapes, control chars, and obvious credential/token patterns before
# writing progress details, errors, or recent log lines into host.json.
sanitize_progress_line() {
  local raw="${1:-}"
  local max_len="${2:-200}"
  printf '%s' "$raw" \
    | sed -E \
      -e 's/\x1b\[[0-9;?]*[ -\/]*[@-~]//g' \
      -e 's/\x1b\][^\x07]*(\x07|\x1b\\)//g' \
      -e 's#([a-zA-Z][a-zA-Z0-9+.-]*://)[^/@[:space:]]+@#\1[redacted]@#g' \
      -e 's/\b(Authorization|Proxy-Authorization|X-API-Key|Private-Token|Cookie|Set-Cookie)[[:space:]]*:[[:space:]]*[^;\r\n]+/\1: [redacted]/gi' \
      -e 's/\b(Bearer|Basic)[[:space:]]+[A-Za-z0-9._~+\/=-]{8,}/\1 [redacted]/gi' \
      -e 's/\b([A-Za-z0-9_.-]*(token|secret|password|passwd|api[_-]?key|apikey|vault[_-]?key|auth|signature|sig))=("[^"]*"|'\''[^'\'']*'\''|[^[:space:]&;"'\'']+)/\1=[redacted]/gi' \
      -e 's/\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/[redacted]/g' \
    | tr '\r\n\t' '   ' \
    | tr -d '\000-\010\013\014\016-\037\177' \
    | sed -E 's/[[:space:]]+/ /g; s/^ //; s/ $//' \
    | cut -c1-"$max_len"
}

json_str_or_null() {
  if [ -z "${1:-}" ]; then
    printf 'null'
  else
    printf '"%s"' "$(json_escape "$1")"
  fi
}

json_int_or_null() {
  if printf '%s' "${1:-}" | grep -Eq '^[0-9]{1,15}$'; then
    printf '%d' "$((10#$1))"
  else
    printf 'null'
  fi
}

phase_rank() {
  case "${1:-}" in
    check) printf '1' ;;
    snapshot) printf '2' ;;
    transfer) printf '3' ;;
    restart) printf '4' ;;
    verify) printf '5' ;;
    *) printf '0' ;;
  esac
}

PROGRESS_STARTED_MS=""
PROGRESS_PERCENT=0
PROGRESS_PHASE=""
PROGRESS_DETAIL=""
declare -a RECENT_LINES=()

reset_progress_state() {
  PROGRESS_STARTED_MS=$(now_ms)
  PROGRESS_PERCENT=0
  PROGRESS_PHASE="check"
  PROGRESS_DETAIL=""
  RECENT_LINES=()
}

push_recent_line() {
  local cleaned=""
  cleaned=$(sanitize_progress_line "${1:-}")
  [ -n "$cleaned" ] || return 0
  local count="${#RECENT_LINES[@]}"
  if [ "$count" -gt 0 ] && [ "${RECENT_LINES[$((count - 1))]}" = "$cleaned" ]; then
    return 0
  fi
  RECENT_LINES+=("$cleaned")
  if [ "${#RECENT_LINES[@]}" -gt 16 ]; then
    RECENT_LINES=("${RECENT_LINES[@]:1}")
  fi
}

recent_lines_json() {
  local count="${#RECENT_LINES[@]}"
  if [ "$count" -eq 0 ]; then
    printf 'null'
    return
  fi
  local out="["
  local i=0
  while [ "$i" -lt "$count" ]; do
    if [ "$i" -gt 0 ]; then
      out="${out}, "
    fi
    out="${out}\"$(json_escape "${RECENT_LINES[$i]}")\""
    i=$((i + 1))
  done
  out="${out}]"
  printf '%s' "$out"
}

write_host_json() {
  local status="$1"
  local req_id="${2:-}"
  local progress="${3:-}"
  local error_msg="${4:-}"
  local applied_ver="${5:-}"
  local applied_commit="${6:-}"
  local pct="${7:-}"
  local phase="${8:-}"
  local detail="${9:-}"
  local ts_ms
  ts_ms=$(now_ms)

  if [ "$status" = "updated" ] && [ -z "$pct" ]; then
    pct="100"
    phase="${phase:-verify}"
  fi
  if [ "$status" = "applying" ] || [ "$status" = "restarting" ] || [ "$status" = "updated" ]; then
    if [ -z "$detail" ] && [ -n "$progress" ]; then
      detail="$progress"
    fi
  fi

  local started_json="null"
  local recent_json="null"
  if [ "$status" != "idle" ]; then
    started_json=$(json_int_or_null "$PROGRESS_STARTED_MS")
    if [ "$status" = "applying" ] || [ "$status" = "restarting" ] || [ "$status" = "updated" ]; then
      recent_json=$(recent_lines_json)
    fi
  fi

  if [ -n "$error_msg" ]; then
    error_msg=$(sanitize_progress_line "$error_msg" 360)
  fi

  local payload
  payload=$(printf '{\n  "mode": "%s",\n  "channel": "%s",\n  "branch": "%s",\n  "canApply": true,\n  "updaterReady": true,\n  "updatedAt": %s,\n  "status": "%s",\n  "requestId": %s,\n  "progressMessage": %s,\n  "progressPercent": %s,\n  "progressPhase": %s,\n  "progressDetail": %s,\n  "startedAt": %s,\n  "recentLines": %s,\n  "error": %s,\n  "appliedVersion": %s,\n  "appliedCommit": %s\n}\n' \
    "$MODE" \
    "$CHANNEL" \
    "$BRANCH" \
    "$ts_ms" \
    "$status" \
    "$(json_str_or_null "$req_id")" \
    "$(json_str_or_null "$progress")" \
    "$(json_int_or_null "$pct")" \
    "$(json_str_or_null "$phase")" \
    "$(json_str_or_null "$detail")" \
    "$started_json" \
    "$recent_json" \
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
tmp=$(mktemp "$dir/host.json.tmp.XXXXXX")
printf '%s' "$content" >"$tmp"
chmod 644 "$tmp"
if [ -n "$owner" ]; then chown "$owner" "$tmp" 2>/dev/null || true; fi
mv -f "$tmp" "$dir/host.json"
EOF
}

# Report monotonic structured progress while keeping progressMessage populated
# for backwards compatibility with older Hubs.
report_progress() {
  local status="$1"
  local req_id="$2"
  local target_pct="$3"
  local phase="$4"
  local detail="$5"
  local log_line="${6:-}"

  if ! printf '%s' "$target_pct" | grep -Eq '^[0-9]{1,3}$'; then
    target_pct="$PROGRESS_PERCENT"
  else
    target_pct=$((10#$target_pct))
  fi
  local max_cap=100
  if [ "$status" != "updated" ]; then
    max_cap=99
  fi
  if [ "$target_pct" -gt "$max_cap" ]; then
    target_pct="$max_cap"
  fi
  if [ "$target_pct" -lt "$PROGRESS_PERCENT" ]; then
    target_pct="$PROGRESS_PERCENT"
  fi
  PROGRESS_PERCENT="$target_pct"

  if [ -n "$phase" ]; then
    local cur_rank
    local next_rank
    cur_rank=$(phase_rank "$PROGRESS_PHASE")
    next_rank=$(phase_rank "$phase")
    if [ "$next_rank" -ge "$cur_rank" ]; then
      PROGRESS_PHASE="$phase"
    fi
  fi

  PROGRESS_DETAIL=$(sanitize_progress_line "$detail")
  if [ -n "$log_line" ]; then
    push_recent_line "$log_line"
  elif [ -n "$PROGRESS_DETAIL" ]; then
    push_recent_line "$PROGRESS_DETAIL"
  fi
  write_host_json "$status" "$req_id" "$PROGRESS_DETAIL" "" "" "" "$PROGRESS_PERCENT" "$PROGRESS_PHASE" "$PROGRESS_DETAIL"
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
  local req_id="${1:-}"
  local i=0
  local last_report_i=-10
  while [ "$i" -le 50 ]; do
    if [ "$MODE" = "podman-quadlet" ]; then
      local svc_state=""
      svc_state=$(systemctl --user is-active "$SERVICE_NAME" 2>/dev/null | tr -d '\r[:space:]' || true)
      if [ "$svc_state" = "failed" ]; then
        return 1
      fi
      if [ -n "$HEALTH_URL" ]; then
        if curl -fsS --connect-timeout 2 --max-time 4 "$HEALTH_URL" >/dev/null 2>&1; then
          return 0
        fi
      else
        if podman exec "$CONTAINER_NAME" bun -e 'const r = await fetch("http://127.0.0.1:8080/healthz"); process.exit(r.ok ? 0 : 1)' >/dev/null 2>&1; then
          return 0
        fi
      fi
    else
      if curl -fsS --connect-timeout 2 --max-time 4 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
        return 0
      fi
    fi
    i=$((i + 1))
    if [ -n "$req_id" ] && [ $((i - last_report_i)) -ge 2 ]; then
      local verify_pct=$((92 + (i * 7) / 50))
      if [ "$verify_pct" -gt 98 ]; then
        verify_pct=98
      fi
      report_progress "restarting" "$req_id" "$verify_pct" "verify" "Verifying updated Hub health…"
      last_report_i="$i"
    fi
    if [ "$i" -le 10 ]; then
      sleep 0.5
    elif [ "$i" -le 25 ]; then
      sleep 1
    else
      sleep 2
    fi
  done
  return 1
}

format_duration() {
  local secs="${1:-0}"
  if [ "$secs" -lt 60 ]; then
    printf '%ss' "$secs"
  else
    printf '%sm %ss' "$((secs / 60))" "$((secs % 60))"
  fi
}

resolve_prebuilt_image_ref() {
  local repo_url="$1"
  local commit="$2"
  if [ "${BOKY_PREBUILT_IMAGE:-1}" = "0" ]; then
    return 1
  fi
  local image_repo="${BOKY_PREBUILT_IMAGE_REPO:-}"
  if [ -n "$image_repo" ]; then
    if ! printf '%s' "$image_repo" | grep -Eq '^[a-z0-9][a-z0-9._/-]*$'; then
      return 1
    fi
    printf '%s:sha-%s' "$image_repo" "$commit"
    return 0
  fi
  local cleaned="${repo_url%/}"
  cleaned="${cleaned%.git}"
  local slug=""
  slug=$(printf '%s' "$cleaned" | sed -nE \
    -e 's#^https://github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)$#\1#p' \
    -e 's#^ssh://git@github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)$#\1#p' \
    -e 's#^git@github\.com:([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)$#\1#p' \
    | head -n 1 | tr '[:upper:]' '[:lower:]')
  if [ -z "$slug" ] || [[ "$slug" == *".."* ]]; then
    return 1
  fi
  printf 'ghcr.io/%s:sha-%s' "$slug" "$commit"
}

# Convert a byte ratio expression like "12.4MiB / 45.6MiB" into 0..100 integer percent.
parse_byte_ratio_pct() {
  awk -v s="$1" '
    function unit_mult(u) {
      u = tolower(u)
      if (u == "b") return 1
      if (u == "kb") return 1000
      if (u == "kib") return 1024
      if (u == "mb") return 1000000
      if (u == "mib") return 1048576
      if (u == "gb") return 1000000000
      if (u == "gib") return 1073741824
      if (u == "tb") return 1000000000000
      if (u == "tib") return 1099511627776
      return 0
    }
    BEGIN {
      if (match(s, /([0-9]+(\.[0-9]+)?)[[:space:]]*([KkMmGgTt]?[Ii]?[Bb])[[:space:]]*\/[[:space:]]*([0-9]+(\.[0-9]+)?)[[:space:]]*([KkMmGgTt]?[Ii]?[Bb])/)) {
        part = substr(s, RSTART, RLENGTH)
        gsub(/[[:space:]]+/, "", part)
        split(part, halves, "/")
        if (match(halves[1], /^[0-9]+(\.[0-9]+)?/)) {
          v1 = substr(halves[1], RSTART, RLENGTH) + 0
          u1 = substr(halves[1], RSTART + RLENGTH)
        }
        if (match(halves[2], /^[0-9]+(\.[0-9]+)?/)) {
          v2 = substr(halves[2], RSTART, RLENGTH) + 0
          u2 = substr(halves[2], RSTART + RLENGTH)
        }
        m1 = unit_mult(u1); m2 = unit_mult(u2)
        if (m1 > 0 && m2 > 0 && v2 > 0) {
          pct = int((v1 * m1 * 100) / (v2 * m2))
          if (pct < 0) pct = 0
          if (pct > 100) pct = 100
          print pct
        }
      }
    }
  '
}

# Stream `docker pull` / `podman pull` output through a FIFO and emit monotonic
# granular 14..78% progress updates + layer details.
run_pull_with_progress() {
  local runtime="$1"
  local req_id="$2"
  local image_ref="$3"
  local pull_log="$4"

  local fifo_dir=""
  fifo_dir=$(make_private_fifo) || return 1
  register_cleanup "$fifo_dir"
  local fifo="$fifo_dir/pipe"

  : >"$pull_log"
  (
    set +e
    if command -v stdbuf >/dev/null 2>&1; then
      if command -v timeout >/dev/null 2>&1; then
        timeout 180 "$runtime" pull "$image_ref" 2>&1 | stdbuf -i0 -o0 tr '\r' '\n'
        exit "${PIPESTATUS[0]}"
      else
        "$runtime" pull "$image_ref" 2>&1 | stdbuf -i0 -o0 tr '\r' '\n'
        exit "${PIPESTATUS[0]}"
      fi
    else
      if command -v timeout >/dev/null 2>&1; then
        timeout 180 "$runtime" pull "$image_ref" 2>&1
        exit $?
      else
        "$runtime" pull "$image_ref" 2>&1
        exit $?
      fi
    fi
  ) >"$fifo" 2>&1 8>&- 9>&- &
  local pull_pid=$!
  ACTIVE_CHILD_PID="$pull_pid"

  declare -A layer_pct=()
  local layer_count=0
  local saw_manifest=0
  local last_report_s=0
  local last_output_s
  last_output_s=$(date +%s)
  local silent_hang_limit="${BOKY_PULL_SILENT_HANG_SECONDS:-180}"
  if ! printf '%s' "$silent_hang_limit" | grep -Eq '^[1-9][0-9]*$'; then
    silent_hang_limit=180
  fi
  local heartbeat_poll="${BOKY_HEARTBEAT_POLL_SECONDS:-5}"
  if ! printf '%s' "$heartbeat_poll" | grep -Eq '^[1-9][0-9]*$'; then
    heartbeat_poll=5
  fi
  local last_pct="$PROGRESS_PERCENT"
  local last_detail="Pulling prebuilt image…"
  local line=""
  local partial=""
  local chunk=""

  {
    while true; do
      chunk=""
      local read_rc=0
      if IFS= read -t "$heartbeat_poll" -r chunk <&7; then
        read_rc=0
      else
        read_rc=$?
      fi
      if [ "$read_rc" -ne 0 ]; then
        if [ "$read_rc" -gt 128 ]; then
          partial="${partial}${chunk}"
          if ! kill -0 "$pull_pid" 2>/dev/null; then
            if [ -n "$partial" ]; then
              line="$partial"
              partial=""
            else
              break
            fi
          else
            local now_t
            now_t=$(date +%s)
            local silent_for=$((now_t - last_output_s))
            if [ "$silent_for" -lt "$silent_hang_limit" ] && [ $((now_t - last_report_s)) -ge "$heartbeat_poll" ]; then
              local hb_detail="$last_detail"
              if [ "$silent_for" -ge 10 ]; then
                hb_detail="${last_detail} ($(format_duration "$silent_for"))"
              fi
              report_progress "applying" "$req_id" "$PROGRESS_PERCENT" "transfer" "$hb_detail" 7<&-
              last_report_s="$now_t"
            fi
            continue
          fi
        else
          line="${partial}${chunk}"
          partial=""
          if [ -z "$line" ]; then
            break
          fi
        fi
      else
        line="${partial}${chunk}"
        partial=""
      fi
      last_output_s=$(date +%s)
      printf '%s\n' "$line" >>"$pull_log"
    local clean=""
    clean=$(sanitize_progress_line "$line")
    [ -n "$clean" ] || continue

    local cand_pct="$PROGRESS_PERCENT"
    local cand_detail=""
    local verb="Pulling"
    local layer_id=""
    local layer_val=""
    local min_expected=1

    if [[ "$clean" =~ ^([0-9a-fA-F]{6,64}):[[:space:]]+(.+)$ ]]; then
      layer_id="${BASH_REMATCH[1],,}"
      local rest="${BASH_REMATCH[2]}"
      local prev_val="${layer_pct[$layer_id]:-0}"
      if [[ "$rest" =~ ^(Pull\ complete|Already\ exists) ]]; then
        layer_val=100
        if [[ "$rest" =~ ^Pull\ complete ]]; then verb="Extracting"; fi
      elif [[ "$rest" =~ ^Extracting ]]; then
        verb="Extracting"
        local r=""
        r=$(parse_byte_ratio_pct "$rest")
        if [ -n "$r" ]; then
          layer_val=$((74 + (10#$r * 22) / 100))
        else
          layer_val=85
        fi
      elif [[ "$rest" =~ ^Download\ complete ]]; then
        layer_val=72
      elif [[ "$rest" =~ ^Verifying\ Checksum ]]; then
        layer_val=65
      elif [[ "$rest" =~ ^Downloading ]]; then
        local r=""
        r=$(parse_byte_ratio_pct "$rest")
        if [ -n "$r" ]; then
          layer_val=$((10 + (10#$r * 50) / 100))
        else
          layer_val=35
        fi
      elif [[ "$rest" =~ ^(Pulling\ fs\ layer|Waiting|Retrying) ]]; then
        layer_val=5
      fi
      if [ -n "$layer_val" ]; then
        if [ -z "${layer_pct[$layer_id]+x}" ]; then
          layer_count=$((layer_count + 1))
        fi
        if [ "$layer_val" -gt "$prev_val" ]; then
          layer_pct["$layer_id"]="$layer_val"
        fi
      fi
    elif [[ "$clean" =~ ^Copying\ blob[[:space:]]+(sha256:)?([0-9a-fA-F]{6,64})(.*)$ ]]; then
      layer_id="${BASH_REMATCH[2],,}"
      local rest="${BASH_REMATCH[3]}"
      local prev_val="${layer_pct[$layer_id]:-0}"
      if [ "$saw_manifest" -eq 0 ]; then
        min_expected=6
      fi
      if [[ "$rest" =~ (done|skipped) ]]; then
        layer_val=100
      else
        local r=""
        r=$(parse_byte_ratio_pct "$rest")
        if [ -n "$r" ]; then
          layer_val=$((8 + (10#$r * 86) / 100))
        else
          layer_val=35
        fi
      fi
      if [ -z "${layer_pct[$layer_id]+x}" ]; then
        layer_count=$((layer_count + 1))
      fi
      if [ "$layer_val" -gt "$prev_val" ]; then
        layer_pct["$layer_id"]="$layer_val"
      fi
    elif [[ "$clean" =~ ^Copying\ config ]]; then
      saw_manifest=1
      cand_pct=75
      cand_detail="Pulling image · copying config…"
    elif [[ "$clean" =~ ^Writing\ manifest\ to\ image\ destination ]]; then
      saw_manifest=1
      cand_pct=78
      cand_detail="Pulling image · writing manifest…"
    elif [[ "$clean" =~ ^Digest:\ sha256: ]] || [[ "$clean" =~ ^Status:\ (Downloaded\ newer\ image|Image\ is\ up\ to\ date) ]]; then
      cand_pct=79
      cand_detail="Image downloaded · verifying…"
    elif [[ "$clean" =~ ^(Trying\ to\ pull|Getting\ image\ source\ signatures) ]]; then
      cand_pct=15
      cand_detail="Pulling prebuilt image…"
    fi

    if [ -n "$layer_id" ] && [ "$layer_count" -gt 0 ]; then
      local sum=0
      local finished=0
      local k=""
      for k in "${!layer_pct[@]}"; do
        local v="${layer_pct[$k]}"
        sum=$((sum + v))
        if [ "$v" -ge 99 ]; then
          finished=$((finished + 1))
        fi
      done
      local denom="$layer_count"
      if [ "$min_expected" -gt "$denom" ]; then
        denom="$min_expected"
      fi
      local avg=$((sum / denom))
      cand_pct=$((16 + (avg * 60) / 100))
      if [ "$cand_pct" -gt 78 ]; then
        cand_pct=78
      fi
      local active_layer=$((finished + 1))
      if [ "$finished" -ge "$layer_count" ]; then
        active_layer="$finished"
      fi
      if [ "$active_layer" -gt "$denom" ]; then
        active_layer="$denom"
      fi
      if [ "$active_layer" -lt 1 ]; then
        active_layer=1
      fi
      local display_avg="$avg"
      if [ "$display_avg" -lt 1 ]; then display_avg=1; fi
      if [ "$display_avg" -gt 99 ]; then display_avg=99; fi
      cand_detail="${verb} image · layer ${active_layer}/${denom} (${display_avg}%)"
    fi

    local now_s
    now_s=$(date +%s)
    if [ -n "$cand_detail" ]; then
      if [ "$cand_pct" -gt "$last_pct" ] || { [ $((now_s - last_report_s)) -ge 1 ] && [ "$cand_detail" != "$last_detail" ]; }; then
        report_progress "applying" "$req_id" "$cand_pct" "transfer" "$cand_detail" "$clean"
        last_pct="$PROGRESS_PERCENT"
        last_detail="$cand_detail"
        last_report_s="$now_s"
      elif [ $((now_s - last_report_s)) -ge 5 ]; then
        report_progress "applying" "$req_id" "$PROGRESS_PERCENT" "transfer" "$cand_detail" "$clean"
        last_report_s="$now_s"
      fi
    elif [ $((now_s - last_report_s)) -ge 5 ]; then
      report_progress "applying" "$req_id" "$PROGRESS_PERCENT" "transfer" "$last_detail" "$clean" 7<&-
      last_report_s="$now_s"
    fi
  done
  } 7<"$fifo"

  local rc=0
  wait "$pull_pid" || rc=$?
  ACTIVE_CHILD_PID=""
  cleanup_path "$fifo_dir"
  return "$rc"
}

try_pull_prebuilt_image() {
  local runtime="$1"
  local req_id="$2"
  local image_ref="$3"
  local expected_commit="$4"
  local staging_tag="$5"
  local short_sha="${expected_commit:0:7}"

  report_progress "applying" "$req_id" 14 "transfer" "Checking for prebuilt image (${short_sha})…"
  local pull_log
  pull_log=$(mktemp)
  register_cleanup "$pull_log"
  local pull_rc=0
  set +e
  run_pull_with_progress "$runtime" "$req_id" "$image_ref" "$pull_log"
  pull_rc=$?
  set -e
  if [ "$pull_rc" -ne 0 ]; then
    local pull_err=""
    pull_err=$(extract_log_error "$pull_log")
    cleanup_path "$pull_log"
    echo "bokybot-update-agent: prebuilt image $image_ref unavailable${pull_err:+ ($pull_err)}; falling back to local build" >&2
    return 1
  fi
  cleanup_path "$pull_log"

  report_progress "applying" "$req_id" 79 "transfer" "Verifying prebuilt image (${short_sha})…"
  local pulled_commit=""
  pulled_commit=$("$runtime" image inspect "$image_ref" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^BOKY_COMMIT=//p' | tail -n 1 | tr -d '\r[:space:]' || true)
  if ! commits_match "$pulled_commit" "$expected_commit"; then
    echo "bokybot-update-agent: prebuilt image $image_ref commit mismatch (got '${pulled_commit}', expected '${expected_commit}'); falling back to local build" >&2
    return 1
  fi

  local preflight_label=""
  preflight_label=$("$runtime" image inspect "$image_ref" --format '{{index .Config.Labels "org.bokybot.preflight"}}' 2>/dev/null | tr -d '\r[:space:]' || true)
  if [ "$preflight_label" != "1" ]; then
    echo "bokybot-update-agent: prebuilt image $image_ref missing preflight label; falling back to local build" >&2
    return 1
  fi

  if ! "$runtime" tag "$image_ref" "$staging_tag" >/dev/null 2>&1; then
    return 1
  fi
  report_progress "applying" "$req_id" 80 "transfer" "Verified prebuilt image (${short_sha})"
  return 0
}

run_build_with_progress() {
  local req_id="$1"
  local short_sha="$2"
  local build_log="$3"
  shift 4

  local fifo_dir=""
  fifo_dir=$(make_private_fifo) || return 1
  register_cleanup "$fifo_dir"
  local fifo="$fifo_dir/pipe"

  : >"$build_log"
  "$@" >"$fifo" 2>&1 8>&- 9>&- &
  local build_pid=$!
  ACTIVE_CHILD_PID="$build_pid"

  local detail="Building Hub (${short_sha})…"
  local last_detail="$detail"
  local last_pct="$PROGRESS_PERCENT"
  local last_report_s=0
  local last_output_s
  last_output_s=$(date +%s)
  local silent_hang_limit="${BOKY_BUILD_SILENT_HANG_SECONDS:-300}"
  if ! printf '%s' "$silent_hang_limit" | grep -Eq '^[1-9][0-9]*$'; then
    silent_hang_limit=300
  fi
  local heartbeat_poll="${BOKY_HEARTBEAT_POLL_SECONDS:-5}"
  if ! printf '%s' "$heartbeat_poll" | grep -Eq '^[1-9][0-9]*$'; then
    heartbeat_poll=5
  fi
  local stage_hint=""
  local micro_ticks=0
  declare -A node_targets=()
  local line=""
  local partial=""
  local chunk=""

  {
    while true; do
      chunk=""
      local read_rc=0
      if IFS= read -t "$heartbeat_poll" -r chunk <&7; then
        read_rc=0
      else
        read_rc=$?
      fi
      if [ "$read_rc" -ne 0 ]; then
        if [ "$read_rc" -gt 128 ]; then
          partial="${partial}${chunk}"
          if ! kill -0 "$build_pid" 2>/dev/null; then
            if [ -n "$partial" ]; then
              line="$partial"
              partial=""
            else
              break
            fi
          else
            local now_t
            now_t=$(date +%s)
            local silent_for=$((now_t - last_output_s))
            if [ "$silent_for" -lt "$silent_hang_limit" ] && [ $((now_t - last_report_s)) -ge "$heartbeat_poll" ]; then
              local hb_detail="$detail"
              if [ "$silent_for" -ge 10 ]; then
                hb_detail="${detail} · committing layer ($(format_duration "$silent_for"))"
              fi
              report_progress "applying" "$req_id" "$PROGRESS_PERCENT" "transfer" "$hb_detail" 7<&-
              last_report_s="$now_t"
            fi
            continue
          fi
        else
          line="${partial}${chunk}"
          partial=""
          if [ -z "$line" ]; then
            break
          fi
        fi
      else
        line="${partial}${chunk}"
        partial=""
      fi
      last_output_s=$(date +%s)
      printf '%s\n' "$line"
      printf '%s\n' "$line" >>"$build_log"
    local clean=""
    clean=$(sanitize_progress_line "$line")
    [ -n "$clean" ] || continue

    local cand_pct="$PROGRESS_PERCENT"
    local cand_detail="$detail"
    local significant=0

    case "$clean" in
      *"[boky-build] phase: deps"* | *"bun install --frozen-lockfile"*)
        stage_hint="deps"
        micro_ticks=0
        cand_pct=26
        cand_detail="Building Hub · installing dependencies (${short_sha})"
        significant=1
        ;;
      *"[boky-build] phase: nodes"* | *"grep-probe"*)
        stage_hint="nodes"
        micro_ticks=0
        cand_pct=38
        cand_detail="Building Hub · compiling device nodes (${short_sha})"
        significant=1
        ;;
      *"[boky-build] phase: bundle"* | *"@bokybot/ui build"*)
        stage_hint="bundle"
        micro_ticks=0
        cand_pct=48
        cand_detail="Building Hub · bundling web UI & Hub (${short_sha})"
        significant=1
        ;;
      *"[boky-build] phase: runtime"* | *"AS runtime"* | *"COPY --from=build /out/"*)
        stage_hint="runtime"
        micro_ticks=0
        cand_pct=71
        cand_detail="Building Hub · assembling runtime image (${short_sha})"
        significant=1
        ;;
    esac

    if [ "$significant" -eq 0 ]; then
      if [[ "$clean" =~ (bokybot-node-(linux|windows|darwin)-(x64|arm64)(\.exe)?) ]]; then
        local tgt="${BASH_REMATCH[1],,}"
        if [ -z "${node_targets[$tgt]+x}" ]; then
          node_targets["$tgt"]=1
          local done_nodes="${#node_targets[@]}"
          if [ "$done_nodes" -gt 6 ]; then done_nodes=6; fi
          cand_pct=$((40 + (done_nodes * 16) / 6))
          cand_detail="Building Hub · compiling node binaries (${done_nodes}/6)"
          significant=1
        fi
      elif [[ "$clean" =~ ^[Ss][Tt][Ee][Pp][[:space:]]+([0-9]{1,6})/([0-9]{1,6}) ]]; then
        local m=$((10#${BASH_REMATCH[1]}))
        local n=$((10#${BASH_REMATCH[2]}))
        if [ "$n" -gt 0 ] && [ "$m" -ge 1 ] && [ "$m" -le "$n" ]; then
          cand_pct=$((22 + (m * 55) / n))
          cand_detail="Building Hub · step ${m}/${n}"
          significant=1
        fi
      elif [[ "$clean" =~ ^#[0-9]{1,6}[[:space:]]+\[([a-zA-Z0-9_.-]+[[:space:]]+)?([0-9]{1,6})/([0-9]{1,6})\] ]]; then
        local stg="${BASH_REMATCH[1]}"
        stg="${stg% }"
        stg="${stg,,}"
        local m=$((10#${BASH_REMATCH[2]}))
        local n=$((10#${BASH_REMATCH[3]}))
        if [ "$n" -gt 0 ] && [ "$m" -ge 1 ] && [ "$m" -le "$n" ]; then
          if [ "$stg" = "build" ]; then
            cand_pct=$((22 + (m * 46) / n))
          elif [ "$stg" = "android" ]; then
            cand_pct=$((68 + (m * 2) / n))
          elif [ "$stg" = "runtime" ]; then
            cand_pct=$((70 + (m * 8) / n))
          else
            cand_pct=$((22 + (m * 55) / n))
          fi
          if [ -n "$stg" ]; then
            cand_detail="Building Hub · ${stg} step ${m}/${n}"
          else
            cand_detail="Building Hub · step ${m}/${n}"
          fi
          significant=1
        fi
      elif [[ "$clean" =~ ^(COMMIT|Successfully\ tagged|Successfully\ built) ]] || [[ "$clean" == *"exporting layers"* ]] || [[ "$clean" == *"writing image sha256:"* ]]; then
        cand_pct=78
        cand_detail="Building Hub · finalizing image (${short_sha})"
        significant=1
      elif [ "$stage_hint" = "bundle" ] && [[ "$clean" =~ built\ in\ [0-9] ]]; then
        cand_pct=67
        cand_detail="Building Hub · packaging Hub runtime (${short_sha})"
        significant=1
      elif [ -n "$stage_hint" ] && [[ "$clean" =~ (Installed|Resolving|Fetching|Bundled|✓|\([0-9]+/[0-9]+\)\ Installing) ]]; then
        local cap=77
        if [ "$stage_hint" = "deps" ]; then cap=36
        elif [ "$stage_hint" = "nodes" ]; then cap=57
        elif [ "$stage_hint" = "bundle" ]; then cap=69
        fi
        micro_ticks=$((micro_ticks + 1))
        if [ $((micro_ticks % 2)) -eq 1 ] && [ "$PROGRESS_PERCENT" -lt "$cap" ]; then
          cand_pct=$((PROGRESS_PERCENT + 1))
          significant=1
        fi
      fi
    fi

    local now_s
    now_s=$(date +%s)
    if [ "$significant" -eq 1 ]; then
      detail="$cand_detail"
      if [ "$cand_pct" -gt "$last_pct" ] || [ "$detail" != "$last_detail" ] || [ $((now_s - last_report_s)) -ge 1 ]; then
        report_progress "applying" "$req_id" "$cand_pct" "transfer" "$detail" "$clean"
        last_pct="$PROGRESS_PERCENT"
        last_detail="$detail"
        last_report_s="$now_s"
      fi
    elif [ $((now_s - last_report_s)) -ge 5 ]; then
      # Keep heartbeat fresh while real build output is streaming
      report_progress "applying" "$req_id" "$PROGRESS_PERCENT" "transfer" "$detail" "$clean" 7<&-
      last_report_s="$now_s"
    fi
  done
  } 7<"$fifo"

  local rc=0
  wait "$build_pid" || rc=$?
  ACTIVE_CHILD_PID=""
  cleanup_path "$fifo_dir"
  return "$rc"
}

preflight_image_migrations() {
  local runtime="$1"
  local image_ref="$2"
  local mount_src="$3"
  local log_file="$4"
  local label=""
  label=$("$runtime" image inspect "$image_ref" --format '{{index .Config.Labels "org.bokybot.preflight"}}' 2>/dev/null | tr -d '\r[:space:]' || true)
  if [ "$label" != "1" ]; then
    return 0
  fi
  local -a cmd=(
    "$runtime" run --rm
    --network=none
    --read-only
    --cap-drop=all
    --security-opt=no-new-privileges
    --tmpfs /tmp:size=64m
  )
  if [ "$runtime" = "podman" ]; then
    cmd+=(--tmpfs /home/bun:size=16m,mode=0700,U)
  else
    cmd+=(--tmpfs /home/bun:size=16m,mode=0700)
  fi
  cmd+=(-v "${mount_src}:/data:ro" "$image_ref" --check-migrations)
  if command -v timeout >/dev/null 2>&1; then
    timeout 30 "${cmd[@]}" >"$log_file" 2>&1
  else
    "${cmd[@]}" >"$log_file" 2>&1
  fi
}

stamp_last_good_podman() {
  local image_id="$1"
  [ -n "$image_id" ] || return 0
  local repo_part="${TARGET_IMAGE%:*}"
  podman tag "$image_id" "${repo_part}:last-good" >/dev/null 2>&1 || true
  local host_state="${XDG_STATE_HOME:-${HOME:-/tmp}/.local/state}/bokybot"
  if mkdir -p "$host_state" 2>/dev/null; then
    printf '%s\n' "$image_id" >"${host_state}/last-good-image.tmp.$$" 2>/dev/null \
      && mv -f "${host_state}/last-good-image.tmp.$$" "${host_state}/last-good-image" 2>/dev/null \
      || rm -f "${host_state}/last-good-image.tmp.$$" 2>/dev/null || true
  fi
}

resolve_repo_url() {
  local url="$REPO_URL"
  if [ -z "$url" ] && [ -d "$REPO_DIR" ]; then
    url=$(git -C "$REPO_DIR" remote get-url origin 2>/dev/null || true)
  fi
  url="${url:-https://github.com/BokyApps/BokyBot.git}"
  case "$url" in
    "" | -*)
      echo "bokybot-update-agent: invalid repository URL" >&2
      return 1
      ;;
  esac
  if printf '%s' "$url" | grep -q '[[:cntrl:]]'; then
    echo "bokybot-update-agent: invalid repository URL" >&2
    return 1
  fi
  printf '%s' "$url"
}

commits_match() {
  local a="${1:-}"
  local b="${2:-}"
  a=$(printf '%s' "$a" | tr '[:upper:]' '[:lower:]')
  b=$(printf '%s' "$b" | tr '[:upper:]' '[:lower:]')
  if ! printf '%s' "$a" | grep -Eq '^[0-9a-f]{7,40}$'; then
    return 1
  fi
  if ! printf '%s' "$b" | grep -Eq '^[0-9a-f]{7,40}$'; then
    return 1
  fi
  case "$a" in
    "$b"*) return 0 ;;
  esac
  case "$b" in
    "$a"*) return 0 ;;
  esac
  return 1
}

extract_log_error() {
  local file="$1"
  [ -s "$file" ] || return 0
  local line=""
  line=$(grep -E 'error|Error|ERROR|FAIL|fatal|denied|unauthorized|Unauthorized|UNAUTHORIZED|not found|unable to|Could not' "$file" 2>/dev/null | tail -n 1 || true)
  if [ -z "$line" ]; then
    line=$(grep -v '^[[:space:]]*$' "$file" 2>/dev/null | tail -n 1 || true)
  fi
  sanitize_progress_line "$line" 300
}

get_image_boky_version() {
  local runtime="$1"
  local image_ref="$2"
  "$runtime" image inspect "$image_ref" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null \
    | sed -n 's/^BOKY_VERSION=//p' | tail -n 1 | tr -d '\r[:space:]' || true
}

get_running_podman_version() {
  local ver=""
  ver=$(podman inspect "$CONTAINER_NAME" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^BOKY_VERSION=//p' | tail -n 1 | tr -d '\r[:space:]' || true)
  if [ -z "$ver" ]; then
    ver=$(get_image_boky_version podman "$TARGET_IMAGE")
  fi
  printf '%s' "$ver"
}

get_running_docker_version() {
  local hub_image="$1"
  local cid=""
  local ver=""
  if [ -f "$DEPLOY_DIR/docker-compose.yml" ]; then
    cid=$(docker compose -f "$DEPLOY_DIR/docker-compose.yml" ps -q hub 2>/dev/null | head -n 1 || true)
  fi
  if [ -n "$cid" ]; then
    ver=$(docker inspect "$cid" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^BOKY_VERSION=//p' | tail -n 1 | tr -d '\r[:space:]' || true)
  fi
  if [ -z "$ver" ] && [ -n "$hub_image" ]; then
    ver=$(get_image_boky_version docker "$hub_image")
  fi
  printf '%s' "$ver"
}

extract_release_version_from_file() {
  local file="$1"
  [ -f "$file" ] && [ ! -L "$file" ] || return 0
  local ver=""
  ver=$(sed -nE 's/^VERSION="(v?[0-9]+\.[0-9]+\.[0-9]+(\.[0-9]+)?(-[0-9A-Za-z.-]+)?)"$/\1/p' "$file" 2>/dev/null | head -n 1 || true)
  if [ -n "$ver" ] && [ "${ver#v}" = "$ver" ]; then
    ver="v${ver}"
  fi
  printf '%s' "$ver"
}

resolve_source_version() {
  local src_dir="$1"
  local short_sha="$2"
  local ver=""
  ver=$(git -C "$src_dir" tag --points-at HEAD --sort=-v:refname 2>/dev/null \
    | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+(\.[0-9]+)?(-[0-9A-Za-z.-]+)?$' | head -n 1 || true)
  if [ -z "$ver" ]; then
    ver=$(extract_release_version_from_file "$src_dir/deploy/get.sh")
  fi
  if [ -n "$ver" ]; then
    printf '%s' "$ver"
  else
    printf 'dev-%s' "$short_sha"
  fi
}

get_running_podman_commit() {
  local commit=""
  commit=$(podman inspect "$CONTAINER_NAME" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^BOKY_COMMIT=//p' | tail -n 1 | tr -d '\r[:space:]' || true)
  if [ -z "$commit" ]; then
    commit=$(podman image inspect "$TARGET_IMAGE" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^BOKY_COMMIT=//p' | tail -n 1 | tr -d '\r[:space:]' || true)
  fi
  printf '%s' "$commit"
}

get_running_docker_commit() {
  local hub_image="$1"
  local cid=""
  local commit=""
  if [ -f "$DEPLOY_DIR/docker-compose.yml" ]; then
    cid=$(docker compose -f "$DEPLOY_DIR/docker-compose.yml" ps -q hub 2>/dev/null | head -n 1 || true)
  fi
  if [ -n "$cid" ]; then
    commit=$(docker inspect "$cid" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^BOKY_COMMIT=//p' | tail -n 1 | tr -d '\r[:space:]' || true)
  fi
  if [ -z "$commit" ] && [ -n "$hub_image" ]; then
    commit=$(docker image inspect "$hub_image" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^BOKY_COMMIT=//p' | tail -n 1 | tr -d '\r[:space:]' || true)
  fi
  printf '%s' "$commit"
}

clone_latest_branch() {
  local repo_url="$1"
  local branch="$2"
  local dest_dir="$3"
  local err_file="$4"
  local req_id="${5:-}"
  local short_sha="${6:-}"

  if [ -z "$req_id" ]; then
    GIT_TERMINAL_PROMPT=0 git clone --depth 1 --single-branch --no-tags --branch "$branch" -- "$repo_url" "$dest_dir" 2>"$err_file"
    return $?
  fi

  local fifo_dir=""
  fifo_dir=$(make_private_fifo) || return 1
  register_cleanup "$fifo_dir"
  local fifo="$fifo_dir/pipe"

  : >"$err_file"
  (
    set +e
    if command -v stdbuf >/dev/null 2>&1; then
      GIT_TERMINAL_PROMPT=0 git clone --progress --depth 1 --single-branch --no-tags --branch "$branch" -- "$repo_url" "$dest_dir" 2>&1 | stdbuf -i0 -o0 tr '\r' '\n'
      exit "${PIPESTATUS[0]}"
    else
      GIT_TERMINAL_PROMPT=0 git clone --progress --depth 1 --single-branch --no-tags --branch "$branch" -- "$repo_url" "$dest_dir" 2>&1
      exit $?
    fi
  ) >"$fifo" 2>&1 8>&- 9>&- &
  local clone_pid=$!
  ACTIVE_CHILD_PID="$clone_pid"

  local last_pct="$PROGRESS_PERCENT"
  local last_report_s=0
  local last_detail="Downloading source (${short_sha})…"
  local line=""
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\n' "$line" >>"$err_file"
    local clean=""
    clean=$(sanitize_progress_line "$line")
    [ -n "$clean" ] || continue
    local now_s
    now_s=$(date +%s)
    if [[ "$clean" =~ Receiving\ objects:[[:space:]]*([0-9]{1,3})% ]]; then
      local p=$((10#${BASH_REMATCH[1]}))
      if [ "$p" -gt 100 ]; then p=100; fi
      local mapped=$((15 + (p * 5) / 100))
      last_detail="Downloading source (${short_sha}) · ${p}%"
      if [ "$mapped" -gt "$last_pct" ] || [ $((now_s - last_report_s)) -ge 2 ]; then
        report_progress "applying" "$req_id" "$mapped" "transfer" "$last_detail" "$clean"
        last_pct="$PROGRESS_PERCENT"
        last_report_s="$now_s"
      fi
    elif [[ "$clean" =~ Resolving\ deltas:[[:space:]]*([0-9]{1,3})% ]]; then
      local p=$((10#${BASH_REMATCH[1]}))
      if [ "$p" -gt 100 ]; then p=100; fi
      local mapped=$((20 + (p * 2) / 100))
      last_detail="Unpacking source (${short_sha}) · ${p}%"
      if [ "$mapped" -gt "$last_pct" ] || [ $((now_s - last_report_s)) -ge 2 ]; then
        report_progress "applying" "$req_id" "$mapped" "transfer" "$last_detail" "$clean"
        last_pct="$PROGRESS_PERCENT"
        last_report_s="$now_s"
      fi
    elif [ $((now_s - last_report_s)) -ge 5 ]; then
      report_progress "applying" "$req_id" "$PROGRESS_PERCENT" "transfer" "$last_detail" "$clean"
      last_report_s="$now_s"
    fi
  done <"$fifo"

  local rc=0
  wait "$clone_pid" || rc=$?
  ACTIVE_CHILD_PID=""
  cleanup_path "$fifo_dir"
  return "$rc"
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
  reset_progress_state
  resolve_quadlet_targets

  local repo_url=""
  if ! repo_url=$(resolve_repo_url); then
    write_host_json "failed" "$req_id" "" "Invalid repository URL configuration."
    return 1
  fi

  report_progress "applying" "$req_id" 2 "check" "Checking latest commit on ${BRANCH}…"

  local ls_err
  ls_err=$(mktemp)
  register_cleanup "$ls_err"
  local ls_out=""
  local ls_rc=0
  set +e
  ls_out=$(GIT_TERMINAL_PROMPT=0 git ls-remote --heads -- "$repo_url" "refs/heads/$BRANCH" 2>"$ls_err")
  ls_rc=$?
  set -e
  if [ "$ls_rc" -ne 0 ]; then
    cat "$ls_err" >&2 || true
    local detail
    detail=$(extract_log_error "$ls_err")
    rm -f "$ls_err"
    write_host_json "failed" "$req_id" "" "Failed to check updates from origin${detail:+: $detail}."
    return 1
  fi
  rm -f "$ls_err"

  local target_commit=""
  target_commit=$(printf '%s\n' "$ls_out" | awk 'NR==1 {print $1}')
  if ! printf '%s' "$target_commit" | grep -Eq '^[0-9a-f]{40}$'; then
    echo "bokybot-update-agent: branch '$BRANCH' not found on $repo_url" >&2
    write_host_json "failed" "$req_id" "" "Branch '${BRANCH}' was not found on remote."
    return 1
  fi

  local running_commit=""
  running_commit=$(get_running_podman_commit)
  if commits_match "$running_commit" "$target_commit"; then
    local running_ver=""
    running_ver=$(get_running_podman_version)
    say "bokybot-update-agent: already running ${target_commit:0:7}"
    write_host_json "updated" "$req_id" "Already up to date." "" "${running_ver:-dev-${target_commit:0:7}}" "$target_commit" 100 "verify" "Already up to date."
    return 0
  fi

  local update_started_s
  update_started_s=$(date +%s)
  local new_commit="$target_commit"
  local new_short="${target_commit:0:7}"
  local new_ver="dev-${new_short}"
  report_progress "applying" "$req_id" 6 "check" "Found update ${BRANCH}@${new_short}"

  report_progress "applying" "$req_id" 8 "snapshot" "Saving rollback snapshot…"
  local old_image_id=""
  old_image_id=$(podman image inspect "$TARGET_IMAGE" --format '{{.Id}}' 2>/dev/null || true)
  if [ -n "$old_image_id" ]; then
    report_progress "applying" "$req_id" 12 "snapshot" "Rollback snapshot captured"
  else
    report_progress "applying" "$req_id" 12 "snapshot" "Prepared clean update target"
  fi
  local used_prebuilt=0

  local prebuilt_ref=""
  if prebuilt_ref=$(resolve_prebuilt_image_ref "$repo_url" "$target_commit"); then
    if try_pull_prebuilt_image podman "$req_id" "$prebuilt_ref" "$target_commit" "localhost/bokybot-hub:${new_short}"; then
      used_prebuilt=1
      local pulled_ver=""
      pulled_ver=$(get_image_boky_version podman "localhost/bokybot-hub:${new_short}")
      if [ -n "$pulled_ver" ]; then
        new_ver="$pulled_ver"
      fi
      say "bokybot-update-agent: pulled verified prebuilt image $prebuilt_ref"
    fi
  fi

  if [ "$used_prebuilt" -eq 0 ]; then
    local build_src
    build_src=$(mktemp -d "${TMPDIR:-/tmp}/bokybot-update-src.XXXXXX")
    register_cleanup "$build_src"
    local clone_err
    clone_err=$(mktemp)
    register_cleanup "$clone_err"

    report_progress "applying" "$req_id" 15 "transfer" "Downloading source (${new_short})…"
    local clone_rc=0
    set +e
    clone_latest_branch "$repo_url" "$BRANCH" "$build_src" "$clone_err" "$req_id" "$new_short"
    clone_rc=$?
    set -e
    if [ "$clone_rc" -ne 0 ]; then
      cat "$clone_err" >&2 || true
      local cdetail
      cdetail=$(extract_log_error "$clone_err")
      rm -rf "$build_src" "$clone_err"
      write_host_json "failed" "$req_id" "" "Failed to download updates from origin${cdetail:+: $cdetail}."
      return 1
    fi
    rm -f "$clone_err"

    if [ ! -f "$build_src/deploy/Dockerfile" ]; then
      echo "bokybot-update-agent: missing deploy/Dockerfile in cloned $BRANCH" >&2
      rm -rf "$build_src"
      write_host_json "failed" "$req_id" "" "Downloaded repository is missing deploy/Dockerfile."
      return 1
    fi

    new_commit=$(git -C "$build_src" rev-parse HEAD)
    new_short="${new_commit:0:7}"
    new_ver=$(resolve_source_version "$build_src" "$new_short")

    report_progress "applying" "$req_id" 22 "transfer" "Building updated BokyBot image (${new_short})…"

    local reg_conf
    reg_conf=$(mktemp)
    register_cleanup "$reg_conf"
    cat >"$reg_conf" <<'EOF'
unqualified-search-registries = ["docker.io"]
short-name-mode = "permissive"

[aliases]
"oven/bun" = "docker.io/oven/bun"
EOF

    local build_log
    build_log=$(mktemp)
    register_cleanup "$build_log"

    # Use proportional fair-share scheduling (IOWeight=20, nice 10, ionice -c2 -n6) so the
    # live Hub always wins under contention without artificially capping idle SSD throughput
    # (hard 30M/50M ceilings previously stretched Podman layer commits past 20 minutes).
    # Operators on constrained spinning disks may still opt into hard caps via
    # BOKY_BUILD_IO_WRITE_MAX / BOKY_BUILD_IO_READ_MAX.
    local -a build_prefix=()
    local build_disk=""
    if [ -n "${BOKY_BUILD_IO_WRITE_MAX:-}" ] || [ -n "${BOKY_BUILD_IO_READ_MAX:-}" ]; then
      if command -v findmnt >/dev/null 2>&1 && command -v lsblk >/dev/null 2>&1; then
        local mount_dev="" dev_type="" pk="" hops=0
        mount_dev=$(findmnt -n -o SOURCE --target "${HOME:-/}" 2>/dev/null || true)
        mount_dev="${mount_dev%%\[*}"
        if [ -b "$mount_dev" ]; then
          while [ "$hops" -lt 8 ]; do
            dev_type=$(lsblk -ndo TYPE "$mount_dev" 2>/dev/null | head -n1 || true)
            if [ "$dev_type" = "disk" ]; then
              build_disk="$mount_dev"
              break
            fi
            pk=$(lsblk -ndo PKNAME "$mount_dev" 2>/dev/null | head -n1 || true)
            [ -n "$pk" ] && [ -b "/dev/$pk" ] || break
            mount_dev="/dev/$pk"
            hops=$((hops + 1))
          done
        fi
      fi
    fi
    if command -v systemd-run >/dev/null 2>&1; then
      local -a scope_props=(-p IOWeight=20)
      if [ -n "$build_disk" ] && [ -n "${BOKY_BUILD_IO_WRITE_MAX:-}" ]; then
        scope_props+=(-p "IOWriteBandwidthMax=${build_disk} ${BOKY_BUILD_IO_WRITE_MAX}")
      fi
      if [ -n "$build_disk" ] && [ -n "${BOKY_BUILD_IO_READ_MAX:-}" ]; then
        scope_props+=(-p "IOReadBandwidthMax=${build_disk} ${BOKY_BUILD_IO_READ_MAX}")
      fi
      if systemd-run --user --quiet --scope "${scope_props[@]}" -- true >/dev/null 2>&1; then
        build_prefix+=(systemd-run --user --quiet --scope "${scope_props[@]}" --)
      fi
    fi
    if command -v nice >/dev/null 2>&1; then
      build_prefix+=(nice -n 19)
    fi
    if command -v ionice >/dev/null 2>&1; then
      # Use lowest best-effort priority (-c2 -n7) instead of idle (-c3): idle class can
      # starve podman's storage-untar while it holds the global storage lock, stalling
      # live container healthchecks.
      build_prefix+=(ionice -c2 -n7)
    fi

    local build_rc=0
    set +e
    run_build_with_progress "$req_id" "$new_short" "$build_log" "$update_started_s" \
      env CONTAINERS_REGISTRIES_CONF="$reg_conf" ${build_prefix[@]+"${build_prefix[@]}"} podman build \
      -f "$build_src/deploy/Dockerfile" \
      --build-arg "BOKY_VERSION=${new_ver}" \
      --build-arg "BOKY_COMMIT=${new_commit}" \
      -t "localhost/bokybot-hub:${new_short}" \
      "$build_src"
    build_rc=$?
    set -e
    rm -f "$reg_conf"
    rm -rf "$build_src"

    if [ "$build_rc" -ne 0 ]; then
      local detail
      detail=$(extract_log_error "$build_log")
      rm -f "$build_log"
      echo "bokybot-update-agent: podman build failed (${new_short}): ${detail}" >&2
      write_host_json "failed" "$req_id" "" "Container build failed${detail:+: $detail}. Kept running version."
      return 1
    fi
    rm -f "$build_log"
  fi

  local preflight_log
  preflight_log=$(mktemp)
  register_cleanup "$preflight_log"
  local preflight_mount="$VOLUME_NAME"
  if [ "$DATA_DIR_EXPLICIT" -eq 1 ]; then
    preflight_mount="$DATA_DIR"
  fi
  report_progress "applying" "$req_id" 81 "restart" "Running pre-flight migration check (${new_short})…"
  local preflight_rc=0
  set +e
  preflight_image_migrations podman "localhost/bokybot-hub:${new_short}" "$preflight_mount" "$preflight_log"
  preflight_rc=$?
  set -e
  if [ "$preflight_rc" -ne 0 ]; then
    local pdetail=""
    if [ -s "$preflight_log" ]; then
      cat "$preflight_log" >&2 || true
      pdetail=$(extract_log_error "$preflight_log")
    fi
    rm -f "$preflight_log"
    echo "bokybot-update-agent: pre-flight migration check failed (${new_short}): ${pdetail}" >&2
    if [ "localhost/bokybot-hub:${new_short}" != "$TARGET_IMAGE" ]; then
      podman rmi "localhost/bokybot-hub:${new_short}" >/dev/null 2>&1 || true
    fi
    write_host_json "failed" "$req_id" "" "Pre-flight migration check failed${pdetail:+ ($pdetail)}. Kept running version."
    return 1
  fi
  rm -f "$preflight_log"

  report_progress "applying" "$req_id" 85 "restart" "Switching to updated image (${new_short})…"
  if [ -n "$old_image_id" ]; then
    podman tag "$old_image_id" localhost/bokybot-hub:rollback-prev >/dev/null 2>&1 || true
  fi
  if ! podman tag "localhost/bokybot-hub:${new_short}" "$TARGET_IMAGE" >/dev/null 2>&1; then
    echo "bokybot-update-agent: failed to tag localhost/bokybot-hub:${new_short} as ${TARGET_IMAGE}" >&2
    write_host_json "failed" "$req_id" "" "Failed to tag updated image; kept running version."
    return 1
  fi

  report_progress "restarting" "$req_id" 89 "restart" "Restarting BokyBot (${new_short})…"
  local restart_err
  restart_err=$(mktemp)
  register_cleanup "$restart_err"
  local restart_rc=0
  set +e
  systemctl --user restart "$SERVICE_NAME" 2>"$restart_err"
  restart_rc=$?
  set -e
  if [ "$restart_rc" -eq 0 ]; then
    report_progress "restarting" "$req_id" 93 "verify" "Verifying updated Hub health…"
  fi
  if [ "$restart_rc" -ne 0 ] || ! wait_health "$req_id"; then
    local rdetail=""
    if [ -s "$restart_err" ]; then
      cat "$restart_err" >&2 || true
      rdetail=$(extract_log_error "$restart_err")
    fi
    rm -f "$restart_err"
    if [ -n "$old_image_id" ]; then
      podman tag "$old_image_id" "$TARGET_IMAGE" >/dev/null 2>&1 || true
    fi
    systemctl --user reset-failed "$SERVICE_NAME" >/dev/null 2>&1 || true
    systemctl --user restart "$SERVICE_NAME" >/dev/null 2>&1 || true
    wait_health || true
    write_host_json "failed" "$req_id" "" "Updated Hub failed healthcheck${rdetail:+ ($rdetail)} and rolled back cleanly."
    return 1
  fi
  rm -f "$restart_err"

  local new_image_id=""
  new_image_id=$(podman image inspect "$TARGET_IMAGE" --format '{{.Id}}' 2>/dev/null || true)
  stamp_last_good_podman "$new_image_id"

  local total_elapsed
  total_elapsed=$(format_duration "$(($(date +%s) - update_started_s))")
  say "bokybot-update-agent: updated $SERVICE_NAME to $new_ver ($new_commit) in $total_elapsed"
  push_recent_line "Updated to ${BRANCH}@${new_short} in ${total_elapsed}."
  write_host_json "updated" "$req_id" "Updated to ${BRANCH}@${new_short} in ${total_elapsed}." "" "$new_ver" "$new_commit" 100 "verify" "Updated to ${BRANCH}@${new_short} in ${total_elapsed}."
  # Best-effort cleanup of temporary staging tags (live image stays pinned by
  # $TARGET_IMAGE and :last-good, previous by :rollback-prev) plus old dangling
  # layers so Podman's image store does not bloat and slow down future builds.
  if [ "localhost/bokybot-hub:${new_short}" != "$TARGET_IMAGE" ]; then
    podman untag "localhost/bokybot-hub:${new_short}" >/dev/null 2>&1 \
      || podman rmi "localhost/bokybot-hub:${new_short}" >/dev/null 2>&1 \
      || true
  fi
  if [ "$used_prebuilt" -eq 1 ] && [ -n "$prebuilt_ref" ] && [ "$prebuilt_ref" != "$TARGET_IMAGE" ]; then
    podman untag "$prebuilt_ref" >/dev/null 2>&1 || true
  fi
  local dangling_count=0
  dangling_count=$(podman images -f dangling=true -q 2>/dev/null | wc -l | tr -d '[:space:]' || echo 0)
  case "$dangling_count" in
    *[!0-9]*|"") dangling_count=0 ;;
  esac
  if [ "$dangling_count" -gt 80 ]; then
    podman image prune -f --filter "until=168h" >/dev/null 2>&1 || true
  fi
  return 0
}

apply_docker_compose_branch() {
  local req_id="$1"
  reset_progress_state
  local compose_file="$DEPLOY_DIR/docker-compose.yml"
  if [ ! -f "$compose_file" ]; then
    echo "bokybot-update-agent: missing $compose_file" >&2
    write_host_json "failed" "$req_id" "" "Missing docker-compose.yml in deploy directory."
    return 1
  fi

  local hub_image=""
  hub_image=$(docker compose -f "$compose_file" config --images hub 2>/dev/null | head -n 1 || true)
  if [ -z "$hub_image" ]; then
    echo "bokybot-update-agent: could not resolve hub image from $compose_file" >&2
    write_host_json "failed" "$req_id" "" "Could not determine Hub image name from compose config."
    return 1
  fi

  local repo_url=""
  if ! repo_url=$(resolve_repo_url); then
    write_host_json "failed" "$req_id" "" "Invalid repository URL configuration."
    return 1
  fi

  report_progress "applying" "$req_id" 2 "check" "Checking latest commit on ${BRANCH}…"

  local ls_err
  ls_err=$(mktemp)
  register_cleanup "$ls_err"
  local ls_out=""
  local ls_rc=0
  set +e
  ls_out=$(GIT_TERMINAL_PROMPT=0 git ls-remote --heads -- "$repo_url" "refs/heads/$BRANCH" 2>"$ls_err")
  ls_rc=$?
  set -e
  if [ "$ls_rc" -ne 0 ]; then
    cat "$ls_err" >&2 || true
    local detail
    detail=$(extract_log_error "$ls_err")
    rm -f "$ls_err"
    write_host_json "failed" "$req_id" "" "Failed to check updates from origin${detail:+: $detail}."
    return 1
  fi
  rm -f "$ls_err"

  local target_commit=""
  target_commit=$(printf '%s\n' "$ls_out" | awk 'NR==1 {print $1}')
  if ! printf '%s' "$target_commit" | grep -Eq '^[0-9a-f]{40}$'; then
    echo "bokybot-update-agent: branch '$BRANCH' not found on $repo_url" >&2
    write_host_json "failed" "$req_id" "" "Branch '${BRANCH}' was not found on remote."
    return 1
  fi

  local running_commit=""
  running_commit=$(get_running_docker_commit "$hub_image")
  if commits_match "$running_commit" "$target_commit"; then
    local running_ver=""
    running_ver=$(get_running_docker_version "$hub_image")
    say "bokybot-update-agent: already running ${target_commit:0:7}"
    write_host_json "updated" "$req_id" "Already up to date." "" "${running_ver:-dev-${target_commit:0:7}}" "$target_commit" 100 "verify" "Already up to date."
    return 0
  fi

  local update_started_s
  update_started_s=$(date +%s)
  local new_commit="$target_commit"
  local new_short="${target_commit:0:7}"
  local new_ver="dev-${new_short}"
  report_progress "applying" "$req_id" 6 "check" "Found update ${BRANCH}@${new_short}"

  report_progress "applying" "$req_id" 8 "snapshot" "Saving rollback snapshot…"
  local old_image_id=""
  old_image_id=$(docker image inspect "$hub_image" --format '{{.Id}}' 2>/dev/null || true)
  local repo_part="${hub_image%:*}"
  if [ -n "$old_image_id" ]; then
    report_progress "applying" "$req_id" 12 "snapshot" "Rollback snapshot captured"
  else
    report_progress "applying" "$req_id" 12 "snapshot" "Prepared clean update target"
  fi
  local staging_tag="bokybot-hub-staging:${new_short}"
  local used_prebuilt=0

  local prebuilt_ref=""
  if prebuilt_ref=$(resolve_prebuilt_image_ref "$repo_url" "$target_commit"); then
    if try_pull_prebuilt_image docker "$req_id" "$prebuilt_ref" "$target_commit" "$staging_tag"; then
      used_prebuilt=1
      local pulled_ver=""
      pulled_ver=$(get_image_boky_version docker "$staging_tag")
      if [ -n "$pulled_ver" ]; then
        new_ver="$pulled_ver"
      fi
      say "bokybot-update-agent: pulled verified prebuilt image $prebuilt_ref"
    fi
  fi

  if [ "$used_prebuilt" -eq 0 ]; then
    local build_src
    build_src=$(mktemp -d "${TMPDIR:-/tmp}/bokybot-update-src.XXXXXX")
    register_cleanup "$build_src"
    local clone_err
    clone_err=$(mktemp)
    register_cleanup "$clone_err"

    report_progress "applying" "$req_id" 15 "transfer" "Downloading source (${new_short})…"
    local clone_rc=0
    set +e
    clone_latest_branch "$repo_url" "$BRANCH" "$build_src" "$clone_err" "$req_id" "$new_short"
    clone_rc=$?
    set -e
    if [ "$clone_rc" -ne 0 ]; then
      cat "$clone_err" >&2 || true
      local cdetail
      cdetail=$(extract_log_error "$clone_err")
      rm -rf "$build_src" "$clone_err"
      write_host_json "failed" "$req_id" "" "Failed to download updates from origin${cdetail:+: $cdetail}."
      return 1
    fi
    rm -f "$clone_err"

    if [ ! -f "$build_src/deploy/Dockerfile" ]; then
      echo "bokybot-update-agent: missing deploy/Dockerfile in cloned $BRANCH" >&2
      rm -rf "$build_src"
      write_host_json "failed" "$req_id" "" "Downloaded repository is missing deploy/Dockerfile."
      return 1
    fi

    new_commit=$(git -C "$build_src" rev-parse HEAD)
    new_short="${new_commit:0:7}"
    new_ver=$(resolve_source_version "$build_src" "$new_short")
    staging_tag="bokybot-hub-staging:${new_short}"

    report_progress "applying" "$req_id" 22 "transfer" "Building updated BokyBot image (${new_short})…"
    local build_log
    build_log=$(mktemp)
    register_cleanup "$build_log"
    local build_rc=0
    set +e
    run_build_with_progress "$req_id" "$new_short" "$build_log" "$update_started_s" \
      env DOCKER_BUILDKIT=1 docker build \
      --progress=plain \
      -f "$build_src/deploy/Dockerfile" \
      --build-arg "BOKY_VERSION=${new_ver}" \
      --build-arg "BOKY_COMMIT=${new_commit}" \
      -t "$staging_tag" \
      "$build_src"
    build_rc=$?
    set -e
    rm -rf "$build_src"

    if [ "$build_rc" -ne 0 ]; then
      local detail
      detail=$(extract_log_error "$build_log")
      rm -f "$build_log"
      echo "bokybot-update-agent: docker build failed (${new_short}): ${detail}" >&2
      write_host_json "failed" "$req_id" "" "Container build failed${detail:+: $detail}. Kept running version."
      return 1
    fi
    rm -f "$build_log"
  fi

  local preflight_log
  preflight_log=$(mktemp)
  register_cleanup "$preflight_log"
  report_progress "applying" "$req_id" 81 "restart" "Running pre-flight migration check (${new_short})…"
  local preflight_rc=0
  set +e
  preflight_image_migrations docker "$staging_tag" "$DATA_DIR" "$preflight_log"
  preflight_rc=$?
  set -e
  if [ "$preflight_rc" -ne 0 ]; then
    local pdetail=""
    if [ -s "$preflight_log" ]; then
      cat "$preflight_log" >&2 || true
      pdetail=$(extract_log_error "$preflight_log")
    fi
    rm -f "$preflight_log"
    echo "bokybot-update-agent: pre-flight migration check failed (${new_short}): ${pdetail}" >&2
    write_host_json "failed" "$req_id" "" "Pre-flight migration check failed${pdetail:+ ($pdetail)}. Kept running version."
    return 1
  fi
  rm -f "$preflight_log"

  report_progress "applying" "$req_id" 85 "restart" "Switching to updated image (${new_short})…"
  if [ -n "$old_image_id" ]; then
    docker tag "$old_image_id" "${repo_part}:rollback-prev" >/dev/null 2>&1 || true
  fi
  if ! docker tag "$staging_tag" "$hub_image" >/dev/null 2>&1; then
    echo "bokybot-update-agent: failed to tag $staging_tag as $hub_image" >&2
    write_host_json "failed" "$req_id" "" "Failed to tag updated image; kept running version."
    return 1
  fi

  report_progress "restarting" "$req_id" 89 "restart" "Restarting BokyBot (${new_short})…"
  local up_err
  up_err=$(mktemp)
  register_cleanup "$up_err"
  local up_rc=0
  set +e
  docker compose -f "$compose_file" up -d --no-build --pull never 2>"$up_err"
  up_rc=$?
  set -e
  if [ "$up_rc" -eq 0 ]; then
    report_progress "restarting" "$req_id" 93 "verify" "Verifying updated Hub health…"
  fi
  if [ "$up_rc" -ne 0 ] || ! wait_health "$req_id"; then
    local udetail=""
    if [ -s "$up_err" ]; then
      cat "$up_err" >&2 || true
      udetail=$(extract_log_error "$up_err")
    fi
    rm -f "$up_err"
    if [ -n "$old_image_id" ]; then
      docker tag "$old_image_id" "$hub_image" >/dev/null 2>&1 || true
    fi
    docker compose -f "$compose_file" up -d --no-build --pull never >/dev/null 2>&1 || true
    wait_health || true
    write_host_json "failed" "$req_id" "" "Updated Hub failed healthcheck${udetail:+ ($udetail)} and rolled back cleanly."
    return 1
  fi
  rm -f "$up_err"

  local total_elapsed
  total_elapsed=$(format_duration "$(($(date +%s) - update_started_s))")
  say "bokybot-update-agent: updated compose hub to $new_ver ($new_commit) in $total_elapsed"
  push_recent_line "Updated to ${BRANCH}@${new_short} in ${total_elapsed}."
  write_host_json "updated" "$req_id" "Updated to ${BRANCH}@${new_short} in ${total_elapsed}." "" "$new_ver" "$new_commit" 100 "verify" "Updated to ${BRANCH}@${new_short} in ${total_elapsed}."
  return 0
}

apply_docker_compose() {
  local req_id="$1"
  reset_progress_state
  report_progress "applying" "$req_id" 4 "check" "Verifying signed release…"

  local install_log
  install_log=$(mktemp)
  register_cleanup "$install_log"
  local fifo_dir=""
  fifo_dir=$(make_private_fifo) || {
    cleanup_path "$install_log"
    write_host_json "failed" "$req_id" "" "Failed to initialize update stream."
    return 1
  }
  register_cleanup "$fifo_dir"
  local fifo="$fifo_dir/pipe"

  : >"$install_log"
  (
    set +e
    if command -v stdbuf >/dev/null 2>&1; then
      /bin/sh "$DEPLOY_DIR/install.sh" --unattended 2>&1 | stdbuf -i0 -o0 tr '\r' '\n'
      exit "${PIPESTATUS[0]}"
    else
      /bin/sh "$DEPLOY_DIR/install.sh" --unattended 2>&1
      exit $?
    fi
  ) >"$fifo" 2>&1 8>&- 9>&- &
  local inst_pid=$!
  ACTIVE_CHILD_PID="$inst_pid"

  local cur_status="applying"
  local last_report_s=0
  local line=""
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\n' "$line"
    printf '%s\n' "$line" >>"$install_log"
    local clean=""
    clean=$(sanitize_progress_line "$line")
    [ -n "$clean" ] || continue
    local now_s
    now_s=$(date +%s)
    if [[ "$clean" =~ (Recreating|Restarting|Container[[:space:]].*(Starting|Started|Recreating|Restarting)) ]]; then
      cur_status="restarting"
      report_progress "$cur_status" "$req_id" 88 "restart" "Restarting BokyBot…" "$clean"
      last_report_s="$now_s"
    elif [ "$cur_status" = "applying" ] && [[ "$clean" =~ (backup|snapshot|rollback) ]]; then
      report_progress "$cur_status" "$req_id" 12 "snapshot" "Saving rollback snapshot…" "$clean"
      last_report_s="$now_s"
    elif [ "$cur_status" = "applying" ] && [[ "$clean" =~ (Pulling|Downloading|Extracting|Copying\ blob|Pull\ complete) ]]; then
      local next_pct=$((PROGRESS_PERCENT + 4))
      if [ "$next_pct" -lt 20 ]; then next_pct=20; fi
      if [ "$next_pct" -gt 78 ]; then next_pct=78; fi
      if [ $((now_s - last_report_s)) -ge 1 ] || [ "$next_pct" -gt "$PROGRESS_PERCENT" ]; then
        report_progress "$cur_status" "$req_id" "$next_pct" "transfer" "Pulling signed release image…" "$clean"
        last_report_s="$now_s"
      fi
    elif [ $((now_s - last_report_s)) -ge 5 ]; then
      report_progress "$cur_status" "$req_id" "$PROGRESS_PERCENT" "${PROGRESS_PHASE:-transfer}" "${PROGRESS_DETAIL:-Installing signed update…}" "$clean"
      last_report_s="$now_s"
    fi
  done <"$fifo"

  local rc=0
  wait "$inst_pid" || rc=$?
  ACTIVE_CHILD_PID=""
  cleanup_path "$fifo_dir"
  if [ "$rc" -ne 0 ]; then
    local detail
    detail=$(extract_log_error "$install_log")
    cleanup_path "$install_log"
    echo "bokybot-update-agent: install.sh --unattended failed: ${detail}" >&2
    write_host_json "failed" "$req_id" "" "Update verification or restart failed${detail:+ ($detail)}; previous Hub kept running."
    return 1
  fi
  cleanup_path "$install_log"

  report_progress "restarting" "$req_id" 93 "verify" "Verifying updated Hub health…"
  if ! wait_health "$req_id"; then
    write_host_json "failed" "$req_id" "" "Updated Hub failed healthcheck."
    return 1
  fi

  local ver=""
  if [ -s "$STATE_DIR/release-version" ]; then
    ver=$(head -n 1 "$STATE_DIR/release-version" 2>/dev/null | tr -d '\r')
  fi
  write_host_json "updated" "$req_id" "" "" "$ver" "" 100 "verify" "Update complete."
  return 0
}

LAST_UPDATE_OUTCOME=""

has_request() {
  run_vol_sh "$UPDATES_DIR" <<'EOF'
test -e "$1/request.json" || test -L "$1/request.json"
EOF
}

process_one_locked() {
  local req_id=""
  local rc=0
  req_id=$(pop_request) || rc=$?
  if [ "$rc" -eq 1 ]; then
    return 0
  fi
  if [ "$rc" -ne 0 ]; then
    LAST_UPDATE_OUTCOME="failed"
    write_host_json "failed" "" "" "Ignored invalid or symlinked update request."
    return 0
  fi

  say "bokybot-update-agent: processing request $req_id ($MODE / $CHANNEL)"
  if [ "$MODE" = "podman-quadlet" ]; then
    if apply_podman_quadlet "$req_id"; then
      LAST_UPDATE_OUTCOME="updated"
    else
      LAST_UPDATE_OUTCOME="failed"
    fi
  elif [ "$CHANNEL" = "branch" ]; then
    if apply_docker_compose_branch "$req_id"; then
      LAST_UPDATE_OUTCOME="updated"
    else
      LAST_UPDATE_OUTCOME="failed"
    fi
  else
    if apply_docker_compose "$req_id"; then
      LAST_UPDATE_OUTCOME="updated"
    else
      LAST_UPDATE_OUTCOME="failed"
    fi
  fi
  run_cleanup
  return 0
}

script_fingerprint() {
  local file="$1"
  [ -f "$file" ] && [ ! -L "$file" ] && [ -r "$file" ] || return 0
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" 2>/dev/null | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" 2>/dev/null | awk '{print $1}'
  elif command -v cksum >/dev/null 2>&1; then
    cksum "$file" 2>/dev/null | awk '{print $1 ":" $2}'
  fi
}

SCRIPT_FINGERPRINT=$(script_fingerprint "$SCRIPT_PATH")
BAD_RELOAD_FINGERPRINT=""

maybe_reload_self() {
  [ -n "$SCRIPT_FINGERPRINT" ] || return 0
  [ -f "$SCRIPT_PATH" ] && [ ! -L "$SCRIPT_PATH" ] && [ -r "$SCRIPT_PATH" ] || return 0
  local current_fp=""
  current_fp=$(script_fingerprint "$SCRIPT_PATH")
  [ -n "$current_fp" ] && [ "$current_fp" != "$SCRIPT_FINGERPRINT" ] || return 0
  if ! /bin/bash -n "$SCRIPT_PATH" >/dev/null 2>&1; then
    if [ "$BAD_RELOAD_FINGERPRINT" != "$current_fp" ]; then
      echo "bokybot-update-agent: updated script failed syntax check; deferring reload" >&2
      BAD_RELOAD_FINGERPRINT="$current_fp"
    fi
    return 0
  fi
  say "bokybot-update-agent: script updated on disk, reloading"
  exec 8>&-
  exec /bin/bash "$SCRIPT_PATH" ${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}
}

LOCK_DIR="${XDG_RUNTIME_DIR:-/tmp}"
# Separate singleton daemon lock (held for --watch lifetime) from the active deploy lock
# shared with cutover-podman.sh so an idle watch daemon never blocks manual cutovers.
DAEMON_LOCK_FILE="$LOCK_DIR/bokybot-update-agent-daemon-${MODE}.lock"
DEPLOY_LOCK_FILE="$LOCK_DIR/bokybot-update-agent-${MODE}.lock"

acquire_daemon_lock() {
  mkdir -p "$LOCK_DIR"
  exec 8>"$DAEMON_LOCK_FILE"
  if ! flock -n 8; then
    say "bokybot-update-agent: another watch daemon is already active"
    exit 0
  fi
}

process_one() {
  if ! has_request; then
    return 0
  fi
  mkdir -p "$LOCK_DIR"
  {
    if ! flock -n 9; then
      say "bokybot-update-agent: deploy lock busy, deferring update request"
      return 0
    fi
    process_one_locked
  } 9>"$DEPLOY_LOCK_FILE"
}

case "$ACTION" in
  init)
    mkdir -p "$LOCK_DIR"
    {
      if ! flock -n 9; then
        say "bokybot-update-agent: another updater instance is already active"
        exit 0
      fi
      write_host_json "idle"
    } 9>"$DEPLOY_LOCK_FILE"
    ;;
  once)
    mkdir -p "$LOCK_DIR"
    {
      if ! flock -n 9; then
        say "bokybot-update-agent: another updater instance is already active"
        exit 0
      fi
      if ! run_vol_sh "$UPDATES_DIR" <<'EOF'
test -e "$1/host.json" && test ! -L "$1/host.json"
EOF
      then
        write_host_json "idle"
      fi
      process_one_locked
    } 9>"$DEPLOY_LOCK_FILE"
    ;;
  watch)
    acquire_daemon_lock
    STOP=0
    PENDING_IDLE_AT=""
    NEEDS_IDLE_INIT=1
    WATCH_POLL_SECONDS="${BOKY_WATCH_POLL_SECONDS:-3}"
    if ! printf '%s' "$WATCH_POLL_SECONDS" | grep -Eq '^[0-9]+(\.[0-9]+)?$'; then
      WATCH_POLL_SECONDS="3"
    fi
    trap 'STOP=1' INT TERM
    while [ "$STOP" -eq 0 ]; do
      if [ "$NEEDS_IDLE_INIT" -eq 1 ]; then
        mkdir -p "$LOCK_DIR"
        {
          if flock -n 9; then
            write_host_json "idle"
            NEEDS_IDLE_INIT=0
          fi
        } 9>"$DEPLOY_LOCK_FILE"
      fi
      LAST_UPDATE_OUTCOME=""
      process_one || true
      if [ "$LAST_UPDATE_OUTCOME" = "updated" ]; then
        PENDING_IDLE_AT=$(($(date +%s) + 20))
      elif [ "$LAST_UPDATE_OUTCOME" = "failed" ]; then
        PENDING_IDLE_AT=""
      elif [ -n "$PENDING_IDLE_AT" ] && [ "$(date +%s)" -ge "$PENDING_IDLE_AT" ]; then
        mkdir -p "$LOCK_DIR"
        {
          if flock -n 9; then
            write_host_json "idle"
            PENDING_IDLE_AT=""
          fi
        } 9>"$DEPLOY_LOCK_FILE"
      fi
      if [ "$STOP" -eq 0 ] && [ -z "$PENDING_IDLE_AT" ] && ! has_request; then
        maybe_reload_self
      fi
      sleep "$WATCH_POLL_SECONDS" 8>&- &
      sleep_pid=$!
      wait "$sleep_pid" 2>/dev/null || true
      if [ "$STOP" -ne 0 ]; then
        kill "$sleep_pid" 2>/dev/null || true
      fi
    done
    ;;
esac
