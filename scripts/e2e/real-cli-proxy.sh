#!/usr/bin/env bash
#
# Manual end-to-end check for the H-18b client APIs: drive the real `codex exec` and
# `claude -p` through a throwaway Hub's LLM proxy, with real providers and real CLIs. It is
# the run the earlier reviews asked for (H-18b finding 1) and it is **not run by CI**: it
# needs `OPENCODE_GO_BASE_URL` + `OPENCODE_GO_API_KEY` and the two CLIs on PATH, and it
# spends the key's tokens.
#
# What it does:
#   1. starts a Hub on loopback with a temp data dir (its own token and vault key);
#   2. claims it, so the script holds the owner's session;
#   3. adds an openai-compatible provider at the OpenCode Go endpoint (env: URL and key);
#   4. joins a device through the real pairing flow and mints a per-device proxy token the
#      way `coding_cli`'s `auth:"proxy"` does (see `real-cli-proxy.setup.ts`);
#   5. runs one `codex exec` (Responses API, `/responses`) and one `claude -p` (Messages
#      API, `/v1/messages`) against the proxy, with the `MODEL` below;
#   6. writes a transcript (commands, exit codes, outputs — no secrets) to
#      `${BOKY_E2E_TRANSCRIPT:-<repo>/.proof/real-cli-proxy.txt}`, then stops the Hub and
#      cleans up. It ends with a PASS/FAIL line and exits non-zero if any CLI run did; on a
#      failure the Hub's warnings go into the transcript and its whole log, redacted, is kept
#      beside it as `<transcript>.hub.log` (review #111 e2e findings 2-3).
#
# The proxy env and argv below are **produced by `coding-cli.ts`'s `proxyTarget`**: step 3-4
# runs `real-cli-proxy.setup.ts`, which writes them to a `source`-able file this script
# reads. A change to that function changes this run (review #111 finding 5); nothing here is
# hand-copied.
#
# The key is read from `OPENCODE_GO_API_KEY` only and never echoed, logged or written to a
# file. Run it by hand:
#
#   read -rs OPENCODE_GO_API_KEY && export OPENCODE_GO_API_KEY
#   export OPENCODE_GO_BASE_URL=https://<opencode-go-host>/v1
#   scripts/e2e/real-cli-proxy.sh
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TRANSCRIPT="${BOKY_E2E_TRANSCRIPT:-${REPO_ROOT}/.proof/real-cli-proxy.txt}"
# A model on the OpenCode Go endpoint; override with BOKY_E2E_MODEL.
MODEL="${BOKY_E2E_MODEL:-deepseek-v4.1-flash}"
HOST="127.0.0.1"
LOGIN_NAME="real-cli-e2e"
# Random and local only: the Hub's temp data dir is thrown away, so the password never
# protects anything real (and is never a literal for a secret scanner to flag).
LOGIN_PASSWORD="$(bun -e 'console.log(crypto.randomUUID())')"

die() {
  printf 'real-cli-proxy: %s\n' "$1" >&2
  exit "${2:-1}"
}

# This spends a real key and needs the CLIs; it must never run unattended in CI.
if [ -n "${CI:-}" ]; then
  die "refusing to run in CI (it spends a real provider key)" 2
fi

if [ -z "${OPENCODE_GO_BASE_URL:-}" ]; then
  die "set OPENCODE_GO_BASE_URL in the environment first" 2
fi
if [ -z "${OPENCODE_GO_API_KEY:-}" ]; then
  die "set OPENCODE_GO_API_KEY in the environment first" 2
fi
for tool in bun curl codex claude; do
  command -v "$tool" >/dev/null 2>&1 || die "${tool} is not on PATH" 2
done

RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/boky-real-cli-proxy.XXXXXX")"
DATA_DIR="${RUN_DIR}/data"
WORK_DIR="${RUN_DIR}/work"
HUB_LOG="${RUN_DIR}/hub.log"
SETUP_LOG="${RUN_DIR}/setup.log"
COOKIE_JAR="${RUN_DIR}/cookies.txt"
# proxyTarget's env and argv for the two CLIs, written by the setup step (review #111 finding 5).
TARGETS_FILE="${RUN_DIR}/proxy-targets.sh"
HUB_PID=""

cleanup() {
  if [ -n "${HUB_PID}" ] && kill -0 "${HUB_PID}" 2>/dev/null; then
    kill "${HUB_PID}" 2>/dev/null || true
    wait "${HUB_PID}" 2>/dev/null || true
  fi
  if [ "${KEEP_TMP:-0}" != "1" ]; then
    rm -rf "${RUN_DIR}"
  else
    printf 'real-cli-proxy: kept %s\n' "${RUN_DIR}" >&2
  fi
}
trap cleanup EXIT

mkdir -p "${DATA_DIR}" "${WORK_DIR}" "$(dirname "${TRANSCRIPT}")"

