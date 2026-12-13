#!/usr/bin/env bash
# run-tests.sh — scripts under `set -C` write to files that exist already: a marker left by
# an earlier run, or a file mktemp made a line before. A plain > is refused there.
#
# Runs the deployed scripts with a scratch HOME and stub system commands first on PATH.
# Exit 0 on all-green, 1 on any failure.

set -euCo pipefail

repo="$(readlink -f "$(dirname "$(readlink -f "$0")")/../..")"
work=$(command mktemp -d)
trap 'command rm -rf "$work"' EXIT

pass=0 fail=0
check() { # usage: check <name> <command...>
  local name=$1
  shift
  if "$@"; then
    pass=$((pass + 1))
    printf '  ok   %s\n' "$name"
  else
    fail=$((fail + 1))
    printf '  FAIL %s\n' "$name"
  fi
}
stub() { # usage: stub <name> <body>
  printf '#!/bin/bash\n%s\n' "$2" >"$work/bin/$1"
  command chmod +x "$work/bin/$1"
}
same() { [[ $1 == "$2" ]] || { printf '       got "%s", want "%s"\n' "$1" "$2"; return 1; }; }

libs=~/.local/share/libs
command mkdir -p "$work/bin" "$work/home/.local/libs" "$work/home/.local/share" "$work/tmp"
command cp "$repo/private_dot_local/libs/bootstrap.sh" "$work/home/.local/libs/"
command ln -s "$libs" "$work/home/.local/share/libs"
export HOME="$work/home" TMPDIR="$work/tmp" NOTIFY_EMAIL=dana@example.com PATH="$work/bin:$PATH"
unset XDG_CACHE_HOME

stub sysctl 'echo "{ sec = ${BOOT:-42}, usec = 154632 } Mon Nov  9 13:34:28 2026"'
stub sendmail "command cat >>'$work/mail'"
stub uname 'echo Darwin'
stub launchctl 'exit 0'
for root in sudo doas; do # bootstrap.sh turns sudo into doas where doas is set up
  stub "$root" "case \$1 in cp) command cp \"\$2\" '$work/job.plist' ;; esac"
done

mark_twice() { # usage: mark_twice <function> <marker>
  bash -c 'set -euCo pipefail; . "$1"; "$2"; "$2"' _ \
    "$repo/private_dot_local/libs/maintenance.sh" "$1" && [[ -e $HOME/.cache/playbash/$2 ]]
}
check 'a second macOS restart marks over the first' \
  mark_twice maintenance::mark_macos_restart macos-restart-pending
check 'the macOS marker holds the boot time' \
  same "$(command cat "$HOME/.cache/playbash/macos-restart-pending")" 42
pending="$repo/private_dot_local/bin/executable_restart-pending"
check 'restart-pending reports the mark' same "$(sh "$pending")" 'macOS update'
check 'after a restart it reports nothing' same "$(BOOT=43 sh "$pending")" ''
check 'and clears the mark' test ! -e "$HOME/.cache/playbash/macos-restart-pending"
check 'a second AppArmor upgrade marks over the first' \
  mark_twice maintenance::mark_apparmor_dirty needs-aa-cleanup

notify="$repo/private_dot_local/bin/executable_notify-on-failure"
rc=0
bash "$notify" bash -c "echo out; : >'$work/ran'" || rc=$?
check 'notify-on-failure runs its command' test -e "$work/ran"
check 'a success exits 0' same "$rc" 0
check 'a success sends no mail' test ! -e "$work/mail"
rc=0
bash "$notify" bash -c 'echo to-stdout; echo to-stderr >&2; exit 7' || rc=$?
check 'a failure keeps its exit status' same "$rc" 7
mail=$(command cat "$work/mail" 2>/dev/null || true)
check 'the mail names the exit status' grep -q '^Exit code: 7$' <<<"$mail"
check 'the mail carries the output' same "${mail#*---$'\n'}" $'to-stdout\nto-stderr'

command touch "$HOME/.msmtprc"
rc=0
bash "$repo/private_dot_local/bin/executable_setup-periodic" add --email dana@example.com \
  nightly 4:00 'make-reports --daily' >"$work/setup.out" 2>&1 || rc=$?
check 'setup-periodic creates a launchd job' same "$rc" 0
check 'the job names its task' grep -q '<string>com.periodic.nightly</string>' "$work/job.plist"
check 'the job file is complete' same "$(command tail -1 "$work/job.plist" 2>/dev/null)" '</plist>'
check 'no temporary file is left' same "$(command ls -A "$work/tmp")" ''

printf '\n%d passed, %d failed\n' "$pass" "$fail"
((fail == 0))
