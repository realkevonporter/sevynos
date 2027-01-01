#!/bin/bash
# Integration tests: stub-engine daemon + sevyn-web CLI shim,
# exercising the CONTRACT.md verb surface end to end.
set -u
cd "$(dirname "$0")/.."
BUILD=build
TMP=$(mktemp -d /tmp/sevyn-webd-itest-XXXXXX)
export SEVYN_WEBD_SOCKET="$TMP/webd.sock"
export SEVYN_WEBD_STATE_DIR="$TMP/state"
export SEVYN_WEBD_LOG="$TMP/webd.log"
printf 'WEBD starting\nsevyn-webd: listen bind /x uid 1000: Permission denied\n' >"$SEVYN_WEBD_LOG"
# PWA bundle builder copies the Browser app.hbc; fixture it.
printf 'fake-browser-hbc' >"$TMP/browser.hbc"
export SEVYN_PWA_BROWSER_HBC="$TMP/browser.hbc"
FAIL=0

cleanup() {
  [ -n "${DAEMON_PID:-}" ] && kill "$DAEMON_PID" 2>/dev/null
  rm -rf "$TMP"
}
trap cleanup EXIT

check() { # check <name> <haystack> <needle>
  case "$2" in
    *"$3"*) echo "ok: $1" ;;
    *) echo "FAIL: $1 — expected [$3] in [$2]"; FAIL=1 ;;
  esac
}
check_not() {
  case "$2" in
    *"$3"*) echo "FAIL: $1 — unexpected [$3] in [$2]"; FAIL=1 ;;
    *) echo "ok: $1" ;;
  esac
}
web() { "$BUILD/sevyn-web" "$@"; echo "exit:$?"; }
wait_tabs() { # poll tabs until needle appears (tab state is async)
  for _ in $(seq 1 50); do
    OUT=$(web tabs)
    case "$OUT" in *"$1"*) echo "$OUT"; return 0 ;; esac
    sleep 0.1
  done
  echo "$OUT"
}

# Daemon not running -> exit 3 (shell falls back to mock).
OUT=$(web status)
check "status exit 3 pre-daemon" "$OUT" "exit:3"
check "status daemon-not-running" "$OUT" "daemon-not-running"
check "status down names connect error" "$OUT" "connectError"
check "status down includes log tail" "$OUT" "Permission denied"
OUT=$(web log)
check "web log exit 0 when daemon down" "$OUT" "exit:0"
check "web log shows last lines" "$OUT" "Permission denied"
OUT=$(web log 1)
check_not "web log 1 limits lines" "$OUT" "WEBD starting"

"$BUILD/sevyn-webd-test" --foreground 2>"$TMP/daemon.log" &
DAEMON_PID=$!
for _ in $(seq 1 50); do [ -S "$SEVYN_WEBD_SOCKET" ] && break; sleep 0.1; done

OUT=$(web status)
check "status running" "$OUT" '"running":true'
check "status honest stub engine" "$OUT" '"engine":"stub-test"'
check "status drm unavailable" "$OUT" '"drm":"unavailable"'
check "status persistent-cookies capability" "$OUT" '"persistent-cookies"' 
check "status exit 0" "$OUT" "exit:0"

OUT=$(web bogus-verb)
check "unknown verb exit 2" "$OUT" "exit:2"

OUT=$(web open-tab "https://journal.sevyn.app/article?trackers=1")
check "open-tab returns tab" "$OUT" '"id":"tab-1"'
sleep 0.3
check "tab stderr captured prefixed" "$(cat "$TMP/daemon.log")" "tab tab-1 stderr: sevyn-webd tab tab-1: stub starting"
check "tab exec line captured prefixed" "$(cat "$TMP/daemon.log")" "tab tab-1 stderr: sevyn-webd tab tab-1: exec /proc/self/exe"
OUT=$(wait_tabs '"canGoBack":false')
check "tabs lists tab-1" "$OUT" '"id":"tab-1"'
check "tabs activeId" "$OUT" '"activeId":"tab-1"'