# 32 bytes, canonical base64, as config.ts accepts; and a random bootstrap token.
VAULT_KEY="$(bun -e 'console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"))')"
BOKY_TOKEN="$(bun -e 'console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url"))')"
PORT="$((20000 + RANDOM % 30000))"
ORIGIN="http://${HOST}:${PORT}"

# ── 1. Start the throwaway Hub ──────────────────────────────────────────────────
printf 'starting a Hub on %s (data: %s)\n' "${ORIGIN}" "${DATA_DIR}" >&2
(
  cd "${REPO_ROOT}"
  BOKY_HOST="${HOST}" \
  BOKY_PORT="${PORT}" \
  BOKY_DATA_DIR="${DATA_DIR}" \
  BOKY_TOKEN="${BOKY_TOKEN}" \
  BOKY_VAULT_KEY="${VAULT_KEY}" \
  BOKY_LOG_LEVEL="warn" \
  exec bun run packages/hub/src/main.ts
) >"${HUB_LOG}" 2>&1 &
HUB_PID=$!

for _ in $(seq 1 60); do
  if curl -fsS "${ORIGIN}/healthz" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "${HUB_PID}" 2>/dev/null; then
    cat "${HUB_LOG}" >&2
    die "the Hub exited before it was healthy"
  fi
  sleep 0.5
done
curl -fsS "${ORIGIN}/healthz" >/dev/null 2>&1 || {
  cat "${HUB_LOG}" >&2
  die "the Hub never became healthy"
}

# ── 2. Create the first admin (W-01: no claim code, the first visitor owns the Hub) ─
printf 'creating the admin %s\n' "${LOGIN_NAME}" >&2
curl -fsS -o /dev/null -c "${COOKIE_JAR}" \
  -X POST "${ORIGIN}/api/setup/admin" \
  -H "Origin: ${ORIGIN}" \
  -H "content-type: application/json" \
  --data @- <<EOF
{"username":"${LOGIN_NAME}","password":"${LOGIN_PASSWORD}"}
EOF
SESSION_TOKEN="$(awk '$6 == "boky_session" { print $7 }' "${COOKIE_JAR}")"
[ -n "${SESSION_TOKEN}" ] || die "the admin setup didn't return a session cookie"

# ── 3-4. Provider, device and proxy token (typed client) ──────────────────────────
printf 'adding the provider and joining a device\n' >&2
SETUP_OUT="$(
  cd "${REPO_ROOT}"
  BOKY_HUB_URL="${ORIGIN}" \
  BOKY_SESSION_COOKIE="${SESSION_TOKEN}" \
  BOKY_E2E_MODEL="${MODEL}" \
  BOKY_E2E_TARGETS_FILE="${TARGETS_FILE}" \
  bun run "${SCRIPT_DIR}/real-cli-proxy.setup.ts" 2>"${SETUP_LOG}"
)"
PROVIDER_ID="$(printf '%s\n' "${SETUP_OUT}" | sed -n '1p')"
PROXY_TOKEN="$(printf '%s\n' "${SETUP_OUT}" | sed -n '2p')"
[ -n "${PROVIDER_ID}" ] || die "setup printed no provider id (see ${SETUP_LOG})"
[ -n "${PROXY_TOKEN}" ] || die "setup printed no proxy token (see ${SETUP_LOG})"
[ -f "${TARGETS_FILE}" ] || die "setup wrote no proxy targets (see ${SETUP_LOG})"
# MODEL_REF, CODEX_ENV, CODEX_PROVIDER_ARGS, CLAUDE_ENV and CLAUDE_PROVIDER_ARGS come from here.
# shellcheck source=/dev/null
. "${TARGETS_FILE}"
# The file holds a live 20-minute spend token; remove it now so KEEP_TMP=1 can't leave it
# behind for the rest of the token's life (review #111 finding 3).
rm -f "${TARGETS_FILE}"
printf 'provider %s, model %s\n' "${PROVIDER_ID}" "${MODEL_REF}" >&2

# ── 5. Run the real CLIs through the proxy ────────────────────────────────────────
# The two CLI runs need the proxy token in their environment (inherited, not in argv).
# Everything printed is passed through `redact_secrets` before it reaches the transcript.
redact_secrets() {
  local text
  text="$(cat)"
  if [ -n "${OPENCODE_GO_API_KEY:-}" ]; then
    text="${text//"${OPENCODE_GO_API_KEY}"/[redacted]}"
  fi
  if [ -n "${PROXY_TOKEN:-}" ]; then
    text="${text//"${PROXY_TOKEN}"/[redacted]}"
  fi
  if [ -n "${SESSION_TOKEN:-}" ]; then
    text="${text//"${SESSION_TOKEN}"/[redacted]}"
  fi
  # The Hub's own secrets, in case its log is kept (review #111 e2e finding 3).
  text="${text//"${BOKY_TOKEN}"/[redacted]}"
  text="${text//"${VAULT_KEY}"/[redacted]}"
  text="${text//"${LOGIN_PASSWORD}"/[redacted]}"
  printf '%s' "${text}"
}

