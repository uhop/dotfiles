#!/usr/bin/env bash
# run-tests.sh — dcm pulls again after a pull that failed, a bounded number of times.
#
# Runs the dcm of this checkout with a scratch HOME, a stub `docker` whose pulls fail as often as a
# test says, and a stub `sleep` that only records how long it was asked to wait. No container is touched.
# Exit 0 on all-green, 1 on any failure.

set -uo pipefail

repo="$(readlink -f "$(dirname "$(readlink -f "$0")")/../..")"
for tool in jq playbash; do
  command -v "$tool" >/dev/null || {
    echo "$tool required" >&2
    exit 1
  }
done
work=$(command mktemp -d)
trap 'command rm -rf "$work"' EXIT

pass=0 fail=0
check() { # usage: check <name> <command...>
  local name=$1
  shift
  if "$@"; then
    ((++pass))
    printf '  ok   %s\n' "$name"
  else
    ((++fail))
    printf '  FAIL %s\n' "$name"
    command sed 's/^/       /' "$work/log" | command tail -n 5
  fi
}

libs=~/.local/share/libs
command mkdir -p "$work"/{bin,servers/media,servers/photos,home/.local/libs,home/.local/share}
command cp "$repo/private_dot_local/libs/bootstrap.sh" "$work/home/.local/libs/"
command ln -s "$libs" "$work/home/.local/share/libs"
command cp "$repo/private_dot_local/bin/executable_dcm" "$work/bin/dcm"
command cat >"$work/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "${PWD##*/}: $*" >>"$WORK/calls"
case "$1 $2" in
  'compose pull')
    [[ ${PWD##*/} == media ]] || exit 0
    left=$(<"$WORK/failures")
    ((left > 0)) || exit 0
    echo $((left - 1)) >"$WORK/failures"
    echo 'toomanyrequests: retry-after: 12.338µs' >&2
    exit "${PULL_EXIT:-1}"
    ;;
  'compose ps') [[ " $* " != *' -q '* ]] || echo "id-${PWD##*/}" ;;
  'compose images') echo '[]' ;;
  inspect\ *) for id in "${@:4}"; do printf '%s\x1fapp\x1frunning\x1f0\x1ffalse\x1falways\x1f\x1f0\x1f\n' "$id"; done ;;
esac
STUB
printf '#!/bin/sh\necho "$1" >>"$WORK/waits"\n' >"$work/bin/sleep"
command chmod +x "$work"/bin/*
command touch "$work"/servers/{media,photos}/compose.yaml
export HOME="$work/home" PATH="$work/bin:$PATH" WORK="$work"
unset PLAYBASH_REPORT PLAYBASH_HOST PULL_EXIT
for script in dcm docker sleep; do
  [[ $(type -P "$script") == "$work/bin/$script" ]] || {
    echo "the suite would run $(type -P "$script")" >&2
    exit 1
  }
done

# usage: dcm_after <failed pulls> <dcm arguments...>
dcm_after() {
  command rm -f "${work:?}"/{calls,waits}
  echo "$1" >|"$work/failures"
  shift
  timeout 60 dcm "$@" </dev/null >"$work/log" 2>&1
}
is() { [[ $1 == "$2" ]] || { printf 'got "%s", want "%s"\n' "$1" "$2" >>"$work/log"; return 1; }; }
pulls() { command grep -c "^$1: compose pull" "$work/calls"; }
waits() { command paste -sd, "$work/waits" 2>/dev/null; }
started() { command grep -q "^$1: compose up" "$work/calls"; }
fails() { ! "$@"; }

echo 'a pull that fails'
check 'a pull that works runs once' dcm_after 0 update "$work/servers/media"
check 'and waits for nothing' is "$(pulls media) $(waits)" '1 '
check 'one that fails once is tried again' dcm_after 1 update "$work/servers/media"
check 'after 5 s' is "$(pulls media) $(waits)" '2 5'
check 'and the stack goes up' started media
check 'one that fails twice is tried a third time' dcm_after 2 update "$work/servers/media"
check 'after 15 s more' is "$(pulls media) $(waits)" '3 5,15'
check 'a third failure is final' fails dcm_after 9 update "$work/servers/media"
check 'with no wait after it' is "$(pulls media) $(waits)" '3 5,15'
check 'and the stack stays as it was' fails started media
export PULL_EXIT=130
check 'Ctrl-C ends it' fails dcm_after 9 update "$work/servers/media"
check 'with no other try' is "$(pulls media) $(waits)" '1 '
unset PULL_EXIT
check 'a sweep retries the stack that failed' dcm_after 1 daily "$work/servers"
check 'and pulls the other once' is "$(pulls media) $(pulls photos)" '2 1'
check 'a stack that stays down fails the sweep' fails dcm_after 9 daily "$work/servers"
check 'after the other went up' started photos

printf '\n%d passed, %d failed\n' "$pass" "$fail"
((fail == 0))
