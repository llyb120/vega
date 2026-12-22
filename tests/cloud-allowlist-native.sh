#!/bin/sh
# Actual kernel test on an unprivileged, disposable Linux CI runner (not a cluster).
# There is no directory-only fallback or successful skip on an unsupported runner.
set -eu
[ "$(id -u)" -ne 0 ] || { echo "Run as an unprivileged user"; exit 1; }
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
cc -std=c11 -O2 -Wall -Wextra -Werror docker/cloud-allowlist.c -o "$root/policy"
"$root/policy" --check-kernel || { echo "Cannot verify successful isolation on this runner"; exit 1; }
mkdir "$root/workspace" "$root/home" "$root/tmp" "$root/external"
export HOME="$root/home" TMPDIR="$root/tmp" XDG_CONFIG_HOME="$root/home/.config" GIT_CONFIG_NOSYSTEM=1 GIT_ATTR_NOSYSTEM=1
printf 'outside-fixture\n' > "$root/external/value"
chmod 0644 "$root/external/value"
ln -s "$root/external/value" "$root/workspace/link"
# Positive DAC control: same OS user can read this file via both names without Landlock.
test "$(cat "$root/workspace/link")" = outside-fixture
run() { "$root/policy" "$root/workspace" "$root/home" "$root/tmp" "$@"; }
run /bin/sh -ec 'for dir do echo pass > "$dir/test"; test "$(cat "$dir/test")" = pass; done' sh "$root/workspace" "$root/home" "$root/tmp"
for file in "$root/workspace/link" "$root/external/value"; do
  if run /bin/cat "$file" > "$root/out" 2> "$root/err"; then echo "External read unexpectedly succeeded"; exit 1; fi
  test ! -s "$root/out"; grep -q 'Permission denied' "$root/err"
done
run --chdir 0 . /bin/sh -ec 'test "$PWD" = "$1"' sh "$root/workspace"
ln -s "$root/external" "$root/workspace/external-dir"
if run --chdir 0 external-dir /bin/true; then echo 'unexpected external cwd'; exit 1; fi
run /bin/sh -ec 'git -C "$1" init -q; test -d "$1/.git"' sh "$root/workspace"
# Metadata needs its own descriptor-based containment: normal Landlock alone
# would allow stat/access on a world-readable external link target.
for op in stat access realpath chmod; do
  if run --metadata "$op" 0 link 0 > "$root/out"; then echo "external $op followed a link"; exit 1; fi
  grep -q 'EACCES' "$root/out"
done
run --metadata lstat 0 link 0 | grep -q '"symlink":true'
run --metadata readlink 0 link 0 | grep -q 'external/value'
run --metadata stat 0 test 0 | grep -q '"file":true'
run --metadata access 0 test 4 >/dev/null
run --metadata realpath 0 test 0 | grep -q 'workspace/test'
test "$(stat -c %a "$root/external/value")" = 644
echo 'PASS: real kernel; tenant read/write, Git child, denied readable external file and symlink.'
