// SevynOS ARM Emulator app (2026-12-21, Kevon: true QEMU ARM,
// not simulator-first). Hosts the real aarch64 SevynOS guest
// (qemu-system-aarch64, virt machine, virtio-gpu) in a phone
// frame. The guest display arrives over RFB: `sevyn emulator
// frame` pulls one framebuffer PNG from QEMU's VNC unix socket
// and this app polls it (rotating filenames mark the image rect
// damaged each poll; the host presenter revalidates the file's
// mtime/size, so a rewritten frame path paints the new pixels).
// Controls go through `sevyn emulator` verbs
// (QMP power/reset, RFB tap/key).
//
// Honest perf: on x86_64 the guest is TCG software emulation —
// slow, for boot verification. The label comes from the engine
// (`pack-status`/`status` perfLabel), never hardcoded here.
// The QEMU + guest pack is an on-demand download, not in the
// base image; without it this app offers one tap — Install pack
// (Kevon, 2026-12-22: never make the user type a URL/hash; the
// default pack + sha256 are baked into the engine/CLI).

import * as React from "react";
import { View, Text, Image, Pressable } from "./host";
import { runCliAsync } from "./cli";
import { action, declareActions } from "@sevynos/agent";

// Simulator (native-arch, KVM — default) vs ARM Emulator
// (verification). Separate profiles + packs per mode.
const PROFILES = { simulator: "phone-sim", emulator: "phone-1" } as const;
type Mode = keyof typeof PROFILES;
const GUEST_W = 384;
const GUEST_H = 832;
// Pressable carries no locationX in this host, so touch is a
// grid of tap targets over the frame (the Music scrub-bar
// pattern). 13x28 cells => ~30px guest resolution per tap.
// App-baked latest pack: build5 alone must surface Update
// even on an old nightly whose pack-status (old engine in
// pack 1.0.1) reports ready with no defaultPack. Keep in
// sync with DEFAULT_PACKS / sevyn.c EMU_DEFAULT_PACK_*.
const LATEST_PACK_VERSION = "1.0.6";
const LATEST_PACK_SIZE = 354565098;
const LATEST_SIM_PACK_VERSION = "1.0.0";
const LATEST_SIM_PACK_SIZE = 371374998;

