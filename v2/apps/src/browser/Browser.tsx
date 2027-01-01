// Sevyn Browser — Safari-like Fabric RN shell (Kevon approved
// 2026-12-12; scope ../../SCOPE.md, mockup sevyn-browser-mockup).
//
// No embedding: the page surface is a native texture inside this
// window (sevyn-webd + WPE WebKit, DMA-BUF via Genesis — CONTRACT.md),
// presented by the SevynWebView native component ("sevyn-web-view")
// keyed by tab id. If the daemon does not answer at boot the shell
// shows an honest engine-down error with retry; mock-webd.ts fixture
// pages run only under the explicit browserEnginePreview dev setting.
//
// Surfaces: sidebar (Bookmarks / Reading List / Privacy), toolbar
// above tab strip (2026-12-07 revision, kept), unified address/search
// pill, Start Page (Favorites / Reading List / Privacy Report),
// Reader (A−/A+), Privacy Report, private tabs, PWA Add to Dock,
// file-upload picker (webd file-chooser, also in PWA windows),
// passkey consent prompt (WebAuthn via webd + `sevyn passkey`),
// extensions panel (per-site grants), downloads, find-in-page, zoom,
// history. Privacy copy is plain and daemon-backed: tracker blocking
// on, no third-party cookies, private tabs leave nothing behind, no
// Widevine (Netflix-class DRM won't play — stated, not discovered).

import * as React from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  acceptMatches,
  downloadLabel,
  faviconColor,
  hostOf,
  isBlankUrl,
  pillLabel,
  readerFontSize,
  resolveAddressInput,
  shortTitle,
  zoomStep,
} from "./browser-lib";
import type { PrivacyReport, TabState } from "./browser-lib";
import { chooseEngine, CliWebdClient, quoteArg } from "./webd";
import type {
  Bookmark,
  Download,
  Extension,
  FileChooserRequest,
  HistoryEntry,
  PageContent,
  PasskeyRequest,
  PwaManifest,
  ReaderArticle,
  ReadingItem,
  WebdClient,
} from "./webd";
import { MockWebd } from "./mock-webd";
import { SevynWebView } from "sevyn-web-view";
import { paletteFor } from "./theme";
import { action, declareActions, param, ActionError } from "@sevynos/agent";
import type { Palette } from "./theme";
import { VectorIcon, VectorIconMCI } from "./vector-icon";
import {
  WindowButtons,
  startWindowDrag,
  useWindowHeader,
} from "../window-buttons";

declare const Sevyn: {
  exec(cmdline: string): string;
  execAsync(cmdline: string): Promise<string>;
  log(msg: string): void;
  appId?: string;
  appName?: string;
  // False when the manifest header opt-out was honored: Falcon
  // draws its own traffic lights and drags by its toolbar.
  windowHeader?: boolean;
  openFile?: string;
  onAppEvent?: (fn: (line: string) => void) => void;
  clipboardWrite?: (text: string) => void;
  fullscreenApp?: () => boolean;
  unfullscreenApp?: () => boolean;
  onWindowState?: (fn: (ev: { fullscreen: boolean }) => void) => void;
};

type Panel = "none" | "privacy" | "extensions" | "downloads" | "history" | "find";

// Typed actions (A3): the component registers its own navigate /
// closeTab here each render — an agent invoke runs the exact code
// the address pill and tab strip run. close_tab is sensitive, not
// routine: closing a tab can lose a half-filled form or a playing
// video, so it asks first; it is not destructive (history keeps
// the page reachable).
interface BrowserAgentBridge {
  openUrl(url: string): Promise<Record<string, unknown>>;
  searchWeb(query: string): Promise<Record<string, unknown>>;
  closeTab(tabId?: string): Promise<Record<string, unknown>>;
  state(): Record<string, unknown>;
}
let browserAgentBridge: BrowserAgentBridge | null = null;

function browserBridge(): BrowserAgentBridge {
  if (browserAgentBridge === null) {
    throw new ActionError("not_ready", "Falcon is still starting up.");
  }
  return browserAgentBridge;
}

declareActions({
  description: "Falcon — open pages, search the web, manage tabs.",
  state: () =>
    browserAgentBridge !== null ? browserAgentBridge.state() : { tabs: [], activeTabId: null },
  actions: [
    action("open_url", {
      description: "Open a web page in the active tab",
      risk: "routine",
      foreground: true,
      params: {
        url: param.string({ required: true, maxLength: 2048, describe: "The address to open" }),
      },
      run: ({ url }) => browserBridge().openUrl(String(url)),
    }),
    action("search_web", {
      description: "Search the web",
      risk: "routine",
      foreground: true,
      params: {
        query: param.string({ required: true, maxLength: 500, describe: "What to search for" }),
      },
      run: ({ query }) => browserBridge().searchWeb(String(query)),
    }),
    action("close_tab", {
      description: "Close a browser tab",
      risk: "sensitive",
      params: {
        tabId: param.string({ maxLength: 128, describe: "Tab to close; defaults to the active tab" }),
      },
      run: ({ tabId }) =>
        browserBridge().closeTab(
          typeof tabId === "string" && tabId !== "" ? tabId : undefined,
        ),
    }),
  ],
});

const FAVORITES = [
  { name: "Tokrah", url: "https://tokrah.app", letter: "T", bg: "#5B5BD6" },
  {
    name: "The Sevyn Journal",
    url: "https://journal.sevyn.app",
    letter: "J",
    bg: "#0e7490",
  },
  { name: "Sevyn Store", url: "https://store.sevynos.org", letter: "S", bg: "#047857" },
  { name: "Sevyn", url: "https://sevyn.app/blog", letter: "S", bg: "#6d28d9" },
];

function readMode(): "light" | "dark" {
  try {
    const raw = Sevyn.exec("sevyn settings get mode");
    return raw.includes("light") ? "light" : "dark";
  } catch {
    return "dark";
  }
}

// Toolbar glyph labels -> vector icons (A−/A+ stay text: they
// are the reader font-size labels). Sidebar toggle is MCI's
// page-layout-sidebar-left; the rest are Ionicons.
const CHROME_ICONS: Record<string, { name: string; mci?: boolean }> = {
  "▤": { name: "page-layout-sidebar-left", mci: true },
  "‹": { name: "chevron-back" },
  "›": { name: "chevron-forward" },
  "↻": { name: "refresh" },
  "↗": { name: "share-outline" },
  "＋": { name: "add" },
  "◐": { name: "contrast-outline" },
  "×": { name: "close" },
};

