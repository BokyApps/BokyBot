#!/bin/sh
# RF-07: merge wrapper — the local gate must verify before `gh pr merge` runs, and the
# target PR's remote head commit must match the exact local HEAD that just verified.
#
#   sh scripts/merge-pr.sh [<pr-number>|<branch>] [--squash|--merge|--rebase] ...
#
# It refuses bypass flags, cross-repo selectors (--repo/-R or PR URLs), and caller-supplied
# --match-head-commit, verifies that THIS checkout's exact tree has a passing gate receipt,
# confirms the target PR's GitHub headRefOid equals local HEAD, and passes
# `--match-head-commit <HEAD>` to `gh pr merge` so a race on the remote branch cannot merge
# an unverified commit.
set -eu

if [ -n "${GH_REPO:-}" ]; then
  printf 'merge-pr: refusing GH_REPO="%s": run merge-pr.sh from the target repository checkout\n' "$GH_REPO" >&2
  exit 2
fi

expect_val=0
end_opts=0
has_target=0
pr_target=""

for arg in "$@"; do
  if [ "$expect_val" -eq 1 ]; then
    expect_val=0
    continue
  fi
  if [ "$end_opts" -eq 0 ]; then
    case "$arg" in
      --)
        end_opts=1
        continue
        ;;
      -h|--help)
        printf 'usage: sh scripts/merge-pr.sh [<pr-number>|<branch>] [--squash|--merge|--rebase] ...\n'
        exit 0
        ;;
      --force|--force=*|--skip-gate|--skip-gate=*|--no-gate|--no-gate=*|--bypass-gate|--bypass-gate=*|--allow-override|--allow-override=*)
        printf 'merge-pr: refusing "%s": the gate has no bypass flags\n' "$arg" >&2
        exit 2
        ;;
      --repo|--repo=*|-R|-R*)
        printf 'merge-pr: refusing "%s": run merge-pr.sh from the target repository checkout\n' "$arg" >&2
        exit 2
        ;;
      --match-head-commit|--match-head-commit=*)
        printf 'merge-pr: refusing "%s": merge-pr binds --match-head-commit to the verified local HEAD\n' "$arg" >&2
        exit 2
        ;;
      --admin|--auto|--delete-branch|--disable-auto|--merge|--rebase|--squash)
        continue
        ;;
      --author-email|--body|--body-file|--subject)
        expect_val=1
        continue
        ;;
      --author-email=*|--body=*|--body-file=*|--subject=*)
        continue
        ;;
      --*)
        printf 'merge-pr: refusing unsupported flag "%s"\n' "$arg" >&2
        exit 2
        ;;
      -?*)
        rest=${arg#-}
        while [ -n "$rest" ]; do
          ch=$(printf '%s' "$rest" | cut -c1)
          rest=$(printf '%s' "$rest" | cut -c2-)
          case "$ch" in
            R)
              printf 'merge-pr: refusing "%s": run merge-pr.sh from the target repository checkout\n' "$arg" >&2
              exit 2
              ;;
            d|m|r|s)
              ;;
            A|b|F|t)
              if [ -z "$rest" ]; then
                expect_val=1
              fi
              rest=""
              ;;
            *)
              printf 'merge-pr: refusing unsupported flag "%s"\n' "$arg" >&2
              exit 2
              ;;
          esac
        done
        continue
        ;;
    esac
  fi

  case "$arg" in
    http://*|https://*)
      printf 'merge-pr: refusing PR URL "%s": pass a PR number or branch name in this checkout\n' "$arg" >&2
      exit 2
      ;;
  esac
  if [ "$has_target" -eq 1 ]; then
    printf 'merge-pr: refusing multiple PR targets ("%s" and "%s")\n' "$pr_target" "$arg" >&2
    exit 2
  fi
  pr_target="$arg"
  has_target=1
done

if [ "$expect_val" -eq 1 ]; then
  printf 'merge-pr: flag requires a value\n' >&2
  exit 2
fi

cd "$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"

local_head=$(git rev-parse HEAD) || {
  printf 'merge-pr: failed to resolve local HEAD\n' >&2
  exit 1
}
case "$local_head" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f])
    ;;
  *)
    printf 'merge-pr: unexpected local HEAD "%s"\n' "$local_head" >&2
    exit 1
    ;;
esac

bun run gate --verify

after_verify_head=$(git rev-parse HEAD) || {
  printf 'merge-pr: failed to re-check local HEAD after verification\n' >&2
  exit 1
}
if [ "$after_verify_head" != "$local_head" ]; then
  printf 'merge-pr: refusing to merge: local HEAD changed during verification (%s -> %s)\n' "$local_head" "$after_verify_head" >&2
  exit 1
fi

if [ "$has_target" -eq 1 ]; then
  pr_head=$(gh pr view --json headRefOid --jq .headRefOid -- "$pr_target") || {
    printf 'merge-pr: failed to resolve target PR "%s"\n' "$pr_target" >&2
    exit 1
  }
else
  pr_head=$(gh pr view --json headRefOid --jq .headRefOid) || {
    printf 'merge-pr: failed to resolve PR for current branch\n' >&2
    exit 1
  }
fi

case "$pr_head" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f])
    ;;
  *)
    printf 'merge-pr: target PR returned invalid headRefOid "%s"\n' "$pr_head" >&2
    exit 1
    ;;
esac

if [ "$pr_head" != "$local_head" ]; then
  printf 'merge-pr: refusing to merge: target PR head %s does not match verified local HEAD %s\n' "$pr_head" "$local_head" >&2
  exit 1
fi

current_head=$(git rev-parse HEAD) || {
  printf 'merge-pr: failed to re-check local HEAD before merge\n' >&2
  exit 1
}
if [ "$current_head" != "$local_head" ]; then
  printf 'merge-pr: refusing to merge: local HEAD changed after verification (%s -> %s)\n' "$local_head" "$current_head" >&2
  exit 1
fi

exec gh pr merge --match-head-commit "$local_head" "$@"
