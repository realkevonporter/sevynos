#!/usr/bin/env python3
"""Regression tests for the `sevyn flash` verb (v2/update/sevyn.c).

GF65 2026-12-30 (nightly e4848a9f): /usr/local/bin/sevyn-flash was
present in the rootfs and in `files list`, yet every `flash
auto-status` / Flash app call failed "sevyn-flash not installed".
Cause: the candidate array starts with getenv("SEVYN_FLASH_BIN"),
which is NULL when unset (always, on device), and the sentinel loop
`for (i = 0; candidates[i]; i++)` stopped at index 0 without ever
checking the staged binary.

An LD_PRELOAD shim makes access("/usr/local/bin/sevyn-flash", X_OK)
succeed and intercepts execv, so the test proves the loop reaches
the staged candidate with the env var unset, empty, or pointing at
a missing file — and that a real env override still wins.

Run: python3 v2/update/test-flash.py
Exit 0 = all checks pass.
"""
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


PRELOAD_C = r"""
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int access(const char *path, int mode) {
    if (path && strcmp(path, "/usr/local/bin/sevyn-flash") == 0)
        return 0;
    static int (*real_access)(const char *, int);
    if (!real_access)
        real_access = dlsym(RTLD_NEXT, "access");
    return real_access(path, mode);
}

int execv(const char *path, char *const argv[]) {
    if (path && strstr(path, "sevyn-flash")) {
        printf("EXECV %s %s\n", path, argv[1] ? argv[1] : "");
        fflush(stdout);
        _exit(0);
    }
    static int (*real_execv)(const char *, char *const *);
    if (!real_execv)
        real_execv = dlsym(RTLD_NEXT, "execv");
    return real_execv(path, argv);
}
"""


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-flash-test-"))
    binary = tmp / "sevyn"
    build_env = dict(os.environ, TMPDIR=str(tmp))
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(binary),
         str(SEVYN_C), "-lssl", "-lcrypto", "-lz"],
        capture_output=True, text=True, env=build_env)
    check("sevyn.c compiles clean", build.returncode == 0, build.stderr)
    if build.returncode != 0:
        print("FAILURES:", FAILURES)
        return 1

    preload_src = tmp / "preload.c"
    preload_src.write_text(PRELOAD_C)
    preload = tmp / "preload.so"
    build = subprocess.run(
        ["gcc", "-shared", "-fPIC", "-o", str(preload),
         str(preload_src), "-ldl"],
        capture_output=True, text=True, env=build_env)
    check("preload shim compiles", build.returncode == 0, build.stderr)
    if build.returncode != 0:
        print("FAILURES:", FAILURES)
        return 1

    def run(env_extra):
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"),
               "LD_PRELOAD": str(preload)}
        env.update(env_extra)
        return subprocess.run([str(binary), "flash", "auto-status"],
                              capture_output=True, text=True,
                              timeout=30, env=env)

    # The GF65 regression: env unset -> getenv() NULL must not stop
    # the loop before /usr/local/bin/sevyn-flash.
    r = run({})
    check("env unset reaches staged binary",
          r.returncode == 0 and
          "EXECV /usr/local/bin/sevyn-flash auto-status" in r.stdout,
          f"rc={r.returncode} out={r.stdout!r} err={r.stderr!r}")

    r = run({"SEVYN_FLASH_BIN": ""})
    check("env empty reaches staged binary",
          r.returncode == 0 and
          "EXECV /usr/local/bin/sevyn-flash auto-status" in r.stdout,
          f"rc={r.returncode} out={r.stdout!r} err={r.stderr!r}")

    r = run({"SEVYN_FLASH_BIN": str(tmp / "does-not-exist")})
    check("env missing file falls through to staged binary",
          r.returncode == 0 and
          "EXECV /usr/local/bin/sevyn-flash auto-status" in r.stdout,
          f"rc={r.returncode} out={r.stdout!r} err={r.stderr!r}")

    fake = tmp / "sevyn-flash"
    fake.write_text("#!/bin/sh\necho FAKE-FLASH \"$@\"\n")
    fake.chmod(0o755)
    r = run({"SEVYN_FLASH_BIN": str(fake)})
    check("env override wins over staged binary",
          r.returncode == 0 and f"EXECV {fake} auto-status" in r.stdout,
          f"rc={r.returncode} out={r.stdout!r} err={r.stderr!r}")

    print("FAILURES:", FAILURES) if FAILURES else print("ALL PASS")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
