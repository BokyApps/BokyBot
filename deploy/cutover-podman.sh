#!/usr/bin/env bash
# Safe, atomic cutover script for Podman Quadlet BokyBot Hub deployments.
#
# Prevents broken images (schema/migration collisions, downgrades, startup crashes) from
# bricking the live Hub or leaving it in a crash loop:
#   1. Verifies candidate image exists and runs a read-only `--check-migrations` pre-flight
#      against the live Hub database BEFORE touching `:current` or stopping the live service.
#   2. Serializes via the same flock as `update-agent.sh` so concurrent deploys never race.
#   3. Saves rollback tags (`:rollback-prev` + optional `--rollback-tag`) before switching.
#   4. Supports `--detach` (+ optional `--delay <sec>`) via `systemd-run --user` so an agent
#      running inside BokyBot itself is never killed mid-cutover before healthcheck/rollback.
#   5. After restart, fast-fails on service crash/failure, requires two consecutive healthy
#      checks, automatically rolls back to the previous image if unhealthy, and stamps
#      `:last-good` + `$STATE_DIR/last-good-image` once healthy.
set -euo pipefail

IMAGE=""
TARGET_IMAGE=""
SERVICE_NAME="bokybot-hub"
CONTAINER_NAME=""
VOLUME_NAME="bokybot-hub-data"
DATA_DIR=""
HEALTH_URL=""
ROLLBACK_TAG=""
STATE_DIR="${XDG_STATE_HOME:-${HOME:-/tmp}/.local/state}/bokybot"
DETACH=0
DELAY_SEC=0
SKIP_PREFLIGHT=0

HEALTH_TIMEOUT_SEC="${BOKY_CUTOVER_HEALTH_TIMEOUT:-60}"
HEALTH_POLL_SEC="${BOKY_CUTOVER_HEALTH_POLL:-2}"
STABLE_WAIT_SEC="${BOKY_CUTOVER_STABLE_WAIT:-3}"

usage() {
  cat >&2 <<'EOF'
Usage: cutover-podman.sh --image <candidate-image> [options]

Options:
  --image <ref>           Candidate container image tag or ID (required)
  --target-image <ref>    Live image tag to update (default: from quadlet or localhost/bokybot-hub:current)
  --service <name>        Systemd user service name (default: bokybot-hub)
  --volume <name>         Podman data volume name (default: bokybot-hub-data)
  --data-dir <path>       Host data dir override for pre-flight mount (default: use --volume)
  --health-url <url>      Optional external healthz URL to verify in addition to container healthz
  --rollback-tag <tag>    Extra rollback tag name (without repo prefix, e.g. rollback-20261209-pre-foo)
  --state-dir <path>      Host state directory for last-good-image and cutover logs
  --detach                Run pre-flight synchronously, then execute cutover in a transient systemd user unit
  --delay <seconds>       Sleep N seconds inside detached cutover before restarting (0..60)
  --skip-preflight        Skip --check-migrations pre-flight (emergency use only)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --image)
      IMAGE="${2:?--image needs a value}"
      shift 2
      ;;
    --target-image)
      TARGET_IMAGE="${2:?--target-image needs a value}"
      shift 2
      ;;
    --service)
      SERVICE_NAME="${2:?--service needs a value}"
      shift 2
      ;;
    --volume)
      VOLUME_NAME="${2:?--volume needs a value}"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="${2:?--data-dir needs a value}"
      shift 2
      ;;
    --health-url)
      HEALTH_URL="${2:?--health-url needs a value}"
      shift 2
      ;;
    --rollback-tag)
      ROLLBACK_TAG="${2:?--rollback-tag needs a value}"
      shift 2
      ;;
    --state-dir)
      STATE_DIR="${2:?--state-dir needs a value}"
      shift 2
      ;;
    --detach)
      DETACH=1
      shift
      ;;
    --delay)
      DELAY_SEC="${2:?--delay needs a value}"
      shift 2
      ;;
    --skip-preflight)
      SKIP_PREFLIGHT=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "bokybot-cutover: unknown option: $1" >&2
      usage
      exit 2
      ;;
  esac
done

if [ -z "$IMAGE" ]; then
  echo "bokybot-cutover: --image is required" >&2
  usage
  exit 2
fi

