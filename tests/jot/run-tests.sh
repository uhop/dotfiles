#!/usr/bin/env bash
# run-tests.sh — jot puts, gets, edits, and renames files and folders, and jot-bundle and jot-deploy
# carry a machine's files through it.
#
# Runs the scripts of this checkout with a scratch HOME, a throwaway age key, and a stub `aws` that
# keeps the bucket in a local folder and lists it as `aws s3 ls` does. Nothing here reaches S3.
# Exit 0 on all-green, 1 on any failure.

set -uo pipefail

repo="$(readlink -f "$(dirname "$(readlink -f "$0")")/../..")"
for tool in age-keygen age zstd tar; do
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
    command sed 's/^/       /' "$work/log" | command tail -n 3
  fi
}

libs=~/.local/share/libs
command mkdir -p "$work"/{bin,bucket,out,tmp,home/.ssh,home/.local/libs,home/.local/share}
command cp "$repo/private_dot_local/libs/bootstrap.sh" "$work/home/.local/libs/"
command ln -s "$libs" "$work/home/.local/share/libs"
for script in jot jot-bundle jot-deploy; do
  command cp "$repo/private_dot_local/bin/executable_$script" "$work/bin/$script"
  command chmod +x "$work/bin/$script" # chezmoi's sources are not executable, and PATH skips them
done
command cat >"$work/bin/aws" <<'EOF'
#!/usr/bin/env bash
local_path() { echo "${1/#s3:\/\/bucket\//$BUCKET/}"; }
echo "$*" >>"$BUCKET.calls"
if [[ " ${S3_DOWN:-} " == *" $2 "* ]]; then
  echo 'aws: [ERROR]: Could not connect to the endpoint URL: "https://bucket.s3.amazonaws.com/"' >&2
  exit 255
