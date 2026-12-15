#!/usr/bin/env bash
# run-tests.sh — macos-update asks for the password, checks it, and installs the waiting macOS
# update; restart-pending and upd's reminder name that update.
#
# Runs the deployed scripts with a scratch HOME and stub system commands first on PATH, and
# types at macos-update through a terminal of its own. Nothing is installed or restarted.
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
same() { [[ $1 == "$2" ]] || { printf '       got "%s", want "%s"\n' "$1" "$2"; return 1; }; }
has() { [[ $1 == *"$2"* ]] || { printf '       no "%s" in "%s"\n' "$2" "$1"; return 1; }; }
stub() { # usage: stub <name> <body>
  printf '#!/bin/bash\n%s\n' "$2" >|"$work/bin/$1"
  command chmod +x "$work/bin/$1"
}

libs=~/.local/share/libs
command mkdir -p "$work/bin" "$work/home/.local/libs" "$work/home/.local/share"
command cp "$repo/private_dot_local/libs/"{bootstrap,maintenance,macos-updates}.sh "$work/home/.local/libs/"
command cp "$repo/private_dot_local/bin/executable_restart-pending" "$work/bin/restart-pending"
command chmod +x "$work/bin/restart-pending"
command ln -s "$libs" "$work/home/.local/share/libs"
export HOME="$work/home" PATH="$work/bin:$PATH" WORK="$work"
script="$repo/private_dot_local/bin/executable_macos-update"

secret='right one ' # a space at its end has to survive
export SECRET=$secret
stub git 'exit 0' # bootstrap.sh pulls its library
stub uname 'echo "${KERNEL:-Darwin}"'
stub hostname 'echo box'
stub sudo '[[ $* != -k ]] || exit 0
if [[ $1 == -S && ${!#} == -v ]]; then
  IFS= read -r given
  [[ $given == "$SECRET" ]]
  exit
fi
exec "$@"'
stub softwareupdate 'echo "$*" >>"$WORK/log"
case $1 in
  -l) command cat "$WORK/list"; exit "${LIST_RC:-0}" ;;
  -i) IFS= read -r given; printf "%s" "$given" >|"$WORK/given"; echo "Restarting..." ;;
esac'
list() { # usage: list [tools] [macos] [upgrade]
  local update
  printf 'Software Update Tool\n\nFinding available software\n' >|"$work/list"
  for update in "$@"; do
    case $update in
      tools) printf '* Label: Command Line Tools for Xcode 27.4-27.4\n\tTitle: Command Line Tools for Xcode 27.4, Version: 27.4, Size: 525423KiB, Recommended: YES, \n' ;;
      macos) printf '* Label: macOS 27.4-26D55\n\tTitle: macOS 27.4, Version: 27.4, Size: 6294149KiB, Recommended: YES, Action: restart, \n' ;;
      upgrade) printf '* Label: macOS 28.0-27A10\n\tTitle: macOS 28.0, Version: 28.0, Size: 9294149KiB, Recommended: YES, Action: restart, \n' ;;
    esac
  done >>"$work/list"
}
run() { # usage: run <typed lines, or ''> [argument...] — sets out and rc
  local typed=$1
  shift
  command rm -f "$work/log" "$work/given"
  rc=0
  out=$(TYPED=$typed timeout 30 python3 "$work/type.py" bash "$script" "$@" | command tr -d '\r') || rc=$?
}
installs() { command grep -c '^-i' "$work/log" 2>/dev/null || true; }

# Gives its command a terminal and types one line at each password prompt, once echo is off:
# what arrives before that is lost on a Mac.
command cat >"$work/type.py" <<'PY'
import os, pty, sys, termios, time
typed = os.environ['TYPED'].split('\n')
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
seen = b''
while True:
    try:
        data = os.read(fd, 4096)
    except OSError:
        break
    if not data:
        break
    os.write(1, data)
    seen += data
    if b'assword for' in seen and seen.endswith(b': ') and typed:
        while termios.tcgetattr(fd)[3] & termios.ECHO:
            time.sleep(0.01)
        os.write(fd, typed.pop(0).encode() + b'\n')
        seen = b''
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
PY

printf '=== macos-update ===\n'
list tools macos
run "$secret"
check 'the right password installs the waiting update' same "$rc" 0
check 'by its label, as the user, with a restart' \
  command grep -qx -- "-i macOS 27.4-26D55 --user $(id -un) --stdinpass -R" "$work/log"
check 'softwareupdate gets the password as typed' same "$(command cat "$work/given" 2>/dev/null; echo .)" "$secret."
check 'it says which update, and that the Mac restarts' has "$out" 'macOS 27.4'
check 'the password is not shown' bash -c '[[ $1 != *"$SECRET"* ]]' _ "$out"
run $'wrong\n'"$secret"
check 'a wrong password is asked for again' same "$rc $(installs)" '0 1'
check 'and said' has "$out" 'wrong password'
run $'wrong\nwrong\nwrong'
check 'three of them end it' same "$rc" 1
check 'with nothing installed' same "$(installs)" 0
list tools
run ''
check 'with no macOS update there is nothing to do' same "$rc $(installs)" '0 0'
check 'and no password is asked for' bash -c '[[ $1 != *assword* ]]' _ "$out"
list macos upgrade
run ''
check 'of two updates it installs neither' same "$rc $(installs)" '1 0'
check 'and names both labels' bash -c '[[ $1 == *"macOS 27.4-26D55"* && $1 == *"macOS 28.0-27A10"* ]]' _ "$out"
run "$secret" 'macOS 27.4-26D55'
check 'a label picks one' command grep -q -- '^-i macOS 27.4-26D55 ' "$work/log"
run '' 'macOS 99-X'
check 'a label that does not wait is refused' same "$rc $(installs)" '1 0'
export LIST_RC=1
run ''
check 'a list that fails is an error' same "$rc $(installs)" '1 0'
unset LIST_RC
rc=0
out=$(bash "$script" </dev/null 2>&1) || rc=$?
check 'without a terminal it stops' same "$rc" 1
check 'and says how to get one' has "$out" 'ssh -t'
export KERNEL=Linux
run ''
check 'and elsewhere than on a Mac' same "$rc" 1
unset KERNEL

printf '=== the notices ===\n'
pending="$work/bin/restart-pending"
list tools
check 'restart-pending is silent with nothing waiting' same "$(sh "$pending")" ''
list tools macos
command rm -f "$work/log"
check 'it names the update and the command' same "$(sh "$pending")" 'macOS 27.4 (run macos-update)'
check 'without asking Apple' same "$(command cat "$work/log")" '-l --no-scan'
list macos upgrade
check 'it names each of two' same "$(sh "$pending")" 'macOS 27.4, macOS 28.0 (run macos-update)'
list macos
reminder() { bash -c '. ~/.local/libs/bootstrap.sh; . ~/.local/libs/maintenance.sh; maintenance::reboot_reminder' 2>&1; }
check "upd's reminder names it too" has "$(reminder)" 'macOS 27.4 (run macos-update)'
check 'and not a reboot, which would skip the update' bash -c '[[ $1 != *"sudo reboot"* ]]' _ "$(reminder)"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
((fail == 0))