function ChromeButton(props: {
  label: string;
  onPress: () => void;
  dim?: boolean;
  size?: number;
  p: Palette;
}): React.ReactElement {
  const [pressed, setPressed] = React.useState(false);
  const { p } = props;
  return (
    <Pressable
      onPress={props.onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={{
        width: 32,
        height: 32,
        borderRadius: 8,
        justifyContent: "center",
        alignItems: "center",
        backgroundColor: pressed && !props.dim ? p.hover : "transparent",
        opacity: pressed && !props.dim ? 0.85 : 1,
      }}
    >
      {CHROME_ICONS[props.label] !== undefined ? (
        CHROME_ICONS[props.label].mci ? (
          <VectorIconMCI
            name={CHROME_ICONS[props.label].name}
            size={props.size ?? 17}
            color={props.dim ? p.textMuted : p.textSecondary}
          />
        ) : (
          <VectorIcon
            name={CHROME_ICONS[props.label].name}
            size={props.size ?? 17}
            color={props.dim ? p.textMuted : p.textSecondary}
          />
        )
      ) : (
        <Text
          style={{
            fontSize: props.size ?? 17,
            color: props.dim ? p.textMuted : p.textSecondary,
          }}
        >
          {props.label}
        </Text>
      )}
    </Pressable>
  );
}

// --- File-upload picker --------------------------------------------
//
// A page's <input type=file> parks in webd as a FileChooserRequest;
// this sheet is how the user answers it (Office upload, attaching a
// photo to Facebook, …). Browsing is rooted at /data — the user's
// files — with the usual shortcuts; listings come from
// `sevyn files list` parsed exactly like Files.tsx (type char +
// name, dotfiles hidden). Files the page's accept list rejects are
// hidden with an honest count, never silently. Single-select: a
// tap chooses. Multiple: checkboxes + Choose (n), selections kept
// across folders. Cancel resolves [] — the page is told "no file",
// which is what a cancelled picker means on every platform. A
// failed resolve keeps the sheet up with the real error.

const CHOOSER_PLACES: { label: string; path: string }[] = [
  { label: "Home", path: "/data" },
  { label: "Downloads", path: "/data/Downloads" },
  { label: "Documents", path: "/data/Documents" },
  { label: "Pictures", path: "/data/Pictures" },
];

function joinChooserPath(dir: string, name: string): string {
  return dir === "/" ? "/" + name : dir + "/" + name;
}

function FileChooserSheet(props: {
  request: FileChooserRequest;
  p: Palette;
  onResolve: (paths: string[]) => Promise<void>;
}): React.ReactElement {
  const { request, p } = props;
  const [path, setPath] = React.useState("/data");
  const [entries, setEntries] = React.useState<{ type: string; name: string }[]>(
    [],
  );
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const raw = await Sevyn.execAsync(
          "sevyn files list " + quoteArg(path),
        );
        if (cancelled) return;
        const nl = raw.indexOf("\n");
        const code = nl < 0 ? -1 : parseInt(raw.slice(0, nl), 10);
        const out = nl < 0 ? raw : raw.slice(nl + 1);
        if (code !== 0) {
          setEntries([]);
          setError(out.trim() || "Could not list " + path);
          return;
        }
        const list: { type: string; name: string }[] = [];
        for (const line of out.split("\n")) {
          if (!line) continue;
          const type = line[0];
          const name = line.slice(2);
          if (name.startsWith(".")) continue; // dotfiles stay hidden
          if (type === "d" || type === "f" || type === "l")
            list.push({ type, name });
        }
        list.sort((a, b) =>
          a.type === "d" && b.type !== "d"
            ? -1
            : a.type !== "d" && b.type === "d"
              ? 1
              : a.name.localeCompare(b.name),
        );
        setEntries(list);
        setError(null);
      } catch (e) {
        if (!cancelled)
          setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path]);

  async function resolve(paths: string[]): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await props.onResolve(paths);
      // Success unmounts the sheet (parent drops the request);
      // nothing to reset here.
    } catch (e) {
      Sevyn.log("BROWSER file-chooser resolve failed err=" + String(e));
      setError(
        "Couldn't send that to " +
          request.host +
          " — " +
          (e instanceof Error ? e.message : String(e)),
      );
      setBusy(false);
    }
  }

  const dirs = entries.filter((e) => e.type === "d");
  const files = entries.filter((e) => e.type !== "d");
  const shownFiles = files.filter((e) => acceptMatches(e.name, request.accept));
  const hiddenCount = files.length - shownFiles.length;
  const acceptLabel =
    request.accept.length > 0 ? request.accept.join(", ") : null;

  const chip = (label: string, target: string) => (
    <Pressable
      key={target}
      disabled={busy}
      onPress={() => setPath(target)}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 14,
        marginRight: 8,
        backgroundColor: path === target ? p.accent : p.hover,
      }}
    >
      <Text
        style={{
          fontSize: 13,
          fontWeight: "600",
          color: path === target ? p.onAccent : p.textSecondary,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );

  const row = (
    key: string,
    icon: string,
    label: string,
    onPress: () => void,
    trailing?: React.ReactNode,
  ) => (
    <Pressable
      key={key}
      disabled={busy}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingVertical: 8,
        paddingHorizontal: 8,
        borderRadius: 8,
      }}
    >
      <VectorIcon
        name={icon}
        size={19}
        color={p.textSecondary}
        style={{ marginRight: 10 }}
      />
      <Text
        style={{ flex: 1, fontSize: 14, color: p.textPrimary }}
        numberOfLines={1}
      >
        {label}
      </Text>
      {trailing}
    </Pressable>
  );

  return (
    <View
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: "rgba(0,0,0,0.45)",
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <View
        style={{
          width: 520,
          backgroundColor: p.card,
          borderColor: p.border,
          borderWidth: 1,
          borderRadius: 16,
          padding: 22,
        }}
      >
        <Text style={{ fontSize: 19, fontWeight: "700", color: p.textPrimary }}>
          {request.host} wants to upload
        </Text>
        <Text
          style={{
            fontSize: 14,
            color: p.textSecondary,
            marginTop: 8,
            lineHeight: 20,
          }}
        >
          {request.multiple
            ? "Choose the files to upload to " + request.host + "."
            : "Choose a file to upload to " + request.host + "."}{" "}
          Nothing is sent until you choose.
          {acceptLabel ? " This site accepts: " + acceptLabel + "." : ""}
        </Text>
        <View style={{ flexDirection: "row", marginTop: 14 }}>
          {CHOOSER_PLACES.map((place) => chip(place.label, place.path))}
        </View>
        <Text
          style={{ fontSize: 12, color: p.textMuted, marginTop: 10 }}
          numberOfLines={1}
        >
          {path}
        </Text>
        <ScrollView style={{ height: 300, marginTop: 6 }}>
          {path !== "/data"
            ? row("up", "arrow-up-outline", "..", () =>
                setPath(path.slice(0, path.lastIndexOf("/")) || "/data"),
              )
            : null}
          {dirs.map((e) =>
            row("d:" + e.name, "folder-outline", e.name, () =>
              setPath(joinChooserPath(path, e.name)),
            ),
          )}
          {shownFiles.map((e) => {
            const full = joinChooserPath(path, e.name);
            const isSelected = selected.includes(full);
            return row(
              "f:" + e.name,
              "document-outline",
              e.name,
              () => {
                if (!request.multiple) void resolve([full]);
                else
                  setSelected(
                    isSelected
                      ? selected.filter((s) => s !== full)
                      : [...selected, full],
                  );
              },
              request.multiple ? (
                <VectorIcon
                  name={isSelected ? "checkmark-circle" : "ellipse-outline"}
                  size={20}
                  color={isSelected ? p.accentText : p.textMuted}
                />
              ) : undefined,
            );
          })}
          {loading ? (
            <Text style={{ fontSize: 13, color: p.textMuted, padding: 8 }}>
              Loading…
            </Text>
          ) : dirs.length === 0 && shownFiles.length === 0 ? (
            <Text style={{ fontSize: 13, color: p.textMuted, padding: 8 }}>
              {files.length === 0
                ? "No files here."
                : "No files here match what this site accepts."}
            </Text>
          ) : null}
        </ScrollView>
        {hiddenCount > 0 ? (
          <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 8 }}>
            {hiddenCount} {hiddenCount === 1 ? "file" : "files"} hidden —{" "}
            {request.host} doesn&apos;t accept{" "}
            {hiddenCount === 1 ? "that type" : "those types"}.
          </Text>
        ) : null}
        {error ? (
          <Text
            style={{
              fontSize: 13,
              color: "#e5484d",
              marginTop: 12,
              lineHeight: 18,
            }}
          >
            {error}
          </Text>
        ) : null}
        <View
          style={{ flexDirection: "row", justifyContent: "flex-end", marginTop: 18 }}
        >
          <Pressable
            disabled={busy}
            onPress={() => void resolve([])}
            style={{
              paddingHorizontal: 16,
              paddingVertical: 9,
              borderRadius: 9,
              marginRight: 8,
            }}
          >
            <Text style={{ fontSize: 14, color: p.textSecondary }}>Cancel</Text>
          </Pressable>
          {request.multiple ? (
            <Pressable
              disabled={busy || selected.length === 0}
              onPress={() => void resolve(selected)}
              style={{
                paddingHorizontal: 16,
                paddingVertical: 9,
                borderRadius: 9,
                backgroundColor: p.accent,
                opacity: busy || selected.length === 0 ? 0.6 : 1,
              }}
            >
              <Text style={{ fontSize: 14, fontWeight: "600", color: p.onAccent }}>
                {busy ? "Uploading…" : "Choose (" + selected.length + ")"}
              </Text>
            </Pressable>
          ) : busy ? (
            <Text
              style={{
                fontSize: 14,
                color: p.textMuted,
                paddingHorizontal: 16,
                paddingVertical: 9,
              }}
            >
              Uploading…
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}

// --- Passkey consent -------------------------------------------------
//
// A page's navigator.credentials.create/get parks in webd as a
// PasskeyRequest; this sheet is the consent prompt + user
// verification. Nothing is signed until the user enters the device
// passcode and taps Continue: the ceremony runs in `sevyn passkey
// create|get` (the platform authenticator — ES256, attestation
// "none", key encrypted under the passcode), never in the tab.
// Cancel answers the page NotAllowedError, which is what a
// dismissed passkey prompt means everywhere. A wrong passcode
// keeps the sheet up for another try and tells the page nothing.
// USB security keys are not supported on this device — stated in
// the sheet, not discovered mid-sign-in.

// base64url of a UTF-8 string, no btoa dependency (Hermes).
function b64urlUtf8(text: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.codePointAt(i) ?? 0;
    if (cp > 0xffff) i++;
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000)
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
  }
  const tbl = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const v =
      (bytes[i] << 16) |
      ((bytes[i + 1] ?? 0) << 8) |
      (bytes[i + 2] ?? 0);
    out += tbl[(v >> 18) & 63] + tbl[(v >> 12) & 63];
    if (i + 1 < bytes.length) out += tbl[(v >> 6) & 63];
    if (i + 2 < bytes.length) out += tbl[v & 63];
  }
  return out;
}

