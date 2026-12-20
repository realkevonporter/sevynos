#!/usr/bin/env python3
"""Stage the full WPE helper library closure into the WPE prefix.

Tab exit 127, round 3 (GF65 2026-12-20): rounds 1-2 staged
libgbm into /usr/share/sevyn/wpe/lib and then added the multiarch
dirs to webd's LD_LIBRARY_PATH, and the tab process still died
with "cannot open shared object file" inside the Bubblewrap
sandbox. The evidence says LD_LIBRARY_PATH is not a reliable
lever inside that sandbox (AT_SECURE/userns handling and/or
canonical bind-destination mismatch): libgbm only started
resolving once it lived in the WPE prefix itself, where the
helpers' RUNPATH finds it. So the only resolution path we trust
for sandboxed helpers is the prefix.

This script therefore stages the FULL transitive DT_NEEDED
closure of the given roots (libWPEWebKit, the three libexec
helpers, the libgiognutls TLS module and the GStreamer plugins
-- the dlopen'd pieces whose own deps never appear in the
helpers' closure) as real files in <stage>/usr/share/sevyn/wpe/lib,
then proves it the way the sandbox will see it: the staged
loader with --inhibit-cache and --library-path set to the prefix
lib ONLY. Every resolved library must live inside the prefix
lib, and no symlink under the prefix lib/libexec may escape the
prefix (dedupe-stage.py used to be able to replace the prefix
libgbm real file with a symlink to the multiarch copy after the
old proof ran; it now protects the prefix and hardlinks
duplicates instead, and the image build re-runs this proof
after dedupe-stage, immediately before cpio).

Usage:
  stage-wpe-closure.py --sysroot <sysroot> --stage <stage> <root>...
  stage-wpe-closure.py --sysroot <sysroot> --stage <stage> \\
      --prove-only <root>...
  stage-wpe-closure.py --self-test

Roots are ELF files on the build host (staged prefix files,
staged modules/plugins, or sysroot files). The dynamic loader
itself is not copied: helpers keep their PT_INTERP, which the
sandbox root provides exactly as it did before this change.

Round 4 (GF65 2026-12-20, silent tab exit 127 on the round-3
nightly, no loader line, no tab-starting line): the supervisor
execs as root and drops to sevyn-web, but the tab re-execs as
sevyn-web — so a prefix that only root can traverse/read passes
every root-run proof and still kills the tab. prove() therefore
also audits other-read/other-execute modes across the prefix,
each root's PT_INTERP against the staged loader (present, real,
other-executable, byte-identical to the sysroot loader), any
ld-linux staged inside the prefix against that loader, and the
prefix libc.so.6 against the sysroot/stage libc (a prefix libc
from a different glibc than the PT_INTERP loader is a silent
loader-death class). --exec-proof additionally EXECUTES the
given binaries (sevyn-webd, dbus-daemon) with the runtime
LD_LIBRARY_PATH mapped into the stage, as nobody when asked:
loader --list resolving is not proof the binary execs.
"""
import argparse
import hashlib
import os
import shutil
import stat
import struct
import subprocess
import sys
import tempfile

PREFIX_REL = os.path.join("usr", "share", "sevyn", "wpe")


def prefix_lib(stage):
    return os.path.join(stage, PREFIX_REL, "lib")


def find_loader(sysroot, stage):
    candidates = [
        os.path.join(stage, "lib64", "ld-linux-x86-64.so.2"),
        os.path.join(sysroot, "lib64", "ld-linux-x86-64.so.2"),
        os.path.join(sysroot, "usr", "lib", "x86_64-linux-gnu",
                     "ld-linux-x86-64.so.2"),
        "/lib64/ld-linux-x86-64.so.2",
    ]
    for c in candidates:
        if os.path.exists(c):
            return c
    return None


