#!/bin/sh
# RF-07: opt-in pre-push hook for the local gate.
#
#   bun run gate:install-hook    install it in the effective Git hooks dir (honoring
#                                core.hooksPath and linked worktrees via --git-common-dir)
#   (as the hook)                git runs it before a push and blocks it on exit != 0
#
# It only runs `bun run gate --verify` — a receipt check, no scanners, so a push is stopped
# in well under a second when the tree being pushed has no passing receipt. The gate itself
# is not re-run here: the receipt is the record that it ran.
#
# Installation is strictly opt-in (`gate:install-hook`), never a `prepare` script: `bun
# install` must keep working in non-git checkouts and tarballs, and hooks are a
# per-developer choice.
set -eu

if [ "${1:-}" = "--install" ]; then
  toplevel=$(git rev-parse --show-toplevel 2>/dev/null) || {
    printf 'pre-push-gate: not inside a git repository\n' >&2
    exit 1
  }
  cd "$toplevel"
  hooks_path=$(git config --path --get core.hooksPath 2>/dev/null || true)
  if [ -n "$hooks_path" ]; then
    case "$hooks_path" in
      /*) hooks_dir="$hooks_path" ;;
      *) hooks_dir="$toplevel/$hooks_path" ;;
    esac
  else
    common_dir=$(git rev-parse --git-common-dir)
    case "$common_dir" in
      /*) ;;
      *) common_dir="$toplevel/$common_dir" ;;
    esac
    common_dir=$(CDPATH='' cd -- "$common_dir" && pwd)
    hooks_dir="$common_dir/hooks"
  fi
  mkdir -p "$hooks_dir"
  hooks_dir=$(CDPATH='' cd -- "$hooks_dir" && pwd)
  fallback_escaped=$(printf '%s' "$toplevel/scripts/pre-push-gate.sh" | sed "s/'/'\\\\''/g")
  {
    printf '#!/bin/sh\n'
    printf '# installed by scripts/pre-push-gate.sh (RF-07); remove to uninstall\n'
    printf 'wt=$(git rev-parse --show-toplevel 2>/dev/null || pwd)\n'
    printf 'if [ -f "$wt/scripts/pre-push-gate.sh" ]; then\n'
    printf '  exec sh "$wt/scripts/pre-push-gate.sh"\n'
    printf 'fi\n'
    printf "exec sh '%s'\n" "$fallback_escaped"
  } >"$hooks_dir/pre-push"
  chmod +x "$hooks_dir/pre-push"
  printf 'pre-push-gate: installed %s/pre-push\n' "$hooks_dir"
  exit 0
fi

toplevel=$(git rev-parse --show-toplevel 2>/dev/null) || {
  printf 'pre-push-gate: not inside a git repository\n' >&2
  exit 1
}
cd "$toplevel"

head_oid=$(git rev-parse HEAD 2>/dev/null) || {
  printf 'pre-push-gate: failed to resolve HEAD\n' >&2
  exit 1
}

zero40='0000000000000000000000000000000000000000'
zero64='0000000000000000000000000000000000000000000000000000000000000000'
saw_update=0
needs_verify=0

while IFS=' ' read -r local_ref local_oid remote_ref remote_oid || [ -n "${local_ref:-}" ]; do
  if [ -z "${local_ref:-}" ] && [ -z "${local_oid:-}" ]; then
    continue
  fi
  saw_update=1
  if [ -z "${local_oid:-}" ] || [ -z "${remote_ref:-}" ] || [ -z "${remote_oid:-}" ]; then
    printf 'pre-push-gate: refusing malformed ref-update record on stdin\n' >&2
    exit 1
  fi
  if [ "$local_oid" = "$zero40" ] || [ "$local_oid" = "$zero64" ]; then
    continue
  fi
  needs_verify=1
  if [ "$local_oid" != "$head_oid" ]; then
    printf 'pre-push-gate: refusing push of %s (%s): differs from checked-out HEAD (%s)\n' "$local_ref" "$local_oid" "$head_oid" >&2
    printf 'pre-push-gate: check out the branch/commit you intend to push and verify its gate receipt\n' >&2
    exit 1
  fi
done

# Pure remote-branch deletions publish no commits; direct invocations with empty stdin still verify HEAD.
if [ "$saw_update" -eq 1 ] && [ "$needs_verify" -eq 0 ]; then
  exit 0
fi

if ! bun run gate --verify </dev/null; then
  printf 'pre-push-gate: this tree has no passing gate receipt; push blocked\n' >&2
  printf 'pre-push-gate: run `bun run gate`, or see AGENTS.md about signed overrides\n' >&2
  exit 1
fi

after_oid=$(git rev-parse HEAD 2>/dev/null) || {
  printf 'pre-push-gate: failed to re-check HEAD after verification\n' >&2
  exit 1
}
if [ "$after_oid" != "$head_oid" ]; then
  printf 'pre-push-gate: HEAD changed during verification (%s -> %s); push blocked\n' "$head_oid" "$after_oid" >&2
  exit 1
fi