function PasskeySheet(props: {
  request: PasskeyRequest;
  p: Palette;
  onResolve: (resultJson: string) => Promise<void>;
}): React.ReactElement {
  const { request, p } = props;
  const [passcode, setPasscode] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const host = hostOf(request.request.origin) || request.request.rpId;
  const site =
    request.request.rpName && request.request.rpName !== host
      ? request.request.rpName + " (" + host + ")"
      : host;
  const creating = request.kind === "create";
  const account =
    request.request.userDisplayName || request.request.userName || null;

  async function cancel(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await props.onResolve(
        JSON.stringify({
          error: "cancelled by user",
          name: "NotAllowedError",
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  async function confirm(): Promise<void> {
    if (busy || passcode.length !== 6) return;
    setBusy(true);
    setError(null);
    try {
      const raw = await Sevyn.execAsync(
        "sevyn passkey " +
          request.kind +
          " " +
          quoteArg(passcode) +
          " " +
          quoteArg(b64urlUtf8(JSON.stringify(request.request))),
      );
      setPasscode("");
      const nl = raw.indexOf("\n");
      const code = nl < 0 ? -1 : parseInt(raw.slice(0, nl), 10);
      const out = (nl < 0 ? raw : raw.slice(nl + 1)).trim();
      let parsed: { error?: string; name?: string } | null = null;
      try {
        parsed = JSON.parse(out) as { error?: string; name?: string };
      } catch {
        parsed = null;
      }
      if (code === 0 && parsed && !parsed.error) {
        Sevyn.log("BROWSER passkey " + request.kind + " " + host + " ok");
        await props.onResolve(out);
        return;
      }
      const reason =
        parsed?.error || out || "passkey ceremony failed (" + code + ")";
      Sevyn.log(
        "BROWSER passkey " + request.kind + " " + host + " failed: " + reason,
      );
      if (parsed?.name === "NotAllowedError" && /passcode/i.test(reason)) {
        // Wrong passcode: keep the sheet up, page hears nothing yet.
        setError("Incorrect passcode. Try again.");
        setBusy(false);
        return;
      }
      // Any other failure is the ceremony's real answer — hand it
      // to the page as the DOMException it names.
      await props.onResolve(
        parsed && parsed.error
          ? out
          : JSON.stringify({ error: reason, name: "UnknownError" }),
      );
    } catch (e) {
      setPasscode("");
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <View
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: "rgba(0,0,0,0.45)",
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <View
        style={{
          width: 440,
          backgroundColor: p.card,
          borderColor: p.border,
          borderWidth: 1,
          borderRadius: 16,
          padding: 22,
        }}
      >
        <Text style={{ fontSize: 19, fontWeight: "700", color: p.textPrimary }}>
          {creating ? "Create a passkey for " : "Sign in to "}
          {site}
          {creating ? "?" : " with your passkey?"}
        </Text>
        <Text
          style={{
            fontSize: 14,
            color: p.textSecondary,
            marginTop: 8,
            lineHeight: 20,
          }}
        >
          {creating
            ? "The passkey is created on this device" +
              (account ? " for " + account : "") +
              " and never leaves it. " +
              host +
              " gets a public key it can use to recognize you — no " +
              "password to type or leak."
            : host +
              " is asking this device to prove it's you. Nothing " +
              "is sent until you enter your passcode."}{" "}
          USB security keys aren&apos;t supported on this device.
        </Text>
        <Text
          style={{ fontSize: 13, color: p.textMuted, marginTop: 16 }}
        >
          Device passcode
        </Text>
        <TextInput
          value={passcode}
          onChangeText={(t) => setPasscode(t.replace(/[^0-9]/g, "").slice(0, 6))}
          secureTextEntry
          placeholder="6 digits"
          placeholderTextColor={p.textMuted}
          style={{
            fontSize: 17,
            color: p.textPrimary,
            backgroundColor: p.hover,
            borderColor: p.border,
            borderWidth: 1,
            borderRadius: 10,
            paddingHorizontal: 14,
            paddingVertical: 10,
            marginTop: 6,
          }}
        />
        {error ? (
          <Text
            style={{
              fontSize: 13,
              color: "#e5484d",
              marginTop: 12,
              lineHeight: 18,
            }}
          >
            {error}
          </Text>
        ) : null}
        <View
          style={{ flexDirection: "row", justifyContent: "flex-end", marginTop: 18 }}
        >
          <Pressable
            disabled={busy}
            onPress={() => void cancel()}
            style={{
              paddingHorizontal: 16,
              paddingVertical: 9,
              borderRadius: 9,
              marginRight: 8,
            }}
          >
            <Text style={{ fontSize: 14, color: p.textSecondary }}>Cancel</Text>
          </Pressable>
          <Pressable
            disabled={busy || passcode.length !== 6}
            onPress={() => void confirm()}
            style={{
              paddingHorizontal: 16,
              paddingVertical: 9,
              borderRadius: 9,
              backgroundColor: p.accent,
              opacity: busy || passcode.length !== 6 ? 0.6 : 1,
            }}
          >
            <Text style={{ fontSize: 14, fontWeight: "600", color: p.onAccent }}>
              {busy ? "Working…" : creating ? "Create passkey" : "Sign in"}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

export function Browser(): React.ReactElement {
  const [mode] = React.useState<"light" | "dark">(readMode);
  const p: Palette = paletteFor(mode);
  const clientRef = React.useRef<WebdClient | null>(null);
  const [engine, setEngine] =
    React.useState<"mock" | "wpe" | "down" | "starting">("starting");
  const [tabs, setTabs] = React.useState<TabState[]>([]);
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const [address, setAddress] = React.useState("");
  const [editing, setEditing] = React.useState(false);
  const [content, setContent] = React.useState<PageContent | null>(null);
  const [panel, setPanel] = React.useState<Panel>("none");
  const [reader, setReader] = React.useState<ReaderArticle | null>(null);
  const [readerStep, setReaderStep] = React.useState(0);
  const [report, setReport] = React.useState<PrivacyReport | null>(null);
  const [bookmarks, setBookmarks] = React.useState<Bookmark[]>([]);
  const [reading, setReading] = React.useState<ReadingItem[]>([]);
  const [downloads, setDownloads] = React.useState<Download[]>([]);
  const [extensions, setExtensions] = React.useState<Extension[]>([]);
  const [history, setHistory] = React.useState<HistoryEntry[]>([]);
  const [choosers, setChoosers] = React.useState<FileChooserRequest[]>([]);
  const [passkeys, setPasskeys] = React.useState<PasskeyRequest[]>([]);
  const [pwa, setPwa] = React.useState<PwaManifest | null>(null);
  const [pwaBusy, setPwaBusy] = React.useState(false);
  const [pwaError, setPwaError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [findText, setFindText] = React.useState("");
  const [findResult, setFindResult] = React.useState<{
    matches: number;
    active: number;
  } | null>(null);
  // A PWA window (Add to Dock) is this same Browser bundle under a
  // pwa-* app id: standalone means its own tabs (owner-scoped in
  // webd — never another window's), no sidebar, no nested Add to
  // Dock, and no Browser chrome at all: no address pill, no tab
  // strip, no status bar. The page fills the window like a
  // native app (Kevon, GF65 2026-12-29); headerless (the PWA
  // manifest opts out like Falcon's), a slim title bar with the
  // traffic lights sits above the page.
  const ownerId =
    typeof Sevyn !== "undefined" &&
    typeof Sevyn.appId === "string" &&
    Sevyn.appId !== ""
      ? Sevyn.appId
      : "browser";
  const isPwaWindow = ownerId.startsWith("pwa-");
  const [sidebar, setSidebar] = React.useState(!isPwaWindow);
  // Headerless window (manifest window.header=false, honored by
  // the compositor): the toolbar carries the traffic lights and
  // is the drag area. When the compositor kept its header, the
  // controls stay hidden — never duplicated.
  const windowHeader = useWindowHeader();
  const dragWindow = windowHeader ? undefined : startWindowDrag;
  const findSeqRef = React.useRef(0);
  // A launch path delivered before the engine/tab is ready
  // (fresh launch to a captive-portal sign-in page): held until
  // there is an active tab to navigate.
  const pendingLaunchRef = React.useRef<string | null>(null);
  const findTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  const active = tabs.find((t) => t.id === activeId) ?? tabs[0] ?? null;
  const isPrivate = !!active?.private;
  const showStart = !active || isBlankUrl(active.url);

  const flash = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 2600);
  };

  const refreshChrome = React.useCallback(async (c: WebdClient) => {
    const [bm, rl, rp, dl, ex] = await Promise.all([
      c.bookmarks(),
      c.readingList(),
      c.privacyReport(),
      c.downloads(),
      c.extensions(),
    ]);
    setBookmarks(bm);
    setReading(rl);
    setReport(rp);
    setDownloads(dl);
    setExtensions(ex);
  }, []);

  const syncTabs = React.useCallback(async (c: WebdClient, focusId?: string) => {
    const { tabs: list, activeId: aid } = await c.tabs();
    setTabs(list);
    const focus = focusId ?? aid ?? list[0]?.id ?? null;
    setActiveId(focus);
    Sevyn.log("BROWSER tabs " + list.length);
    Sevyn.log("BROWSER private " + list.filter((t) => t.private).length);
    const tab = list.find((t) => t.id === focus) ?? null;
    setContent(tab && !isBlankUrl(tab.url) ? await c.pageContent(tab.id) : null);
    return tab;
  }, []);

  // Boot: real daemon, retrying briefly for start order. Fixture
  // pages are dev-only (browserEnginePreview setting); a silent
  // daemon in production is an honest error, never a fake page.
  const boot = React.useCallback(async () => {
    setEngine("starting");
    const cli = new CliWebdClient(ownerId);
    let running = false;
    let caps: string[] = [];
    for (let attempt = 0; attempt < 20 && !running; attempt++) {
      const st = await cli
        .status()
        .catch(() => ({
          running: false,
          version: "",
          drm: "",
          capabilities: [] as string[],
        }));
      running = st.running;
      caps = st.capabilities;
      if (!running) await new Promise((r) => setTimeout(r, 500));
    }
    // Stale-daemon handshake (GF65 2026-12-29 round 2): a webd
    // started before the update ignores --owner and mirrors
    // every window. Restart it once; init respawns the on-disk
    // binary. The client's own-tab guard covers the gap either
    // way, so a failed restart degrades, never mirrors.
    if (
      running &&
      !(
        caps.includes("owner-tabs") &&
        caps.includes("falcon-ua") &&
        caps.includes("persistent-cookies") &&
        caps.includes("passkey-webauthn")
      )
    ) {
      Sevyn.log(
        "BROWSER stale webd, restarting for owner-tabs/falcon-ua/persistent-cookies/passkey-webauthn",
      );
      await cli.restartDaemon().catch(() => {});
      for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise((r) => setTimeout(r, 500));
        const st = await cli.status().catch(() => null);
        if (
          st?.running &&
          st.capabilities.includes("owner-tabs") &&
          st.capabilities.includes("falcon-ua") &&
          st.capabilities.includes("persistent-cookies")
        )
          break;
      }
    }
    let devPreview = false;
    try {
      devPreview = Sevyn.exec("sevyn settings get browserEnginePreview").includes(
        "true",
      );
    } catch {}
    const choice = chooseEngine(running, devPreview);
    Sevyn.log("BROWSER engine " + choice);
    if (choice === "down") {
      clientRef.current = null;
      setEngine("down");
      return;
    }
    const client: WebdClient =
      choice === "wpe" ? cli : new MockWebd(ownerId);
    clientRef.current = client;
    setEngine(client.engine);
    const existing = await client.tabs();
    if (existing.tabs.length === 0) await client.openTab("sevyn://start");
    await syncTabs(client);
    await refreshChrome(client);
  }, [refreshChrome, syncTabs, ownerId]);

  React.useEffect(() => {
    void boot();
  }, [boot]);

  const client = () => clientRef.current as WebdClient;

  // Live tab state: poll so loading, progress, title and load
  // errors reach the chrome — and so tabs opened/closed outside
  // this window surface here (the Sevyn ID sign-in flow opens a
  // private auth tab via `sevyn web open-tab --private` and
  // closes it on capture/cancel; a Browser sitting on the Start
  // Page must still show that tab, and must not strand on a
  // closed one). Each poll is a CLI exec + a potential
  // re-render, so: fast (300 ms) only while the page is actually
  // loading, 600 ms settled, never overlapping, and state is
  // only set when the tab list actually changed.
  const pollStateRef = React.useRef<{
    inFlight: boolean;
    lastJson: string;
    chooserJson: string;
    passkeyJson: string;
    hadTabs: boolean;
  }>({
    inFlight: false,
    lastJson: "",
    chooserJson: "",
    passkeyJson: "",
    hadTabs: false,
  });
  React.useEffect(() => {
    if (engine !== "wpe") return;
    const tick = async () => {
      const st = pollStateRef.current;
      if (st.inFlight) return;
      st.inFlight = true;
      try {
        const { tabs: list, activeId: aid } = await client().tabs();
        if (list.length > 0) st.hadTabs = true;
        if (list.length === 0 && st.hadTabs) {
          // The last tab was closed outside this window (auth
          // capture/cancel): land on a fresh Start Page, the
          // same as closing the last tab in the chrome. Any
          // parked file-chooser died with its tab.
          st.hadTabs = false;
          st.lastJson = "";
          st.chooserJson = "[]";
          setChoosers([]);
          st.passkeyJson = "[]";
          setPasskeys([]);
          const fresh = await client().openTab("sevyn://start");
          await syncTabs(client(), fresh.id);
          return;
        }
        const json = JSON.stringify([list, aid]);
        if (json !== st.lastJson) {
          st.lastJson = json;
          setTabs(list);
          if (aid) setActiveId(aid);
          else if (list.length > 0) setActiveId(list[0].id);
        }
        // File-upload requests piggyback on this tick (no second
        // timer, no overlapping execs — inFlight covers both).
        // Only a loaded page can ask for files, so a Start
        // Page-only window skips the extra exec entirely. This
        // runs in PWA windows too: Office's upload button parks
        // the same request as any page's file input.
        if (list.some((t) => !isBlankUrl(t.url))) {
          const pending = await client().fileChoosers();
          const chooserJson = JSON.stringify(pending);
          if (chooserJson !== st.chooserJson) {
            st.chooserJson = chooserJson;
            setChoosers(pending);
          }
          // Passkey ceremonies piggyback the same way: a page
          // calling navigator.credentials parks in webd until
          // the consent sheet answers it.
          const ceremonies = await client().passkeyRequests();
          const passkeyJson = JSON.stringify(ceremonies);
          if (passkeyJson !== st.passkeyJson) {
            st.passkeyJson = passkeyJson;
            setPasskeys(ceremonies);
          }
        }
      } catch {
      } finally {
        st.inFlight = false;
      }
    };
    // 600 ms settled (was 2 s): HTML fullscreen enter/leave rides
    // this poll, and 2 s of chrome over a fullscreen video (or a
    // stuck-hidden chrome after exit) reads as broken. Deduped
    // JSON keeps unchanged polls render-free.
    const id = setInterval(tick, active?.loading ? 300 : 600);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, active?.id, active?.url, active?.loading]);

  // HTML fullscreen (YouTube): webd claims the page transition
  // and reports state.fullscreen; the shell hides all chrome
  // (render branch below) and fullscreens the app window.
  const pageFullscreen = engine === "wpe" && !!active?.fullscreen;
  const pageFsRef = React.useRef(false);
  pageFsRef.current = pageFullscreen;
  const activeIdRef = React.useRef<string | null>(null);
  activeIdRef.current = active?.id ?? null;
  const prevPageFsRef = React.useRef(false);
  React.useEffect(() => {
    if (pageFullscreen === prevPageFsRef.current) return;
    prevPageFsRef.current = pageFullscreen;
    try {
      if (pageFullscreen) Sevyn.fullscreenApp?.();
      else Sevyn.unfullscreenApp?.();
    } catch {}
    Sevyn.log("BROWSER fullscreen " + (pageFullscreen ? "enter" : "leave"));
  }, [pageFullscreen]);
  // Esc / compositor exit: the host leaves window fullscreen
  // before the page knows. Sync the page element so YouTube's
  // controls and our chrome agree again.
  React.useEffect(() => {
    try {
      Sevyn.onWindowState?.((ev) => {
        if (!ev.fullscreen && pageFsRef.current && activeIdRef.current) {
          try {
            Sevyn.exec("sevyn web exit-fullscreen " + activeIdRef.current);
          } catch {}
        }
      });
    } catch {}
  }, []);

  async function navigate(raw: string) {
    const url = resolveAddressInput(raw);
    if (!url || !active) return;
    setReader(null);
    setPanel("none");
    setEditing(false);
    try {
      const tab = await client().navigate(active.id, url);
      Sevyn.log("BROWSER open title=" + tab.title + " url=" + tab.url);
      await syncTabs(client(), tab.id);
      await refreshChrome(client());
    } catch (e) {
      // Never silent-reset to Start Page: name the failure and
      // sync so the crashed overlay (with the attempted URL and
      // death reason) shows instead of a blank start page.
      Sevyn.log("BROWSER navigate failed url=" + url + " err=" + String(e));
      flash("Couldn't open " + url + " — the page process crashed");
      try {
        await syncTabs(client(), active.id);
      } catch {}
    }
  }

  async function newTab(priv: boolean) {
    const tab = await client().openTab("sevyn://start", { private: priv });
    setReader(null);
    setPanel("none");
    setAddress("");
    await syncTabs(client(), tab.id);
  }

  async function closeTab(tab: TabState) {
    await client().closeTab(tab.id);
    const { tabs: list } = await client().tabs();
    if (list.length === 0) {
      const fresh = await client().openTab("sevyn://start");
      await syncTabs(client(), fresh.id);
      return;
    }
    await syncTabs(client());
  }

  // Launch path (Sevyn.openFile at fresh launch, EVENT OPEN
  // while running — launchApp("browser", path)): an http(s) URL
  // (captive-portal sign-in) navigates as-is, a local file opens
  // as file://. Before the first tab exists the path is queued
  // and flushed when one lands.
  function openLaunchPath(path: string): void {
    const url = /^https?:\/\//i.test(path)
      ? path
      : "file://" + path.split("/").map(encodeURIComponent).join("/");
    if (!active || !clientRef.current) {
      pendingLaunchRef.current = url;
      return;
    }
    Sevyn.log("BROWSER launch open " + url);
    void navigate(url);
  }
  const openLaunchRef = React.useRef(openLaunchPath);
  openLaunchRef.current = openLaunchPath;
  React.useEffect(() => {
    try {
      const initial = Sevyn.openFile;
      if (typeof initial === "string" && initial !== "")
        openLaunchRef.current(initial);
      Sevyn.onAppEvent?.((line: string) => {
        const prefix = "EVENT OPEN ";
        if (!line.startsWith(prefix)) return;
        const rest = line.slice(prefix.length);
        const sp = rest.indexOf(" ");
        if (sp <= 0) return;
        if (Sevyn.appId && rest.slice(0, sp) !== Sevyn.appId) return;
        const path = rest.slice(sp + 1);
        if (path.startsWith("/") || /^https?:\/\/[^\s]+$/i.test(path))
          openLaunchRef.current(path);
      });
    } catch {}
    // Mount only: deliveries after that ride onAppEvent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  React.useEffect(() => {
    if (active && clientRef.current && pendingLaunchRef.current) {
      const url = pendingLaunchRef.current;
      pendingLaunchRef.current = null;
      Sevyn.log("BROWSER launch open " + url);
      void navigate(url);
    }
    // navigate reads the active tab this effect keys on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id, engine]);

  // Typed-actions bridge (A3), refreshed each render.
  browserAgentBridge = {
    state: () => ({
      tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, private: t.private })),
      activeTabId: active?.id ?? null,
      engine,
    }),
    openUrl: async (url: string) => {
      if (!active) throw new ActionError("not_ready", "No tab is open yet.");
      await navigate(url);
      return { opened: resolveAddressInput(url) };
    },
    searchWeb: async (query: string) => {
      if (!active) throw new ActionError("not_ready", "No tab is open yet.");
      // navigate() resolves a non-address through the same
      // address-vs-search detection the pill uses.
      await navigate(query);
      return { searched: query };
    },
    closeTab: async (tabId?: string) => {
      const tab =
        tabId !== undefined ? tabs.find((t) => t.id === tabId) : active;
      if (!tab) throw new ActionError("not_found", "That tab is not open.");
      await closeTab(tab);
      return { closed: tab.title || tab.url };
    },
  };

  async function activate(tab: TabState) {
    await client().activate(tab.id);
    setReader(null);
    setAddress("");
    Sevyn.log("BROWSER activate id=" + tab.id);
    await syncTabs(client(), tab.id);
  }

  async function navAction(kind: "back" | "forward" | "reload") {
    if (!active) return;
    setReader(null);
    try {
      await client()[kind](active.id);
    } catch (e) {
      Sevyn.log("BROWSER " + kind + " failed err=" + String(e));
      flash("That didn't work — the page process crashed");
    }
    try {
      await syncTabs(client(), active.id);
      await refreshChrome(client());
    } catch {}
  }

  async function toggleReader() {
    if (!active) return;
    if (reader) {
      setReader(null);
      Sevyn.log("BROWSER reader off");
      return;
    }
    const article = await client().reader(active.id);
    if (article) {
      setReader(article);
      Sevyn.log("BROWSER reader on");
    } else flash("Reader isn't available on this page");
  }

  async function openPwaSheet() {
    if (!active) return;
    try {
      const m = await client().pwaManifest(active.id);
      if (m) {
        setPwaError(null);
        setPwa(m);
      } else flash("This site isn't an installable web app");
    } catch (e) {
      Sevyn.log("BROWSER pwa-manifest failed err=" + String(e));
      flash(
        "Couldn't check this site — " +
          (e instanceof Error ? e.message : String(e)),
      );
    }
  }

  async function installPwa() {
    if (!active || !pwa || pwaBusy) return;
    setPwaBusy(true);
    setPwaError(null);
    try {
      const installed = await client().pwaInstall(active.id);
      setPwa(null);
      Sevyn.log("BROWSER pwa-install " + installed.id);
      flash(installed.name + " added to the Dock");
    } catch (e) {
      // Keep the sheet open with the real error — never the old
      // silent close that made Add to Dock look dead.
      Sevyn.log("BROWSER pwa-install failed err=" + String(e));
      setPwaError(e instanceof Error ? e.message : String(e));
    } finally {
      setPwaBusy(false);
    }
  }

  // Answer the head file-chooser request. Throws on failure so
  // the sheet stays up with the error; on success the daemon's
  // remaining list replaces state (the next queued request, if
  // any, opens its own sheet).
  async function resolveChooser(paths: string[]): Promise<void> {
    const request = choosers[0];
    if (!request) return;
    const remaining = await client().resolveFileChooser(request.id, paths);
    pollStateRef.current.chooserJson = JSON.stringify(remaining);
    setChoosers(remaining);
    Sevyn.log(
      "BROWSER file-chooser " +
        request.host +
        " " +
        (paths.length === 0 ? "cancelled" : paths.length + " file(s)"),
    );
  }

  // Answer the head passkey ceremony with the credential JSON
  // (or an {error,name} object). Throws on failure so the sheet
  // stays up with the real reason.
  async function resolvePasskey(resultJson: string): Promise<void> {
    const request = passkeys[0];
    if (!request) return;
    const remaining = await client().resolvePasskey(request.id, resultJson);
    pollStateRef.current.passkeyJson = JSON.stringify(remaining);
    setPasskeys(remaining);
  }

  function share() {
    if (!active || isBlankUrl(active.url)) return;
    if (typeof Sevyn.clipboardWrite === "function") {
      Sevyn.clipboardWrite(active.url);
      flash("Link copied");
    }
  }

  async function togglePanel(next: Panel) {
    const opening = panel !== next;
    setPanel(opening ? next : "none");
    if (!opening) return;
    if (next === "history") setHistory(await client().history());
    if (next === "downloads") setDownloads(await client().downloads());
    if (next === "privacy") setReport(await client().privacyReport());
    if (next === "extensions") setExtensions(await client().extensions());
  }

  // --- small building blocks ---------------------------------------
  // Toolbar button with a real pressed state (the palette's hover
  // token): premium chrome answers the pointer. Dim buttons stay
  // flat — a disabled-looking control must not light up.
  const btn = (
    label: string,
    onPress: () => void,
    opts?: { dim?: boolean; size?: number },
  ) => (
    <ChromeButton
      label={label}
      onPress={onPress}
      dim={opts?.dim}
      size={opts?.size}
      p={p}
    />
  );
  // Icon + label row (sidebar / status-bar entries that used to
  // carry a text glyph before the label).
  const glyphLabel = (
    icon: string,
    text: string,
    opts?: { color?: string; size?: number; mci?: boolean },
  ) => (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      {opts?.mci ? (
        <VectorIconMCI
          name={icon}
          size={(opts?.size ?? 14) + 1}
          color={opts?.color ?? p.textSecondary}
          style={{ marginRight: 6 }}
        />
      ) : (
        <VectorIcon
          name={icon}
          size={(opts?.size ?? 14) + 1}
          color={opts?.color ?? p.textSecondary}
          style={{ marginRight: 6 }}
        />
      )}
      <Text style={{ fontSize: opts?.size ?? 14, color: opts?.color ?? p.textSecondary }}>
        {text}
      </Text>
    </View>
  );
  const card = (children: React.ReactNode) => (
    <View
      style={{
        backgroundColor: p.card,
        borderColor: p.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 16,
        marginBottom: 14,
      }}
    >
      {children}
    </View>
  );
  const sectionLabel = (text: string) => (
    <Text
      style={{ fontSize: 12, fontWeight: "700", color: p.textMuted, marginBottom: 10 }}
    >
      {text.toUpperCase()}
    </Text>
  );

  const privacyCard = report
    ? card(
        <View>
          {sectionLabel("Privacy Report")}
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <Text style={{ fontSize: 40, fontWeight: "700", color: p.accentText }}>
              {report.trackersBlocked}
            </Text>
            <View style={{ marginLeft: 12 }}>
              <Text style={{ fontSize: 15, fontWeight: "600", color: p.textPrimary }}>
                trackers blocked
              </Text>
              <Text style={{ fontSize: 13, color: p.textMuted }}>
                in the last {report.windowDays} days
              </Text>
            </View>
          </View>
          <Text
            style={{
              fontSize: 14,
              color: p.textSecondary,
              marginTop: 10,
              lineHeight: 20,
            }}
          >
            Falcon prevented {report.sitesPrevented} websites from profiling you.{" "}
            {report.thirdPartyCookiesBlocked} third-party cookies blocked. No cross-site
            tracking — by default, not by setting.
          </Text>
          <View style={{ marginTop: 8 }}>
            {glyphLabel("shield-checkmark-outline", "Tracking prevention is on", {
              color: p.success,
              size: 13,
            })}
          </View>
          {report.perSite.slice(0, 5).map((s) => (
            <View
              key={s.host}
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                marginTop: 6,
              }}
            >
              <Text style={{ fontSize: 13, color: p.textSecondary }}>{s.host}</Text>
              <Text style={{ fontSize: 13, color: p.textMuted }}>
                {s.blocked} blocked
              </Text>
            </View>
          ))}
        </View>,
      )
    : null;

  const startPage = (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{
        padding: 28,
        maxWidth: 860,
        alignSelf: "center",
        width: "100%",
      }}
    >
      <Text style={{ fontSize: 28, fontWeight: "700", color: p.textPrimary }}>
        {isPrivate ? "Private Browsing" : "Start Page"}
      </Text>
      <Text style={{ fontSize: 14, color: p.textMuted, marginTop: 4, marginBottom: 20 }}>
        {isPrivate
          ? "Pages you view in this tab won't appear in your history, and cookies and site data are discarded when you close it. Your network provider and the websites you visit can still see your activity."
          : "Favorites, Reading List, and your Privacy Report — nothing leaves this device."}
      </Text>
      {isPrivate
        ? card(
            <View>
              {[
                ["No history", "Nothing is written to History or Reading List."],
                ["Isolated storage", "Cookies and cache live in memory, per tab."],
                ["Trackers blocked", "Tracking prevention stays on, always."],
              ].map(([t, d]) => (
                <View key={t} style={{ marginBottom: 10 }}>
                  <Text style={{ fontSize: 15, fontWeight: "600", color: p.textPrimary }}>
                    {t}
                  </Text>
                  <Text style={{ fontSize: 13, color: p.textMuted }}>{d}</Text>
                </View>
              ))}
            </View>,
          )
        : null}
      {sectionLabel("Favorites")}
      <View style={{ flexDirection: "row", flexWrap: "wrap", marginBottom: 18 }}>
        {FAVORITES.map((f) => (
          <Pressable
            key={f.url}
            onPress={() => navigate(f.url)}
            style={{
              width: 104,
              alignItems: "center",
              marginRight: 12,
              marginBottom: 12,
            }}
          >
            <View
              style={{
                width: 56,
                height: 56,
                borderRadius: 14,
                backgroundColor: f.bg,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text style={{ fontSize: 24, fontWeight: "700", color: "#ffffff" }}>
                {f.letter}
              </Text>
            </View>
            <Text
              style={{
                fontSize: 12,
                color: p.textSecondary,
                marginTop: 6,
                textAlign: "center",
              }}
            >
              {f.name}
            </Text>
          </Pressable>
        ))}
      </View>
      {sectionLabel("Reading List")}
      {card(
        <View>
          {reading.map((r) => (
            <Pressable
              key={r.id}
              onPress={() => navigate(r.url)}
              style={{ paddingVertical: 7 }}
            >
              <Text style={{ fontSize: 15, fontWeight: "600", color: p.textPrimary }}>
                {r.title}
              </Text>
              <Text style={{ fontSize: 12, color: p.textMuted }}>
                {hostOf(r.url)} · {r.minutes} min
              </Text>
            </Pressable>
          ))}
          {reading.length === 0 ? (
            <Text style={{ fontSize: 13, color: p.textMuted }}>Nothing saved yet.</Text>
          ) : null}
        </View>,
      )}
      {privacyCard}
    </ScrollView>
  );

  const pageSurface = reader ? (
    <ScrollView
      style={{ flex: 1, backgroundColor: p.page }}
      contentContainerStyle={{
        padding: 32,
        maxWidth: 680,
        alignSelf: "center",
        width: "100%",
      }}
    >
      <Text style={{ fontSize: 13, color: p.textMuted }}>{reader.siteName}</Text>
      <Text
        style={{ fontSize: 30, fontWeight: "700", color: p.textPrimary, marginTop: 6 }}
      >
        {reader.title}
      </Text>
      <Text style={{ fontSize: 13, color: p.textMuted, marginTop: 8, marginBottom: 18 }}>
        {reader.byline}
      </Text>
      {reader.paragraphs.map((para, i) => (
        <Text
          key={i}
          style={{
            fontSize: readerFontSize(readerStep),
            lineHeight: readerFontSize(readerStep) * 1.55,
            color: p.textPrimary,
            marginBottom: 16,
          }}
        >
          {para}
        </Text>
      ))}
    </ScrollView>
  ) : engine === "wpe" && active && !isBlankUrl(active.url) ? (
    // Real engine: the page is the daemon tab's native texture,
    // not a JS payload — CliWebdClient.pageContent() is null.
    <View style={{ flex: 1 }}>
      <SevynWebView tabId={active.id} zoom={active.zoom} style={{ flex: 1 }} />
      {active.loading ? (
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            height: 3,
            width: `${Math.max(5, Math.min(100, active.progress * 100))}%`,
            backgroundColor: p.accent,
          }}
        />
      ) : null}
      {active.crashed || active.error ? (
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: p.page,
            padding: 32,
          }}
        >
          <Text style={{ fontSize: 22, fontWeight: "700", color: p.textPrimary }}>
            {active.crashed ? "This page crashed" : "This page couldn't load"}
          </Text>
          <Text
            style={{
              fontSize: 14,
              color: p.textSecondary,
              marginTop: 10,
              textAlign: "center",
            }}
          >
            {active.url}
            {"\n"}
            {active.crashed ?? active.error}
          </Text>
          <Pressable
            onPress={() => navAction("reload")}
            style={{
              marginTop: 20,
              paddingHorizontal: 22,
              paddingVertical: 10,
              borderRadius: 10,
              backgroundColor: p.accent,
            }}
          >
            <Text style={{ color: "#ffffff", fontWeight: "600" }}>Try again</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  ) : engine === "down" || engine === "starting" ? (
    <View
      style={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: p.page,
        padding: 32,
      }}
    >
      <Text style={{ fontSize: 22, fontWeight: "700", color: p.textPrimary }}>
        {engine === "starting"
          ? "Starting browser engine…"
          : "Falcon engine isn't running"}
      </Text>
      {engine === "down" ? (
        <>
          <Text
            style={{
              fontSize: 14,
              color: p.textSecondary,
              marginTop: 10,
              textAlign: "center",
            }}
          >
            sevyn-webd did not answer, so no page can load. This is an error, not a
            preview page.
          </Text>
          <Pressable
            onPress={() => void boot()}
            style={{
              marginTop: 20,
              paddingHorizontal: 22,
              paddingVertical: 10,
              borderRadius: 10,
              backgroundColor: p.accent,
            }}
          >
            <Text style={{ color: "#ffffff", fontWeight: "600" }}>Try again</Text>
          </Pressable>
        </>
      ) : null}
    </View>
  ) : content ? (
    <ScrollView
      style={{ flex: 1, backgroundColor: p.page }}
      contentContainerStyle={{
        padding: 28,
        maxWidth: 760,
        alignSelf: "center",
        width: "100%",
      }}
    >
      {content.siteName ? (
        <Text style={{ fontSize: 13, fontWeight: "700", color: p.accentText }}>
          {content.siteName}
        </Text>
      ) : null}
      <Text
        style={{
          fontSize: 28,
          fontWeight: "700",
          color: p.textPrimary,
          marginTop: 6,
          marginBottom: 14,
        }}
      >
        {content.title}
      </Text>
      {content.banner ? (
        <View
          style={{
            backgroundColor: p.panel,
            borderColor: p.border,
            borderWidth: 1,
            borderRadius: 10,
            padding: 12,
            marginBottom: 14,
          }}
        >
          {glyphLabel("shield-checkmark-outline", content.banner, { color: p.success, size: 13 })}
        </View>
      ) : null}
      {content.paragraphs.map((para, i) => (
        <Text
          key={i}
          style={{
            fontSize: 16,
            lineHeight: 25,
            color: p.textSecondary,
            marginBottom: 14,
          }}
        >
          {para}
        </Text>
      ))}
      {(content.results ?? []).map((r) => (
        <Pressable
          key={r.url + r.title}
          onPress={() => navigate(r.url)}
          style={{ marginBottom: 16 }}
        >
          <Text style={{ fontSize: 12, color: p.textMuted }}>{hostOf(r.url)}</Text>
          <Text style={{ fontSize: 17, fontWeight: "600", color: p.accentText }}>
            {r.title}
          </Text>
          <Text style={{ fontSize: 14, color: p.textSecondary }}>{r.snippet}</Text>
        </Pressable>
      ))}
      {engine === "mock" ? (
        <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 10 }}>
          Engine preview — sevyn-webd (WPE WebKit) did not answer, so this page surface is
          a fixture. No Widevine: Netflix-class DRM video won't play.
        </Text>
      ) : null}
    </ScrollView>
  ) : (
    <View style={{ flex: 1, justifyContent: "center", alignItems: "center" }}>
      <Text style={{ fontSize: 14, color: p.textMuted }}>Loading…</Text>
    </View>
  );

  const sidePanel =
    panel === "none" || panel === "find" ? null : (
      <View
        style={{
          width: 320,
          backgroundColor: p.panel,
          borderLeftColor: p.border,
          borderLeftWidth: 1,
          padding: 16,
        }}
      >
        <ScrollView style={{ flex: 1 }}>
          {panel === "privacy" ? (
            <View>
              <Text
                style={{
                  fontSize: 18,
                  fontWeight: "700",
                  color: p.textPrimary,
                  marginBottom: 12,
                }}
              >
                Privacy Report
              </Text>
              {privacyCard}
              <Text style={{ fontSize: 13, color: p.textMuted, lineHeight: 19 }}>
                Tracker blocking and third-party cookie blocking are on by default.
                Per-site permissions are asked, never assumed. Private tabs discard
                everything when closed.
              </Text>
            </View>
          ) : null}
          {panel === "extensions" ? (
            <View>
              <Text style={{ fontSize: 18, fontWeight: "700", color: p.textPrimary }}>
                Extensions
              </Text>
              <Text
                style={{
                  fontSize: 13,
                  color: p.textMuted,
                  marginVertical: 8,
                  lineHeight: 19,
                }}
              >
                WebExtensions, sandboxed. Each one asks per-site before it can read a
                page.
              </Text>
              {extensions.map((e) => (
                <View
                  key={e.id}
                  style={{
                    backgroundColor: p.card,
                    borderColor: p.border,
                    borderWidth: 1,
                    borderRadius: 12,
                    padding: 14,
                    marginBottom: 10,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <Text
                      style={{ fontSize: 15, fontWeight: "600", color: p.textPrimary }}
                    >
                      {e.name}
                    </Text>
                    <Pressable
                      onPress={async () =>
                        setExtensions(
                          await client().setExtensionEnabled(e.id, !e.enabled),
                        )
                      }
                      style={{
                        width: 44,
                        height: 26,
                        borderRadius: 13,
                        backgroundColor: e.enabled ? p.success : p.border,
                        justifyContent: "center",
                        alignItems: e.enabled ? "flex-end" : "flex-start",
                        paddingHorizontal: 3,
                      }}
                    >
                      <View
                        style={{
                          width: 20,
                          height: 20,
                          borderRadius: 10,
                          backgroundColor: "#ffffff",
                        }}
                      />
                    </Pressable>
                  </View>
                  <Text style={{ fontSize: 13, color: p.textMuted, marginTop: 4 }}>
                    {e.description}
                  </Text>
                  {e.blockedOnPage ? (
                    <Text style={{ fontSize: 12, color: p.success, marginTop: 4 }}>
                      {e.blockedOnPage} blocked on this page
                    </Text>
                  ) : null}
                  <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 6 }}>
                    {e.grantedHosts.length > 0
                      ? "Can read: " + e.grantedHosts.join(", ")
                      : "Site access: on click only"}
                  </Text>
                  {active &&
                  !isBlankUrl(active.url) &&
                  !e.grantedHosts.includes(hostOf(active.url)) ? (
                    <Pressable
                      onPress={async () =>
                        setExtensions(
                          await client().grantExtensionSite(e.id, hostOf(active.url)),
                        )
                      }
                    >
                      <Text style={{ fontSize: 13, color: p.accentText, marginTop: 6 }}>
                        Allow on {hostOf(active.url)}
                      </Text>
                    </Pressable>
                  ) : null}
                  {e.grantedHosts.map((h) => (
                    <Pressable
                      key={h}
                      onPress={async () =>
                        setExtensions(await client().revokeExtensionSite(e.id, h))
                      }
                    >
                      <Text style={{ fontSize: 12, color: p.danger, marginTop: 4 }}>
                        Revoke {h}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ))}
            </View>
          ) : null}
          {panel === "downloads" ? (
            <View>
              <Text style={{ fontSize: 18, fontWeight: "700", color: p.textPrimary }}>
                Downloads
              </Text>
              <Text style={{ fontSize: 13, color: p.textMuted, marginVertical: 8 }}>
                Saved to ~/Downloads · scanned before opening
              </Text>
              {downloads.map((d) => (
                <View
                  key={d.id}
                  style={{
                    backgroundColor: p.card,
                    borderColor: p.border,
                    borderWidth: 1,
                    borderRadius: 12,
                    padding: 14,
                    marginBottom: 10,
                  }}
                >
                  <Text style={{ fontSize: 14, fontWeight: "600", color: p.textPrimary }}>
                    {d.filename}
                  </Text>
                  <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 3 }}>
                    {downloadLabel(d)}
                  </Text>
                  {d.state === "downloading" && d.bytesTotal ? (
                    <View
                      style={{
                        height: 5,
                        borderRadius: 3,
                        backgroundColor: p.border,
                        marginTop: 8,
                      }}
                    >
                      <View
                        style={{
                          height: 5,
                          borderRadius: 3,
                          backgroundColor: p.accent,
                          width: Math.floor((d.bytesDone / d.bytesTotal) * 100) + "%",
                        }}
                      />
                    </View>
                  ) : null}
                  {d.state === "done" ? (
                    <Text style={{ fontSize: 12, color: p.success, marginTop: 4 }}>
                      {d.scanned ? "Scanned · " : ""}
                      {d.path ?? ""}
                    </Text>
                  ) : null}
                  {d.state === "downloading" ? (
                    <Pressable
                      onPress={async () =>
                        setDownloads(await client().cancelDownload(d.id))
                      }
                    >
                      <Text style={{ fontSize: 13, color: p.danger, marginTop: 6 }}>
                        Cancel
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ))}
              <Pressable onPress={async () => setDownloads(await client().downloads())}>
                <Text style={{ fontSize: 13, color: p.accentText }}>Refresh</Text>
              </Pressable>
            </View>
          ) : null}
          {panel === "history" ? (
            <View>
              <Text
                style={{
                  fontSize: 18,
                  fontWeight: "700",
                  color: p.textPrimary,
                  marginBottom: 10,
                }}
              >
                History
              </Text>
              {history.map((h, i) => (
                <Pressable
                  key={i}
                  onPress={() => navigate(h.url)}
                  style={{ paddingVertical: 7 }}
                >
                  <Text style={{ fontSize: 14, fontWeight: "600", color: p.textPrimary }}>
                    {shortTitle(h.title, 34)}
                  </Text>
                  <Text style={{ fontSize: 12, color: p.textMuted }}>
                    {hostOf(h.url)}
                  </Text>
                </Pressable>
              ))}
              {history.length === 0 ? (
                <Text style={{ fontSize: 13, color: p.textMuted }}>
                  No history. Private tabs never appear here.
                </Text>
              ) : (
                <Pressable
                  onPress={async () => {
                    await client().clearHistory();
                    setHistory([]);
                    flash("History cleared");
                  }}
                >
                  <Text style={{ fontSize: 13, color: p.danger, marginTop: 12 }}>
                    Clear History…
                  </Text>
                </Pressable>
              )}
            </View>
          ) : null}
        </ScrollView>
      </View>
    );

  // Keyed by request id: each queued upload gets a fresh sheet
  // (path/selection reset) once the one ahead of it resolves.
  const chooserSheet = choosers[0] ? (
    <FileChooserSheet
      key={choosers[0].id}
      request={choosers[0]}
      p={p}
      onResolve={resolveChooser}
    />
  ) : null;

  // Same keying for passkey ceremonies: one consent prompt at a
  // time, fresh passcode field per request.
  const passkeySheet = passkeys[0] ? (
    <PasskeySheet
      key={passkeys[0].id}
      request={passkeys[0]}
      p={p}
      onResolve={resolvePasskey}
    />
  ) : null;

  if (pageFullscreen) {
    return (
      <View style={{ flex: 1, backgroundColor: "#000000" }}>
        {pageSurface}
        {chooserSheet}
        {passkeySheet}
      </View>
    );
  }

  if (isPwaWindow) {
    return (
      <View style={{ flex: 1, backgroundColor: p.page }}>
        {/* Headerless PWA window: a slim title bar carries the
            traffic lights and is the drag area (the page no
            longer fills the whole window — the compositor
            header that used to hold these is gone). */}
        {!windowHeader ? (
          <Pressable
            onPressIn={dragWindow}
            style={{
              height: 40,
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: 8,
              backgroundColor: p.toolbar,
              borderBottomColor: p.border,
              borderBottomWidth: 1,
            }}
          >
            <WindowButtons />
            <Text
              style={{
                flex: 1,
                textAlign: "center",
                fontSize: 13,
                fontWeight: "600",
                color: p.textPrimary,
              }}
            >
              {typeof Sevyn !== "undefined" && Sevyn.appName
                ? Sevyn.appName
                : ""}
            </Text>
            {/* Balance the traffic lights so the name centers. */}
            <View style={{ width: 68 }} />
          </Pressable>
        ) : null}
        {showStart && !reader ? startPage : pageSurface}
        {notice ? (
          <View
            style={{
              position: "absolute",
              bottom: 18,
              alignSelf: "center",
              backgroundColor: p.card,
              borderColor: p.border,
              borderWidth: 1,
              borderRadius: 10,
              paddingHorizontal: 14,
              paddingVertical: 8,
            }}
          >
            <Text style={{ fontSize: 13, color: p.textPrimary }}>{notice}</Text>
          </View>
        ) : null}
        {chooserSheet}
        {passkeySheet}
      </View>
    );
  }

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "row",
        backgroundColor: isPrivate ? p.privateBg : p.page,
      }}
    >
      {sidebar ? (
        <View
          style={{
            width: 216,
            backgroundColor: p.sidebar,
            borderRightColor: p.border,
            borderRightWidth: 1,
            padding: 14,
          }}
        >
          <ScrollView style={{ flex: 1 }}>
            {sectionLabel("Bookmarks")}
            {bookmarks.map((b) => (
              <Pressable
                key={b.id}
                onPress={() => navigate(b.url)}
                style={{ paddingVertical: 5 }}
              >
{glyphLabel("bookmark-outline", shortTitle(b.title, 24))}
              </Pressable>
            ))}
            <View style={{ height: 16 }} />
            {sectionLabel("Reading List")}
            {reading.map((r) => (
              <Pressable
                key={r.id}
                onPress={() => navigate(r.url)}
                style={{ paddingVertical: 5 }}
              >
{glyphLabel("reader-outline", shortTitle(r.title, 24))}
              </Pressable>
            ))}
            <View style={{ height: 16 }} />
            {sectionLabel("Privacy")}
            <Pressable
              onPress={() => togglePanel("privacy")}
              style={{ paddingVertical: 5 }}
            >
{glyphLabel("shield-checkmark-outline", "Privacy Report")}
            </Pressable>
            <Pressable onPress={() => newTab(true)} style={{ paddingVertical: 5 }}>
              {glyphLabel("contrast-outline", "Private Tabs")}
            </Pressable>
            <View style={{ height: 16 }} />
            {sectionLabel("Library")}
            <Pressable
              onPress={() => togglePanel("history")}
              style={{ paddingVertical: 5 }}
            >
              {glyphLabel("history", "History", { mci: true })}
            </Pressable>
            <Pressable
              onPress={() => togglePanel("downloads")}
              style={{ paddingVertical: 5 }}
            >
              {glyphLabel("download-outline", "Downloads")}
            </Pressable>
            <Pressable
              onPress={() => togglePanel("extensions")}
              style={{ paddingVertical: 5 }}
            >
              {glyphLabel("extension-puzzle-outline", "Extensions")}
            </Pressable>
          </ScrollView>
          <Text style={{ fontSize: 11, color: p.textMuted }}>
            {engine === "mock"
              ? "Engine preview (mock surface)"
              : engine === "down"
                ? "Engine down"
                : "WPE WebKit · sevyn-webd"}
          </Text>
        </View>
      ) : null}

      <View style={{ flex: 1, flexDirection: "column" }}>
        {/* Toolbar FIRST (44px), tab strip below — 2026-12-07 revision.
            Headerless: traffic lights at the left (before the
            sidebar button, never overlapping it) and the toolbar
            background is the window drag area — nested buttons
            and the address field keep their own presses. */}
        <Pressable
          onPressIn={dragWindow}
          style={{
            height: 52,
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 8,
            backgroundColor: p.toolbar,
            borderBottomColor: p.border,
            borderBottomWidth: 1,
          }}
        >
          {!windowHeader ? <WindowButtons /> : null}
          {btn("▤", () => setSidebar(!sidebar), { size: 15 })}
          {btn("‹", () => navAction("back"), { dim: !active?.canGoBack, size: 22 })}
          {btn("›", () => navAction("forward"), { dim: !active?.canGoForward, size: 22 })}
          {btn("↻", () => navAction("reload"), { dim: showStart })}
          <View style={{ flex: 1, alignItems: "center", marginHorizontal: 8 }}>
            <View
              style={{
                width: "100%",
                maxWidth: 560,
                height: 36,
                borderRadius: 10,
                backgroundColor: p.field,
                borderColor: p.border,
                borderWidth: 1,
                flexDirection: "row",
                alignItems: "center",
                paddingHorizontal: 10,
              }}
            >
              <VectorIcon
                name={
                  isPrivate
                    ? "contrast-outline"
                    : showStart
                      ? "search"
                      : "shield-checkmark-outline"
                }
                size={13}
                color={isPrivate ? p.privateText : p.textMuted}
                style={{ marginRight: 6 }}
              />
              <TextInput
                value={editing ? address : ""}
                placeholder={editing ? "Search or enter website name" : pillLabel(active)}
                placeholderTextColor={p.textPrimary}
                onFocus={() => {
                  setEditing(true);
                  setAddress(active && !isBlankUrl(active.url) ? active.url : "");
                }}
                onBlur={() => setEditing(false)}
                onChangeText={setAddress}
                onSubmitEditing={() => navigate(address)}
                autoCapitalize="none"
                autoCorrect={false}
                style={{
                  flex: 1,
                  height: 30,
                  fontSize: 14,
                  color: p.textPrimary,
                  textAlign: editing ? "left" : "center",
                }}
              />
              {active?.readerAvailable ? (
                <Pressable onPress={toggleReader} style={{ paddingHorizontal: 6 }}>
                  <VectorIcon
                    name="reader-outline"
                    size={16}
                    color={reader ? p.accentText : p.textMuted}
                  />
                </Pressable>
              ) : null}
              {active && active.trackersBlocked > 0 ? (
                <Pressable
                  onPress={() => togglePanel("privacy")}
                  style={{ paddingHorizontal: 4 }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    <VectorIcon
                      name="shield-checkmark-outline"
                      size={13}
                      color={p.success}
                      style={{ marginRight: 3 }}
                    />
                    <Text style={{ fontSize: 12, color: p.success }}>
                      {active.trackersBlocked}
                    </Text>
                  </View>
                </Pressable>
              ) : null}
            </View>
          </View>
          {reader ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              {btn("A−", () => setReaderStep(Math.max(-2, readerStep - 1)), { size: 13 })}
              {btn("A+", () => setReaderStep(Math.min(3, readerStep + 1)), { size: 15 })}
            </View>
          ) : null}
          {btn("↗", share, { dim: showStart, size: 15 })}
          {btn("＋", () => newTab(false), { size: 16 })}
        </Pressable>

        {/* Tab strip (also a drag area when headerless) */}
        <Pressable
          onPressIn={dragWindow}
          style={{
            height: 40,
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 8,
            backgroundColor: p.toolbar,
            borderBottomColor: p.border,
            borderBottomWidth: 1,
          }}
        >
          <ScrollView
            horizontal
            style={{ flex: 1 }}
            contentContainerStyle={{ alignItems: "center" }}
          >
            {tabs.map((t) => {
              const isActive = t.id === active?.id;
              return (
                <Pressable
                  key={t.id}
                  onPress={() => activate(t)}
                  style={{
                    height: 30,
                    maxWidth: 200,
                    borderRadius: 9,
                    marginRight: 8,
                    paddingHorizontal: 10,
                    flexDirection: "row",
                    alignItems: "center",
                    backgroundColor: isActive ? p.field : "transparent",
                    borderColor: isActive ? p.border : "transparent",
                    borderWidth: 1,
                  }}
                >
                  <View
                    style={{
                      width: 14,
                      height: 14,
                      borderRadius: 4,
                      backgroundColor: faviconColor(t.url, p.accent),
                      justifyContent: "center",
                      alignItems: "center",
                    }}
                  >
                    {t.private ? (
                      <VectorIcon name="contrast-outline" size={9} color="#ffffff" />
                    ) : null}
                  </View>
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: isActive ? "700" : "400",
                      color: isActive ? p.textPrimary : p.textSecondary,
                      marginLeft: 6,
                    }}
                  >
                    {t.private && isBlankUrl(t.url) ? "Private" : shortTitle(t.title)}
                  </Text>
                  <Pressable
                    onPress={() => closeTab(t)}
                    style={{
                      width: 20,
                      height: 20,
                      justifyContent: "center",
                      alignItems: "center",
                      marginLeft: 4,
                    }}
                  >
                    <VectorIcon name="close" size={13} color={p.textMuted} />
                  </Pressable>
                </Pressable>
              );
            })}
          </ScrollView>
          {btn("＋", () => newTab(false), { size: 15 })}
          {btn("◐", () => newTab(true), { size: 15 })}
        </Pressable>

        {panel === "find" ? (
          <View
            style={{
              height: 40,
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: 12,
              backgroundColor: p.panel,
              borderBottomColor: p.border,
              borderBottomWidth: 1,
            }}
          >
            <Text style={{ fontSize: 13, color: p.textMuted, marginRight: 8 }}>Find</Text>
            <TextInput
              value={findText}
              onChangeText={(v) => {
                setFindText(v);
                // Debounce: one daemon find per keystroke queued
                // CLI execs behind each other and stale results
                // could land after newer ones. 150 ms of quiet,
                // and only the latest request may set state.
                const seq = ++findSeqRef.current;
                if (findTimerRef.current) clearTimeout(findTimerRef.current);
                if (!active || v === "") {
                  setFindResult(null);
                  return;
                }
                const tabId = active.id;
                findTimerRef.current = setTimeout(async () => {
                  const result = await client().find(tabId, v);
                  if (findSeqRef.current === seq) setFindResult(result);
                }, 150);
              }}
              placeholder="Find in page"
              placeholderTextColor={p.textMuted}
              autoFocus
              style={{ flex: 1, height: 30, fontSize: 14, color: p.textPrimary }}
            />
            <Text style={{ fontSize: 13, color: p.textMuted }}>
              {findResult && findText
                ? findResult.active + " of " + findResult.matches
                : ""}
            </Text>
            {btn("×", () => {
              setPanel("none");
              setFindText("");
              setFindResult(null);
            })}
          </View>
        ) : null}

        <View style={{ flex: 1, flexDirection: "row" }}>
          <View style={{ flex: 1 }}>
            {showStart && !reader ? startPage : pageSurface}
          </View>
          {sidePanel}
        </View>

        {/* Status / actions bar */}
        <View
          style={{
            height: 34,
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 10,
            backgroundColor: p.toolbar,
            borderTopColor: p.border,
            borderTopWidth: 1,
          }}
        >
          <Text style={{ fontSize: 12, color: p.textMuted, flex: 1 }}>
            {notice ??
              (active && !isBlankUrl(active.url)
                ? active.url +
                  (active.zoom !== 1 ? "  ·  " + Math.round(active.zoom * 100) + "%" : "")
                : isPrivate
                  ? "Private — nothing is saved"
                  : "Start Page")}
          </Text>
          {active?.pwaInstallable && !isPwaWindow ? (
            <Pressable onPress={openPwaSheet} style={{ paddingHorizontal: 8 }}>
              <Text style={{ fontSize: 12, fontWeight: "600", color: p.accentText }}>
                Add to Dock
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={async () => {
              if (!active || isBlankUrl(active.url)) return;
              setBookmarks(await client().addBookmark(active.url, active.title));
              flash("Bookmarked");
            }}
            style={{ paddingHorizontal: 8 }}
          >
            {glyphLabel("bookmark-outline", "Bookmark", { size: 12 })}
          </Pressable>
          <Pressable
            onPress={async () => {
              if (!active || isBlankUrl(active.url)) return;
              setReading(await client().addReading(active.url));
              flash("Saved to Reading List");
            }}
            style={{ paddingHorizontal: 8 }}
          >
            {glyphLabel("reader-outline", "Read Later", { size: 12 })}
          </Pressable>
          <Pressable onPress={() => togglePanel("find")} style={{ paddingHorizontal: 8 }}>
            {glyphLabel("search", "Find", { size: 12 })}
          </Pressable>
          <Pressable
            onPress={async () => {
              if (!active) return;
              await client().zoom(active.id, zoomStep(active.zoom, -1));
              await syncTabs(client(), active.id);
            }}
            style={{ paddingHorizontal: 6 }}
          >
            <VectorIcon name="remove" size={14} color={p.textSecondary} />
          </Pressable>
          <Pressable
            onPress={async () => {
              if (!active) return;
              await client().zoom(active.id, zoomStep(active.zoom, 1));
              await syncTabs(client(), active.id);
            }}
            style={{ paddingHorizontal: 6 }}
          >
            <VectorIcon name="add" size={14} color={p.textSecondary} />
          </Pressable>
          <Pressable
            onPress={() => togglePanel("downloads")}
            style={{ paddingHorizontal: 8 }}
          >
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <VectorIcon name="download-outline" size={14} color={p.textSecondary} />
              <Text style={{ fontSize: 12, color: p.textSecondary, marginLeft: 3 }}>
                {downloads.filter((d) => d.state === "downloading").length || ""}
              </Text>
            </View>
          </Pressable>
          <Pressable
            onPress={() => togglePanel("extensions")}
            style={{ paddingHorizontal: 8 }}
          >
            <VectorIcon name="extension-puzzle-outline" size={14} color={p.textSecondary} />
          </Pressable>
        </View>
      </View>

      {/* PWA install sheet */}
      {pwa ? (
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "rgba(0,0,0,0.45)",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: 380,
              backgroundColor: p.card,
              borderColor: p.border,
              borderWidth: 1,
              borderRadius: 16,
              padding: 22,
            }}
          >
            <View
              style={{
                width: 56,
                height: 56,
                borderRadius: 14,
                backgroundColor: pwa.themeColor ?? p.accent,
                justifyContent: "center",
                alignItems: "center",
                marginBottom: 12,
              }}
            >
              <Text style={{ fontSize: 26, fontWeight: "700", color: "#ffffff" }}>
                {pwa.name.slice(0, 1)}
              </Text>
            </View>
            <Text style={{ fontSize: 19, fontWeight: "700", color: p.textPrimary }}>
              Add “{pwa.name}” to Dock?
            </Text>
            <Text
              style={{
                fontSize: 14,
                color: p.textSecondary,
                marginTop: 8,
                lineHeight: 20,
              }}
            >
              {pwa.name} will get its own Dock icon and open in its own
              window at {hostOf(pwa.startUrl)}.
            </Text>
            {[
              "Opens straight to " + pwa.startUrl,
              "Updates — straight from " + hostOf(pwa.startUrl),
              "Remove it any time like other apps",
            ].map((line) => (
              <View key={line} style={{ marginTop: 7 }}>
                {glyphLabel("checkmark-circle-outline", line, {
                  color: p.textMuted,
                  size: 13,
                })}
              </View>
            ))}
            {pwaError ? (
              <Text
                style={{
                  fontSize: 13,
                  color: "#e5484d",
                  marginTop: 14,
                  lineHeight: 18,
                }}
              >
                Couldn't add it — {pwaError}
              </Text>
            ) : null}
            <View
              style={{ flexDirection: "row", justifyContent: "flex-end", marginTop: 20 }}
            >
              <Pressable
                onPress={() => {
                  setPwa(null);
                  setPwaError(null);
                }}
                style={{
                  paddingHorizontal: 16,
                  paddingVertical: 9,
                  borderRadius: 9,
                  marginRight: 8,
                }}
              >
                <Text style={{ fontSize: 14, color: p.textSecondary }}>Cancel</Text>
              </Pressable>
              <Pressable
                onPress={installPwa}
                disabled={pwaBusy}
                style={{
                  paddingHorizontal: 16,
                  paddingVertical: 9,
                  borderRadius: 9,
                  backgroundColor: p.accent,
                  opacity: pwaBusy ? 0.6 : 1,
                }}
              >
                <Text style={{ fontSize: 14, fontWeight: "600", color: p.onAccent }}>
                  {pwaBusy ? "Adding…" : "Add to Dock"}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}
      {chooserSheet}
        {passkeySheet}
    </View>
  );
}
