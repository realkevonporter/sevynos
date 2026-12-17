#!/usr/bin/env python3
"""Pins for the AI Relay tailnet-join fix (GF65, 2026-12-17).

Join failed with a generic "Could not join the tailnet": the node's
old registration had been deleted server-side, local tailscaled
state was stale, and `tailscale up --authkey` without
--force-reauth looped registering against the dead identity without
consuming the key. The CLI discarded tailscale's output and
Settings discarded the CLI's, so nothing named the cause.

Run: python3 v2/update/test-relay-join.py
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SEVYN_C = (ROOT / "v2/update/sevyn.c").read_text()
SETTINGS = (ROOT / "v2/apps/src/settings/Settings.tsx").read_text()

FAILURES = []


def check(name, cond):
    print(("  ok: " if cond else "FAIL: ") + name)
    if not cond:
        FAILURES.append(name)


check("authkey join forces reauth", '"--force-reauth"' in SEVYN_C)
check(
    "force-reauth only with authkey",
    SEVYN_C.index('"--force-reauth"') > SEVYN_C.index("if (authkey) {", SEVYN_C.index("cmd_tailscale_up")),
)
check("failure reason helper exists", "tailscale_failure_reason" in SEVYN_C)
check("key redacted in reason", '"hskey-"' in SEVYN_C and '"tskey-"' in SEVYN_C)
check(
    "failure prints reason",
    "tailscale up failed (rc=%d): %s" in SEVYN_C,
)
check("settings join is async", "async function joinRelay" in SETTINGS)
check("settings uses runCliAsync for join", SETTINGS.count("runCliAsync(") >= 2)
check("key format validated", 'startsWith("hskey-auth-")' in SETTINGS)
check("key length in message", "characters) — paste the whole" in SETTINGS)
check(
    "specific error surfaced",
    '"Could not join the tailnet: " + detail' in SETTINGS,
)
check("joining state shown", '"Joining the tailnet…"' in SETTINGS)

if FAILURES:
    raise SystemExit(f"{len(FAILURES)} failures")
print("all relay-join checks pass")