OUT=$(web navigate tab-1 "https://tokrah.app/pwa")
check "navigate" "$OUT" '"url":"https://tokrah.app/pwa"'
OUT=$(wait_tabs '"canGoBack":true')
check "canGoBack after navigate" "$OUT" '"canGoBack":true'

OUT=$(web back tab-1)
check "back exit 0" "$OUT" "exit:0"
OUT=$(wait_tabs 'journal.sevyn.app')
check "back landed" "$OUT" "journal.sevyn.app"
OUT=$(web forward tab-1); check "forward exit 0" "$OUT" "exit:0"
OUT=$(web reload tab-1); check "reload exit 0" "$OUT" "exit:0"
OUT=$(web stop tab-1); check "stop exit 0" "$OUT" "exit:0"

OUT=$(web zoom tab-1 99)
check "zoom clamped daemon-side" "$OUT" '"zoom":3'
OUT=$(web zoom tab-1 1)
check "zoom reset" "$OUT" '"zoom":1'

OUT=$(web tabs)
check "fullscreen state field" "$OUT" '"fullscreen":false'
OUT=$(web exit-fullscreen tab-1)
check "exit-fullscreen exit 0" "$OUT" "exit:0"

OUT=$(web find tab-1 tokrah)
check "find matches" "$OUT" '"matches":1'
OUT=$(web reader tab-1)
check "reader no-article honest error" "$OUT" '"error":"no-article"'
OUT=$(web navigate tab-1 "https://journal.sevyn.app/article")
OUT=$(web reader tab-1)
check "reader article" "$OUT" '"title":"Stub Article"'
OUT=$(web navigate tab-1 "https://tokrah.app/pwa")
OUT=$(web pwa-manifest tab-1)
check "pwa manifest" "$OUT" '"name":"Stub PWA"'
OUT=$(web pwa-install tab-1)
check "pwa-install exit 0" "$OUT" "exit:0"
check "pwa-install bundle id" "$OUT" '"id":"pwa-tokrah-app-'
check "pwa-install bundle name" "$OUT" '"name":"Stub PWA"'
PWA_BUNDLE=$(echo "$OUT" | sed -n 's/.*"path":"\([^"]*\)".*/\1/p')
PWA_ID=$(echo "$OUT" | sed -n 's/.*"id":"\(pwa-[^"]*\)".*/\1/p')
if python3 - "$PWA_BUNDLE" "$PWA_ID" <<'PYEOF'
import json, sys, zipfile, hashlib
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None, "zip crc"
names = z.namelist()
assert names == ["manifest.json", "app.hbc", "assets/icon.png"], names
m = json.loads(z.read("manifest.json"))
assert m["id"] == sys.argv[2], m
assert m["name"] == "Stub PWA" and m["system"] is False
assert m["pwa"]["startUrl"] == "https://tokrah.app/pwa", m["pwa"]
assert m["pwa"]["scope"] == "https://tokrah.app/", m["pwa"]
assert m["iconLight"] == "assets/icon.png"
assert z.read("app.hbc") == b"fake-browser-hbc"
assert m["bundleHash"] == hashlib.sha256(b"fake-browser-hbc").hexdigest()
assert z.read("assets/icon.png")[:8] == b"\x89PNG\r\n\x1a\n"
PYEOF
then echo "ok: pwa bundle contents"; else echo "FAIL: pwa bundle contents"; FAIL=1; fi
OUT=$(web pwa-install tab-1)
check "pwa re-add dedupes same id" "$OUT" "\"id\":\"$PWA_ID\""

