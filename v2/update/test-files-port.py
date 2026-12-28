#!/usr/bin/env python3
"""Host-side tests for the File Explorer port's `sevyn` CLI verbs
(v2/update/sevyn.c, the #122 port): `files copy`, `files move`,
`files rename`, `files delete`, `files trash` (+ list/restore/
empty), `files volumes`, `files eject`,
`files clipboard`, `files extract` (gap 41).

Builds the CLI with the host gcc, then drives it against a temp
directory. The clipboard path is overridden with
SEVYN_FILES_CLIPBOARD so the tests never touch /data. No QEMU — the
CI harness (m4-check) covers the guest end to end.

Run: python3 v2/update/test-files-port.py
Exit 0 = all checks pass.
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SEVYN_C = HERE / "sevyn.c"

FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


def run_cli(binary, args, env_extra=None):
    env = dict(os.environ)
    if env_extra:
        env.update(env_extra)
    return subprocess.run([str(binary)] + args, capture_output=True,
                          text=True, timeout=60, env=env)


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-files-port-test-"))
    binary = tmp / "sevyn"
    # gcc writes its temp files under TMPDIR; point it at the test's
    # own temp dir so the build works even where /tmp is small/full
    # (the sandbox's /tmp is a 512 MB tmpfs).
    build_env = dict(os.environ)
    build_env["TMPDIR"] = str(tmp)
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(binary),
         str(SEVYN_C), "-lssl", "-lcrypto", "-lz"],
        capture_output=True, text=True, env=build_env)
    check("sevyn.c compiles clean", build.returncode == 0, build.stderr)
    if build.returncode != 0:
        print("FAILURES:", FAILURES)
        return 1

    root = tmp / "tree"
    (root / "docs").mkdir(parents=True)
    (root / "docs" / "photo.png").write_text("PNGDATA")
    (root / "docs" / "sub").mkdir()
    (root / "docs" / "sub" / "note.txt").write_text("hello")
    (root / "top.txt").write_text("top")

    clipboard_env = {"SEVYN_FILES_CLIPBOARD": str(tmp / "clipboard.json")}

    # --- help lists the new verbs --------------------------------------
    r = run_cli(binary, ["help"])
    for verb in ("sevyn files copy", "sevyn files move", "sevyn files rename",
                 "sevyn files delete", "sevyn files volumes",
                 "sevyn files eject", "sevyn files clipboard"):
        check(f"help lists {verb}", verb in r.stdout, r.stdout)

    # --- copy: file, directory (recursive), missing source ------------
    r = run_cli(binary, ["files", "copy", str(root / "top.txt"),
                         str(root / "top-copy.txt")])
    check("copy file: exit 0", r.returncode == 0, r.stderr)
    check("copy file: contents copied",
          (root / "top-copy.txt").read_text() == "top")
    r = run_cli(binary, ["files", "copy", str(root / "docs"),
                         str(root / "docs-copy")])
    check("copy directory: exit 0", r.returncode == 0, r.stderr)
    check("copy directory: nested file copied",
          (root / "docs-copy" / "sub" / "note.txt").read_text() == "hello")
    check("copy directory: file copied",
          (root / "docs-copy" / "photo.png").read_text() == "PNGDATA")
    r = run_cli(binary, ["files", "copy", str(root / "nope"),
                         str(root / "nope-copy")])
    check("copy missing source: exit 1", r.returncode == 1, r.stderr)

    # --- move: rename within one filesystem ----------------------------
    r = run_cli(binary, ["files", "move", str(root / "top-copy.txt"),
                         str(root / "moved.txt")])
    check("move file: exit 0", r.returncode == 0, r.stderr)
    check("move file: source gone", not (root / "top-copy.txt").exists())
    check("move file: destination has the contents",
          (root / "moved.txt").read_text() == "top")
    r = run_cli(binary, ["files", "move", str(root / "nope"),
                         str(root / "moved-nope")])
    check("move missing source: exit 1", r.returncode == 1, r.stderr)
    # NOTE: the EXDEV copy+delete fallback cannot be forced on one
    # host filesystem; it is the same rename() error branch the guest
    # hits when moving between / and a USB volume.

    # --- rename: same-directory, refuses bad names / existing targets --
    r = run_cli(binary, ["files", "rename", str(root / "top.txt"),
                         "renamed.txt"])
    check("rename file: exit 0", r.returncode == 0, r.stderr)
    check("rename file: source gone", not (root / "top.txt").exists())
    check("rename file: destination has the contents",
          (root / "renamed.txt").read_text() == "top")
    check("rename file: says renamed", "renamed" in r.stdout, r.stdout)
    r = run_cli(binary, ["files", "rename", str(root / "docs"),
                         "docs-renamed"])
    check("rename directory: exit 0", r.returncode == 0, r.stderr)
    check("rename directory: source gone", not (root / "docs").exists())
    check("rename directory: nested file moved",
          (root / "docs-renamed" / "sub" / "note.txt").read_text() == "hello")
    # Restore the docs dir for the later sections (clipboard uses it).
    r = run_cli(binary, ["files", "rename", str(root / "docs-renamed"),
                         "docs"])
    check("rename directory back: exit 0", r.returncode == 0, r.stderr)
    check("rename directory back: restored",
          (root / "docs" / "sub" / "note.txt").read_text() == "hello")
    r = run_cli(binary, ["files", "rename", str(root / "renamed.txt"),
                         "moved.txt"])
    check("rename to an existing target: exit 1", r.returncode == 1,
          r.stderr)
    check("rename to an existing target: says already exists",
          "already exists" in r.stderr, r.stderr)
    check("rename to an existing target: source untouched",
          (root / "renamed.txt").read_text() == "top")
    for bad_name in ("a/b", "", ".", ".."):
        r = run_cli(binary, ["files", "rename", str(root / "renamed.txt"),
                             bad_name])
        check(f"rename to {bad_name!r}: exit 1", r.returncode == 1,
              r.stderr)
    check("rename to 'a/b': says must not contain '/'",
          "must not contain" in
          run_cli(binary, ["files", "rename", str(root / "renamed.txt"),
                           "a/b"]).stderr)
    for protected in ("/", "/data"):
        r = run_cli(binary, ["files", "rename", protected, "renamed"])
        check(f"rename {protected}: refused", r.returncode == 1, r.stderr)
        check(f"rename {protected}: says refusing",
              "refusing to rename" in r.stderr, r.stderr)
    r = run_cli(binary, ["files", "rename", str(root / "nope"), "renamed"])
    check("rename missing source: exit 1", r.returncode == 1, r.stderr)

    # --- delete: file, directory (recursive), protected paths ---------
    r = run_cli(binary, ["files", "delete", str(root / "moved.txt")])
    check("delete file: exit 0", r.returncode == 0, r.stderr)
    check("delete file: gone", not (root / "moved.txt").exists())
    r = run_cli(binary, ["files", "delete", str(root / "docs-copy")])
    check("delete directory: exit 0", r.returncode == 0, r.stderr)
    check("delete directory: gone", not (root / "docs-copy").exists())
    for protected in ("/", "/data", "/data/"):
        r = run_cli(binary, ["files", "delete", protected])
        check(f"delete {protected}: refused", r.returncode == 1, r.stderr)
        check(f"delete {protected}: says refusing",
              "refusing to delete" in r.stderr, r.stderr)
    r = run_cli(binary, ["files", "delete", str(root / "nope")])
    check("delete missing path: exit 1", r.returncode == 1, r.stderr)

    # --- clipboard: empty, set, get, clear -----------------------------
    r = run_cli(binary, ["files", "clipboard"], clipboard_env)
    check("clipboard: empty at first", r.returncode == 0 and
          r.stdout.strip() == "empty", r.stdout)
    r = run_cli(binary, ["files", "clipboard", "set", "copy",
                         str(root / "docs" / "photo.png"), "photo.png",
                         "file"], clipboard_env)
    check("clipboard set copy: exit 0", r.returncode == 0, r.stderr)
    r = run_cli(binary, ["files", "clipboard"], clipboard_env)
    check("clipboard get: returns the stored JSON", r.returncode == 0, r.stdout)
    stored = json.loads(r.stdout)
    check("clipboard get: kind/source round-trip",
          stored == {"kind": "copy",
                     "sourcePath": str(root / "docs" / "photo.png"),
                     "sourceName": "photo.png",
                     "sourceKind": "file"}, r.stdout)
    r = run_cli(binary, ["files", "clipboard", "set", "cut",
                         str(root / "docs"), "docs",
                         "directory"], clipboard_env)
    check("clipboard set cut: exit 0", r.returncode == 0, r.stderr)
    stored = json.loads(
        run_cli(binary, ["files", "clipboard"], clipboard_env).stdout)
    check("clipboard set cut: kind is cut", stored["kind"] == "cut", str(stored))
    r = run_cli(binary, ["files", "clipboard", "set", "explode",
                         str(root / "docs"), "docs",
                         "directory"], clipboard_env)
    check("clipboard set bad kind: exit 1", r.returncode == 1, r.stderr)
    r = run_cli(binary, ["files", "clipboard", "set", "copy",
                         str(root / "docs"), "docs",
                         "thing"], clipboard_env)
    check("clipboard set bad source kind: exit 1", r.returncode == 1, r.stderr)
    r = run_cli(binary, ["files", "clipboard", "clear"], clipboard_env)
    check("clipboard clear: exit 0", r.returncode == 0, r.stderr)
    r = run_cli(binary, ["files", "clipboard"], clipboard_env)
    check("clipboard: empty after clear", r.stdout.strip() == "empty", r.stdout)
    r = run_cli(binary, ["files", "clipboard", "clear"], clipboard_env)
    check("clipboard clear twice: still exit 0", r.returncode == 0, r.stderr)

    # --- volumes: real mounts, tab-separated, / first ------------------
    r = run_cli(binary, ["files", "volumes"])
    check("volumes: exit 0", r.returncode == 0, r.stderr)
    lines = [line for line in r.stdout.splitlines() if line]
    check("volumes: at least one volume", len(lines) >= 1, r.stdout)
    first = lines[0].split("\t")
    check("volumes: / is first", first[0] == "/", r.stdout)
    check("volumes: / is the Internal Drive", first[1] == "Internal Drive",
          r.stdout)
    check("volumes: / is not removable", first[2] == "0", r.stdout)
    ok_shape = True
    for line in lines:
        fields = line.split("\t")
        if len(fields) != 5:
            ok_shape = False
        elif not fields[3].isdigit() or not fields[4].isdigit():
            ok_shape = False
        elif fields[2] not in ("0", "1"):
            ok_shape = False
    check("volumes: every line is mount/label/removable/size/avail",
          ok_shape, r.stdout)
    # Files update: ESP/boot system mounts are never user volumes,
    # and /data (the running system) is never removable/ejectable
    # even when booted from a USB stick.
    mounts = [line.split("\t")[0] for line in lines]
    check("volumes: no ESP/boot system mounts exposed",
          not any(m in ("/esp", "/efi", "/boot", "/boot/efi")
                  or m.startswith("/boot/") or m.startswith("/efi/")
                  or (m.startswith("/media/")
                      and m.rsplit("/", 1)[-1].lower()
                      in ("esp", "efi", "sevynesp", "boot"))
                  for m in mounts), r.stdout)
    check("volumes: /data is never removable",
          all(line.split("\t")[2] == "0" for line in lines
              if line.split("\t")[0] == "/data"), r.stdout)

    # --- eject: refuses non-removable and unknown volumes -------------
    r = run_cli(binary, ["files", "eject", "/"])
    check("eject /: refused (not removable)", r.returncode == 1, r.stderr)
    check("eject /: says not removable", "not removable" in r.stderr, r.stderr)
    r = run_cli(binary, ["files", "eject", "/esp"])
    check("eject /esp: refused (system mount, not a volume)",
          r.returncode == 1, r.stderr)
    r = run_cli(binary, ["files", "eject", "/media/no-such-stick"])
    check("eject unknown mount: exit 1", r.returncode == 1, r.stderr)
    check("eject unknown mount: says no such volume",
          "no such volume" in r.stderr, r.stderr)

    # --- trash: move, collision suffix, list, restore, empty -----------
    trash_env = {"SEVYN_TRASH_DIR": str(tmp / "Trash")}
    r = run_cli(binary, ["help"])
    for verb in ("sevyn files trash", "sevyn files trash-list",
                 "sevyn files trash-restore", "sevyn files trash-empty"):
        check(f"help lists {verb}", verb in r.stdout, r.stdout)
    (root / "trash-a.txt").write_text("a")
    (root / "docs" / "trash-a.txt").write_text("b")
    r = run_cli(binary, ["files", "trash", str(root / "trash-a.txt")],
                trash_env)
    check("trash: exit 0", r.returncode == 0, r.stderr)
    check("trash: source gone", not (root / "trash-a.txt").exists())
    check("trash: item in Trash", (tmp / "Trash" / "trash-a.txt").exists())
    r = run_cli(binary, ["files", "trash",
                         str(root / "docs" / "trash-a.txt")], trash_env)
    check("trash collision: suffix name",
          (tmp / "Trash" / "trash-a 2.txt").exists(), r.stdout + r.stderr)
    r = run_cli(binary, ["files", "trash-list"], trash_env)
    check("trash-list: names + origins",
          "trash-a.txt\t" + str(root / "trash-a.txt") in r.stdout
          and "trash-a 2.txt\t" + str(root / "docs" / "trash-a.txt")
          in r.stdout, r.stdout)
    r = run_cli(binary, ["files", "trash", "/data"], trash_env)
    check("trash /data: refused", r.returncode == 1, r.stderr)
    r = run_cli(binary, ["files", "trash-restore", "trash-a 2.txt"],
                trash_env)
    check("trash-restore: exit 0", r.returncode == 0, r.stderr)
    check("trash-restore: back at origin",
          (root / "docs" / "trash-a.txt").read_text() == "b")
    r = run_cli(binary, ["files", "trash-empty"], trash_env)
    check("trash-empty: exit 0", r.returncode == 0, r.stderr)
    check("trash-empty: item gone",
          not (tmp / "Trash" / "trash-a.txt").exists())
    r = run_cli(binary, ["files", "trash-list"], trash_env)
    check("trash-list after empty: empty", r.stdout.strip() == "", r.stdout)

    # --- extract: zip/tar/tar.gz, stem folder, collision, safety ------
    import io
    import stat as stat_mod
    import tarfile
    import zipfile

    r = run_cli(binary, ["help"])
    check("help lists sevyn files extract",
          "sevyn files extract" in r.stdout, r.stdout)
    arch = tmp / "arch"
    arch.mkdir()

    # zip: stored + deflate, nested dirs, exec bit preserved.
    with zipfile.ZipFile(arch / "foo.zip", "w") as z:
        z.writestr("dir/", "")
        z.writestr("dir/hello.txt", "hello", zipfile.ZIP_DEFLATED)
        z.writestr("big.txt", "x" * 5000, zipfile.ZIP_DEFLATED)
        z.writestr("stored.txt", "stored", zipfile.ZIP_STORED)
        zi = zipfile.ZipInfo("run.sh")
        zi.external_attr = 0o100755 << 16
        z.writestr(zi, "#!/bin/sh\n", zipfile.ZIP_DEFLATED)
    r = run_cli(binary, ["files", "extract", str(arch / "foo.zip")])
    check("extract zip: exit 0", r.returncode == 0, r.stderr)
    check("extract zip: stem folder + entries line",
          f"extracted {arch}/foo.zip to {arch}/foo" in r.stdout
          and "entries=5" in r.stdout, r.stdout)
    check("extract zip: nested file contents",
          (arch / "foo" / "dir" / "hello.txt").read_text() == "hello")
    check("extract zip: deflated file contents",
          (arch / "foo" / "big.txt").read_text() == "x" * 5000)
    check("extract zip: stored file contents",
          (arch / "foo" / "stored.txt").read_text() == "stored")
    check("extract zip: exec bit preserved",
          bool(os.stat(arch / "foo" / "run.sh").st_mode & stat_mod.S_IXUSR))
    check("extract zip: plain file not executable",
          not os.stat(arch / "foo" / "stored.txt").st_mode
          & stat_mod.S_IXUSR)
    # Collision: second extract lands in "foo 2", never overwriting.
    r = run_cli(binary, ["files", "extract", str(arch / "foo.zip")])
    check("extract collision: exit 0", r.returncode == 0, r.stderr)
    check("extract collision: 'foo 2' folder",
          (arch / "foo 2" / "dir" / "hello.txt").read_text() == "hello",
          r.stdout)
    # Explicit dest-dir.
    dest = tmp / "elsewhere"
    dest.mkdir()
    r = run_cli(binary, ["files", "extract", str(arch / "foo.zip"),
                         str(dest)])
    check("extract dest-dir: stem folder inside it",
          r.returncode == 0
          and (dest / "foo" / "stored.txt").read_text() == "stored",
          r.stdout + r.stderr)

    # tar + tar.gz (stem strips .tar.gz / .tgz whole).
    def make_tar(path, mode, members):
        with tarfile.open(path, mode) as t:
            for name, data, m in members:
                ti = tarfile.TarInfo(name)
                ti.size = len(data)
                ti.mode = m
                t.addfile(ti, io.BytesIO(data))

    make_tar(arch / "bar.tar", "w",
             [("a/b.txt", b"tarhi", 0o644), ("tool", b"#!/bin/sh\n", 0o755)])
    r = run_cli(binary, ["files", "extract", str(arch / "bar.tar")])
    check("extract tar: exit 0 + contents + exec bit",
          r.returncode == 0
          and (arch / "bar" / "a" / "b.txt").read_bytes() == b"tarhi"
          and os.stat(arch / "bar" / "tool").st_mode & stat_mod.S_IXUSR,
          r.stdout + r.stderr)
    make_tar(arch / "baz.tar.gz", "w:gz", [("./c.txt", b"gzhi", 0o644)])
    r = run_cli(binary, ["files", "extract", str(arch / "baz.tar.gz")])
    check("extract tar.gz: stem folder + contents",
          r.returncode == 0
          and (arch / "baz" / "c.txt").read_bytes() == b"gzhi",
          r.stdout + r.stderr)
    make_tar(arch / "qux.tgz", "w:gz", [("d.txt", b"tgz", 0o644)])
    r = run_cli(binary, ["files", "extract", str(arch / "qux.tgz")])
    check("extract tgz: stem folder + contents",
          r.returncode == 0
          and (arch / "qux" / "d.txt").read_bytes() == b"tgz",
          r.stdout + r.stderr)
    # GNU longname (>100 chars) round-trips.
    long_name = "deep/" + "a" * 60 + "/" + "b" * 60 + ".txt"
    with tarfile.open(arch / "long.tar", "w",
                      format=tarfile.GNU_FORMAT) as t:
        data = b"long"
        ti = tarfile.TarInfo(long_name)
        ti.size = len(data)
        t.addfile(ti, io.BytesIO(data))
    r = run_cli(binary, ["files", "extract", str(arch / "long.tar")])
    check("extract tar GNU longname",
          r.returncode == 0
          and (arch / "long" / long_name).read_bytes() == b"long",
          r.stdout + r.stderr)

    # Traversal: refused, nothing written outside, dest folder cleaned.
    for label, evil_name in (("dotdot", "../evil.txt"),
                             ("absolute", "/abs-evil.txt"),
                             ("nested-dotdot", "a/../../evil.txt"),
                             ("backslash", "..\\evil.txt")):
        evil_zip = arch / f"evil-{label}.zip"
        with zipfile.ZipFile(evil_zip, "w") as z:
            z.writestr("ok.txt", "ok")
            z.writestr(evil_name, "evil")
        r = run_cli(binary, ["files", "extract", str(evil_zip)])
        check(f"extract zip traversal {label}: refused",
              r.returncode == 1 and "unsafe path" in r.stderr, r.stderr)
        check(f"extract zip traversal {label}: dest folder cleaned",
              not (arch / f"evil-{label}").exists())
    check("extract zip traversal: nothing escaped",
          not (tmp / "evil.txt").exists()
          and not Path("/abs-evil.txt").exists())
    make_tar(arch / "evil-tar.tar", "w", [("../evil.txt", b"evil", 0o644)])
    r = run_cli(binary, ["files", "extract", str(arch / "evil-tar.tar")])
    check("extract tar traversal: refused + cleaned",
          r.returncode == 1 and "unsafe path" in r.stderr
          and not (arch / "evil-tar").exists()
          and not (tmp / "evil.txt").exists(), r.stderr)
    # Symlink entries refuse the whole archive (zip + tar).
    with tarfile.open(arch / "link.tar", "w") as t:
        ti = tarfile.TarInfo("sneaky")
        ti.type = tarfile.SYMTYPE
        ti.linkname = "/etc"
        t.addfile(ti)
    r = run_cli(binary, ["files", "extract", str(arch / "link.tar")])
    check("extract tar symlink: refused + cleaned",
          r.returncode == 1 and "link" in r.stderr
          and not (arch / "link").exists(), r.stderr)
    with zipfile.ZipFile(arch / "link.zip", "w") as z:
        zi = zipfile.ZipInfo("sneaky")
        zi.external_attr = 0o120777 << 16
        z.writestr(zi, "/etc")
    r = run_cli(binary, ["files", "extract", str(arch / "link.zip")])
    check("extract zip symlink: refused + cleaned",
          r.returncode == 1 and "link" in r.stderr
          and not (arch / "link").exists(), r.stderr)
    # Corrupt CRC: flip a stored payload byte, extraction must fail
    # and clean up.
    crc_zip = arch / "crc.zip"
    with zipfile.ZipFile(crc_zip, "w", zipfile.ZIP_STORED) as z:
        z.writestr("data.txt", "CRC-PAYLOAD-MARKER")
    blob = bytearray(crc_zip.read_bytes())
    at = blob.index(b"CRC-PAYLOAD-MARKER")
    blob[at] ^= 0xFF
    crc_zip.write_bytes(bytes(blob))
    r = run_cli(binary, ["files", "extract", str(crc_zip)])
    check("extract corrupt CRC: refused + cleaned",
          r.returncode == 1 and "CRC32" in r.stderr
          and not (arch / "crc").exists(), r.stderr)
    # Unsupported format / missing file / format by magic, not name.
    (arch / "nope.rar").write_bytes(b"Rar!\x1a\x07\x00" + b"\x00" * 64)
    r = run_cli(binary, ["files", "extract", str(arch / "nope.rar")])
    check("extract unsupported format: refused, no folder",
          r.returncode == 1 and "unsupported archive format" in r.stderr
          and not (arch / "nope").exists(), r.stderr)
    r = run_cli(binary, ["files", "extract", str(arch / "missing.zip")])
    check("extract missing archive: exit 1", r.returncode == 1, r.stderr)
    with zipfile.ZipFile(arch / "disguised.bin", "w") as z:
        z.writestr("in.txt", "magic")
    r = run_cli(binary, ["files", "extract", str(arch / "disguised.bin")])
    check("extract by magic not extension",
          r.returncode == 0
          and (arch / "disguised" / "in.txt").read_text() == "magic",
          r.stdout + r.stderr)

    # --- storage status ---------------------------------------------------
    r = run_cli(binary, ["storage", "status"],
                {"SEVYN_STORAGE_DATA_PATH": str(root),
                 "SEVYN_STORAGE_SYSTEM_PATH": str(tmp)})
    check("storage status: exit 0", r.returncode == 0, r.stderr)
    for key in ("data.path=" + str(root), "data.totalBytes=",
                "data.usedBytes=", "data.freeBytes=",
                "system.totalBytes=", "system.freeBytes="):
        check(f"storage status: {key}", key in r.stdout, r.stdout)
    r = run_cli(binary, ["storage", "status"],
                {"SEVYN_STORAGE_DATA_PATH": "/nonexistent-sevyn",
                 "SEVYN_STORAGE_SYSTEM_PATH": str(tmp)})
    check("storage unknown volume: honest unknown",
          "data.totalBytes=unknown" in r.stdout, r.stdout)
    r = run_cli(binary, ["help"])
    check("help lists sevyn storage status",
          "sevyn storage status" in r.stdout, r.stdout)

    # --- files stat (media-picker contract) ---------------------------
    stat_dir = tmp / "stat"
    stat_dir.mkdir()
    (stat_dir / "pic one.jpg").write_bytes(b"x" * 123)
    r = run_cli(binary, ["files", "stat", str(stat_dir / "pic one.jpg"),
                         str(stat_dir), str(stat_dir / "missing.jpg")])
    lines = r.stdout.strip().split("\n")
    check("stat: exit 0 with a missing path in the batch",
          r.returncode == 0 and len(lines) == 3, r.stdout + r.stderr)
    parts = lines[0].split("\t") if lines else []
    check("stat: size/mtime/type/path TSV for a file",
          len(parts) == 4 and parts[0] == "123" and parts[1].isdigit()
          and parts[2] == "f" and parts[3].endswith("pic one.jpg"),
          r.stdout)
    check("stat: directory type d",
          len(lines) > 1 and lines[1].split("\t")[2] == "d", r.stdout)
    check("stat: missing path is -1 ?",
          len(lines) > 2 and lines[2].startswith("-1\t0\t?\t"), r.stdout)
    r = run_cli(binary, ["files", "stat", str(stat_dir / "missing.jpg")])
    check("stat: all missing exits 1", r.returncode == 1, r.stdout)
    r = run_cli(binary, ["files", "list", str(stat_dir)])
    check("list: '<type> <name>' contract the shims parse",
          r.stdout.strip() == "f pic one.jpg", r.stdout)

    if FAILURES:
        print("FAILURES:", FAILURES)
        return 1
    print("test-files-port: all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
