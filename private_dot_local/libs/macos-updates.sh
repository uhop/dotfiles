# macos-updates.sh — the macOS updates that wait for a restart, for `restart-pending` and
# `macos-update`. POSIX sh, and no bootstrap.sh: the terminal greeting runs it.

# macos_updates_waiting [--no-scan]
#   One update per line, its label and title separated by a tab. --no-scan prints what macOS
#   last saw, in a fraction of a second; without it macOS asks Apple first.
macos_updates_waiting() {
  _list=$(softwareupdate -l "$@" 2>/dev/null) || return
  printf '%s\n' "$_list" | awk '
    /^[*-] Label: / { label = substr($0, 10) }
    /^[ \t]*Title: / && /, Action: (restart|shut down)/ {
      sub(/^[ \t]*Title: /, "")
      sub(/, Version: .*/, "")
      print label "\t" $0
    }'
}