# Curated PWA catalog: 6 major apps, all webApp, real bundle install.
OUT=$(web pwa-catalog)
check "pwa-catalog exit 0" "$OUT" "exit:0"
CATALOG_COUNT=$(echo "$OUT" | grep -o '"key":' | wc -l)
check "pwa-catalog lists 6 apps" "$CATALOG_COUNT" "6"
WEBAPP_COUNT=$(echo "$OUT" | grep -o '"webApp":true' | wc -l)
check "pwa-catalog all webApp true" "$WEBAPP_COUNT" "6"
for KEY in office youtube facebook instagram whatsapp x; do
  check "pwa-catalog has $KEY" "$OUT" "\"key\":\"$KEY\""
done
check "pwa-catalog office name" "$OUT" '"name":"Microsoft Office"'
check "pwa-catalog youtube startUrl" "$OUT" '"startUrl":"https://www.youtube.com/?feature=ytca"'
check "pwa-catalog youtube id" "$OUT" '"id":"pwa-www-youtube-com-'
check "pwa-catalog whatsapp host" "$OUT" '"host":"web.whatsapp.com"'
OUT=$(web pwa-catalog-install youtube)
check "pwa-catalog-install exit 0" "$OUT" "exit:0"
check "pwa-catalog-install bundle name" "$OUT" '"name":"YouTube"'
check "pwa-catalog-install bundle startUrl" "$OUT" '"startUrl":"https://www.youtube.com/?feature=ytca"'
CATALOG_BUNDLE=$(echo "$OUT" | sed -n 's/.*"path":"\([^"]*\)".*/\1/p')
CATALOG_ID=$(echo "$OUT" | sed -n 's/.*"id":"\(pwa-[^"]*\)".*/\1/p')
if python3 - "$CATALOG_BUNDLE" "$CATALOG_ID" <<'PYEOF'
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None, "zip crc"
names = z.namelist()
assert names == ["manifest.json", "app.hbc", "assets/icon.png"], names
m = json.loads(z.read("manifest.json"))
assert m["id"] == sys.argv[2], m
assert m["name"] == "YouTube" and m["system"] is False
assert m["pwa"]["startUrl"] == "https://www.youtube.com/?feature=ytca", m["pwa"]
assert m["pwa"]["scope"] == "https://www.youtube.com/", m["pwa"]
assert m["pwa"]["display"] == "minimal-ui", m["pwa"]
assert m["icon"] == "assets/icon.png" and m["iconLight"] == "assets/icon.png"
assert m["color"] == "#ff0000" and m["glyph"] == "Y"
assert z.read("app.hbc") == b"fake-browser-hbc"
assert z.read("assets/icon.png")[:8] == b"\x89PNG\r\n\x1a\n"
assert z.read("assets/icon.png") == open("catalog-icons/youtube.png", "rb").read(), \
    "embedded icon round-trips byte-exact"
PYEOF
then echo "ok: pwa-catalog bundle contents"; else echo "FAIL: pwa-catalog bundle contents"; FAIL=1; fi
OUT=$(web pwa-catalog-install office)
check "pwa-catalog-install office" "$OUT" '"name":"Microsoft Office"'
OUT=$(web pwa-catalog-install nope)
check "pwa-catalog-install unknown key" "$OUT" "unknown-catalog-key"
check "pwa-catalog-install unknown exit 1" "$OUT" "exit:1"

# Private tab: no history, flagged in tabs.
OUT=$(web open-tab --private "https://private.example/secret")
check "private tab flagged" "$OUT" '"private":true'
PRIVATE_ID=$(echo "$OUT" | sed -n 's/.*"id":"\(tab-[0-9]*\)".*/\1/p')
sleep 0.3
OUT=$(web navigate "$PRIVATE_ID" "https://tokrah.app/pwa")
OUT=$(web pwa-install "$PRIVATE_ID")
check "pwa-install private refused" "$OUT" "private-tab"
check "pwa-install private exit 1" "$OUT" "exit:1"
OUT=$(web history)
check "history has public" "$OUT" "tokrah.app"
check_not "history excludes private" "$OUT" "private.example"