if ! printf '%s' "$DELAY_SEC" | grep -Eq '^[0-9]+$' || [ "$DELAY_SEC" -gt 60 ]; then
  echo "bokybot-cutover: --delay must be an integer between 0 and 60" >&2
  exit 2
fi

if [ -n "$ROLLBACK_TAG" ] && ! printf '%s' "$ROLLBACK_TAG" | grep -Eq '^[A-Za-z0-9._-]{1,128}$'; then
  echo "bokybot-cutover: invalid --rollback-tag '$ROLLBACK_TAG'" >&2
  exit 2
fi

say() {
  printf '[%s] bokybot-cutover: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

resolve_quadlet_targets() {
  local quadlet="${HOME:-}/.config/containers/systemd/${SERVICE_NAME}.container"
  if [ -z "$TARGET_IMAGE" ] && [ -f "$quadlet" ]; then
    TARGET_IMAGE=$(sed -n 's/^Image=//p' "$quadlet" 2>/dev/null | head -n 1 | tr -d '\r')
  fi
  TARGET_IMAGE="${TARGET_IMAGE:-localhost/bokybot-hub:current}"
  if [ -f "$quadlet" ]; then
    CONTAINER_NAME=$(sed -n 's/^ContainerName=//p' "$quadlet" 2>/dev/null | head -n 1 | tr -d '\r')
  fi
  CONTAINER_NAME="${CONTAINER_NAME:-$SERVICE_NAME}"
}

resolve_quadlet_targets
REPO_PART="${TARGET_IMAGE%:*}"

run_preflight() {
  local candidate_id=""
  if ! candidate_id=$(podman image inspect "$IMAGE" --format '{{.Id}}' 2>/dev/null) || [ -z "$candidate_id" ]; then
    echo "bokybot-cutover: candidate image not found: $IMAGE" >&2
    return 1
  fi

  if [ "$SKIP_PREFLIGHT" -eq 1 ]; then
    say "WARNING: skipping migration pre-flight (--skip-preflight)"
    return 0
  fi

  local label=""
  label=$(podman image inspect "$IMAGE" --format '{{index .Config.Labels "org.bokybot.preflight"}}' 2>/dev/null | tr -d '\r[:space:]' || true)
  local supported=0
  if [ "$label" = "1" ]; then
    supported=1
  elif [ "${BOKY_PREFLIGHT_LABEL_ONLY:-0}" != "1" ]; then
    if podman run --rm --network=none --entrypoint sh "$IMAGE" -c 'grep -q -- "--check-migrations" /app/hub.js' >/dev/null 2>&1; then
      supported=1
    fi
  fi

  if [ "$supported" -ne 1 ]; then
    say "WARNING: image $IMAGE does not advertise --check-migrations; relying on post-restart rollback"
    return 0
  fi

  local mount_src="$VOLUME_NAME"
  if [ -n "$DATA_DIR" ]; then
    mount_src="$DATA_DIR"
  fi

  say "running read-only migration pre-flight for $IMAGE against $mount_src..."
  local preflight_out=""
  local preflight_rc=0
  local -a cmd=(
    podman run --rm
    --network=none
    --read-only
    --cap-drop=all
    --security-opt=no-new-privileges
    --tmpfs /tmp:size=512m
    --tmpfs /home/bun:size=16m,mode=0700,U
    -v "${mount_src}:/data:ro"
    "$IMAGE" --check-migrations
  )
  set +e
  if command -v timeout >/dev/null 2>&1; then
    preflight_out=$(timeout 30 "${cmd[@]}" 2>&1)
  else
    preflight_out=$("${cmd[@]}" 2>&1)
  fi
  preflight_rc=$?
  set -e

  if [ "$preflight_rc" -ne 0 ]; then
    echo "bokybot-cutover: pre-flight FAILED (exit $preflight_rc) — live Hub untouched!" >&2
    if [ -n "$preflight_out" ]; then
      printf '%s\n' "$preflight_out" >&2
    fi
    return 1
  fi

  say "pre-flight passed: $preflight_out"
  return 0
}

check_health_once() {
  local svc_state=""
  svc_state=$(systemctl --user is-active "$SERVICE_NAME" 2>/dev/null | tr -d '\r[:space:]' || true)
  if [ "$svc_state" = "failed" ]; then
    return 2
  fi
  if [ -n "$HEALTH_URL" ]; then
    curl -fsS --connect-timeout 5 --max-time 10 "$HEALTH_URL" >/dev/null 2>&1 || return 1
  fi
  podman exec "$CONTAINER_NAME" bun -e 'const r = await fetch("http://127.0.0.1:8080/healthz"); process.exit(r.ok ? 0 : 1)' >/dev/null 2>&1 || return 1
  return 0
}

get_nrestarts() {
  local val=""
  val=$(systemctl --user show "$SERVICE_NAME" -p NRestarts --value 2>/dev/null | tr -d '\r[:space:]' || true)
  if printf '%s' "$val" | grep -Eq '^[0-9]+$'; then
    printf '%s' "$val"
  else
    printf '0'
  fi
}

wait_healthy_stable() {
  local baseline_restarts="${1:-0}"
  local deadline=$(($(date +%s) + HEALTH_TIMEOUT_SEC))
  while [ "$(date +%s)" -le "$deadline" ]; do
    local rc=0
    check_health_once || rc=$?
    if [ "$rc" -eq 2 ]; then
      say "service $SERVICE_NAME entered failed state — aborting wait"
      return 1
    fi
    local cur_restarts
    cur_restarts=$(get_nrestarts)
    if [ "$((cur_restarts - baseline_restarts))" -ge 2 ]; then
      say "service $SERVICE_NAME crash-looped ($baseline_restarts -> $cur_restarts restarts) — aborting wait"
      return 1
    fi
    if [ "$rc" -eq 0 ]; then
      if [ "$STABLE_WAIT_SEC" -gt 0 ]; then
        sleep "$STABLE_WAIT_SEC"
      fi
      local rc2=0
      check_health_once || rc2=$?
      local post_restarts
      post_restarts=$(get_nrestarts)
      if [ "$rc2" -eq 0 ] && [ "$post_restarts" -eq "$cur_restarts" ]; then
        return 0
      fi
      if [ "$rc2" -eq 2 ]; then
        return 1
      fi
    fi
    sleep "$HEALTH_POLL_SEC"
  done
  return 1
}

write_status() {
  local status="$1"
  local detail="$2"
  mkdir -p "$STATE_DIR" 2>/dev/null || true
  local tmp="${STATE_DIR}/last-cutover.status.tmp.$$"
  {
    printf 'status=%s\n' "$status"
    printf 'timestamp=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'image=%s\n' "$IMAGE"
    printf 'target=%s\n' "$TARGET_IMAGE"
    printf 'detail=%s\n' "$detail"
  } >"$tmp" 2>/dev/null && mv -f "$tmp" "${STATE_DIR}/last-cutover.status" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
}

stamp_last_good() {
  local image_id="$1"
  [ -n "$image_id" ] || return 0
  podman tag "$image_id" "${REPO_PART}:last-good" >/dev/null 2>&1 || true
  mkdir -p "$STATE_DIR" 2>/dev/null || true
  local tmp="${STATE_DIR}/last-good-image.tmp.$$"
  printf '%s\n' "$image_id" >"$tmp" 2>/dev/null \
    && mv -f "$tmp" "${STATE_DIR}/last-good-image" 2>/dev/null \
    || rm -f "$tmp" 2>/dev/null || true
}

# Always run pre-flight synchronously before detaching so callers get instant feedback on bad images.
if ! run_preflight; then
  write_status "preflight_failed" "Pre-flight migration check rejected $IMAGE; live Hub untouched."
  exit 1
fi

if [ "$DETACH" -eq 1 ]; then
  mkdir -p "$STATE_DIR"
  unit="bokybot-cutover-$(date -u +%Y%m%d%H%M%S)"
  log_file="${STATE_DIR}/last-cutover.log"
  : >"$log_file"
  write_status "scheduled" "Detached unit $unit starting cutover (delay=${DELAY_SEC}s)."

  script_path=$(cd -- "$(dirname -- "$0")" && pwd)/$(basename -- "$0")
  child_args=(
    /bin/bash "$script_path"
    --image "$IMAGE"
    --target-image "$TARGET_IMAGE"
    --service "$SERVICE_NAME"
    --volume "$VOLUME_NAME"
    --state-dir "$STATE_DIR"
    --delay "$DELAY_SEC"
  )
  [ -n "$DATA_DIR" ] && child_args+=(--data-dir "$DATA_DIR")
  [ -n "$HEALTH_URL" ] && child_args+=(--health-url "$HEALTH_URL")
  [ -n "$ROLLBACK_TAG" ] && child_args+=(--rollback-tag "$ROLLBACK_TAG")
  [ "$SKIP_PREFLIGHT" -eq 1 ] && child_args+=(--skip-preflight)

  systemd-run --user \
    --unit "$unit" \
    --collect \
    --property="SyslogIdentifier=bokybot-cutover" \
    --property="StandardOutput=append:${log_file}" \
    --property="StandardError=append:${log_file}" \
    "${child_args[@]}"
  say "detached cutover scheduled in systemd user unit '$unit' (log: $log_file)"
  exit 0
fi

if [ "$DELAY_SEC" -gt 0 ]; then
  say "waiting ${DELAY_SEC}s before cutover..."
  sleep "$DELAY_SEC"
fi

LOCK_DIR="${XDG_RUNTIME_DIR:-/tmp}"
LOCK_FILE="$LOCK_DIR/bokybot-update-agent-podman-quadlet.lock"
mkdir -p "$LOCK_DIR"
exec 9>"$LOCK_FILE"
if ! flock -w 60 9; then
  echo "bokybot-cutover: could not acquire deploy lock $LOCK_FILE (another update/cutover is running)" >&2
  write_status "lock_busy" "Another update or cutover holds $LOCK_FILE."
  exit 1
fi

new_image_id=$(podman image inspect "$IMAGE" --format '{{.Id}}')
old_image_id=$(podman image inspect "$TARGET_IMAGE" --format '{{.Id}}' 2>/dev/null || true)

if [ -n "$old_image_id" ]; then
  say "saving rollback pointer: ${REPO_PART}:rollback-prev -> ${old_image_id:0:19}"
  podman tag "$old_image_id" "${REPO_PART}:rollback-prev" >/dev/null 2>&1 || true
  if [ -n "$ROLLBACK_TAG" ]; then
    say "saving named rollback tag: ${REPO_PART}:${ROLLBACK_TAG} -> ${old_image_id:0:19}"
    podman tag "$old_image_id" "${REPO_PART}:${ROLLBACK_TAG}" >/dev/null 2>&1 || true
  fi
fi

say "tagging ${IMAGE} (${new_image_id:0:19}) as ${TARGET_IMAGE}"
podman tag "$new_image_id" "$TARGET_IMAGE"

baseline_restarts=$(get_nrestarts)
say "restarting ${SERVICE_NAME}..."
systemctl --user reset-failed "$SERVICE_NAME" >/dev/null 2>&1 || true
restart_rc=0
set +e
systemctl --user restart "$SERVICE_NAME"
restart_rc=$?
set -e

if [ "$restart_rc" -eq 0 ] && wait_healthy_stable "$baseline_restarts"; then
  stamp_last_good "$new_image_id"
  say "cutover succeeded: ${SERVICE_NAME} is healthy on ${IMAGE} (${new_image_id:0:19})"
  write_status "ok" "Healthy on ${IMAGE} (${new_image_id:0:19})."
  exit 0
fi

say "ERROR: ${SERVICE_NAME} failed health/stability verification on ${IMAGE}; initiating automatic rollback!"
journalctl --user -u "$SERVICE_NAME" -n 25 --no-pager >&2 || true

if [ -n "$old_image_id" ]; then
  say "rolling back ${TARGET_IMAGE} -> ${old_image_id:0:19}"
  podman tag "$old_image_id" "$TARGET_IMAGE"
  systemctl --user reset-failed "$SERVICE_NAME" >/dev/null 2>&1 || true
  systemctl --user restart "$SERVICE_NAME" || true
  rb_restarts=$(get_nrestarts)
  if wait_healthy_stable "$rb_restarts"; then
    say "rollback succeeded: ${SERVICE_NAME} is back online on ${old_image_id:0:19}"
    write_status "rolled_back" "Cutover to ${IMAGE} failed; automatically rolled back to ${old_image_id:0:19}."
  else
    say "CRITICAL: rollback healthcheck did not pass within timeout!"
    write_status "rollback_failed" "Cutover to ${IMAGE} failed and rollback healthcheck timed out."
  fi
else
  say "CRITICAL: no previous image ID recorded for automatic rollback!"
  write_status "failed_no_rollback" "Cutover to ${IMAGE} failed with no previous image to restore."
fi
exit 1