function versionOlder(a: string, b: string): boolean {
  const pa = a.split(".").map((x) => parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

const TAP_COLS = 13;
const TAP_ROWS = 28;

interface EmuStatus {
  exists?: boolean;
  running?: boolean;
  lockReady?: boolean;
  // false = guest declared DISPLAY_INACTIVE (Genesis renderer
  // never activated scanout; frame is QEMU's placeholder).
  // null/undefined = booting or old pack, not yet known.
  displayActive?: boolean | null;
  renderer?: string | null;
  bootId?: string | null;
  packVersion?: string | null;
  hint?: string;
  perfLabel?: string;
  error?: string;
  lastError?: string;
}

interface FrameStatus {
  path?: string;
  placeholderLike?: boolean;
  displayActive?: boolean | null;
  lockReady?: boolean;
  renderer?: string | null;
  bootId?: string | null;
  packVersion?: string | null;
  error?: string;
}

interface LogStatus {
  lines?: string[];
  renderer?: string | null;
  bootId?: string | null;
  packVersion?: string | null;
  error?: string;
}

interface PackStatus {
  installed?: boolean;
  ready?: boolean;
  outdated?: boolean;
  removed?: boolean;
  version?: string;
  perfLabel?: string;
  hint?: string;
  error?: string;
  defaultPack?: { version?: string; sizeBytes?: number };
}

async function emu<T>(args: string): Promise<T | null> {
  const { code, out } = await runCliAsync(`sevyn emulator ${args}`);
  try {
    return JSON.parse(out) as T;
  } catch {
    return { error: out || `sevyn emulator exited ${code}` } as T;
  }
}

// Typed actions (same catalog as the signed manifest in
// make-bundles.py AGENT_BLOCKS["emulator"] — keep in sync).
declareActions({
  description: "ARM Emulator — boot and control the real aarch64 SevynOS guest in QEMU.",
  actions: [
    action("emulator_status", {
      description: "Read the ARM emulator pack and guest status",
      risk: "routine",
      run: async () => ({
        pack: await emu("pack-status"),
        guest: await emu("status phone-sim"),
      }),
    }),
    action("start_emulator", {
      description: "Start the ARM emulator guest (TCG on x86: slow boot)",
      risk: "sensitive",
      run: async () => emu("start phone-sim"),
    }),
    action("stop_emulator", {
      description: "Stop the ARM emulator guest",
      risk: "sensitive",
      run: async () => emu("stop phone-sim"),
    }),
    action("emulator_screenshot", {
      description: "Capture the guest framebuffer as a PNG",
      risk: "routine",
      run: async () => emu("screenshot phone-sim"),
    }),
  ],
});

export function Emulator(): React.ReactElement {
  const [mode, setMode] = React.useState<Mode>("simulator");
  const PROFILE = PROFILES[mode];
  const simFlag = mode === "simulator" ? " --simulator" : "";
  const [pack, setPack] = React.useState<PackStatus | null>(null);
  const [status, setStatus] = React.useState<EmuStatus | null>(null);
  const [framePath, setFramePath] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [installing, setInstalling] = React.useState(false);
  const [installError, setInstallError] = React.useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [frame, setFrame] = React.useState<FrameStatus | null>(null);
  const [log, setLog] = React.useState<LogStatus | null>(null);
  const [showLog, setShowLog] = React.useState(false);
  const frameCounter = React.useRef(0);
  const refreshInFlight = React.useRef(false);
  const refreshQueued = React.useRef(false);

  const refresh = React.useCallback(async () => {
    // In-flight guard: the 2 s poll plus a slow CLI under TCG
    // can overlap, and overlapping polls race frameCounter /
    // setFramePath out of order (an older frame landing after a
    // newer one). A refresh requested mid-flight queues exactly
    // one follow-up instead of running concurrently or being
    // dropped, so post-action refreshes still land.
    if (refreshInFlight.current) {
      refreshQueued.current = true;
      return;
    }
    refreshInFlight.current = true;
    try {
      const [p, s] = await Promise.all([
        emu<PackStatus>(`pack-status${simFlag}`),
        emu<EmuStatus>(`status ${PROFILE}`),
      ]);
      setPack(p);
      setStatus(s);
      if (s && s.running) {
        // Rotate frame filenames: the changing image source is
        // what marks the frame rect damaged each poll (one fixed
        // path would let damage-limited present skip the
        // repaint), and the host presenter revalidates each
        // path's mtime/size, so a rewritten frame paints the
        // new pixels instead of the first texture cached for
        // that path (GF65 2026-12-25: paint froze after ~8 s,
        // cycling the first 4 frames until app restart). The
        // frame verdict is consumed, never discarded (GF65
        // 2026-12-23: serial claimed lock-ready, frame was
        // QEMU's placeholder, and the app printed "phone lock
        // screen up" from serial only).
        const n = frameCounter.current++ % 4;
        const out = `/var/lib/sevyn/emulators/${PROFILE}/frame-${n}.png`;
        const f = await emu<FrameStatus>(`frame ${PROFILE} --out ${out}`);
        if (f && f.path) {
          setFramePath(f.path);
          setFrame(f);
        }
        const l = await emu<LogStatus>(`log ${PROFILE} --lines 40`);
        if (l && l.lines) setLog(l);
      } else {
        setFrame(null);
      }
    } finally {
      refreshInFlight.current = false;
      if (refreshQueued.current) {
        refreshQueued.current = false;
        void refresh();
      }
    }
  }, [PROFILE, simFlag]);

  // After a tap/key the guest needs a beat to repaint; refresh
  // shortly after instead of waiting out the 2 s poll, so unlock
  // feedback feels live. The in-flight guard queues it if a poll
  // is already running.
  const refreshSoon = React.useCallback(() => {
    setTimeout(() => void refresh(), 700);
  }, [refresh]);

  React.useEffect(() => {
    setFramePath(null);
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [refresh, mode]);

  const installPack = async () => {
    setInstalling(true);
    setInstallError(null);
    try {
      const r = await emu<PackStatus>(`install-pack${simFlag}`);
      if (r && r.error && !r.ready) {
        setInstallError(r.hint || r.error);
      }
      await refresh();
    } catch (e) {
      setInstallError(String(e));
    } finally {
      setInstalling(false);
    }
  };

  const removePack = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setConfirmDelete(false);
    setBusy(true);
    setActionError(null);
    try {
      const r = await emu<{ error?: string }>(`remove-pack${simFlag}`);
      if (r && r.error) setActionError(`Delete pack failed: ${r.error}`);
      await refresh();
    } catch (e) {
      setActionError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const act = async (args: string) => {
    setBusy(true);
    if (args.startsWith("start") && !(status && status.exists)) {
      await emu(`create ${PROFILE}${simFlag}`);
    }
    setActionError(null);
    try {
      // Surface engine errors (Start -> QEMU exited early: ...)
      // instead of silently falling back to stopped (GF65
      // 2026-12-22 pack 1.0.1 missing QEMU modules).
      const r = await emu<{ error?: string }>(args);
      if (r && r.error) {
        const verb = args.split(" ")[0];
        setActionError(
          `${verb.charAt(0).toUpperCase()}${verb.slice(1)} failed: ${r.error}`,
        );
      }
      await refresh();
    } catch (e) {
      setActionError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const tapCell = (col: number, row: number) => {
    const x = Math.round(((col + 0.5) / TAP_COLS) * GUEST_W);
    const y = Math.round(((row + 0.5) / TAP_ROWS) * GUEST_H);
    void emu(`tap ${PROFILE} ${x} ${y}`).then(() => refreshSoon());
  };

  const pressKey = (key: string) => {
    void emu(`key ${PROFILE} ${key}`).then(() => refreshSoon());
  };

  const running = !!(status && status.running);
  // Believe the frame over serial: a placeholder frame is never
  // "lock screen up", whatever the serial verdict claims.
  const placeholder = running && frame?.placeholderLike === true;
  const displayInactive =
    running && (status?.displayActive === false || frame?.displayActive === false);
  const lockUp =
    running &&
    !placeholder &&
    !displayInactive &&
    status?.lockReady === true &&
    frame?.placeholderLike === false;
  const packInstalled = !!(pack && (pack.installed || pack.version));
  const latestVersion =
    mode === "simulator" ? LATEST_SIM_PACK_VERSION : LATEST_PACK_VERSION;
  const latestSize =
    pack?.defaultPack?.version === latestVersion
      ? pack.defaultPack.sizeBytes ||
        (mode === "simulator" ? LATEST_SIM_PACK_SIZE : LATEST_PACK_SIZE)
      : mode === "simulator"
        ? LATEST_SIM_PACK_SIZE
        : LATEST_PACK_SIZE;
  // The native installer in an older nightly still downloads its
  // own baked pack, so a newer app-baked pack cannot install
  // until that nightly is applied — say so instead of offering
  // an Update button that would reinstall the old pack.
  const updateNeedsNightly =
    mode === "emulator" &&
    !!(
    pack?.defaultPack?.version &&
    versionOlder(pack.defaultPack.version, LATEST_PACK_VERSION)
  );
  const packOutdated =
    !!(
      pack &&
      (pack.outdated || (pack.version && versionOlder(pack.version, latestVersion)))
    );
  const packReady = !!(pack && pack.ready) && !packOutdated;
  const showPackAction = !packReady || packOutdated || updateNeedsNightly;
  const frameW = 300;
  const frameH = Math.round((frameW * GUEST_H) / GUEST_W);

  const button = (label: string, args: string, enabled: boolean) => (
    <Pressable
      onPress={() => enabled && !busy && void act(args)}
      style={{
        backgroundColor: enabled ? "#1f2937" : "#374151",
        borderRadius: 10,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 9,
        paddingBottom: 9,
        marginRight: 8,
        marginBottom: 8,
      }}
    >
      <Text style={{ color: "#f9fafb", fontSize: 14 }}>{label}</Text>
    </Pressable>
  );

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "row",
        backgroundColor: "#0b0f14",
        padding: 20,
      }}
    >
      {/* Phone frame */}
      <View
        style={{
          width: frameW + 16,
          height: frameH + 16,
          borderRadius: 44,
          backgroundColor: "#111827",
          padding: 8,
        }}
      >
        <View
          style={{
            width: frameW,
            height: frameH,
            borderRadius: 36,
            backgroundColor: "#000000",
          }}
        >
          {framePath && running ? (
            <Image
              source={framePath}
              resizeMode="cover"
              style={{ width: frameW, height: frameH, borderRadius: 36 }}
            />
          ) : (
            <View
              style={{
                width: frameW,
                height: frameH,
                alignItems: "center",
                justifyContent: "center",
                padding: 24,
              }}
            >
              <Text style={{ color: "#9ca3af", fontSize: 15, textAlign: "center" }}>
                {packOutdated
                  ? `Pack ${pack?.version ?? ""} outdated — update to ${latestVersion}`
                  : !packReady
                    ? `${mode === "simulator" ? "Phone Simulator" : "ARM Emulator"} pack not installed`
                    : running
                      ? `Booting ${mode === "simulator" ? "Phone Simulator" : "ARM SevynOS"}…`
                      : "Emulator stopped"}
              </Text>
            </View>
          )}
          {/* Tap grid over the frame */}
          {running ? (
            <View
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                width: frameW,
                height: frameH,
              }}
            >
              {Array.from({ length: TAP_ROWS }, (_, row) => (
                <View key={row} style={{ flexDirection: "row", flex: 1 }}>
                  {Array.from({ length: TAP_COLS }, (_, col) => (
                    <Pressable
                      key={col}
                      onPress={() => tapCell(col, row)}
                      style={{ flex: 1 }}
                    >
                      <View style={{ flex: 1 }} />
                    </Pressable>
                  ))}
                </View>
              ))}
            </View>
          ) : null}
        </View>
      </View>

      {/* Control rail */}
      <View style={{ flex: 1, paddingLeft: 24 }}>
        <Text style={{ color: "#f9fafb", fontSize: 24, fontWeight: "700" }}>
          {mode === "simulator" ? "Phone Simulator" : "ARM Emulator"}
        </Text>
        <View style={{ flexDirection: "row", marginTop: 10 }}>
          {(["simulator", "emulator"] as Mode[]).map((m) => (
            <Pressable
              key={m}
              onPress={() => !running && setMode(m)}
              style={{
                backgroundColor: mode === m ? "#0ea5e9" : "#1f2937",
                borderRadius: 10, paddingLeft: 14, paddingRight: 14,
                paddingTop: 9, paddingBottom: 9, marginRight: 8,
              }}
            >
              <Text style={{ color: "#f9fafb", fontSize: 14, fontWeight: "600" }}>
                {m === "simulator" ? "Simulator (fast)" : "ARM (verification)"}
              </Text>
            </Pressable>
          ))}
        </View>
        <Text style={{ color: "#9ca3af", fontSize: 14, marginTop: 6 }}>
          {mode === "simulator"
            ? "Native x86_64 SevynOS guest in QEMU/KVM — same phone shell and same apps, responsive."
            : "Real aarch64 SevynOS in QEMU (virtio-gpu, phone shell 384×832)."}
        </Text>
        <Text style={{ color: "#fbbf24", fontSize: 13, marginTop: 10 }}>
          {(status && status.perfLabel) || (pack && pack.perfLabel) || "Checking pack…"}
        </Text>
        {showPackAction ? (
          <View style={{ marginTop: 12 }}>
            <Text style={{ color: "#f87171", fontSize: 14 }}>
              {installing
                ? "Installing pack… downloading + verifying (this takes a while on Wi-Fi)."
                : updateNeedsNightly
                  ? `Pack ${latestVersion} needs the latest nightly first — apply the system update, reboot, then update the pack here.`
                  : packOutdated
                    ? `Pack ${pack?.version ?? ""} is outdated. Update replaces it with ${latestVersion} — no need to delete the old pack first.`
                    : (pack && (pack.hint || pack.error)) ||
                      "The QEMU + guest pack is an on-demand download, " +
                        "not part of the base image."}
            </Text>
            {installError ? (
              <Text style={{ color: "#f87171", fontSize: 13, marginTop: 8 }}>
                {`Install failed: ${installError}`}
              </Text>
            ) : null}
            {running ? (
              <Text style={{ color: "#fbbf24", fontSize: 13, marginTop: 8 }}>
                Stop the emulator first — updating the pack while the guest is running
                would leave the old guest up under the new pack version.
              </Text>
            ) : null}
            <Pressable
              onPress={() =>
                !installing && !running && !updateNeedsNightly && void installPack()
              }
              style={{
                backgroundColor:
                  installing || running || updateNeedsNightly ? "#374151" : "#0ea5e9",
                borderRadius: 10,
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 11,
                paddingBottom: 11,
                marginTop: 12,
                alignSelf: "flex-start",
              }}
            >
              <Text style={{ color: "#f9fafb", fontSize: 15, fontWeight: "600" }}>
                {installing
                  ? "Installing…"
                  : updateNeedsNightly
                    ? "Apply nightly first to update pack"
                    : running
                      ? "Stop first to update pack"
                      : `${packInstalled ? `Update pack to ${latestVersion}` : "Install pack"} (~${Math.round(latestSize / 1000000)} MB)`}
              </Text>
            </Pressable>
            {packInstalled && !running ? (
              <Pressable
                onPress={() => !installing && !busy && void removePack()}
                style={{
                  backgroundColor: confirmDelete ? "#dc2626" : "#374151",
                  borderRadius: 10,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 11,
                  paddingBottom: 11,
                  marginTop: 8,
                  alignSelf: "flex-start",
                }}
              >
                <Text style={{ color: "#f9fafb", fontSize: 15, fontWeight: "600" }}>
                  {confirmDelete ? "Tap again to delete pack" : "Delete pack"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          <View style={{ marginTop: 12 }}>
            <Text
              style={{ color: displayInactive ? "#f87171" : "#6ee7b7", fontSize: 13 }}
            >
              {`Pack ${pack?.version ?? ""} ready · ${
                running
                  ? displayInactive
                    ? "display inactive — guest display never turned on. Tap Stop, then Start to retry."
                    : lockUp
                      ? "phone lock screen up"
                      : placeholder && status?.lockReady
                        ? "display not active yet — frame is still the placeholder, waiting for first present"
                        : mode === "simulator" ? "booting" : "booting (TCG takes minutes)"
                  : "stopped"
              }`}
            </Text>
            {displayInactive && status?.hint ? (
              <Text style={{ color: "#fbbf24", fontSize: 13, marginTop: 6 }}>
                {status.hint}
              </Text>
            ) : null}
            {!running ? (
              <Pressable
                onPress={() => !busy && void removePack()}
                style={{
                  backgroundColor: confirmDelete ? "#dc2626" : "#374151",
                  borderRadius: 10,
                  paddingLeft: 14,
                  paddingRight: 14,
                  paddingTop: 9,
                  paddingBottom: 9,
                  marginTop: 8,
                  alignSelf: "flex-start",
                }}
              >
                <Text style={{ color: "#f9fafb", fontSize: 14 }}>
                  {confirmDelete ? "Tap again to delete pack" : "Delete pack"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        )}

        <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 20 }}>
          {button("Start", `start ${PROFILE}`, packReady && !running)}
          {button("Stop", `stop ${PROFILE}`, running)}
          {button("Power", `power ${PROFILE}`, running)}
          {button("Reset", `reset ${PROFILE}`, running)}
          {button(
            "Wipe profile",
            `reset-profile ${PROFILE}`,
            !running && !!(status && status.exists),
          )}
        </View>

        <Text style={{ color: "#9ca3af", fontSize: 13, marginTop: 12 }}>
          Tap the frame to touch the guest. A fresh guest has no passcode — tap the frame
          to unlock into setup. Passcode keys (only if a passcode is set on the guest):
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 8 }}>
          {"1234567890".split("").map((d) => (
            <Pressable
              key={d}
              onPress={() => running && pressKey(d)}
              style={{
                backgroundColor: "#1f2937",
                borderRadius: 10,
                width: 44,
                height: 44,
                alignItems: "center",
                justifyContent: "center",
                marginRight: 8,
                marginBottom: 8,
              }}
            >
              <Text style={{ color: "#f9fafb", fontSize: 16 }}>{d}</Text>
            </Pressable>
          ))}
          <Pressable
            onPress={() => running && pressKey("return")}
            style={{
              backgroundColor: "#1f2937",
              borderRadius: 10,
              height: 44,
              alignItems: "center",
              justifyContent: "center",
              paddingLeft: 16,
              paddingRight: 16,
              marginBottom: 8,
            }}
          >
            <Text style={{ color: "#f9fafb", fontSize: 14 }}>Enter</Text>
          </Pressable>
        </View>

        {actionError || (!running && status?.lastError) ? (
          <Text style={{ color: "#f87171", fontSize: 13, marginTop: 12 }}>
            {Array.from(
              new Set(
                (actionError || `Last start error: ${status?.lastError}`).split("\n"),
              ),
            ).join("\n")}
          </Text>
        ) : null}

        <Pressable
          onPress={() => setShowLog(!showLog)}
          style={{
            backgroundColor: "#1f2937",
            borderRadius: 10,
            paddingLeft: 14,
            paddingRight: 14,
            paddingTop: 9,
            paddingBottom: 9,
            marginTop: 16,
            alignSelf: "flex-start",
          }}
        >
          <Text style={{ color: "#f9fafb", fontSize: 14 }}>
            {showLog ? "Hide serial log" : "Show serial log"}
          </Text>
        </Pressable>
        {showLog ? (
          <View style={{ marginTop: 10 }}>
            <Text style={{ color: "#9ca3af", fontSize: 12 }}>
              {`renderer=${log?.renderer || status?.renderer || "unknown"} boot=${log?.bootId || status?.bootId || "unknown"} pack=${log?.packVersion || status?.packVersion || pack?.version || "unknown"}`}
            </Text>
            <Text style={{ color: "#6b7280", fontSize: 11, marginTop: 6 }}>
              {(log?.lines || []).slice(-25).join("\n") ||
                "No serial log yet — Start the emulator first."}
            </Text>
          </View>
        ) : null}

        <Text style={{ color: "#6b7280", fontSize: 12, marginTop: 16 }}>
          CLI: sevyn emulator
          install-pack|remove-pack|create|start|stop|status|screenshot|tap|key
        </Text>
      </View>
    </View>
  );
}