# Popup: window.open from a private tab opens ONE new private
# tab (create + policy dedupe), active, no history leak.
OUT=$(web navigate "$PRIVATE_ID" "https://private.example/popup-test")
OUT=$(wait_tabs 'popup.example/oauth')
check "popup tab opened" "$OUT" "popup.example/oauth"
POPUP_COUNT=$(echo "$OUT" | grep -o 'popup.example/oauth' | wc -l)
check "popup deduped to one tab" "$POPUP_COUNT" "1"
POPUP_ID=$(echo "$OUT" | sed -n 's/.*"activeId":"\(tab-[0-9]*\)".*/\1/p')
check "popup tab is active" "$POPUP_ID" "tab-3"
OUT=$(web history)
check_not "popup private history excluded" "$OUT" "popup.example"
OUT=$(web close-tab "$POPUP_ID")
check "close popup tab" "$OUT" '"closed"'

OUT=$(web privacy-report)
check "privacy report shape" "$OUT" '"windowDays":7'
check "privacy counted trackers" "$OUT" '"host":"journal.sevyn.app","blocked":'

OUT=$(web bookmark add "https://tokrah.app" "Tokrah")
check "bookmark add" "$OUT" '"title":"Tokrah"'
BM_ID=$(echo "$OUT" | sed -n 's/.*"id":"\(bm-[0-9]*\)".*/\1/p')
OUT=$(web bookmarks)
check "bookmarks list" "$OUT" "tokrah.app"
OUT=$(web bookmark remove "$BM_ID")
check_not "bookmark removed" "$OUT" "tokrah.app"

OUT=$(web reading add "https://journal.sevyn.app/article")
check "reading add" "$OUT" "journal.sevyn.app"
OUT=$(web reading-list)
check "reading list" "$OUT" '"read":false'

OUT=$(web downloads)
check "downloads empty list" "$OUT" '"downloads":[]'
OUT=$(web download cancel dl-nope)
check "download cancel unknown" "$OUT" "no-such-download"
OUT=$(web extensions)
check "extensions honestly empty" "$OUT" '"extensions":[]'
OUT=$(web extension enable ext-nope)
check "extension unknown error" "$OUT" "no-such-extension"

OUT=$(web permission tokrah.app camera grant)
check "permission grant" "$OUT" '"granted":true'
OUT=$(web permission tokrah.app bogus grant)
check "permission usage exit 2" "$OUT" "exit:2"

OUT=$(web share tab-1)
check "share url" "$OUT" '"url":"https://tokrah.app/pwa"'
OUT=$(web activate tab-1)
check "activate" "$OUT" '"activeId":"tab-1"'
OUT=$(web resize tab-1 1024 700 2)
check "resize host verb" "$OUT" "exit:0"
OUT=$(web input tab-1 '{"kind":"pointer-down","x":5,"y":5,"button":1,"pressCount":1}')
check "input host verb" "$OUT" "exit:0"
OUT=$(web navigate tab-1 "javascript:alert(1)")
check "javascript: refused" "$OUT" "bad-url"
OUT=$(web navigate tab-99 "https://tokrah.app")
check "no such tab" "$OUT" "no-such-tab"

# Frame channel: subscribe, receive SHM frame + fd, release, input.
if "$BUILD/test-frame-client" tab-1; then
  echo "ok: frame channel"
else
  echo "FAIL: frame channel"; FAIL=1
fi

# Crash isolation: kill the private tab process, daemon + other
# tab survive, crashed state is reported, reload respawns.
TAB_PID=$(pgrep -f "tab-process $PRIVATE_ID" | head -1)
if [ -n "$TAB_PID" ]; then
  kill -9 "$TAB_PID"
  OUT=$(wait_tabs '"crashed"')
  check "crashed tab reported" "$OUT" '"crashed"'
  OUT=$(web status)
  check "daemon survives tab crash" "$OUT" '"running":true'
  OUT=$(web navigate "$PRIVATE_ID" "https://tokrah.app/after-crash")
  check "navigate respawns crashed tab" "$OUT" "exit:0"
  check "navigate respawn lands on new url" "$OUT" "after-crash"
  OUT=$(web reload "$PRIVATE_ID")
  check "reload after respawn exit 0" "$OUT" "exit:0"