fi
case "$1 $2" in
  's3api head-bucket') ;;
  's3api head-object')
    [[ -f $BUCKET/${6:?} ]] && exit
    echo 'aws: [ERROR]: An error occurred (404) when calling the HeadObject operation: Not Found' >&2
    exit 254
    ;;
  's3 ls')
    path=${3#s3://bucket/} found=1
    folder= && [[ $path == */* ]] && folder=${path%/*}/
    for entry in "$BUCKET/$path"*; do
      [[ -e $entry ]] || continue
      found=0 name=${entry#"$BUCKET/$folder"}
      if [[ -d $entry ]]; then printf '%30s %s/\n' PRE "$name"; else printf '2026-01-02 03:04:05 %10s %s\n' 42 "$name"; fi
    done
    exit $found
    ;;
  's3 cp')
    from=$(local_path "$3") to=$(local_path "$4")
    mkdir -p "$(dirname "$to")" && cp "$from" "$to" && echo "$3 $4" >>"$BUCKET.log"
    ;;
  's3 mv') mv "$(local_path "$3")" "$(local_path "$4")" ;;
  's3 rm') rm "$(local_path "$3")" ;;
  *) echo "stub aws: $*" >&2 && exit 9 ;;
esac
EOF
command chmod +x "$work/bin/aws"
export HOME="$work/home" TMPDIR="$work/tmp" PATH="$work/bin:$PATH" BUCKET="$work/bucket" JOT_AWS_S3_BUCKET=bucket
export GIT_CONFIG_GLOBAL=/dev/null
unset JOT_AGE_KEY JOT_SSH_PUB JOT_SSH_PRV VISUAL JOT_MANIFEST
for script in jot jot-bundle jot-deploy aws; do
  [[ $(type -P "$script") == "$work/bin/$script" ]] || {
    echo "the suite would run $(type -P "$script")" >&2
    exit 1
  }
done
age-keygen -pq -o "$HOME/.ssh/age.key" 2>/dev/null || age-keygen -o "$HOME/.ssh/age.key" 2>/dev/null

# Each run is capped: a prompt nobody answers, or a loop, is a failure.
run() { (builtin cd "$work/out" && timeout 30 "$@" >"$work/log" 2>&1); }
jot() { run jot "$@" </dev/null; }
answer() { local text=$1 && shift && run jot "$@" <<<"$text"; }
bucket_empty() { command rm -rf "${BUCKET:?}" "${work:?}/out" && command mkdir "$BUCKET" "$work/out" && : >"$BUCKET.log"; }
opened() { age -d -i "$HOME/.ssh/age.key" "$BUCKET/$1" 2>/dev/null; }
text() { command cat "$1" 2>/dev/null; }
is() { [[ $1 == "$2" ]] || { printf 'got "%s", want "%s"\n' "$1" "$2" >>"$work/log"; return 1; }; }
# GNU's stat and macOS's take different options.
if command stat -c %a / >/dev/null 2>&1; then
  mode=(-c %a) details=(-c '%n %a %Y %N')
else
  mode=(-f %Lp) details=(-f '%N %Lp %m %Y')
fi
# Names, modes, dates to the second, and link targets.
listing() { (builtin cd "$1" && command find . -exec stat "${details[@]}" {} + | LC_ALL=C command sort); }
same_folder() { [[ -n $(listing "$1") ]] && command diff -r "$1" "$2" >>"$work/log" 2>&1 && is "$(listing "$2")" "$(listing "$1")"; }

echo one >"$work/one" && echo two >"$work/two"
source=$work/papers
command mkdir -p "$source/old letters"
echo tax >"$source/old letters/1999.txt" && echo key >"$source/secret" && command chmod 600 "$source/secret"
command ln -s secret "$source/link"
command touch -t 199904151200 "$source/old letters/1999.txt" "$source/old letters"
command touch -t 201210081200 "$source"

echo 'files'
bucket_empty
check 'put a new file' jot put "$work/one" note.md.age -y
check 'the stored file is encrypted' is "$(command head -c 21 "$BUCKET/note.md.age")" 'age-encryption.org/v1'
check 'get returns it' jot get note.md.age
check 'with the same contents' is "$(text "$work/out/note.md")" one
check 'put over an existing file with -y' jot put "$work/two" note.md.age -y
check 'stores the new contents' is "$(opened note.md.age)" two
check 'put over it, and yes to the question' answer y put "$work/one" note.md.age
check 'stores what was put' is "$(opened note.md.age)" one
check 'put over it, and no to the question' answer n put "$work/two" note.md.age
check 'keeps what was there' is "$(opened note.md.age)" one
refused() { ! jot put "$work/two" note.md.age -n; }
check 'put over it with -n is refused' refused
check 'and keeps what was there' is "$(opened note.md.age)" one
missing() { # usage: missing <jot arguments...>; what S3 holds and this folder stay as they were
  local before && before=$(command ls -A "$BUCKET" "$work/out")
  ! answer y "$@" && command grep -q 'does not exist' "$work/log" && is "$(command ls -A "$BUCKET" "$work/out")" "$before"
}
check 'get of a missing name fails and makes no file' missing get absent.md.age
check 'with -y too' missing get absent.md.age -y
check 'and with -n' missing get absent.md.age -n
check 'put a file with a chain' jot put "$work/one" chained --as zst.age -y
check 'names it by the chain' is "$(opened chained.zst.age | zstd -dc)" one
check 'a name that is a codec and no more' jot put "$work/one" gz -y
check 'is stored as it is' is "$(text "$BUCKET/gz")" one

echo 'folders'
bucket_empty
check 'put a folder' jot put "$source" papers --as zst.age -y
check 'get returns it' jot get papers.tar.zst.age
check 'with its contents, dates, modes, and links' same_folder "$source" "$work/out/papers"
check 'put the folder again' jot put "$source" papers --as zst.age -y
check 'put a folder with no chain' jot put "$source" plain -y
check 'names it .tar' test -f "$BUCKET/plain.tar"
check 'the source is untouched' test -f "$source/secret"

echo 'names inside a folder of the bucket'
bucket_empty
check 'put a file' jot put "$work/one" sys/note.md.age -y
check 'put another under the same name at the top' jot put "$work/two" note.md.age -y
check 'get by the start of its name' jot get sys/note
check 'returns the one in the folder' is "$(text "$work/out/note.md")" one
export EDITOR="$work/bin/editor"
printf '#!/bin/sh\necho edited >>"$1"\n' >"$EDITOR" && command chmod +x "$EDITOR"
check 'edit by the start of its name' jot edit sys/note
check 'changes the one in the folder' is "$(opened sys/note.md.age | command paste -sd' ' -)" 'one edited'
check 'and leaves the one at the top' is "$(opened note.md.age)" two
check 'edit a new file' jot edit sys/new.md.age -y
check 'stores it in the folder' is "$(opened sys/new.md.age)" edited
check 'rename by the start of its name' jot rename sys/new sys/renamed.md.age -y
check 'moves the one in the folder' test -f "$BUCKET/sys/renamed.md.age"
printf '#!/bin/sh\n' >|"$EDITOR" && : >"$BUCKET.log"
check 'edit without a change' jot edit sys/note
check 'uploads nothing' is "$(command grep -c ' s3://' "$BUCKET.log")" 0

echo 'S3 out of reach'
bucket_empty
jot put "$work/one" note.md.age -y
printf '#!/bin/sh\necho edited >>"$1"\n' >|"$EDITOR"
down() { # usage: down <aws operation> <jot arguments...>
  local operation=$1 && shift
  ! S3_DOWN=$operation run jot "$@" <<<$'y\ny' && command grep -q "Can't reach" "$work/log"
}
check 'put -y stops when it cannot see whether the name exists' down head-object put "$work/two" note.md.age -y
check 'put stops too, and does not take the name as free' down head-object put "$work/two" note.md.age
check 'and the note is as it was' is "$(opened note.md.age)" one
check 'edit does not offer to create a note it cannot see' down head-object edit note.md.age
check 'nor when the listing fails' down ls edit note
check 'get stops' down head-object get note.md.age
check 'rename stops when it cannot see the new name' down head-object rename note.md.age other.md.age
check 'nothing was stored under another name' is "$(command ls "$BUCKET")" note.md.age
check 'a missing name is still missing' jot edit new.md.age -n
: >"$BUCKET.calls"
jot put "$work/one" again.md.age -y && jot get again && jot list && answer y rename again.md.age moved.md.age && jot delete moved.md.age
check 'every call gives up on a silent connection' is "$(command grep -vc -e '--cli-connect-timeout 5' "$BUCKET.calls")" 0
check 'and the small ones on a silent answer' is "$(command grep -E '^s3api|^s3 ls' "$BUCKET.calls" | command grep -vc -e '--cli-read-timeout 5')" 0

echo 'jot-bundle and jot-deploy'
bucket_empty
command mkdir -p "$HOME/.config/tool" && echo token >"$HOME/.tokens" && command chmod 600 "$HOME/.tokens" && echo a >"$HOME/.config/tool/a"
printf '%s\n' '.tokens 600' '.config/tool/ 700' >"$work/manifest"
check 'bundle' run jot-bundle -m "$work/manifest" -y sys/myhost </dev/null
check 'bundle again over it' run jot-bundle -m "$work/manifest" -y sys/myhost </dev/null
command rm -rf "${HOME:?}/.tokens" "$HOME/.config/tool"
check 'deploy' run jot-deploy --apply -y sys/myhost </dev/null
check 'brings the file back' is "$(text "$HOME/.tokens")" token
check 'with its mode' is "$(command stat "${mode[@]}" "$HOME/.tokens" 2>/dev/null)" 600
check 'and the folder' is "$(text "$HOME/.config/tool/a")" a

for root in sudo doas; do # bootstrap.sh turns sudo into doas where doas is set up
  printf '#!/bin/bash\necho "$*" >>"%s/root"\n[[ $1 == chown ]] || "$@"\n' "$work" >"$work/bin/$root" && command chmod +x "$work/bin/$root"
done
: >"$work/root"
printf '%s\n' '.tokens 640 nobody:nobody' '.config/tool/ 700 nobody:nobody' >|"$work/manifest"
check "bundle another owner's files" run jot-bundle -m "$work/manifest" -y sys/owned </dev/null
command rm -rf "${HOME:?}/.tokens" "$HOME/.config/tool"
check 'deploy them' run jot-deploy --apply -y sys/owned </dev/null
check 'sets the mode' is "$(command stat "${mode[@]}" "$HOME/.tokens" 2>/dev/null)" 640
check 'and the owner' is "$(command grep -c '^chown.* nobody:nobody ' "$work/root")" 2
# macOS takes a -- after the mode or the owner for a file name.
check 'in an order macOS takes too' is "$(command grep -E '^ch(own|mod)' "$work/root" | command grep -vcE '^ch(own|mod)( -R)? -- ')" 0

check 'no scratch folder is left behind' is "$(command ls "$TMPDIR")" ''

printf '\n%d passed, %d failed\n' "$pass" "$fail"
((fail == 0))