# Every run that exits non-zero, so the script can fail with them (review #111 e2e finding 2).
FAILED=()

run_cli() {
  local label="$1"
  shift
  printf '\n$ %s\n' "${label}" >>"${TRANSCRIPT}"
  local out code
  set +e
  out="$("$@" 2>&1 </dev/null)"
  code=$?
  set -e
  out="$(printf '%s' "${out}" | redact_secrets)"
  printf '%s\n' "${out}" >>"${TRANSCRIPT}"
  printf '[exit code: %s]\n' "${code}" >>"${TRANSCRIPT}"
  if [ "${code}" -ne 0 ]; then
    FAILED+=("exit ${code}: ${label}")
  fi
}

{
  printf 'H-18b real CLI proxy run — %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'hub: %s\nprovider: %s\nmodel: %s\n' "${ORIGIN}" "${PROVIDER_ID}" "${MODEL_REF}"
  printf 'note: no API key or proxy token appears below; outputs are redacted.\n'
  printf '\n--- hub setup (pairing progress) ---\n'
} >"${TRANSCRIPT}"
redact_secrets <"${SETUP_LOG}" >>"${TRANSCRIPT}"

cd "${WORK_DIR}"
git init -q . 2>/dev/null || true

run_cli "codex --version" codex --version
run_cli "claude --version" claude --version

printf '\n--- codex exec (Responses API: %s/responses) ---\n' "${ORIGIN}/api/llm/v1" >>"${TRANSCRIPT}"
# CODEX_ENV and CODEX_PROVIDER_ARGS come from proxyTarget via the sourced targets file; `env`
# scopes the token to this child alone, as the node does. The printed line is built from the
# array, so it can never drift from what is run (review #111 finding 5).
run_cli "env BOKYBOT_PROXY_TOKEN=[redacted] codex exec --skip-git-repo-check ${CODEX_PROVIDER_ARGS[*]} --model ${MODEL_REF} 'say hi in 3 words'" \
  env "${CODEX_ENV[@]}" timeout 180 codex exec --skip-git-repo-check "${CODEX_PROVIDER_ARGS[@]}" --model "${MODEL_REF}" "say hi in 3 words"

printf '\n--- claude -p (Messages API: %s/v1/messages) ---\n' "${ORIGIN}/api/llm" >>"${TRANSCRIPT}"
# CLAUDE_ENV carries the token and the pinned base URL, CLAUDE_PROVIDER_ARGS the trusted
# `--settings`, both from proxyTarget (review #111 finding 5).
run_cli "env ANTHROPIC_AUTH_TOKEN=[redacted] claude -p --model ${MODEL_REF} ${CLAUDE_PROVIDER_ARGS[*]} 'say hi in 3 words'" \
  env "${CLAUDE_ENV[@]}" timeout 180 claude -p --model "${MODEL_REF}" "${CLAUDE_PROVIDER_ARGS[@]}" "say hi in 3 words"

# The proxy tells a client only "the provider failed"; the upstream status and code are in
# the Hub's log. Keep it, redacted, before the run dir goes (review #111 e2e finding 3).
if [ "${#FAILED[@]}" -gt 0 ]; then
  HUB_LOG_COPY="${TRANSCRIPT%.txt}.hub.log"
  redact_secrets <"${HUB_LOG}" >"${HUB_LOG_COPY}"
  {
    printf '\n--- hub warnings and errors (full log: %s) ---\n' "${HUB_LOG_COPY}"
    grep -E '"level":"(warn|error)"' "${HUB_LOG_COPY}" || printf '(none)\n'
  } >>"${TRANSCRIPT}"
  SUMMARY="FAIL: ${#FAILED[@]} CLI run(s) exited non-zero"
else
  SUMMARY="PASS: every CLI run exited 0"
fi
{
  printf '\n--- end — %s ---\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  for failure in "${FAILED[@]}"; do printf '%s\n' "${failure}"; done
  printf '%s\n' "${SUMMARY}"
} >>"${TRANSCRIPT}"
printf 'transcript written to %s\n' "${TRANSCRIPT}" >&2

# ── 6. Stop the Hub (the EXIT trap also does this) ────────────────────────────────
if kill -0 "${HUB_PID}" 2>/dev/null; then
  kill "${HUB_PID}" 2>/dev/null || true
  wait "${HUB_PID}" 2>/dev/null || true
fi
HUB_PID=""
printf 'stopped the Hub\n' >&2
printf '%s\n' "${SUMMARY}" >&2
[ "${#FAILED[@]}" -eq 0 ]