else
  echo "FAIL: could not find private tab pid"; FAIL=1
fi

# Passkey: stub tab parks a WebAuthn ceremony on a "passkey-test"
# URL; supervisor lists it for the consent prompt and resolves it.
# A spoofed origin ("passkey-spoof") must never be parked.
wait_passkey() {
  for _ in $(seq 1 50); do
    OUT=$(web passkey-requests)
    case "$OUT" in *"$1"*) echo "$OUT"; return 0 ;; esac
    sleep 0.1
  done
  echo "$OUT"
}
OUT=$(web passkey-requests)
check "passkey-requests empty initially" "$OUT" '"requests":[]'
OUT=$(web status)
check "status advertises passkey-webauthn" "$OUT" '"passkey-webauthn"'
OUT=$(web navigate tab-1 "https://auth.example/passkey-test")
OUT=$(wait_passkey 'pk-stub-1')
check "passkey pending listed" "$OUT" '"id":"pk-stub-1"'
check "passkey pending kind" "$OUT" '"kind":"get"'
check "passkey pending origin" "$OUT" '"origin":"https://auth.example"'
OUT=$(web passkey-resolve pk-stub-1 '{"error":"cancelled","name":"NotAllowedError"}')
check "passkey resolve exit 0" "$OUT" "exit:0"
check "passkey resolve empties pending" "$OUT" '"requests":[]'
OUT=$(web navigate tab-1 "https://auth.example/passkey-spoof")
sleep 0.5
OUT=$(web passkey-requests)
check "passkey spoofed origin not parked" "$OUT" '"requests":[]'
OUT=$(web passkey-resolve pk-nope '{}')
check "passkey resolve unknown id" "$OUT" "no-such-passkey-request"
OUT=$(web passkey-resolve pk-stub-1 'not-json')
check "passkey resolve bad json usage" "$OUT" "exit:2"

# File chooser: stub tab asks on a "file-chooser" URL; supervisor
# tracks it, the shell resolves with paths or [] (cancel), and tab
# close clears a pending ask.
wait_chooser() { # poll file-chooser until needle appears
  for _ in $(seq 1 50); do
    OUT=$(web file-chooser)
    case "$OUT" in *"$1"*) echo "$OUT"; return 0 ;; esac
    sleep 0.1
  done
  echo "$OUT"
}
OUT=$(web file-chooser)
check "file-chooser empty initially" "$OUT" '"requests":[]'
printf 'upload-me' >"$TMP/upload.txt"
OUT=$(web navigate tab-1 "https://upload.example/file-chooser")
OUT=$(wait_chooser 'fc-stub-1')
check "file-chooser pending listed" "$OUT" '"id":"fc-stub-1"'
check "file-chooser pending tabId" "$OUT" '"tabId":"tab-1"'
check "file-chooser pending host" "$OUT" '"host":"upload.example"'
check "file-chooser pending multiple" "$OUT" '"multiple":true'
check "file-chooser pending accept" "$OUT" '"accept":["image/*",".pdf"]'
OUT=$(web file-chooser-resolve fc-stub-1 "[\"$TMP/upload.txt\"]")
check "file-chooser resolve exit 0" "$OUT" "exit:0"
check "file-chooser resolve empties pending" "$OUT" '"requests":[]'
OUT=$(web file-chooser)
check "file-chooser empty after resolve" "$OUT" '"requests":[]'
# Cancel path: ask again, resolve with an empty array.
OUT=$(web navigate tab-1 "https://upload.example/file-chooser?again=1")
OUT=$(wait_chooser 'fc-stub-1')
check "file-chooser pending again" "$OUT" '"id":"fc-stub-1"'
OUT=$(web file-chooser-resolve fc-stub-1 '[]')
check "file-chooser cancel exit 0" "$OUT" "exit:0"
check "file-chooser cancel empties pending" "$OUT" '"requests":[]'
OUT=$(web file-chooser-resolve fc-nope '[]')
check "file-chooser resolve unknown id" "$OUT" "no-such-file-chooser"
check "file-chooser resolve unknown exit 1" "$OUT" "exit:1"
OUT=$(web file-chooser-resolve fc-stub-1 'not-json')
check "file-chooser resolve bad json usage" "$OUT" "exit:2"
# Tab close clears its pending ask.
OUT=$(web navigate tab-1 "https://upload.example/file-chooser?close=1")
OUT=$(wait_chooser 'fc-stub-1')
check "file-chooser pending before close" "$OUT" '"id":"fc-stub-1"'
OUT=$(web close-tab tab-1)
check "close tab" "$OUT" '"closed":"tab-1"'
OUT=$(web file-chooser)
check "file-chooser cleared on tab close" "$OUT" '"requests":[]'

