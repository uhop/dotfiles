#!/usr/bin/env bash
# run-tests.sh — no deployed script names a fixed file in a shared temp folder. Another
# local user can create that name first, and the owner then writes or runs their file.
# A script takes a fresh name from mktemp instead. Tests, docs, and the wiki are left out:
# none of them is deployed.
#
# Exit 0 on all-green, 1 on any failure.

set -euCo pipefail

repo="$(readlink -f "$(dirname "$(readlink -f "$0")")/../..")"
hits=$(
  git -C "$repo" grep -n -E "/tmp/[A-Za-z0-9_.\${-]" -- . \
    ':!*.md' ':!dev-docs' ':!external_wiki' ':!tests' |
    grep -v -E '^[^:]+:[0-9]+:[[:space:]]*(#|//)' | grep -v -F 'mktemp' || true
)

if [[ -n $hits ]]; then
  printf '  FAIL a fixed name in /tmp:\n'
  printf '    %s\n' "${hits//$'\n'/$'\n    '}"
  printf '\n0 passed, 1 failed\n'
  exit 1
fi
printf '  ok   no deployed script names a fixed file in /tmp\n'
printf '\n1 passed, 0 failed\n'