def loader_list(loader, library_path, binary):
    """Return ([(soname, path)], [missing_soname], raw_output)."""
    cmd = [loader, "--inhibit-cache", "--list",
           "--library-path", library_path, binary]
    r = subprocess.run(cmd, capture_output=True, text=True)
    resolved = []
    missing = []
    for line in (r.stdout + r.stderr).splitlines():
        line = line.strip()
        if not line:
            continue
        if "=>" in line:
            soname, _, rest = line.partition("=>")
            soname = soname.strip()
            rest = rest.strip()
            if rest.startswith("not found"):
                missing.append(soname)
                continue
            path = rest.split(" (")[0].strip()
            if path.startswith("/"):
                resolved.append((soname, path))
            else:
                missing.append(soname)
        elif "cannot open shared object" in line:
            missing.append(line)
        # Lines without => are the loader / vdso; not staged.
    if r.returncode != 0 and not resolved and not missing:
        missing.append(
            f"loader --list failed rc={r.returncode}: "
            f"{(r.stdout + r.stderr).strip()}")
    return resolved, missing, r.stdout + r.stderr


def search_dirs(sysroot, stage):
    dirs = [prefix_lib(stage)]
    for base in (stage, sysroot):
        for rel in ("usr/lib/x86_64-linux-gnu",
                    "lib/x86_64-linux-gnu",
                    "usr/local/lib", "usr/lib", "lib"):
            dirs.append(os.path.join(base, rel))
    seen = []
    for d in dirs:
        if d not in seen and os.path.isdir(d):
            seen.append(d)
    return seen


