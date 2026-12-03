#!/bin/sh
# RF-07: local deploy wrapper — verify the checkout, then run the installer.
#
#   sh scripts/deploy-local.sh [install.sh arguments]
#
# The end-user install path (`curl -fsSL <hub>/install.sh | sh` and `deploy/install.sh`
# itself) stays receipt-free on purpose: a fresh machine has no gate history, and a
# reproducible Docker build from the source tree must not depend on local .gate state.
# This wrapper is for deploying from a developer checkout, where skipping the receipt
# check would deploy a tree that never passed the gate.
set -eu

for arg in "$@"; do
  case "$arg" in
    --force|--skip-gate|--no-gate|--bypass-gate|--allow-override)
      printf 'deploy-local: refusing "%s": the gate has no bypass flags\n' "$arg" >&2
      exit 2
      ;;
  esac
done

cd "$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"

bun run gate --verify
exec sh deploy/install.sh "$@"
