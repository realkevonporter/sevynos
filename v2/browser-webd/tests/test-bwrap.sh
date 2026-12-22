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

# Stage 3: the exact WebKit sequence that killed the GF65 tab in
# round 10 — ro-bind /usr first, then ro-bind the timezone file
# onto the existing file inside that ro bind (mountpoint creation
# used to open(O_CREAT) it and die EROFS), localtime symlink, and
# ro-bind-data over an existing file in a ro bind.
if [ -f /usr/share/zoneinfo/America/New_York ]; then
  tmp="$(mktemp -d)"
  printf 'bind-data-over-ro-content\n' > "$tmp/data.txt"
  out="$("$BIN" --unshare-pid --unshare-ipc --unshare-uts --die-with-parent \
    --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 \
    --ro-bind /bin /bin \
    --ro-bind /usr/share/zoneinfo/America/New_York /usr/share/zoneinfo/America/New_York \
    --dir /etc --symlink /usr/share/zoneinfo/America/New_York /etc/localtime \
    --ro-bind /etc/passwd /etc/passwd --ro-bind-data 3 /etc/passwd \
    --chmod 0755 /usr --dev /dev --proc /proc --tmpfs /tmp \
    /bin/sh -c 'cat /etc/passwd; readlink /etc/localtime; cat /usr/share/zoneinfo/America/New_York >/dev/null && echo tz-ok; touch /usr/evil 2>/dev/null && echo RO-BROKEN || echo ro-ok' \
    3<"$tmp/data.txt" 2>&1)"
  rc=$?
  check "stage3 webkit timezone sequence" "$rc"
  printf '%s' "$out" | grep -q "bind-data-over-ro-content"; check "stage3 ro-bind-data over ro file" $?
  printf '%s' "$out" | grep -q "tz-ok"; check "stage3 timezone file readable" $?
  printf '%s' "$out" | grep -q "/etc/localtime -> /usr/share/zoneinfo/America/New_York\|^/usr/share/zoneinfo/America/New_York$"; check "stage3 localtime symlink" $?
  printf '%s' "$out" | grep -q "ro-ok"; check "stage3 ro-bind still read-only" $?
  rm -rf "$tmp"
fi

# Ops landing inside a read-only mount: already-correct symlink,
# existing dir, and already-correct chmod are kept; bind-data
# replaces content via a temp bind; a chmod that would change
# the mode and a bind onto a missing file in a ro mount fail
# loudly naming the op.
tmp="$(mktemp -d)"
mkdir -p "$tmp/x/sub"
printf 'old\n' > "$tmp/x/file"
ln -s /usr/share/zoneinfo/America/New_York "$tmp/x/localtime"
chmod 0755 "$tmp/x/sub"
printf 'new-bind-data\n' > "$tmp/data.txt"
out="$("$BIN" --ro-bind /usr /usr --ro-bind /lib /lib \
  --ro-bind /lib64 /lib64 --ro-bind /bin /bin \
  --bind "$tmp/x" /x --remount-ro /x \
  --symlink /usr/share/zoneinfo/America/New_York /x/localtime \
  --dir /x/sub --chmod 0755 /x/sub --ro-bind-data 3 /x/file \
  --dev /dev --proc /proc \
  /bin/sh -c 'cat /x/file; readlink /x/localtime' 3<"$tmp/data.txt" 2>&1)"
rc=$?
check "ro-mount ops kept (symlink/dir/chmod/bind-data)" "$rc"
printf '%s' "$out" | grep -q "new-bind-data"; check "ro-mount bind-data content" $?

out="$("$BIN" --ro-bind /usr /usr --ro-bind /lib /lib \
  --ro-bind /lib64 /lib64 --ro-bind /bin /bin \
  --bind "$tmp/x" /x --remount-ro /x --chmod 0700 /x/sub \
  /bin/true 2>&1)"
rc=$?
[ "$rc" != 0 ]; check "ro-mount chmod mode change fails" $?
printf '%s' "$out" | grep -q "op .*chmod.*dest=/x/sub"; check "ro-mount chmod failure names op" $?

out="$("$BIN" --ro-bind /usr /usr --ro-bind /lib /lib \
  --ro-bind /lib64 /lib64 --ro-bind /bin /bin \
  --ro-bind /etc/passwd /usr/share/zoneinfo/NoSuchZone \
  /bin/true 2>&1)"
rc=$?
[ "$rc" != 0 ]; check "bind onto missing file in ro mount fails" $?
printf '%s' "$out" | grep -q "ro-bind.*dest=/usr/share/zoneinfo/NoSuchZone"; check "missing mountpoint failure names op" $?
rm -rf "$tmp"

"$BIN" --definitely-unknown-option /bin/true >/dev/null 2>&1
[ "$?" != 0 ]; check "unknown option fails loudly" $?

"$BIN" --overlay /a /b /c /bin/true >/dev/null 2>&1
[ "$?" != 0 ]; check "unsupported overlay fails loudly" $?

exit "$fail"
