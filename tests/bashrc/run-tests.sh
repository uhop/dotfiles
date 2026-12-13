#!/usr/bin/env bash
# run-tests.sh — ~/.bashrc: which node a shell finds, and when nvm works its default version
# out again.
#
# Renders dot_bashrc.tmpl for this host and points it at a stub nvm.sh, which logs how it was
# loaded. Like nvm's, a full load keeps a version that PATH has already and otherwise puts the
# default one first. Needs Homebrew with nvm, since the template asks brew for nvm's folder.
#
# Exit 0 on all-green, 1 on any failure.

set -euCo pipefail

repo="$(readlink -f "$(dirname "$(readlink -f "$0")")/../..")"
work=$(command mktemp -d)
trap 'command rm -rf "$work"' EXIT

pass=0 fail=0
is() { # usage: is <name> <got> <want>
  if [[ $2 == "$3" ]]; then
    pass=$((pass + 1))
    printf '  ok   %s\n' "$1"
  else
    fail=$((fail + 1))
    printf '  FAIL %s\n       got "%s", want "%s"\n' "$1" "$2" "$3"
  fi
}

nvm_home=$(brew --prefix nvm)
home="$work/home"
versions="$home/.nvm/versions/node"
command mkdir -p "$work/nvm" "$home/.nvm/alias" "$versions"
for v in v22.1.0 v24.1.0; do
  command mkdir -p "$versions/$v/bin"
  printf '#!/bin/sh\necho %s\n' "$v" >"$versions/$v/bin/node"
  command chmod +x "$versions/$v/bin/node"
done
echo v24.1.0 >"$home/.nvm/alias/default"
command cat >"$work/nvm/nvm.sh" <<'EOF'
echo "${1:-full}" >>"$NVM_LOG"
nvm() { :; }
if [ "${1:-}" != --no-use ]; then
  case "$PATH" in
    *"$NVM_DIR/versions/"*) ;;
    *)
      __v="$NVM_DIR/versions/node/$(cat "$NVM_DIR/alias/default")"
      if [ -x "$__v/bin/node" ]; then
        export NVM_BIN="$__v/bin" NVM_INC="$__v/include/node" MANPATH="$__v/share/man:${MANPATH-}" PATH="$__v/bin:$PATH"
      fi
      unset __v
      ;;
  esac
fi
EOF
chezmoi execute-template <"$repo/dot_bashrc.tmpl" | command sed "s#$nvm_home#$work/nvm#g" >"$home/.bashrc"

load() { # usage: load [VAR=value...]; prints node's version, and sets nothing here
  env -i HOME="$home" USER=dana NVM_LOG="$work/log" PATH=/usr/bin:/bin "$@" \
    bash --norc -c 'PS1=$PROMPT; . ~/.bashrc; node -v; env | sort >|"$HOME/env"; type -t nvm >|"$HOME/type"' </dev/null
}
how() { command tail -1 "$work/log"; }
later() { command touch -d '+1 hour' "$1"; } # a change after the record was made
now() { command touch "$versions" "$home/.nvm/alias/default"; command sleep 0.05; }

is 'the first command finds the default node' "$(load)" v24.1.0
is 'nvm resolves it in full' "$(how)" full
command cp "$home/env" "$work/env.full"
is 'the second command finds the same node' "$(load)" v24.1.0
is 'without resolving it again' "$(how)" --no-use
is 'its environment is the same' "$(command diff "$work/env.full" "$home/env")" ''
is 'nvm is there as a command' "$(command cat "$home/type")" function

later "$versions"
is 'an installed or removed version' "$(load; how)" $'v24.1.0\nfull'
now
load >/dev/null
echo v22.1.0 >|"$home/.nvm/alias/default"
later "$home/.nvm/alias/default"
is 'a changed default' "$(load; how)" $'v22.1.0\nfull'
now
load >/dev/null
is 'and the new default is recorded' "$(load; how)" $'v22.1.0\n--no-use'

is 'a version chosen in the parent shell stays' \
  "$(load NVM_BIN="$versions/v24.1.0/bin" PATH="$versions/v24.1.0/bin:/usr/bin:/bin"; how)" $'v24.1.0\nfull'
is 'and is not recorded as the default' "$(load; how)" $'v22.1.0\n--no-use'

is 'an interactive shell uses the record too' \
  "$(load PROMPT='$ ' TERM=dumb WINDSURF_CASCADE_TERMINAL=1 2>/dev/null | command grep '^v'; how)" $'v22.1.0\n--no-use'

command mv "$versions/v22.1.0" "$work/gone"
command touch -d '-1 hour' "$versions"
is 'a recorded version that is gone' "$(load 2>/dev/null | command grep -c v22 || true; how)" $'0\nfull'
record="$home/.cache/nvm-default-bin"
echo untouched >|"$record"
command touch -d '-2 hours' "$record"
load NVM_BIN=/leftover >/dev/null 2>&1 || true
is 'a default that is not installed is not recorded' "$(command cat "$record")" untouched

printf '\n%d passed, %d failed\n' "$pass" "$fail"
((fail == 0))