OUT=$(web close-tab "$PRIVATE_ID")
check "close private tab" "$OUT" '"closed"'
OUT=$(web tabs)
check "tabs empty after close" "$OUT" '"tabs":[]'
OUT=$(web clear-history)
check "clear history" "$OUT" '"cleared":'

# Per-app tab ownership (GF65 2026-12-29): two PWA windows plus
# Browser share the daemon, never each other's tabs/active tab.
# Opening Facebook must not repoint YouTube/Office.
OUT=$(web open-tab --owner pwa-youtube-test "https://www.youtube.com/")
check "pwa youtube tab owner" "$OUT" '"owner":"pwa-youtube-test"'
YT_ID=$(echo "$OUT" | sed -n 's/.*"id":"\(tab-[0-9]*\)".*/\1/p')
OUT=$(web open-tab --owner pwa-office-test "https://www.office.com/")
OFFICE_ID=$(echo "$OUT" | sed -n 's/.*"id":"\(tab-[0-9]*\)".*/\1/p')
OUT=$(web open-tab --owner pwa-facebook-test "https://www.facebook.com/")
FB_ID=$(echo "$OUT" | sed -n 's/.*"id":"\(tab-[0-9]*\)".*/\1/p')
OUT=$(web tabs --owner pwa-youtube-test)
check "youtube window sees only youtube" "$OUT" 'youtube.com'
check_not "youtube window never sees facebook" "$OUT" 'facebook.com'
check_not "youtube window never sees office" "$OUT" 'office.com'
check "youtube active is its own tab" "$OUT" "\"activeId\":\"$YT_ID\""
OUT=$(web tabs --owner pwa-office-test)
check "office active is its own tab" "$OUT" "\"activeId\":\"$OFFICE_ID\""
check_not "office window never sees facebook" "$OUT" 'facebook.com'
OUT=$(web tabs --owner browser)
check "browser window sees no pwa tabs" "$OUT" '"tabs":[]'
OUT=$(web activate "$FB_ID")
OUT=$(web tabs --owner pwa-youtube-test)
check "activating facebook leaves youtube active" "$OUT" "\"activeId\":\"$YT_ID\""
OUT=$(web open-tab --owner 'bad owner!' "https://example.com/")
check "invalid owner rejected" "$OUT" "exit:2"
OUT=$(web close-tab "$YT_ID"); OUT=$(web close-tab "$OFFICE_ID")
OUT=$(web close-tab "$FB_ID")
OUT=$(web tabs)
check "owner tabs cleaned up" "$OUT" '"tabs":[]'
sleep 0.3
check "youtube persistent profile per-owner" "$(cat "$TMP/daemon.log")" "persistent profile owner=pwa-youtube-test data=$SEVYN_WEBD_STATE_DIR/profiles/pwa-youtube-test/profile cookies=$SEVYN_WEBD_STATE_DIR/profiles/pwa-youtube-test/profile/cookies.sqlite"
check "office persistent profile per-owner" "$(cat "$TMP/daemon.log")" "persistent profile owner=pwa-office-test"
check "browser legacy profile" "$(cat "$TMP/daemon.log")" "persistent profile owner=browser data=$SEVYN_WEBD_STATE_DIR/profile cookies=$SEVYN_WEBD_STATE_DIR/profile/cookies.sqlite"

