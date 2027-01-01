#!/usr/bin/env python3
"""SevynOS v2 M3 — package the stock apps into .sevyn bundles.

Reads the stock app list from v2/shell/src/apps.ts (the single source
of truth for id/name/color/glyph — the shell's fallback list must match
it), then for each app writes <id>.sevyn (zip: manifest.json + app.hbc
+ assets/) with:

Standalone Store apps (Kevon, 2026-12-08): Solitaire is NOT a stock
app — it is downloaded from the App Store after install, so it is not
in apps.ts and the image build does not pass --solitaire-hbc. Passing
--solitaire-hbc here builds solitaire.sevyn as a standalone bundle
with the same manifest fields; that is how the Store bundle is built.
Maps is the second standalone Store app (same pattern): not in
apps.ts, built only when --maps-hbc is passed. Since the S6 RN
rebuild it is a Fabric app (v2/apps/src/maps/, native MapLibre
surface): renderer "fabric", version 2.0.0, permissions
["cli.exec"] — the native surface fetches tiles host-side and the
interim service calls ride `sevyn net fetch`, so `browser` is
dropped. The image build never passes --maps-hbc, so no maps
bundle is baked into the image.
Messages is the third standalone Store app (same pattern): not in
apps.ts, built only when --messages-hbc is passed, permissions
["cli.exec", "browser"], renderer "fabric" for the Fabric port. The
image build never passes --messages-hbc, so no messages bundle is
baked into the image.
Sevyn Runner is a standalone Store app too (Kevon, 2026-12-25,
controller test game): not in apps.ts, built only when
--runner-hbc is passed, permissions ["gamepad"] so the host lets
it call Sevyn.gamepads. The image build never passes
--runner-hbc, so no runner bundle is baked into the image.
Sevyn Code is a standalone Store app too (source brought into
the repo 2026-12-25, v2/apps/src/code/, Fabric): not in
apps.ts, built only when --code-hbc is passed, permissions
["cli.exec", "status.read", "browser"], renderer "fabric",
version 0.3.0 build 6. The image build never passes
--code-hbc, so no code bundle is baked into the image.
Calls is Store-only too (Calls finish): it stays in apps.ts (the
shell's appd-down fallback list + icon staging), but the stock loop
below SKIPS it, so no calls.sevyn is baked into pristine. Its
bundle is built standalone only when --comms-hbc is passed (the
Store build; the genesis image no longer passes it). Messages is
unaffected: comms.hbc serves Calls only since the Messages split.
  - bundleHash = sha256(app.hbc),
  - terminal: system + protected, signed with a fresh Ed25519 keypair
    generated for this image build; the public key lands in the
    trusted-keys dir as <keyId>.pub so the loader trusts it. The
    private key is kept in the build temp dir and never shipped.
  - store: signed with the same image keypair (a stock app, not a
    protected system app — the loader trusts it as stock).
  - terminal, settings, files, browser, music, store, photos,
    video: permission cli.exec (they run the `sevyn` CLI through
    the host's Sevyn.exec bridge) and each ships its OWN bundle
    (M4: terminal.hbc, settings.hbc, files.hbc; M5: browser.hbc;
    music.hbc for the Music app on native audiod (Fabric/Metro
    bundle, renderer "fabric", v2.0.0); store.hbc for
    the P7 App Store; photos.hbc for the Photos redesign;
    video.hbc for the M5 native Video player on videod).
  - every pristine stock bundle is signed with the image keypair
    (refresh-pristine's trusted-authority rule); apps without
    their own hbc ship the template hbc.
  - with --browser-native, the browser bundle is a native app: its
    manifest carries native:true + binary:/usr/local/bin/sevyn-browser
    and it is signed with the image keypair, so the dock launches the
    stock native binary (PR 2). The bundle still carries browser.hbc
    (the RN fallback). Only the nightly (genesis) image passes this
    flag — the other images keep the RN browser, so their checks are
    unaffected.

Also writes the harness fixtures to the test-bundles dir:
  - crash.sevyn: the crash bundle (unsigned; throws at startup),
  - tampered.sevyn: files' manifest with a zeroed bundleHash, so the
    loader must refuse it,
  - badsystem.sevyn: terminal's manifest shape (system:true) signed
    with a DIFFERENT fresh keypair — not the image's trusted one — so
    the loader must refuse it (a system app needs a trusted signature).

Usage:
  python3 make-bundles.py --hbc <app.hbc> --crash-hbc <crash.hbc>
      [--terminal-hbc <terminal.hbc>] [--settings-hbc <settings.hbc>]
      [--files-hbc <files.hbc>] [--browser-hbc <browser.hbc>]
      [--browser-native]
      --out <bundles-dir> --trusted-keys-dir <dir>
      [--test-bundles-dir <dir>]

Exit 0 on success. Prints one line per bundle + the trusted keyId.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
APPS_TS = REPO / "v2" / "shell" / "src" / "apps.ts"

# Shared bundle signing (v2/loader/bundle_sign.py): one canonical-JSON
# + Ed25519 implementation for every pristine packager, Tokrah's
# included — a second copy would drift from the loader's verifier.
sys.path.insert(0, str(REPO / "v2" / "loader"))
from bundle_sign import (  # noqa: E402
    build_sign_helper,
    gen_keypair,
    sha256_hex,
    sign_bundle_files,
)

# Store version/build stamps: pristine manifest version+build must
# be >= the Store catalog entry for that app. BELOW catalog is the
# shadowing trap (GF65 2026-12-20): refresh-pristine never replaces
# an installed Store bundle whose (version, build) is higher, so a
# stale Store bundle (icon republish preserved an old app.hbc and
# bumped build) shadows every nightly fix forever. ABOVE catalog is
# safe: the Store update check only offers when catalog > installed.
# When republishing to the Store, build from current source and
# stamp catalog == these values; never republish a preserved old
# app.hbc with build+1. Catalog audited 2026-12-20: browser
# 2.0.3/7, settings 2.1.2/7, music 2.1.2/8, store 1.1.0/7.
#
# Per-app overrides beyond apps.ts (id -> manifest fields). Terminal
# is the protected system app (the recovery path); terminal, settings,
# files, browser, music, and the two M10 comms apps run the `sevyn`
# CLI, so they hold cli.exec. Files keeps status.read too: the M3 template
# still shows a live status line in its window (m3-check step 5), and
# the real M4 Files app simply never subscribes — it has no status line.
OVERRIDES = {
    "terminal": {
        "system": True,
        "protected": True,
        "sign": True,
        "permissions": ["cli.exec"],
        "singleInstance": False,
        "version": "1.0.0",
        "build": 1,
    },
    # Gap unit 20: the Launcher deep-links to a Settings pane
    # through the `settings.section` status key, so Settings reads
    # status — without status.read the host gates getStatus() /
    # onStatus and the key never arrives (Files already holds it).
    "settings": {"permissions": ["cli.exec", "status.read", "gamepad", "location"]},
    # Files update (2026-12-27): metadata/sorting/preview/New Folder,
    # clipboard + history + Trash fixes. Was the indistinguishable
    # pristine default 1.0.0 build 0 — stamp it so refresh-pristine
    # and the Store can tell this build from every older one.
    "files": {"permissions": ["status.read", "cli.exec"],
              "singleInstance": False, "version": "1.1.0", "build": 2},
    # Falcon opts out of the compositor window header (its
    # toolbar carries the traffic lights); the native variant
    # inherits the declaration and appd logs it ignored there
    # (native binaries take no --no-window-header flag), while
    # the RN fallback launches headerless.
    "browser": {"permissions": ["cli.exec", "browser"], "singleInstance": False,
                "window": {"header": False}},
    # Camera is a real app with its own hbc (native camd via
    # `sevyn camera`): cli.exec for the CLI, plus the camera
    # capability the app checks on launch (first-use consent screen).
    "camera": {"permissions": ["camera", "cli.exec"]},
    # Music is a real app with its own hbc (native audiod via the
    # SevynAudio adapter), rebuilt on React Native (Fabric,
    # 2026-12-11, v2/apps/src/music/): the image builds bundle it
    # with Metro and pass the extracted app.hbc as --music-hbc.
    # cli.exec for the files-list fallback, the state file, and the
    # mini-player close; status.read so the music.miniplayer key
    # arrives (the reconciler manifest lacked it and the toggle
    # label could go stale).
    # MiniPlayer reads music.open for the close-handoff (host
    # media cleanup: closing it while Music is open keeps playing).
    "music-mini-player": {
        "permissions": ["status.read"],
        "version": "1.0.0",
        # Preinstalled (Kevon 2026-12-29): pristine via the stock
        # loop (apps.ts entry), Store bundle at the same stamp.
        "build": 2,
    },
    "music": {
        "permissions": ["cli.exec", "status.read"],
        "renderer": "fabric",
        # Vector-icons republish: catalog 2.2.0 build 11 -> 12 (2026-12-22).
        "version": "2.2.0",
        "build": 13,
    },
    # Photos is a real app with its own hbc (redesign, REPORT.md §7):
    # Library / Albums / Memories + viewer over `sevyn files`, so it
    # holds cli.exec. The store catalog's permissions update rides
    # with the next P8 deploy, not this repo change.
    "photos": {"permissions": ["cli.exec"]},
    # Video is a real app with its own hbc (M5 media program:
    # native videod via the SevynVideo adapter): cli.exec for
    # the library scan + resume-position store only.
    "video": {"permissions": ["cli.exec"]},
    # Notes is a template app (no own hbc) — multi-instance like
    # Files/Terminal/Browser, so it gets the flag here.
    "notes": {"permissions": ["cli.exec"], "singleInstance": False},
    # M10: comms.hbc serves Calls only (identity from Sevyn.appId).
    # Messages split out into its own Fabric app (Phase 1 rebuild,
    # 2026-12-10) and is a standalone Store app now — it no longer
    # uses comms.hbc or the stock loop. Messages does not use the
    # camera; Calls declares camera + cli.exec + browser.
    # P3: Calls mounts a WebView for the Sevyn ID sign-in (the MAS
    # authorize pages), so it declares "browser" alongside
    # "cli.exec" — the WebView component gates on both.
    # P5 preview: Calls starts camd's stream for the live background
    # while open and not on a call, so it declares "camera" too —
    # the same capability Camera declares, gated by the same
    # first-use consent file.
    "calls": {"permissions": ["camera", "cli.exec", "browser"], "version": "2.1.2", "build": 9},
    "messages": {"permissions": ["cli.exec", "browser"], "renderer": "fabric", "version": "1.3.3", "build": 11},
    "installer": {"permissions": ["cli.exec"], "version": "1.0.0", "build": 1},
    # P7 App Store: a real app with its own hbc. It runs `sevyn app
    # ...` / `sevyn net fetch` / `sevyn files list` through the CLI,
    # so it holds cli.exec. It is a stock app, NOT a protected system
    # app — but it is signed with the image key so the loader trusts
    # it as stock (system stays False, protected stays False).
    # Version/build above the Store catalog entry (1.1.0 build 7,
    # 2026-12-20 audit): pristine must never look older than the
    # catalog, or refresh-pristine cannot replace a stale Store
    # bundle. Republishing stamps catalog == these values.
    "store": {"permissions": ["cli.exec"], "sign": True,
              "version": "1.3.0", "build": 12},
}


# Typed actions (A3, DESIGN.md §4.1): the manifest `agent` block
# for each stock app that declares actions. These MUST match the
# declareActions catalog in the app source exactly (name,
# description, risk, foreground, params, undo) — the daemon
# disables an app's actions on mismatch, and
# test/agent-actions-test.mjs pins the parity. Signing v2 covers
# the block like the rest of the manifest.
def _act(name, description, risk, params=None, foreground=False, undo=None):
    a = {"name": name, "description": description, "risk": risk,
         "foreground": foreground, "params": params or {}}
    if undo:
        a["undo"] = undo
    return a


def _param(type_, required=False, describe=None, **kw):
    p = {"type": type_}
    if required:
        p["required"] = True
    if describe:
        p["describe"] = describe
    p.update(kw)
    return p


AGENT_BLOCKS = {
    "files": {
        "sdk": 1,
        "description": "Files — browse, rename, move, trash and restore your files.",
        "actions": [
            _act("list_files", "List the files in a folder", "routine",
                 {"path": _param("path", describe="Folder to list; defaults to the open folder")}),
            _act("search_files", "Search file names in a folder", "routine",
                 {"query": _param("string", True, "Name to search for", maxLength=200),
                  "path": _param("path", describe="Folder to search; defaults to the open folder")}),
            _act("rename_file", "Rename a file or folder", "routine",
                 {"path": _param("path", True, "The file or folder to rename"),
                  "newName": _param("string", True, "The new name", maxLength=255)},
                 undo="rename_file"),
            _act("move_file", "Move a file or folder into another folder", "routine",
                 {"path": _param("path", True, "The file or folder to move"),
                  "destination": _param("path", True, "The folder to move it into")},
                 undo="move_file"),
            _act("delete_file", "Move a file or folder to the Trash", "destructive",
                 {"path": _param("path", True, "The file or folder to move to Trash")},
                 undo="restore_from_trash"),
            _act("restore_from_trash",
                 "Restore a file or folder from the Trash to where it came from",
                 "routine",
                 {"name": _param("string", True, "The name of the item in the Trash",
                                 maxLength=255)}),
        ],
    },
    "settings": {
        "sdk": 1,
        "description": "Settings — wallpaper, dock position, Wi-Fi networks, and opening panes.",
        "actions": [
            _act("set_wallpaper", "Set the desktop wallpaper style", "routine",
                 {"style": _param("enum", True, "Wallpaper style",
                                  values=["default", "solid", "cosmic", "minimal",
                                          "macos", "macos-light", "frost", "glow"]),
                  "color": _param("string", describe="Solid colour as #rrggbb, for the solid style",
                                  maxLength=7, pattern="^#[0-9a-fA-F]{6}$")}),
            _act("set_dock_position", "Move the dock to the bottom, left or right edge",
                 "routine",
                 {"position": _param("enum", True, "Dock edge",
                                     values=["bottom", "left", "right"])}),
            _act("forget_wifi_network", "Forget a saved Wi-Fi network", "sensitive",
                 {"ssid": _param("string", True, "Network name to forget", maxLength=64)}),
            _act("open_section", "Open a Settings section", "routine",
                 {"section": _param("enum", True, "Settings section to open",
                                    values=["about", "datetime", "channel", "code",
                                            "wifi", "relay", "ai", "agent", "activity",
                                            "appearance", "displays", "power", "sound",
                                            "notifications", "privacy",
                                            "accessibility"])},
                 foreground=True),
        ],
    },
    "music": {
        "sdk": 1,
        "description": "Music — play, pause and search your music library.",
        "actions": [
            _act("play", "Play music, optionally the first match for a search", "routine",
                 {"query": _param("string", describe="Song, artist or album to play",
                                  maxLength=200)}),
            _act("pause", "Pause playback", "routine"),
            _act("next_track", "Skip to the next track", "routine"),
            _act("previous_track", "Go back to the previous track", "routine"),
            _act("search_music", "Search the music library by song, artist or album",
                 "routine",
                 {"query": _param("string", True, "What to search for", maxLength=200)}),
        ],
    },
    "browser": {
        "sdk": 1,
        "description": "Falcon — open pages, search the web, manage tabs.",
        "actions": [
            _act("open_url", "Open a web page in the active tab", "routine",
                 {"url": _param("string", True, "The address to open", maxLength=2048)},
                 foreground=True),
            _act("search_web", "Search the web", "routine",
                 {"query": _param("string", True, "What to search for", maxLength=500)},
                 foreground=True),
            _act("close_tab", "Close a browser tab", "sensitive",
                 {"tabId": _param("string",
                                  describe="Tab to close; defaults to the active tab",
                                  maxLength=128)}),
        ],
    },
    "emulator": {
        "sdk": 1,
        "description": "ARM Emulator — boot and control the real aarch64 SevynOS guest in QEMU.",
        "actions": [
            _act("emulator_status", "Read the ARM emulator pack and guest status", "routine"),
            _act("start_emulator", "Start the ARM emulator guest (TCG on x86: slow boot)", "sensitive"),
            _act("stop_emulator", "Stop the ARM emulator guest", "sensitive"),
            _act("emulator_screenshot", "Capture the guest framebuffer as a PNG", "routine"),
        ],
    },
    "terminal": {
        "sdk": 1,
        "description": "Terminal — read-only system status through the sevyn CLI.",
        "actions": [
            _act("list_apps", "List the installed apps", "routine"),
            _act("get_status",
                 "Read a system status report (update, AI, network, browser, or code)",
                 "routine",
                 {"target": _param("enum", True, "Which status report to read",
                                   values=["update", "ai", "network", "browser",
                                           "code"])}),
        ],
    },
}

# Fold the agent blocks into the per-app overrides so every
# manifest variant (stock, fabric, native) carries them.
for _app_id, _block in AGENT_BLOCKS.items():
    OVERRIDES.setdefault(_app_id, {})["agent"] = _block


def parse_apps_ts():
    """Parse the APPS entries out of apps.ts.

    Entries are one logical object each (they may span lines after
    prettier); fields are id, name, color, glyph, in that order, with
    an optional trailing `singleInstance: true|false` after glyph.
    """
    text = APPS_TS.read_text()
    apps = []
    pat = re.compile(
        r'\{\s*id:\s*"([^"]+)",\s*name:\s*"([^"]+)",\s*'
        r'color:\s*"([^"]+)",\s*glyph:\s*"([^"]+)"'
        r'(?:,\s*singleInstance:\s*(true|false))?,?\s*\}')
    for m in pat.finditer(text):
        apps.append({"id": m.group(1), "name": m.group(2),
                     "color": m.group(3), "glyph": m.group(4),
                     "singleInstance": m.group(5) != "false"})
    if not apps:
        raise SystemExit(f"no apps parsed from {APPS_TS}")
    return apps


def sign_bundle(sign_bin: Path, priv: Path, pub: bytes, manifest: dict,
                hbc: bytes, assets=None) -> dict:
    """Signature v2: covers the canonical manifest (without the
    signature) and every bundle file except manifest.json. The file
    set must match write_bundle exactly: app.hbc, assets/icon.txt
    (the app name + newline), plus any extra assets."""
    files_bytes = {
        "app.hbc": hbc,
        "assets/icon.txt": (manifest["name"] + "\n").encode(),
    }
    files_bytes.update(assets or {})
    return sign_bundle_files(sign_bin, priv, pub, manifest, files_bytes)


def _writestr(z, arcname, data):
    # zipfile.writestr defaults entries to 0600 and unzip preserves
    # it: installed bundles landed unreadable to unprivileged
    # daemons (webd reading browser/app.hbc for PWA Add to Dock).
    # Bundle content is signed public code — write 0644 explicitly.
    info = zipfile.ZipInfo(arcname)
    info.external_attr = 0o100644 << 16
    info.compress_type = zipfile.ZIP_DEFLATED
    z.writestr(info, data)


def write_bundle(out_path: Path, manifest: dict, hbc: bytes, assets=None):
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        _writestr(z, "manifest.json", json.dumps(manifest, indent=2) + "\n")
        _writestr(z, "app.hbc", hbc)
        _writestr(z, "assets/icon.txt", manifest["name"] + "\n")
        # Extra bundled assets (arcname -> bytes), e.g. Solitaire's
        # sound effects under assets/sounds/. The loader extracts
        # the whole bundle to /var/lib/sevyn/apps/<id>/, so the app
        # plays them from that path via Sevyn.audioPlay.
        for arcname, data in sorted((assets or {}).items()):
            _writestr(z, arcname, data)


# Real @expo/vector-icons fonts (Kevon, 2026-12-22): a bundle whose
# bytecode references an icon family must carry that family's font
# in assets/fonts/ or the glyphs paint as tofu — the host font
# registry loads bundle fonts at app start. Detection is by the
# family names createIconSet embeds in the JS (they survive into
# Hermes bytecode string tables). Fonts come from the pinned
# package in the app-build toolchain; a referenced family with no
# font file fails the build loudly, never ships tofu.
ICON_FONT_FAMILIES = [
    (b"ionicons", "Ionicons.ttf"),
    (b"material-community", "MaterialCommunityIcons.ttf"),
]
DEFAULT_ICON_FONTS_DIR = (
    REPO / "v2" / "app-build" / "node_modules" / "@expo"
    / "vector-icons" / "build" / "vendor"
    / "react-native-vector-icons" / "Fonts")


def icon_font_assets(hbc: bytes, fonts_dir: Path) -> dict:
    assets = {}
    for marker, filename in ICON_FONT_FAMILIES:
        if marker not in hbc:
            continue
        font_path = fonts_dir / filename
        if not font_path.is_file():
            raise SystemExit(
                f"bundle references icon font {filename} but "
                f"{font_path} is missing (run npm ci in "
                f"v2/app-build, or pass --icon-fonts-dir)")
        assets[f"assets/fonts/{filename}"] = font_path.read_bytes()
    return assets


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hbc", required=True, help="template app.hbc")
    ap.add_argument("--crash-hbc", required=True, help="crash app.hbc")
    ap.add_argument("--terminal-hbc", default=None,
                    help="terminal app.hbc (defaults to the template)")
    ap.add_argument("--settings-hbc", default=None,
                    help="settings app.hbc (defaults to the template)")
    ap.add_argument("--settings-fabric", action="store_true",
                    help="ship Settings as the Fabric (React Native) "
                    "app (v2/apps/src/settings/); only the nightly "
                    "(genesis) image passes this flag")
    ap.add_argument("--files-hbc", default=None,
                    help="files app.hbc (defaults to the template)")
    ap.add_argument("--browser-hbc", default=None,
                    help="browser app.hbc (defaults to the template)")
    ap.add_argument("--browser-native", action="store_true",
                    help="ship the browser as a native app (dock "
                    "launches /usr/local/bin/sevyn-browser; the "
                    "bundle is signed with the image key)")
    ap.add_argument("--browser-fabric", action="store_true",
                    help="ship Browser as the Fabric Safari shell "
                    "(v2/apps/src/browser/, sevyn-webd); mutually "
                    "exclusive with --browser-native")
    ap.add_argument("--comms-hbc", default=None,
                    help="comms app.hbc (defaults to the template)")
    ap.add_argument("--installer-hbc", default=None,
                    help="installer app.hbc (defaults to the template)")
    ap.add_argument("--camera-hbc", default=None,
                    help="camera app.hbc (defaults to the template)")
    ap.add_argument("--music-hbc", default=None,
                    help="music app.hbc (defaults to the template)")
    ap.add_argument("--store-hbc", default=None,
                    help="store app.hbc (defaults to the template)")
    ap.add_argument("--photos-hbc", default=None,
                    help="photos app.hbc (defaults to the template)")
    ap.add_argument("--video-hbc", default=None,
                    help="video app.hbc (defaults to the template)")
    ap.add_argument("--solitaire-hbc", default=None,
                    help="solitaire app.hbc (defaults to the template)")
    ap.add_argument("--emulator-hbc", default=None,
                    help="emulator app.hbc (standalone Store bundle when passed)")
    ap.add_argument("--flash-hbc", default=None,
                    help="flash app.hbc (standalone Store bundle when passed)")
    ap.add_argument("--monitor-hbc", default=None,
                    help="monitor app.hbc (standalone Store bundle when passed)")
    ap.add_argument("--disk-utility-hbc", default=None,
                    help="disk-utility app.hbc (standalone Store bundle when passed)")
    ap.add_argument("--find-my-hbc", default=None,
                    help="find-my app.hbc (standalone Store bundle when passed)")
    ap.add_argument("--runner-hbc", default=None,
                    help="runner app.hbc (standalone Store bundle when passed)")
    ap.add_argument("--radio-hbc", default=None,
                    help="radio app.hbc (standalone Store bundle when passed)")
    ap.add_argument("--code-hbc", default=None,
                    help="code app.hbc (standalone Store bundle when passed)")
    ap.add_argument("--underground-hbc", default=None,
                    help="underground app.hbc (standalone Store bundle when passed)")
    ap.add_argument("--hero-hbc", default=None,
                    help="hero app.hbc (standalone Store bundle when passed)")
    ap.add_argument("--maps-hbc", default=None,
                    help="maps app.hbc (defaults to the template)")
    ap.add_argument("--messages-hbc", default=None,
                    help="messages app.hbc (defaults to the template)")
    ap.add_argument("--mini-player-hbc", default=None,
                    help="music mini player app.hbc (defaults to the template)")
    ap.add_argument("--icon-fonts-dir", default=None,
                    help="@expo/vector-icons Fonts dir (default: "
                    "the pinned package in v2/app-build/node_modules)")
    ap.add_argument("--out", required=True, help="stock bundles dir")
    ap.add_argument("--trusted-keys-dir", required=True)
    ap.add_argument("--signing-key-out", default=None,
                    help="also write the per-image signing key to "
                    "<prefix>.pem (0600) + <prefix>.pub (raw) in the "
                    "build temp dir, so make-tokrah-bundle.py can sign "
                    "pristine tokrah.sevyn with the same trusted image "
                    "key; never stage these files into the image")
    ap.add_argument("--test-bundles-dir", default=None)
    ap.add_argument("--standalone-apps", action="store_true",
                    help="Store build: also write standalone Calls/Messages bundles to --out")
    ap.add_argument("--standalone-out", default=None,
                    help="dir for Store-only installer/mini-player bundles (never pristine)")
    args = ap.parse_args()
    icon_fonts_dir = (Path(args.icon_fonts_dir)
                      if args.icon_fonts_dir else DEFAULT_ICON_FONTS_DIR)

    if args.settings_fabric:
        # Settings RN rebuild (2026-12-11): in-image Fabric app,
        # Metro-bundled by the genesis image like Music.
        OVERRIDES["settings"] = {
            **OVERRIDES["settings"],
            "renderer": "fabric",
            # Controllers pane: catalog 2.2.0 build 10 -> 2.3.0/11.
            # Location card (2027-01-01): 2.4.0 build 13, above
            # the Store catalog 2.3.0/12 so refresh-pristine
            # lands it; republishing stamps catalog == 2.4.0/13.
            "version": "2.4.0",
            "build": 13,
            "singleInstance": True,
        }

    if args.browser_native:
        # Native browser (PR 2): the dock launches the stock native
        # binary; the bundle is signed with the image key so the
        # loader's trusted-signature rule for native apps passes.
        # Only the nightly (genesis) image passes this flag.
        OVERRIDES["browser"] = {
            **OVERRIDES["browser"],
            "native": True,
            "binary": "/usr/local/bin/sevyn-browser",
            "sign": True,
        }

    if args.browser_fabric and args.browser_native:
        raise SystemExit("--browser-fabric and --browser-native are mutually exclusive")
    if args.browser_fabric:
        OVERRIDES["browser"] = {
            "permissions": ["cli.exec"],
            "agent": AGENT_BLOCKS["browser"],
            "renderer": "fabric",
            # Above Store catalog (2.0.3 build 7, 2026-12-20):
            # the stale Store Browser (fixture) shadowed nightly
            # Browser fixes on the GF65 until this stamp passed it.
            # Build 12: file upload chooser picker; refresh-pristine
            # needs the bump to land it.
            # Build 13: PWA root registration under runtime appId.
            # Build 14: PWA standalone chrome + per-app tab ownership.
            # Build 15: stale-webd handshake + own-tab guard.
            # Build 16: sevyn-ua capability handshake (honest UA).
            # Build 17: renamed Falcon (Kevon 2026-12-29); app id
            # stays "browser" so installs/PWAs do not break.
            # 2.2.0 build 18: headerless window (window.header
            # false; toolbar traffic lights + drag). Above the
            # Store catalog 2.1.0/17 so refresh-pristine lands
            # it; republishing stamps catalog == 2.2.0/18.
            # Build 19: window actions at the complete right of
            # the Falcon toolbar (Kevon 2027-01-01).
            # Build 20: lights ordered yellow, green, red.
            # Build 21: lights match the compositor header
            # (geometry glyphs, 28px hit rects) and green
            # restores — the window-state store is fed again.
            "version": "2.2.0",
            "build": 21,
            "singleInstance": True,
            "window": {"header": False},
        }

    hbc = Path(args.hbc).read_bytes()
    crash_hbc = Path(args.crash_hbc).read_bytes()
    # M4 real apps ship their own bundles; Calls ships its own
    # comms.hbc; Camera ships its own camera.hbc; Music ships
    # its own music.hbc; the P6 mini player ships its own
    # mini-player.hbc; the P7 Store ships its own store.hbc; Photos
    # ships its own photos.hbc (redesign); anything without one falls
    # back to the template (the other three stock apps).
    hbc_for = {
        "terminal": (Path(args.terminal_hbc).read_bytes()
                     if args.terminal_hbc else hbc),
        "settings": (Path(args.settings_hbc).read_bytes()
                     if args.settings_hbc else hbc),
        "files": (Path(args.files_hbc).read_bytes()
                  if args.files_hbc else hbc),
        "browser": (Path(args.browser_hbc).read_bytes()
                    if args.browser_hbc else hbc),
        "messages": (Path(args.messages_hbc).read_bytes()
                     if args.messages_hbc else hbc),
        "calls": (Path(args.comms_hbc).read_bytes()
                  if args.comms_hbc else hbc),
        "installer": (Path(args.installer_hbc).read_bytes()
                     if args.installer_hbc else hbc),
        "camera": (Path(args.camera_hbc).read_bytes()
                   if args.camera_hbc else hbc),
        "music": (Path(args.music_hbc).read_bytes()
                  if args.music_hbc else hbc),
        "music-mini-player": (Path(args.mini_player_hbc).read_bytes()
                              if args.mini_player_hbc else hbc),
        "store": (Path(args.store_hbc).read_bytes()
                  if args.store_hbc else hbc),
        "photos": (Path(args.photos_hbc).read_bytes()
                   if args.photos_hbc else hbc),
        "video": (Path(args.video_hbc).read_bytes()
                  if args.video_hbc else hbc),
        "solitaire": (Path(args.solitaire_hbc).read_bytes()
                      if args.solitaire_hbc else hbc),
        "emulator": (Path(args.emulator_hbc).read_bytes()
                     if args.emulator_hbc else hbc),
        "flash": (Path(args.flash_hbc).read_bytes()
                  if args.flash_hbc else hbc),
        "monitor": (Path(args.monitor_hbc).read_bytes()
                    if args.monitor_hbc else hbc),
        "disk-utility": (Path(args.disk_utility_hbc).read_bytes()
                    if args.disk_utility_hbc else hbc),
        "find-my": (Path(args.find_my_hbc).read_bytes()
                    if args.find_my_hbc else hbc),
        "runner": (Path(args.runner_hbc).read_bytes()
                   if args.runner_hbc else hbc),
        "radio": (Path(args.radio_hbc).read_bytes()
                  if args.radio_hbc else hbc),
        "code": (Path(args.code_hbc).read_bytes()
                 if args.code_hbc else hbc),
        "underground": (Path(args.underground_hbc).read_bytes()
                        if args.underground_hbc else hbc),
        "hero": (Path(args.hero_hbc).read_bytes()
                 if args.hero_hbc else hbc),
        "maps": (Path(args.maps_hbc).read_bytes()
                 if args.maps_hbc else hbc),
    }
    out_dir = Path(args.out)
    trusted_dir = Path(args.trusted_keys_dir)
    test_dir = Path(args.test_bundles_dir) if args.test_bundles_dir else None
    out_dir.mkdir(parents=True, exist_ok=True)
    trusted_dir.mkdir(parents=True, exist_ok=True)
    if test_dir:
        test_dir.mkdir(parents=True, exist_ok=True)

    apps = parse_apps_ts()
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-bundles-"))
    try:
        sign_bin = build_sign_helper(tmp)
        priv, pub = gen_keypair(tmp)
        key_id = sha256_hex(pub)[:16]
        (trusted_dir / (key_id + ".pub")).write_bytes(pub)
        print(f"trusted key: {key_id}")
        if args.signing_key_out:
            # Hand the image key to the Tokrah packager (same build
            # temp dir, never staged): pristine tokrah.sevyn must be
            # trusted-signed or refresh-pristine can never replace
            # the installed Store bundle at equal stamps, and its
            # embedded code (list-scroll, renderer) stays stale.
            key_prefix = Path(args.signing_key_out)
            key_prefix.parent.mkdir(parents=True, exist_ok=True)
            pem_out = Path(str(key_prefix) + ".pem")
            pem_out.write_bytes(priv.read_bytes())
            pem_out.chmod(0o600)
            Path(str(key_prefix) + ".pub").write_bytes(pub)

        for app in apps:
            if app["id"] == "tokrah":
                # Packaged by make-tokrah-bundle.py (proprietary
                # source, build stamp + signing there); never a
                # template bundle here.
                continue
            ov = OVERRIDES.get(app["id"], {})
            app_hbc = hbc_for.get(app["id"], hbc)
            manifest = {
                "id": app["id"],
                "name": app["name"],
                "version": ov.get("version", "1.0.0"),
                "build": ov.get("build", 1),
                "entry": "native" if ov.get("native") else "app.hbc",
                "color": app["color"],
                "glyph": app["glyph"],
                "system": ov.get("system", False),
                "protected": ov.get("protected", False),
                "singleInstance": ov.get(
                    "singleInstance", app.get("singleInstance", True)),
                "permissions": ov.get("permissions", []),
                "bundleHash": sha256_hex(app_hbc),
            }
            if ov.get("agent"):
                # Typed actions (A3): the signed manifest catalog
                # the daemon offers backends (DESIGN.md §4.1).
                manifest["agent"] = ov["agent"]
            if ov.get("renderer"):
                # Fabric stock app (Music): the loader/host mount
                # renderer:"fabric" manifests through Fabric.
                manifest["renderer"] = ov["renderer"]
            if ov.get("native"):
                # Native app (PR 2): appd execs the stock binary; the
                # bundle still carries app.hbc (the RN fallback).
                manifest["native"] = True
                manifest["binary"] = ov["binary"]
            if ov.get("window"):
                # Launch window block (size / header opt-out);
                # signing v2 covers it like the rest.
                manifest["window"] = ov["window"]
            # Every pristine stock bundle is signed with the image
            # key (trusted): refresh-pristine must be able to replace
            # an installed official-signed Store bundle, and key
            # continuity only lets a trusted signature do that. An
            # unsigned pristine Browser could never refresh over the
            # Store bundle even with a newer stamp (2026-12-20).
            font_assets = icon_font_assets(app_hbc, icon_fonts_dir)
            manifest["signature"] = sign_bundle(
                sign_bin, priv, pub, manifest, app_hbc,
                assets=font_assets)
            write_bundle(out_dir / f"{app['id']}.sevyn", manifest,
                         app_hbc, assets=font_assets)
            signed = "signed"
            native = (f", native={manifest['binary']}"
                      if ov.get("native") else "")
            renderer = (f", renderer={manifest['renderer']}"
                        if ov.get("renderer") else "")
            print(f"  {app['id']}.sevyn ({signed}, "
                  f"system={manifest['system']}, "
                  f"perms={manifest['permissions']}{native}{renderer})")

        if args.standalone_out and args.installer_hbc:
            # Installer is NOT pristine: staged outside pristine by
            # the image, seeded only in install mode. (Mini Player
            # is preinstalled since 2026-12-29 — stock loop above.)
            sdir = Path(args.standalone_out); sdir.mkdir(parents=True, exist_ok=True)
            for app_id, name, color, glyph in [
                    ("installer", "Installer", "#2563eb", "\u2193")]:
                ov = OVERRIDES[app_id]
                manifest = {"id": app_id, "name": name,
                    "version": ov["version"], "build": ov["build"],
                    "entry": "app.hbc", "color": color, "glyph": glyph,
                    "system": False, "protected": False,
                    "singleInstance": True,
                    "permissions": ov["permissions"],
                    "bundleHash": sha256_hex(hbc_for[app_id])}
                # Installer staged in-image is image-key signed so
                # install-mode seeding is trusted; Store republishes
                # are official-signed at publish time.
                if app_id == "installer":
                    manifest["signature"] = sign_bundle(sign_bin, priv, pub, manifest, hbc_for[app_id])
                write_bundle(sdir / f"{app_id}.sevyn", manifest, hbc_for[app_id])
                print(f"  {app_id}.sevyn (standalone, not pristine)")

        if args.comms_hbc and args.standalone_apps:
            # Standalone Store app (Calls finish): Calls is skipped
            # by the stock loop above, so its bundle is built here
            # only when --comms-hbc is passed — the Store build
            # passes it, the genesis image does not, so no
            # calls.sevyn is baked into the image. Manifest fields
            # mirror the old stock fields (apps.ts colour/glyph,
            # OVERRIDES permissions); version/build stay at the old
            # catalog stamp: 2.1.2 build 8 (2026-12-27) republishes
            # current source so WPE Sevyn ID sign-in replaces the
            # stale Chromium-popup Store bundle; bump together.
            manifest = {
                "id": "calls",
                "name": "Calls",
                "version": "2.1.2",
                "build": 9,
                "entry": "app.hbc",
                "color": "#7c3aed",
                "glyph": "V",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "permissions": OVERRIDES["calls"]["permissions"],
                "bundleHash": sha256_hex(hbc_for["calls"]),
            }
            write_bundle(out_dir / "calls.sevyn", manifest,
                         hbc_for["calls"],
                         assets=icon_font_assets(hbc_for["calls"],
                                                 icon_fonts_dir))
            print("  calls.sevyn (standalone Store app, unsigned, "
                  "system=False, perms=['camera', 'cli.exec', 'browser'])")

        if args.solitaire_hbc:
            # Standalone Store app (Kevon, 2026-12-08): Solitaire is
            # not in apps.ts, so the stock loop above skips it. Build
            # its bundle here when --solitaire-hbc is passed — the
            # image build never passes it, so no solitaire bundle is
            # baked into the image. Manifest fields mirror the stock
            # fields; colour/glyph must match the Store listing.
            manifest = {
                "id": "solitaire",
                "name": "Solitaire",
                # 1.2.1: realistic card art pre-rendered to PNG
                # assets (one Image per card; live SVG froze the
                # board), memoized board, isolated animation
                # overlays. 1.2.0: double-click fly-to-foundation,
                # deal/draw/move animation, win cascade + lose.
                "version": "1.2.1",
                "build": 8,
                "entry": "app.hbc",
                "color": "#16a34a",
                "glyph": "S",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "permissions": [],
                "bundleHash": sha256_hex(hbc_for["solitaire"]),
            }
            sounds_dir = Path(__file__).parent / "assets" / "solitaire"
            sound_assets = {
                f"assets/sounds/{wav.name}": wav.read_bytes()
                for wav in sorted(sounds_dir.glob("*.wav"))
            }
            if not sound_assets:
                raise SystemExit(f"no solitaire sounds in {sounds_dir}")
            cards_dir = sounds_dir / "cards"
            card_assets = {
                f"assets/cards/{png.name}": png.read_bytes()
                for png in sorted(cards_dir.glob("*.png"))
            }
            if len(card_assets) != 53:
                raise SystemExit(
                    f"expected 53 solitaire card PNGs in {cards_dir}, "
                    f"found {len(card_assets)} (run generate-card-assets.py)")
            write_bundle(out_dir / "solitaire.sevyn", manifest,
                         hbc_for["solitaire"],
                         assets={**sound_assets, **card_assets,
                                 **icon_font_assets(
                                     hbc_for["solitaire"],
                                     icon_fonts_dir)})
            print("  solitaire.sevyn (standalone Store app, unsigned, "
                  "system=False, perms=[])")

        if args.maps_hbc:
            # Standalone Store app (Kevon, 2026-12-08): Maps is
            # not in apps.ts, so the stock loop above skips it. Build
            # its bundle here when --maps-hbc is passed — the
            # image build never passes it, so no maps bundle is
            # baked into the image. Manifest fields mirror the stock
            # fields; colour/glyph must match the Store listing.
            # renderer "fabric" + version 2.0.3 build 11 (location
            # service: "location" permission for sevyn-locationd
            # via `sevyn location get --app maps`): S6 RN rebuild
            # (native MapLibre, no WebView) — permissions drop
            # "browser" (tiles fetch host-side; interim services
            # ride `sevyn net fetch` through cli.exec).
            manifest = {
                "id": "maps",
                "name": "Maps",
                "version": "2.0.3",
                "build": 11,
                "entry": "app.hbc",
                "color": "#15803d",
                "glyph": "M",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "permissions": ["cli.exec", "location"],
                "renderer": "fabric",
                "bundleHash": sha256_hex(hbc_for["maps"]),
            }
            write_bundle(out_dir / "maps.sevyn", manifest,
                         hbc_for["maps"],
                         assets=icon_font_assets(hbc_for["maps"],
                                                 icon_fonts_dir))
            print("  maps.sevyn (standalone Store app, unsigned, "
                  "system=False, perms=['cli.exec', 'location'], "
                  "renderer=fabric)")

        if args.messages_hbc and args.standalone_apps:
            # Standalone Store app (Kevon, 2026-12-08): Messages is
            # not in apps.ts, so the stock loop above skips it. Build
            # its bundle here when --messages-hbc is passed — the
            # image build never passes it, so no messages bundle is
            # baked into the image. Manifest fields mirror the stock
            # fields; colour/glyph must match the Store listing.
            # renderer "fabric": the Phase 1 Fabric port — the loader
            # mounts renderer:fabric manifests through Fabric.
            manifest = {
                "id": "messages",
                "name": "Messages",
                "version": "1.3.3",
                # 1.3.3 build 10 (2026-12-27): republish current
                # source so WPE Sevyn ID sign-in replaces the stale
                # Chromium-popup Store bundle; bump together.
                "build": 11,
                "entry": "app.hbc",
                "color": "#22c55e",
                "glyph": "M",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "permissions": ["cli.exec", "browser"],
                "renderer": "fabric",
                "bundleHash": sha256_hex(hbc_for["messages"]),
            }
            write_bundle(out_dir / "messages.sevyn", manifest,
                         hbc_for["messages"],
                         assets=icon_font_assets(hbc_for["messages"],
                                                 icon_fonts_dir))
            print("  messages.sevyn (standalone Store app, unsigned, "
                  "system=False, perms=['cli.exec', 'browser'], "
                  "renderer=fabric)")

        if args.emulator_hbc:
            # Standalone Store app (Kevon, 2026-12-21: true QEMU ARM
            # emulator). Not in apps.ts; built only when
            # --emulator-hbc is passed, so no emulator bundle is
            # baked into the base image. QEMU + guest ship as the
            # on-demand ARM Emulator pack, never in the image.
            manifest = {
                "id": "emulator",
                "name": "Emulator",
                "version": "1.0.0",
                # build 10 (2026-12-25): simulator default
                # pack 1.0.0 constants (one-tap Install).
                # build 9: Phone Simulator mode toggle.
                "build": 11,
                "entry": "app.hbc",
                "color": "#0ea5e9",
                "glyph": "E",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "permissions": ["cli.exec"],
                "agent": AGENT_BLOCKS["emulator"],
                "bundleHash": sha256_hex(hbc_for["emulator"]),
            }
            write_bundle(out_dir / "emulator.sevyn", manifest,
                         hbc_for["emulator"],
                         assets=icon_font_assets(hbc_for["emulator"],
                                                 icon_fonts_dir))
            print("  emulator.sevyn (standalone Store app, unsigned, "
                  "system=False, perms=['cli.exec'])")

        if args.flash_hbc:
            # Standalone Store app: Flash — one-click Samsung phone
            # flashing (plug in Download Mode, auto-find image,
            # one button). Backend sevyn-flash ships in the image.
            manifest = {
                "id": "flash",
                "name": "Flash",
                "version": "1.0.2",
                "build": 3,
                "entry": "app.hbc",
                "color": "#2563eb",
                "glyph": "F",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "permissions": ["cli.exec"],
                "bundleHash": sha256_hex(hbc_for["flash"]),
            }
            write_bundle(out_dir / "flash.sevyn", manifest,
                         hbc_for["flash"],
                         assets=icon_font_assets(hbc_for["flash"],
                                                 icon_fonts_dir))
            print("  flash.sevyn (standalone Store app, unsigned, "
                  "system=False, perms=['cli.exec'])")

        if args.monitor_hbc:
            # Standalone Store app: Monitor — system health
            # (CPU/load/memory/swap/disk/battery/temperature/top
            # processes) via `sevyn system status`. Backend verb
            # ships in the image; older images show an honest
            # update message.
            manifest = {
                "id": "monitor",
                "name": "Monitor",
                "version": "1.0.0",
                "build": 1,
                "entry": "app.hbc",
                "color": "#0f766e",
                "glyph": "M",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "permissions": ["cli.exec"],
                "bundleHash": sha256_hex(hbc_for["monitor"]),
            }
            write_bundle(out_dir / "monitor.sevyn", manifest,
                         hbc_for["monitor"],
                         assets=icon_font_assets(hbc_for["monitor"],
                                                 icon_fonts_dir))
            print("  monitor.sevyn (standalone Store app, unsigned, "
                  "system=False, perms=['cli.exec'])")

        if args.disk_utility_hbc:
            # Standalone Store app: Disk Utility — disks/partitions,
            # verify/eject/mount/erase/partition via `sevyn disk`
            # (removable non-system only, backend-enforced).
            manifest = {
                "id": "disk-utility",
                "name": "Disk Utility",
                "version": "1.0.0",
                "build": 1,
                "entry": "app.hbc",
                "color": "#334155",
                "glyph": "D",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "permissions": ["cli.exec"],
                "bundleHash": sha256_hex(hbc_for["disk-utility"]),
            }
            write_bundle(out_dir / "disk-utility.sevyn", manifest,
                         hbc_for["disk-utility"],
                         assets=icon_font_assets(hbc_for["disk-utility"],
                                                icon_fonts_dir))
            print("  disk-utility.sevyn (standalone Store app, unsigned, "
                  "system=False, perms=['cli.exec'])")

        if args.find_my_hbc:
            # Standalone Store app: Find My — this device's real
            # location via sevyn-locationd + tailnet peer devices
            # (location not shared yet, honestly labelled).
            manifest = {
                "id": "find-my",
                "name": "Find My",
                "version": "1.0.0",
                "build": 1,
                "entry": "app.hbc",
                "color": "#16a34a",
                "glyph": "◎",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "permissions": ["cli.exec", "location"],
                "bundleHash": sha256_hex(hbc_for["find-my"]),
            }
            write_bundle(out_dir / "find-my.sevyn", manifest,
                         hbc_for["find-my"],
                         assets=icon_font_assets(hbc_for["find-my"],
                                                icon_fonts_dir))
            print("  find-my.sevyn (standalone Store app, unsigned, "
                  "system=False, perms=['cli.exec','location'])")

        if args.runner_hbc:
            # Standalone Store app (Kevon, 2026-12-25): Sevyn
            # Runner 1.6.0 build 8 — Fabric (src/runner/): Native
            # engine completion (animated rigged player, PBR
            # shadows, ghost LAN, direct swapchain; glTF coin
            # rendering + slice-3 procedural materials/particles/
            # camera juice/physics-lite/procedural audio on the
            # wgpu surface via sevyn-gamed + SevynGameView,
            # rumble, arrow keys; RN Views fallback labeled)
            # beside the embed + Tester. Sound WAVs are generated
            # by the engine synth (sevyn-game-engine
            # examples/gen_sounds.rs) into v2/apps/assets/runner/
            # and staged under assets/sounds/ for audiod.
            # native Tester over Sevyn.gamepads + Runner screen
            # embedding the exact Three.js game from
            # games.sevynos.org in a WPE surface (SevynWebView +
            # sevyn web open-tab, hence browser + cli.exec).
            # Not in apps.ts; built only when --runner-hbc is
            # passed (the Store build), so no runner bundle is
            # baked into the image. Manifest mirrors
            # v2/apps/src/runner/manifest.json.
            manifest = {
                "id": "runner",
                "name": "Sevyn Runner",
                "version": "1.6.1",
                "build": 10,
                "entry": "app.hbc",
                "color": "#f97316",
                "glyph": "R",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "renderer": "fabric",
                "permissions": ["gamepad", "game", "browser", "cli.exec"],
                "bundleHash": sha256_hex(hbc_for["runner"]),
            }
            sounds_dir = Path(__file__).parent / "assets" / "runner"
            expected_sounds = {"coin.wav", "jump.wav", "slide.wav",
                               "land.wav", "crash.wav", "ui.wav",
                               "start.wav", "loop.wav"}
            sound_assets = {
                f"assets/sounds/{wav.name}": wav.read_bytes()
                for wav in sorted(sounds_dir.glob("*.wav"))
            }
            found_sounds = {Path(k).name for k in sound_assets}
            if found_sounds != expected_sounds:
                raise SystemExit(
                    f"runner sounds in {sounds_dir}: expected "
                    f"{sorted(expected_sounds)}, found "
                    f"{sorted(found_sounds)} (regenerate with the "
                    f"engine gen_sounds example)")
            for name, data in sound_assets.items():
                if data[:4] != b"RIFF" or data[8:12] != b"WAVE":
                    raise SystemExit(f"runner sound {name} is not a WAV")
            # Slice 4: glTF coin model + cooked asset manifest
            # (engine sevyn-cook output; hash must match the
            # staged model or the bundle build fails loudly).
            coin_glb = (sounds_dir / "coin.glb").read_bytes()
            if coin_glb[:4] != b"glTF":
                raise SystemExit("runner coin.glb is not a GLB")
            asset_manifest = (sounds_dir / "asset-manifest.json").read_bytes()
            manifest_doc = json.loads(asset_manifest)
            coin_entry = next(
                (a for a in manifest_doc["assets"]
                 if a["path"] == "assets/models/coin.glb"), None)
            if coin_entry is None or \
                    coin_entry["sha256"] != sha256_hex(coin_glb):
                raise SystemExit(
                    "runner asset-manifest coin hash mismatch "
                    "(re-cook with sevyn-cook)")
            runner_glb = (sounds_dir / "runner.glb").read_bytes()
            if runner_glb[:4] != b"glTF":
                raise SystemExit("runner runner.glb is not a GLB")
            runner_entry = next(
                (a for a in manifest_doc["assets"]
                 if a["path"] == "assets/models/runner.glb"), None)
            if runner_entry is None or \
                    runner_entry["sha256"] != sha256_hex(runner_glb):
                raise SystemExit(
                    "runner asset-manifest runner hash mismatch "
                    "(re-cook with sevyn-cook)")
            model_assets = {
                "assets/models/coin.glb": coin_glb,
                "assets/models/runner.glb": runner_glb,
                "assets/asset-manifest.json": asset_manifest,
            }
            write_bundle(out_dir / "runner.sevyn", manifest,
                         hbc_for["runner"],
                         assets={**sound_assets, **model_assets,
                                 **icon_font_assets(hbc_for["runner"],
                                                    icon_fonts_dir)})
            print("  runner.sevyn (standalone Store app, unsigned, "
                  "system=False, renderer=fabric, "
                  "perms=['gamepad', 'game', 'browser', 'cli.exec'])")

        if args.code_hbc:
            # Standalone Store app (2026-12-25): Sevyn Code, the
            # IDE (Fabric chrome + code-server workbench in a WPE
            # surface + editable fallback + slice-4 game tools:
            # glTF model viewer, asset browser/cook, scene
            # inspector, play-in-editor; "game" permission for
            # the wgpu surface). Source in v2/apps/src/code/;
            # not in apps.ts; built only when --code-hbc is
            # passed (the Store build), so no code bundle is
            # baked into the image. Manifest mirrors
            # v2/apps/src/code/manifest.json; catalog was 0.5.0
            # build 8, this is 0.6.0 build 9 (physics/streaming
            # editor: rigid/collider/joint/LOD components, hot
            # reload, profiler, visual debug, daemon log). 0.7.0
            # build 10: gameplay scripting, shader-graph/material
            # editor, gamed frame/adaptive knobs. 0.8.0 build 11:
            # animation graph/sequencer/probe/navmesh editor
            # surfaces, profiler percentiles, script events.
            manifest = {
                "id": "code",
                "name": "Sevyn Code",
                "version": "0.9.0",
                "build": 13,
                "entry": "app.hbc",
                "color": "#5B5BD6",
                "glyph": "</>",
                "renderer": "fabric",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "permissions": ["cli.exec", "status.read", "browser", "game"],
                "bundleHash": sha256_hex(hbc_for["code"]),
            }
            write_bundle(out_dir / "code.sevyn", manifest,
                         hbc_for["code"],
                         assets=icon_font_assets(hbc_for["code"],
                                                 icon_fonts_dir))
            print("  code.sevyn (standalone Store app, unsigned, "
                  "system=False, renderer=fabric, "
                  "perms=['cli.exec', 'status.read', 'browser', 'game'])")

        if args.underground_hbc:
            # Standalone Store app (2026-12-27): Sevyn
            # Underground 1.6.0 build 10 — interiors/landmark depth,
            # pursuer tactics/roadblocks, contract kinds/streaks,
            # damage persistence, adaptive knobs UI, on 1.5.2
            # build 9 — engine v0.12.0
            # (pin 481cd010, clustered lighting + shadow atlas
            # + probe GI/SSR knobs wired per quality tier) on
            # top of 1.5.1 build 8 — engine v0.11.0
            # (pin f09111c7, TAA + DRS) + Genesis display-status
            # (pin b3537370) wired into the adaptive profile
            # tuple (driver/refresh/HDR/VRR) and DRS target, on
            # top of 1.5.0 build 7 — Hartford County
            # expansion (OSM county lane graph, signals, traffic,
            # pedestrians, wanted, damage, courier career) on
            # top of 1.4.0 build 6 — 12-point realism pass
            # (engine v0.10.0, pin 59a5c88b): detailed hero
            # cars/wheels + LOD variants, shadow spots, wet-road
            # tune, adaptive quality profiles, Hartford PBR
            # streaming cells — original night street racer +
            # Hartford real-map free-roam (OSM/SRTM) —
            # racer (Fabric src/underground/): building realism
            # pass (6 facade styles x 4 height tiers, storefronts,
            # depth geometry), free-roam
            # procedural city, circuit/sprint/drift/drag with AI
            # + traffic, garage customization, career economy
            # (in-game credits, local save via sevyn settings),
            # LAN versus/ghost, DualSense + keyboard + touch.
            # Rendered by sevyn-gamed (wgpu direct swapchain /
            # labeled SHM fallback). Models are procedural glTF
            # from the engine (assets/underground/*.glb there,
            # staged here under assets/underground/models/);
            # sounds are engine synth WAVs (gen_sounds) staged
            # under assets/underground/sounds/. Not in apps.ts;
            # built only when --underground-hbc is passed (the
            # Store build), so no bundle is baked into the
            # image. Manifest mirrors
            # v2/apps/src/underground/manifest.json.
            manifest = {
                "id": "underground",
                "name": "Sevyn Underground",
                "version": "1.13.2",
                "build": 31,
                "entry": "app.hbc",
                "color": "#22d3ee",
                "glyph": "U",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "renderer": "fabric",
                "permissions": ["gamepad", "game", "cli.exec"],
                "bundleHash": sha256_hex(hbc_for["underground"]),
            }
            assets_dir = Path(__file__).parent / "assets" / "underground"
            # Wave 5 audio: 8 RPM engine bands x load/coast,
            # city-ambience menu bed (night-loop music removed
            # from the bundle), passby/shift cues.
            expected_sounds = {
                "cash.wav", "checkpoint.wav", "city-ambience.wav",
                "countdown-go.wav", "countdown.wav", "crash.wav",
                "engine-900.wav", "engine-900-coast.wav",
                "engine-1500.wav", "engine-1500-coast.wav",
                "engine-2200.wav", "engine-2200-coast.wav",
                "engine-3000.wav", "engine-3000-coast.wav",
                "engine-3900.wav", "engine-3900-coast.wav",
                "engine-4800.wav", "engine-4800-coast.wav",
                "engine-5800.wav", "engine-5800-coast.wav",
                "engine-6900.wav", "engine-6900-coast.wav",
                "finish.wav", "horn.wav", "nitro.wav",
                "passby.wav", "shift.wav", "skid.wav",
                "start.wav", "ui.wav",
            }
            sound_assets = {
                f"assets/sounds/{wav.name}": wav.read_bytes()
                for wav in sorted((assets_dir / "sounds").glob("*.wav"))
            }
            found_sounds = {Path(k).name for k in sound_assets}
            if found_sounds != expected_sounds:
                raise SystemExit(
                    f"underground sounds in {assets_dir / 'sounds'}: "
                    f"expected {sorted(expected_sounds)}, found "
                    f"{sorted(found_sounds)} (regenerate with the "
                    f"engine gen_sounds example)")
            for name, data in sound_assets.items():
                if data[:4] != b"RIFF" or data[8:12] != b"WAVE":
                    raise SystemExit(
                        f"underground sound {name} is not a WAV")
            # Procedural glTF models + cooked asset manifest
            # (engine sevyn-cook output; every staged model hash
            # must match the manifest or the build fails loudly).
            asset_manifest = (assets_dir
                              / "asset-manifest.json").read_bytes()
            manifest_doc = json.loads(asset_manifest)
            model_assets = {
                "assets/asset-manifest.json": asset_manifest,
            }
            for entry in manifest_doc["assets"]:
                name = Path(entry["path"]).name
                data = (assets_dir / "models" / name).read_bytes()
                if data[:4] != b"glTF":
                    raise SystemExit(
                        f"underground model {name} is not a GLB")
                if entry["sha256"] != sha256_hex(data):
                    raise SystemExit(
                        f"underground asset-manifest {name} hash "
                        f"mismatch (re-cook with sevyn-cook)")
                model_assets[entry["path"]] = data
            # 88 engine models (56 city/hero + 15 car + 15 wheel
            # + 2 spoiler, incl. Accord EX-L/wheel-4) + 264 Hartford twin
            # streaming cells (LOD0+LOD1)
            # (generate-hartford.py) + ped.glb (county
            # pedestrians) + asset manifest.
            if len(model_assets) != 354:
                raise SystemExit(
                    f"underground models: expected 353 + manifest, "
                    f"found {len(model_assets) - 1} models")
            hartford_json = (assets_dir / "hartford.json").read_bytes()
            hartford_doc = json.loads(hartford_json)
            if "OpenStreetMap" not in hartford_doc["meta"]["attribution"]:
                raise SystemExit(
                    "underground hartford.json missing OSM attribution")
            county_json = (assets_dir
                           / "hartford-county.json").read_bytes()
            county_doc = json.loads(county_json)
            if "OpenStreetMap" not in county_doc["meta"]["attribution"]:
                raise SystemExit(
                    "underground hartford-county.json missing OSM "
                    "attribution")
            write_bundle(out_dir / "underground.sevyn", manifest,
                         hbc_for["underground"],
                         assets={**sound_assets, **model_assets,
                                 "assets/hartford.json": hartford_json,
                                 "assets/hartford-county.json": county_json,
                                 **icon_font_assets(
                                     hbc_for["underground"],
                                     icon_fonts_dir)})
            print("  underground.sevyn (standalone Store app, "
                  "unsigned, system=False, renderer=fabric, "
                  "perms=['gamepad', 'game', 'cli.exec'])")

        if args.hero_hbc:
            # Standalone Store app (2026-12-26): Sevyn Hero
            # 0.2.0 build 2 — archetype AI/feints/parries/poise,
            # root-motion strikes, seamless intro blend, on
            # 0.1.0 build 1 — arena melee proof game (cinematic
            # intro, wave AI) on the current engine pin.
            # Source in v2/apps/src/hero/; original procedural
            # models in v2/apps/assets/hero/. Not in apps.ts;
            # built only when --hero-hbc is passed.
            manifest = {
                "id": "hero",
                "name": "Sevyn Hero",
                "version": "0.10.0",
                "build": 14,
                "entry": "app.hbc",
                "color": "#38bdf8",
                "glyph": "H",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "renderer": "fabric",
                "permissions": ["gamepad", "game"],
                "bundleHash": sha256_hex(hbc_for["hero"]),
            }
            hero_dir = Path(__file__).parent / "assets" / "hero"
            hero_manifest = (hero_dir / "asset-manifest.json").read_bytes()
            hero_doc = json.loads(hero_manifest)
            hero_assets = {"assets/asset-manifest.json": hero_manifest}
            for entry in hero_doc["assets"]:
                name = Path(entry["path"]).name
                data = (hero_dir / name).read_bytes()
                if data[:4] != b"glTF":
                    raise SystemExit(f"hero model {name} is not a GLB")
                if entry["sha256"] != sha256_hex(data):
                    raise SystemExit(
                        f"hero asset-manifest {name} hash mismatch")
                hero_assets[entry["path"]] = data
            if len(hero_assets) != 4:
                raise SystemExit(
                    f"hero models: expected 3 + manifest, "
                    f"found {len(hero_assets) - 1} models")
            write_bundle(out_dir / "hero.sevyn", manifest,
                         hbc_for["hero"],
                         assets={**hero_assets,
                                 **icon_font_assets(hbc_for["hero"],
                                                    icon_fonts_dir)})
            print("  hero.sevyn (standalone Store app, unsigned, "
                  "system=False, renderer=fabric, "
                  "perms=['gamepad', 'game'])")

        if args.radio_hbc:
            # Standalone Store app: Sevyn Radio is not in apps.ts
            # and no radio bundle is baked into the image; built
            # only when --radio-hbc is passed (the Store build).
            # Manifest fields mirror v2/apps/src/radio/manifest.json.
            manifest = {
                "id": "radio",
                "name": "Sevyn Radio",
                # Premium radio-DJ booth: catalog 1.3.1 build 12
                # -> 1.4.0 build 13 (2026-12-22); bump together.
                "version": "1.4.0",
                "build": 14,
                "entry": "app.hbc",
                "color": "#7c3aed",
                "glyph": "R",
                "system": False,
                "protected": False,
                "singleInstance": True,
                "permissions": ["cli.exec", "status.read"],
                "renderer": "fabric",
                "bundleHash": sha256_hex(hbc_for["radio"]),
            }
            write_bundle(out_dir / "radio.sevyn", manifest,
                         hbc_for["radio"],
                         assets=icon_font_assets(hbc_for["radio"],
                                                 icon_fonts_dir))
            print("  radio.sevyn (standalone Store app, unsigned, "
                  "system=False, perms=['cli.exec', 'status.read'], "
                  "renderer=fabric)")

        if test_dir:
            # Crash fixture: the crash bytecode under its own manifest.
            crash_manifest = {
                "id": "crash", "name": "Crash", "version": "1.0.0",
                "entry": "app.hbc", "color": "#ef4444", "glyph": "!",
                "system": False, "protected": False, "permissions": [],
                "bundleHash": sha256_hex(crash_hbc),
            }
            write_bundle(test_dir / "crash.sevyn", crash_manifest, crash_hbc)
            print("  crash.sevyn (test fixture)")
            # Tampered fixture: files' manifest, zeroed hash.
            files = next(a for a in apps if a["id"] == "files")
            tampered = {
                "id": "files", "name": files["name"], "version": "1.0.0",
                "entry": "app.hbc", "color": files["color"],
                "glyph": files["glyph"], "system": False,
                "protected": False, "permissions": ["cli.exec"],
                "bundleHash": "0" * 64,
            }
            write_bundle(test_dir / "tampered.sevyn", tampered, hbc)
            print("  tampered.sevyn (test fixture, bad bundleHash)")
            # Bad-system fixture: system:true, signed with a key the
            # image does NOT trust. The loader must refuse it.
            bad_priv, bad_pub = gen_keypair(tmp)
            badsystem = {
                "id": "terminal", "name": "Terminal", "version": "9.9.9",
                "entry": "app.hbc", "color": "#111827", "glyph": ">",
                "system": True, "protected": True,
                "permissions": ["cli.exec"],
                "bundleHash": sha256_hex(hbc),
            }
            badsystem["signature"] = sign_bundle(
                sign_bin, bad_priv, bad_pub, badsystem, hbc)
            write_bundle(test_dir / "badsystem.sevyn", badsystem, hbc)
            print("  badsystem.sevyn (test fixture, untrusted system)")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    stock = len([a for a in apps if a["id"] != "calls"])
    print(f"wrote {stock} stock bundles to {out_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

