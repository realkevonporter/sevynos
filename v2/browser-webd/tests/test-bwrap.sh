#!/bin/bash
# sevyn-bwrap launcher tests: the chroot sandbox that replaces
# upstream bwrap on the initramfs rootfs (pivot_root always EINVAL
# there; see src/sevyn_bwrap.c). Covers the WebKit-like stage-1 and
# stage-2 shapes the image self-test runs as sevyn-web, the
# --args-fd + --ro-bind-data path BubblewrapLauncher actually uses,
# read-only binds, and honest failure on unknown options.
# If the host forbids user namespaces entirely, say so and skip —
# never fake a pass.
set -u
BIN="${1:-build/sevyn-bwrap}"
fail=0
check() { # name rc
  if [ "$2" = 0 ]; then echo "ok - $1"; else echo "FAIL - $1 (rc=$2)"; fail=1; fi
}

"$BIN" --version >/dev/null 2>&1; check "version" $?

out="$("$BIN" --ro-bind /usr /usr --ro-bind /lib /lib \
  --ro-bind /lib64 /lib64 --ro-bind /bin /bin --dev /dev --proc /proc \
  /bin/true 2>&1)"
rc=$?
if [ "$rc" != 0 ] && printf '%s' "$out" | grep -qi "unshare\|operation not permitted\|permission"; then
  echo "skip - host forbids user namespaces: $out"
  exit 0
fi
check "stage1 minimal sandbox" "$rc"

out="$("$BIN" --unshare-pid --unshare-ipc --unshare-uts --die-with-parent \
  --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 \
  --ro-bind /bin /bin --ro-bind /etc /etc --dev /dev --proc /proc \
  --tmpfs /tmp --setenv SEVYN_PROBE yes --chdir /tmp \
  /bin/sh -c 'echo pid=$$ probe=$SEVYN_PROBE pwd=$(pwd); touch /usr/sevyn-evil 2>/dev/null && echo RO-BROKEN || echo ro-ok' 2>&1)"
rc=$?
check "stage2 webkit-like sandbox" "$rc"
printf '%s' "$out" | grep -q "pid=1" ; check "stage2 pid namespace (pid 1)" $?
printf '%s' "$out" | grep -q "probe=yes" ; check "stage2 setenv" $?
printf '%s' "$out" | grep -q "pwd=/tmp" ; check "stage2 chdir" $?
printf '%s' "$out" | grep -q "ro-ok" ; check "stage2 ro-bind is read-only" $?

# BubblewrapLauncher passes args via a memfd (--args FD) and the
# flatpak info file via --ro-bind-data; cover both.
tmp="$(mktemp -d)"
printf '%s\0' --unshare-pid --ro-bind /usr /usr --ro-bind /lib /lib \
  --ro-bind /lib64 /lib64 --ro-bind /bin /bin --dev /dev --proc /proc \
  --dir /run/user/1000 --symlink usr/bin /bin-link \
  --ro-bind-data 3 /.flatpak-info \
  -- /bin/sh -c 'cat /.flatpak-info; ls -ld /run/user/1000 >/dev/null && echo dir-ok' \
  > "$tmp/args.bin"
printf 'flatpak-info-content\n' > "$tmp/info.txt"
out="$("$BIN" --args 4 4<"$tmp/args.bin" 3<"$tmp/info.txt" 2>&1)"
rc=$?
check "args-fd + ro-bind-data" "$rc"
printf '%s' "$out" | grep -q "flatpak-info-content"; check "ro-bind-data content" $?
printf '%s' "$out" | grep -q "dir-ok"; check "dir op" $?
rm -rf "$tmp"

"$BIN" --definitely-unknown-option /bin/true >/dev/null 2>&1
[ "$?" != 0 ]; check "unknown option fails loudly" $?

"$BIN" --overlay /a /b /c /bin/true >/dev/null 2>&1
[ "$?" != 0 ]; check "unsupported overlay fails loudly" $?

exit "$fail"