# Exec-failure diagnosis (round 4 silent 127): a tab whose execv
# fails must log errno verbatim (prefixed) and exit 125, distinct
# from orphan 124 and loader 127 — never silent.
kill "$DAEMON_PID" 2>/dev/null; wait "$DAEMON_PID" 2>/dev/null
SEVYN_WEBD_TAB_EXE=/nonexistent/sevyn-webd-tab \
  "$BUILD/sevyn-webd-test" --foreground 2>"$TMP/daemon-execfail.log" &
DAEMON_PID=$!
for _ in $(seq 1 50); do [ -S "$SEVYN_WEBD_SOCKET" ] && break; sleep 0.1; done
OUT=$(web open-tab "https://tokrah.app/exec-fail")
OUT=$(wait_tabs 'tab process exited (125)')
check "exec failure exits 125" "$OUT" 'tab process exited (125)'
sleep 0.2
check "exec failure errno logged prefixed" "$(cat "$TMP/daemon-execfail.log")" "stderr: sevyn-webd tab tab-1: execv /nonexistent/sevyn-webd-tab failed errno=2 (No such file or directory), exiting 125"
kill "$DAEMON_PID" 2>/dev/null; wait "$DAEMON_PID" 2>/dev/null
"$BUILD/sevyn-webd-test" --foreground 2>"$TMP/daemon.log" &
DAEMON_PID=$!
for _ in $(seq 1 50); do [ -S "$SEVYN_WEBD_SOCKET" ] && break; sleep 0.1; done

# Privilege-drop socket regression (GF65 2026-12-19): webd drops
# to sevyn-web before bind, so its socket must live in a directory
# that user owns — /run itself is root-owned and bind fails EACCES,
# leaving the shell on the fixture page. Prove the dropped daemon
# binds in its own dir and the CLI handshake answers.
if [ "$(id -u)" = 0 ] && id nobody >/dev/null 2>&1; then
  kill "$DAEMON_PID" 2>/dev/null; wait "$DAEMON_PID" 2>/dev/null
  chmod 0755 "$TMP"
  mkdir -p "$TMP/sockdir" "$TMP/state2"
  # Image-like /run layout (GF65 2026-12-20): socket dir stays
  # ROOT-owned 0755 — dropped-user bind there failed EACCES on
  # device despite chown re-asserts. Daemon must bind as root,
  # chown the socket to the drop user, then drop before listen.
  chown nobody:nogroup "$TMP/state2"
  chmod 0755 "$TMP/sockdir"
  SEVYN_WEBD_SOCKET="$TMP/sockdir/webd.sock" SEVYN_WEBD_STATE_DIR="$TMP/state2" \
    "$BUILD/sevyn-webd-test" --user nobody --foreground 2>"$TMP/daemon2.log" &
  DAEMON_PID=$!
  for _ in $(seq 1 50); do [ -S "$TMP/sockdir/webd.sock" ] && break; sleep 0.1; done
  OUT=$(SEVYN_WEBD_SOCKET="$TMP/sockdir/webd.sock" web status)
  check "dropped-user daemon answers status" "$OUT" '"running":true'
  check "dropped-user socket owned by nobody" "$(stat -c %U "$TMP/sockdir/webd.sock" 2>/dev/null)" "nobody"
fi

if [ "$FAIL" != 0 ]; then
  echo "--- daemon log ---"; cat "$TMP/daemon.log"
  echo "integration: FAILURES"
  exit 1
fi
echo "integration: all passed"