def file_digest(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def symlink_escapes(stage, path):
    """True if path is a symlink whose target leaves the WPE
    prefix. Absolute targets are interpreted image-rooted."""
    if not os.path.islink(path):
        return False
    target = os.readlink(path)
    prefix = os.path.join(stage, PREFIX_REL)
    if os.path.isabs(target):
        resolved = os.path.normpath(os.path.join(stage,
                                                  target.lstrip("/")))
    else:
        resolved = os.path.normpath(
            os.path.join(os.path.dirname(path), target))
    return not (resolved == prefix
                or resolved.startswith(prefix + os.sep))


def elf_pt_interp(path):
    """PT_INTERP string of an ELF file, or None (shared lib)."""
    try:
        with open(path, "rb") as f:
            head = f.read(64)
            if len(head) < 64 or head[:4] != b"\x7fELF":
                return None
            is64 = head[4] == 2
            endian = "<" if head[5] == 1 else ">"
            if is64:
                phoff = struct.unpack_from(endian + "Q", head, 32)[0]
                phentsize = struct.unpack_from(endian + "H", head, 54)[0]
                phnum = struct.unpack_from(endian + "H", head, 56)[0]
            else:
                phoff = struct.unpack_from(endian + "I", head, 28)[0]
                phentsize = struct.unpack_from(endian + "H", head, 42)[0]
                phnum = struct.unpack_from(endian + "H", head, 44)[0]
            for i in range(phnum):
                f.seek(phoff + i * phentsize)
                ph = f.read(phentsize)
                if len(ph) < 32:
                    return None
                p_type = struct.unpack_from(endian + "I", ph, 0)[0]
                if p_type != 3:  # PT_INTERP
                    continue
                if is64:
                    p_offset, _va, _pa, p_filesz = struct.unpack_from(
                        endian + "QQQQ", ph, 8)
                else:
                    p_offset, _va, _pa, p_filesz = struct.unpack_from(
                        endian + "IIII", ph, 4)
                f.seek(p_offset)
                return f.read(p_filesz).split(b"\0")[0].decode()
    except OSError:
        return None
    return None


def normalize_prefix_modes(stage):
    """sevyn-web (uid 1000) must traverse/read the whole prefix
    and execute the helpers: root-run proofs cannot see a
    0700/0600 prefix, the tab re-exec as sevyn-web can."""
    prefix = os.path.join(stage, PREFIX_REL)
    # Parent chain too: sevyn-web traverses /usr/share/sevyn/wpe
    # to reach the prefix; a 0700 parent is the same silent death.
    chain = stage
    for part in PREFIX_REL.split(os.sep):
        chain = os.path.join(chain, part)
        if os.path.isdir(chain):
            os.chmod(chain, 0o755)
    for dirpath, _dirnames, filenames in os.walk(prefix):
        os.chmod(dirpath, 0o755)
        for name in filenames:
            path = os.path.join(dirpath, name)
            if os.path.islink(path):
                continue
            mode = os.stat(path).st_mode
            want = mode | 0o444
            if os.sep + "libexec" + os.sep in path:
                want |= 0o111
            if want != mode:
                os.chmod(path, stat.S_IMODE(want))


def stage_closure(sysroot, stage, roots):
    loader = find_loader(sysroot, stage)
    if loader is None:
        print("error: no dynamic loader found", file=sys.stderr)
        return 1
    plib = prefix_lib(stage)
    os.makedirs(plib, exist_ok=True)
    library_path = ":".join(search_dirs(sysroot, stage))
    staged = []
    for root in roots:
        if not os.path.isfile(root):
            print(f"error: WPE closure root missing: {root}",
                  file=sys.stderr)
            return 1
        resolved, missing, raw = loader_list(loader, library_path,
                                             root)
        if missing:
            print(f"error: {root} has unresolved libraries "
                  f"against sysroot+stage:\n{raw}", file=sys.stderr)
            return 1
        for soname, path in resolved:
            if soname.startswith("ld-linux") or \
                    os.path.basename(path).startswith("ld-linux"):
                continue
            dest = os.path.join(plib, soname)
            # Capture the real source before touching dest: when
            # dest is an escaping symlink, the loader resolves
            # through it, so path IS dest and unlinking first
            # would lose the source.
            src = os.path.realpath(path)
            if not os.path.isfile(src) and os.path.islink(path):
                target = os.readlink(path)
                if os.path.isabs(target):
                    src = os.path.join(stage, target.lstrip("/"))
                    if not os.path.isfile(src):
                        src = target
            if os.path.lexists(dest):
                if os.path.realpath(dest) == src \
                        and not symlink_escapes(stage, dest):
                    continue
                if os.path.isfile(dest) \
                        and not symlink_escapes(stage, dest) \
                        and os.path.isfile(src) \
                        and file_digest(dest) == file_digest(src):
                    continue
                if symlink_escapes(stage, dest):
                    os.unlink(dest)
                else:
                    print(f"error: {dest} already exists with "
                          f"different content than {path} "
                          f"(SONAME collision in WPE prefix)",
                          file=sys.stderr)
                    return 1
            # Real file, dereferenced: a symlink to the multiarch
            # copy is exactly the round-3 failure mode.
            shutil.copy2(src, dest)
            if os.path.islink(dest) or not os.path.isfile(dest):
                print(f"error: {dest} is not a real file after "
                      f"staging", file=sys.stderr)
                return 1
            staged.append(soname)
    normalize_prefix_modes(stage)
    print(f"WPE closure: staged {len(staged)} libraries into "
          f"{plib} as real files"
          + (f" ({', '.join(sorted(staged))})" if staged else ""))
    return prove(sysroot, stage, roots)


def prove(sysroot, stage, roots, exec_roots=(), exec_nobody=False):
    loader = find_loader(sysroot, stage)
    if loader is None:
        print("error: no dynamic loader found", file=sys.stderr)
        return 1
    plib = prefix_lib(stage)
    failures = 0
    # No symlink under prefix lib/libexec may escape the prefix:
    # inside the sandbox that target may simply not exist.
    for sub in ("lib", "libexec"):
        base = os.path.join(stage, PREFIX_REL, sub)
        for dirpath, _dirnames, filenames in os.walk(base):
            for name in filenames:
                path = os.path.join(dirpath, name)
                if symlink_escapes(stage, path):
                    print(f"error: {path} is a symlink escaping "
                          f"the WPE prefix -> "
                          f"{os.readlink(path)}", file=sys.stderr)
                    failures += 1
    # Mode audit: the tab/helper processes run as sevyn-web, not
    # root. A prefix only root can traverse/read is the silent
    # tab-death class root-run loader proofs cannot see.
    prefix = os.path.join(stage, PREFIX_REL)
    chain = stage
    for part in PREFIX_REL.split(os.sep):
        chain = os.path.join(chain, part)
        if os.path.isdir(chain) and \
                not os.stat(chain).st_mode & 0o001:
            print(f"error: {chain} is not other-executable "
                  f"(sevyn-web cannot traverse to the WPE prefix)",
                  file=sys.stderr)
            failures += 1
    for dirpath, _dirnames, filenames in os.walk(prefix):
        if not os.stat(dirpath).st_mode & 0o001:
            print(f"error: {dirpath} is not other-executable "
                  f"(sevyn-web cannot traverse the WPE prefix)",
                  file=sys.stderr)
            failures += 1
        for name in filenames:
            path = os.path.join(dirpath, name)
            if os.path.islink(path):
                continue
            mode = os.stat(path).st_mode
            if not mode & 0o004:
                print(f"error: {path} is not other-readable "
                      f"(sevyn-web cannot load it)", file=sys.stderr)
                failures += 1
            if os.sep + "libexec" + os.sep in path \
                    and not mode & 0o001:
                print(f"error: {path} is not other-executable "
                      f"(sevyn-web cannot exec the WPE helper)",
                      file=sys.stderr)
                failures += 1
    # PT_INTERP audit: every executable root's interpreter must
    # be staged at exactly that path, other-executable, and
    # byte-identical to the sysroot loader it was linked
    # against. Prefix ld-linux / libc must match that loader's
    # glibc, never a stray copy.
    staged_loader = None
    for root in roots:
        if not os.path.isfile(root):
            continue
        mode = os.stat(root).st_mode
        if mode & 0o111 and not mode & 0o001:
            print(f"error: {root} is executable but not "
                  f"other-executable (sevyn-web cannot exec it)",
                  file=sys.stderr)
            failures += 1
        interp = elf_pt_interp(root)
        if not interp:
            continue
        cand = os.path.join(stage, interp.lstrip("/"))
        if not os.path.isfile(cand):
            print(f"error: {root} PT_INTERP {interp} is not "
                  f"staged in the image ({cand} missing)",
                  file=sys.stderr)
            failures += 1
            continue
        if not os.stat(cand).st_mode & 0o001:
            print(f"error: staged loader {cand} is not "
                  f"other-executable", file=sys.stderr)
            failures += 1
        sysroot_loader = os.path.join(sysroot, interp.lstrip("/"))
        if os.path.isfile(sysroot_loader) and \
                file_digest(os.path.realpath(cand)) != \
                file_digest(os.path.realpath(sysroot_loader)):
            print(f"error: staged loader {cand} differs from "
                  f"sysroot loader {sysroot_loader} "
                  f"(PT_INTERP glibc mismatch)", file=sys.stderr)
            failures += 1
        staged_loader = os.path.realpath(cand)
    if staged_loader:
        for name in sorted(os.listdir(plib)) if os.path.isdir(plib) else []:
            if name.startswith("ld-linux"):
                cand = os.path.join(plib, name)
                if not os.path.islink(cand) and \
                        file_digest(cand) != file_digest(staged_loader):
                    print(f"error: prefix {cand} differs from the "
                          f"PT_INTERP loader {staged_loader}",
                          file=sys.stderr)
                    failures += 1
    prefix_libc = os.path.join(plib, "libc.so.6")
    if os.path.isfile(prefix_libc) and not os.path.islink(prefix_libc):
        for base in (sysroot, stage):
            for rel in ("usr/lib/x86_64-linux-gnu/libc.so.6",
                        "lib/x86_64-linux-gnu/libc.so.6"):
                cand = os.path.join(base, rel)
                if os.path.isfile(cand) and \
                        file_digest(prefix_libc) != \
                        file_digest(os.path.realpath(cand)):
                    print(f"error: prefix libc {prefix_libc} "
                          f"differs from {cand} (glibc/loader "
                          f"mismatch)", file=sys.stderr)
                    failures += 1
    # Exec proof: actually run the binaries with the runtime
    # LD_LIBRARY_PATH mapped into the stage (prefix first, as
    # init sets it), as nobody when asked — the tab/session-bus
    # exec as sevyn-web, not the supervisor's root exec.
    for root in exec_roots:
        # Parent chain inside the stage must be traversable by
        # the non-root user too (usr/local/bin, usr/bin, lib64).
        if root.startswith(stage + os.sep):
            chain = stage
            for part in os.path.relpath(
                    os.path.dirname(root), stage).split(os.sep):
                chain = os.path.join(chain, part)
                if os.path.isdir(chain) and \
                        not os.stat(chain).st_mode & 0o001:
                    print(f"error: {chain} is not other-executable "
                          f"(non-root exec of {root} cannot "
                          f"traverse it)", file=sys.stderr)
                    failures += 1
        if not os.path.isfile(root):
            print(f"error: exec-proof root missing: {root}",
                  file=sys.stderr)
            failures += 1
            continue
        runtime_ld = ":".join(
            os.path.join(stage, rel) for rel in (
                os.path.join(PREFIX_REL, "lib"),
                "usr/lib/x86_64-linux-gnu",
                "lib/x86_64-linux-gnu", "usr/local/lib"))
        env = dict(os.environ)
        env["LD_LIBRARY_PATH"] = runtime_ld

        def drop_nobody():
            os.setgid(65534)
            os.setuid(65534)

        try:
            r = subprocess.run(
                [root, "--version"], capture_output=True, text=True,
                timeout=15, env=env,
                preexec_fn=drop_nobody if exec_nobody
                and os.geteuid() == 0 else None)
        except (OSError, subprocess.TimeoutExpired) as e:
            print(f"error: exec proof {root} --version under "
                  f"runtime LD_LIBRARY_PATH failed to run: {e}",
                  file=sys.stderr)
            failures += 1
            continue
        if r.returncode != 0:
            print(f"error: exec proof {root} --version under "
                  f"runtime LD_LIBRARY_PATH"
                  f"{' as nobody' if exec_nobody else ''} "
                  f"rc={r.returncode}: "
                  f"{(r.stdout + r.stderr).strip()}",
                  file=sys.stderr)
            failures += 1
        else:
            print(f"WPE exec proof: {root} --version rc=0 under "
                  f"runtime LD_LIBRARY_PATH"
                  f"{' as nobody' if exec_nobody else ''}: "
                  f"{(r.stdout + r.stderr).strip().splitlines()[0] if (r.stdout + r.stderr).strip() else ''}")
    for root in roots:
        if not os.path.isfile(root):
            print(f"error: WPE closure root missing: {root}",
                  file=sys.stderr)
            failures += 1
            continue
        # Prefix ONLY, no cache: the sandbox view we trust.
        resolved, missing, raw = loader_list(loader, plib, root)
        if missing:
            print(f"error: {root} does not resolve with the WPE "
                  f"prefix as the only library path "
                  f"(missing: {', '.join(missing)}):\n{raw}",
                  file=sys.stderr)
            failures += 1
        for soname, path in resolved:
            # The loader line's "soname" is its PT_INTERP path
            # (/lib64/ld-linux-...), not a bare SONAME.
            if os.path.basename(soname).startswith("ld-linux") \
                    or os.path.basename(path).startswith("ld-linux"):
                continue
            if not path.startswith(plib + os.sep):
                print(f"error: {root} resolves {soname} outside "
                      f"the WPE prefix: {path}", file=sys.stderr)
                failures += 1
            elif not os.path.isfile(path):
                print(f"error: {root} resolves {soname} to "
                      f"missing file {path}", file=sys.stderr)
                failures += 1
    if failures:
        print(f"WPE prefix-only closure proof: FAIL "
              f"({failures} failures)", file=sys.stderr)
        return 1
    print(f"WPE prefix-only closure proof: PASS "
          f"({len(roots)} roots, --inhibit-cache, "
          f"--library-path = prefix lib only)")
    return 0


def self_test():
    failures = 0

    def check(cond, why):
        nonlocal failures
        print(f"  [{'ok' if cond else 'FAIL'}] {why}")
        if not cond:
            failures += 1

    root = "/bin/true" if os.path.isfile("/bin/true") \
        else sys.executable
    with tempfile.TemporaryDirectory() as stage:
        os.makedirs(prefix_lib(stage))
        # Stage the loader like the real image does: its
        # --list line then carries a PT_INTERP path as the
        # "soname", which the proof must skip, not fail on.
        loader = find_loader("/", stage)
        if loader:
            os.makedirs(os.path.join(stage, "lib64"))
            shutil.copy2(os.path.realpath(loader),
                         os.path.join(
                             stage, "lib64",
                             "ld-linux-x86-64.so.2"))
        rc = stage_closure("/", stage, [root])
        check(rc == 0, "closure stages + prefix-only proof passes")
        libc = os.path.join(prefix_lib(stage), "libc.so.6")
        check(os.path.isfile(libc) and not os.path.islink(libc),
              "libc.so.6 is a real file in the prefix")
        check(prove("/", stage, [root]) == 0,
              "prove-only passes on the staged prefix")
        # The round-3 smoking gun: prefix copy replaced by a
        # symlink out of the prefix must fail the proof.
        os.remove(libc)
        os.symlink("/usr/lib/x86_64-linux-gnu/libc.so.6", libc)
        check(prove("/", stage, [root]) != 0,
              "escaping symlink in prefix fails the proof")
        # And re-staging repairs it back to a real file.
        check(stage_closure("/", stage, [root]) == 0
              and not os.path.islink(libc),
              "re-staging repairs escaping symlink to real file")
        # Round-4 audits: sevyn-web modes, PT_INTERP, prefix
        # ld-linux/libc identity, runtime-LD exec proof.
        os.chmod(libc, 0o600)
        check(prove("/", stage, [root]) != 0,
              "non-other-readable prefix libc fails the proof")
        os.chmod(libc, 0o644)
        check(prove("/", stage, [root]) == 0,
              "other-readable prefix libc passes again")
        staged_loader = os.path.join(
            stage, "lib64", "ld-linux-x86-64.so.2")
        if os.path.isfile(staged_loader):
            os.rename(staged_loader, staged_loader + ".bak")
            check(prove("/", stage, [root]) != 0,
                  "missing staged PT_INTERP loader fails proof")
            os.rename(staged_loader + ".bak", staged_loader)
            bad = os.path.join(prefix_lib(stage),
                               "ld-linux-x86-64.so.2")
            shutil.copy2(root, bad)
            check(prove("/", stage, [root]) != 0,
                  "prefix ld-linux differing from PT_INTERP "
                  "loader fails proof")
            os.remove(bad)
        with open(libc, "ab") as f:
            f.write(b"x")
        check(prove("/", stage, [root]) != 0,
              "prefix libc differing from sysroot libc fails")
        os.remove(libc)
        check(stage_closure("/", stage, [root]) == 0,
              "restage repairs corrupted prefix libc")
        # Exec proof under runtime LD (stage-mapped), as the
        # current user: /bin/true --version must run with the
        # prefix libc first on the path.
        os.chmod(stage, 0o755)
        check(prove("/", stage, [root], exec_roots=[root]) == 0,
              "runtime LD_LIBRARY_PATH exec proof passes")
    print(f"self-test: {'PASS' if failures == 0 else 'FAIL'}")
    return 0 if failures == 0 else 1


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--sysroot", default="/")
    ap.add_argument("--stage")
    ap.add_argument("--prove-only", action="store_true")
    ap.add_argument("--exec-proof", action="append", default=[],
                    help="binary to execute with --version under "
                         "the runtime LD_LIBRARY_PATH (repeatable)")
    ap.add_argument("--exec-proof-nobody", action="store_true",
                    help="run --exec-proof binaries as nobody")
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("roots", nargs="*")
    args = ap.parse_args()
    if args.self_test:
        return self_test()
    if not args.stage or not args.roots:
        ap.error("--stage and at least one root are required")
    sysroot = os.path.abspath(args.sysroot)
    stage = os.path.abspath(args.stage)
    roots = [os.path.abspath(r) for r in args.roots]
    if args.prove_only:
        return prove(sysroot, stage, roots,
                     exec_roots=[os.path.abspath(r)
                                 for r in args.exec_proof],
                     exec_nobody=args.exec_proof_nobody)
    return stage_closure(sysroot, stage, roots)


if __name__ == "__main__":
    sys.exit(main())
