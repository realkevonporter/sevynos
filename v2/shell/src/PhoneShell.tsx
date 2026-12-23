// SevynOS ARM A2 — phone shell (lock / home / texts / calls core).
// Same shared core as desktop: tokens, theme, Wallpaper, app icons
// (icons.ts staged paths), BlurView glass dock, host verifyPasscode
// (host enforces lockout). Telephony/battery honest-absent on
// QEMU/Pi: no fake modem, no fake battery %.

import * as React from "react";
import { View, Text, Pressable, Image, BlurView } from "./host";
import { colorsFor, type ThemeMode } from "./theme";
import { Wallpaper } from "./Wallpaper";
import { normalizeWallpaperStyle, normalizeWallpaperColor } from "./wallpaper-variants";
import { appIconPath } from "./icons";
import { VectorIcon, batteryIconName } from "./vector-icon";
import { Onboarding } from "./Onboarding";
import { getStatusSnapshot, subscribeStatus } from "../../rn/renderer/sevyn-renderer";
import {
  PHONE_APPS,
  PHONE_DOCK_APPS,
  batteryLabel,
  createPasscodeEntry,
  createPhoneShell,
  createTelephony,
  formatPhoneClock,
  formatPhoneDate,
  lockTapAction,
  parsePasscodeStatus,
  phoneLayout,
  type PasscodeStatus,
} from "./phone-shell-model";

export interface PhoneShellProps {
  width: number;
  height: number;
  mode?: ThemeMode;
}

function readSetting(key: string): string | null {
  try {
    const raw = Sevyn.exec("sevyn settings get " + key);
    const nl = raw.indexOf("\n");
    if (nl < 0) return null;
    const m = raw.slice(nl + 1).match(new RegExp(key + "=([^\\s]+)"));
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// Passcode record state, NOT host-verify availability: a fresh
// guest has Sevyn.verifyPasscode but no passcode set, and showing
// a pad then is a dead end (GF65 2026-12-23, pack 1.0.5).
function readPasscodeStatus(): PasscodeStatus {
  try {
    return parsePasscodeStatus(Sevyn.exec("sevyn lock status"));
  } catch {
    return "unknown";
  }
}

const LOCK_STATUS_MAX_RETRIES = 5;

export function PhoneShell(props: PhoneShellProps): React.ReactElement {
  const mode = props.mode ?? "dark";
  const colors = colorsFor(mode);
  const layout = phoneLayout(props.width, props.height);
  const shellRef = React.useRef(createPhoneShell());
  const telephonyRef = React.useRef(createTelephony(null));
  const passcodeRef = React.useRef(
    createPasscodeEntry(
      typeof Sevyn.verifyPasscode === "function"
        ? (code: string) => Sevyn.verifyPasscode(code)
        : null,
    ),
  );
  const [, setTick] = React.useState(0);
  const rerender = () => setTick((t) => t + 1);
  const shell = shellRef.current;
  const [now, setNow] = React.useState(() => new Date());
  const [padShown, setPadShown] = React.useState(false);
  const [padMessage, setPadMessage] = React.useState("");
  const [passcodeStatus, setPasscodeStatus] =
    React.useState<PasscodeStatus>(readPasscodeStatus);
  const [lockAttempts, setLockAttempts] = React.useState(0);
  const prevScreenRef = React.useRef(shell.screen);
  const status = React.useSyncExternalStore(subscribeStatus, getStatusSnapshot) as Record<
    string,
    string | undefined
  >;
  const battery = batteryLabel(status);
  const [wallpaperStyle] = React.useState(() =>
    normalizeWallpaperStyle(readSetting("wallpaperStyle")),
  );
  const [wallpaperColor] = React.useState(() =>
    normalizeWallpaperColor(readSetting("wallpaperColor")),
  );

  React.useEffect(() => {
    const timer = setTimeout(() => setNow(new Date()), 1000);
    return () => clearTimeout(timer);
  }, [now]);

  // Re-read the passcode record every time the lock engages, so a
  // passcode set during onboarding (or cleared in recovery) is
  // honoured on the next lock instead of a stale mount-time read.
  React.useEffect(() => {
    if (shell.screen === "lock" && prevScreenRef.current !== "lock") {
      setPadShown(false);
      setPadMessage("");
      setLockAttempts(0);
      setPasscodeStatus(readPasscodeStatus());
    }
    prevScreenRef.current = shell.screen;
  });

  // Unknown (exec bridge not up yet at boot): bounded retry, then
  // an honest unavailable state with tap-to-retry. Never unlock
  // on a guess.
  React.useEffect(() => {
    if (shell.screen !== "lock") return;
    if (passcodeStatus !== "unknown") return;
    if (lockAttempts >= LOCK_STATUS_MAX_RETRIES) return;
    const timer = setTimeout(() => {
      setLockAttempts((a) => a + 1);
      setPasscodeStatus(readPasscodeStatus());
    }, 1000);
    return () => clearTimeout(timer);
  }, [passcodeStatus, lockAttempts, shell.screen]);

  const tapLock = () => {
    const action = lockTapAction(passcodeStatus, readSetting("onboardingCompleted"));
    if (action === "pad") {
      setPadShown(true);
    } else if (action === "onboarding") {
      shell.startOnboarding();
    } else if (action === "home") {
      shell.unlock();
    } else if (action === "unknown") {
      // Tap-to-retry after the bounded retries are exhausted.
      setLockAttempts(0);
      setPasscodeStatus(readPasscodeStatus());
    }
    // corrupt: stay locked; the recovery guidance is on screen
    // and a re-read happens on the next lock engage.
    rerender();
  };

  const pressDigit = (d: string) => {
    const res = passcodeRef.current.press(d);
    if (res.state === "unlocked") {
      setPadMessage("");
      setPadShown(false);
      if (readSetting("onboardingCompleted") === "1") shell.unlock();
      else shell.startOnboarding();
    } else if (res.state === "wrong") {
      setPadMessage(
        res.retryAfter && res.retryAfter > 0
          ? "Try again in " + res.retryAfter + " seconds"
          : "Wrong passcode",
      );
    } else if (res.state === "locked-out") {
      setPadMessage("Try again in " + res.retryAfter + " seconds");
    } else if (res.state === "unavailable") {
      setPadMessage("No passcode set on this device");
    } else if (res.state === "error") {
      setPadMessage("Passcode unavailable");
    } else {
      setPadMessage("");
    }
    rerender();
  };

  const appTile = (appId: string, size: number) => {
    const app = PHONE_APPS.find((a) => a.id === appId);
    if (!app) return null;
    return (
      <Pressable
        key={app.id}
        onPress={() => {
          shell.openApp(app.id);
          rerender();
        }}
        style={{ width: size, height: size + 20, alignItems: "center", justifyContent: "center" }}
      >
        <Image
          source={appIconPath(app.iconId, mode)}
          style={{ width: size - 12, height: size - 12, borderRadius: layout.radius }}
        />
        <Text style={{ color: colors.textPrimary, fontSize: 12 }}>{app.label}</Text>
      </Pressable>
    );
  };

  const statusBar = (
    <View
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: layout.width,
        height: layout.statusBarHeight,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingLeft: layout.margin,
        paddingRight: layout.margin,
      }}
    >
      <Text style={{ color: colors.textPrimary, fontSize: 15 }}>{formatPhoneClock(now)}</Text>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <VectorIcon
          name={telephonyRef.current.hasModem ? "cellular" : "cellular-outline"}
          size={16}
          color={colors.textSecondary}
          style={{ marginRight: 4 }}
        />
        <Text style={{ color: colors.textSecondary, fontSize: 13 }}>
          {telephonyRef.current.hasModem ? "Cellular" : "No modem"}
        </Text>
        {battery ? (
          <React.Fragment>
            <VectorIcon
              name={batteryIconName(
                status.battery == null ? null : parseFloat(status.battery),
                status["battery.state"] === "charging",
              )}
              size={20}
              color={colors.textSecondary}
              style={{ marginLeft: 8, marginRight: 4 }}
            />
            <Text style={{ color: colors.textSecondary, fontSize: 13 }}>{battery}</Text>
          </React.Fragment>
        ) : null}
      </View>
    </View>
  );

  let body: React.ReactElement;
  if (shell.screen === "lock") {
    const digits = passcodeRef.current.digits;
    body = (
      <View
        style={{
          position: "absolute",
          left: 0,
          top: layout.statusBarHeight,
          width: layout.width,
          height: layout.height - layout.statusBarHeight,
          alignItems: "center",
        }}
      >
        <Text style={{ color: colors.textSecondary, fontSize: 17, marginTop: 48 }}>
          {formatPhoneDate(now)}
        </Text>
        <Text style={{ color: colors.textPrimary, fontSize: 72 }}>{formatPhoneClock(now)}</Text>
        {!padShown || passcodeStatus !== "set" ? (
          <View style={{ alignItems: "center", marginTop: 120, paddingLeft: 32, paddingRight: 32 }}>
            <Pressable
              onPress={tapLock}
              style={{
                height: layout.touchTarget,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: colors.textSecondary, fontSize: layout.bodySize }}>
                {passcodeStatus === "set"
                  ? "Tap to enter passcode"
                  : passcodeStatus === "unset"
                    ? "Tap to unlock"
                    : passcodeStatus === "corrupt"
                      ? "Passcode record damaged"
                      : lockAttempts >= LOCK_STATUS_MAX_RETRIES
                        ? "Passcode status unavailable — tap to retry"
                        : "Checking passcode…"}
              </Text>
            </Pressable>
            {passcodeStatus === "corrupt" ? (
              <Text
                style={{
                  color: colors.textSecondary,
                  fontSize: 14,
                  textAlign: "center",
                  marginTop: 16,
                }}
              >
                Recovery: reboot with sevyn.recovery=1, run `sevyn lock
                clear-passcode`, then set a new passcode in Settings.
              </Text>
            ) : null}
          </View>
        ) : (
          <View style={{ alignItems: "center", marginTop: 24 }}>
            <Text style={{ color: colors.textPrimary, fontSize: 20 }}>
              {"●".repeat(digits.length) + "○".repeat(6 - digits.length)}
            </Text>
            {padMessage ? (
              <Text style={{ color: colors.textSecondary, fontSize: 14 }}>{padMessage}</Text>
            ) : null}
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                width: 264,
                justifyContent: "center",
                marginTop: 16,
              }}
            >
              {["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "DEL"].map((d) =>
                d === "" ? (
                  <View key="blank" style={{ width: 72, height: 72, margin: 8 }} />
                ) : (
                  <Pressable
                    key={d}
                    onPress={() => {
                      if (d === "DEL") {
                        passcodeRef.current.delete();
                        rerender();
                      } else pressDigit(d);
                    }}
                    style={{
                      width: 72,
                      height: 72,
                      margin: 8,
                      borderRadius: 36,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: colors.surface,
                    }}
                  >
                    {d === "DEL" ? (
                      <VectorIcon
                        name="backspace-outline"
                        size={26}
                        color={colors.textPrimary}
                      />
                    ) : (
                      <Text style={{ color: colors.textPrimary, fontSize: 28 }}>{d}</Text>
                    )}
                  </Pressable>
                ),
              )}
            </View>
          </View>
        )}
      </View>
    );
  } else if (shell.screen === "onboarding") {
    body = (
      <View
        style={{
          position: "absolute",
          left: 0,
          top: layout.statusBarHeight,
          width: layout.width,
          height: layout.height - layout.statusBarHeight,
        }}
      >
        <Onboarding
          mode={mode}
          width={layout.width}
          onComplete={() => {
            shell.completeOnboarding();
            rerender();
          }}
        />
      </View>
    );
  } else if (shell.screen === "app" && shell.app) {
    const app = PHONE_APPS.find((a) => a.id === shell.app);
    const isTelephony = shell.app === "messages" || shell.app === "phone";
    body = (
      <View
        style={{
          position: "absolute",
          left: 0,
          top: layout.statusBarHeight,
          width: layout.width,
          height: layout.height - layout.statusBarHeight - layout.homeIndicatorHeight,
          paddingLeft: layout.margin,
          paddingRight: layout.margin,
        }}
      >
        <Text style={{ color: colors.textPrimary, fontSize: layout.titleSize }}>
          {app ? app.label : shell.app}
        </Text>
        <Text style={{ color: colors.textSecondary, fontSize: layout.bodySize }}>
          {isTelephony && !telephonyRef.current.hasModem
            ? "No modem on this device — texts and calls need telephony hardware (ModemManager/QMI on OnePlus 6T; VoLTE audio unproven)."
            : "Coming with the phone app bundle."}
        </Text>
        <Pressable
          onPress={() => {
            shell.goHome();
            rerender();
          }}
          style={{
            height: layout.touchTarget,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.surface,
            borderRadius: layout.radius,
          }}
        >
          <VectorIcon
            name="home-outline"
            size={18}
            color={colors.textPrimary}
            style={{ marginRight: 6 }}
          />
          <Text style={{ color: colors.textPrimary, fontSize: layout.bodySize }}>Home</Text>
        </Pressable>
      </View>
    );
  } else {
    body = (
      <View
        style={{
          position: "absolute",
          left: 0,
          top: layout.statusBarHeight,
          width: layout.width,
          height:
            layout.height - layout.statusBarHeight - layout.homeIndicatorHeight - layout.dockHeight,
          paddingLeft: layout.margin,
          paddingRight: layout.margin,
          flexDirection: "row",
          flexWrap: "wrap",
        }}
      >
        {PHONE_APPS.map((app) => appTile(app.id, layout.iconSize))}
      </View>
    );
  }

  const dock =
    shell.screen === "home" ? (
      <BlurView
        style={{
          position: "absolute",
          left: layout.margin,
          top: layout.height - layout.homeIndicatorHeight - layout.dockHeight,
          width: layout.width - layout.margin * 2,
          height: layout.dockHeight,
          borderRadius: layout.radius,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-around",
        }}
      >
        {PHONE_DOCK_APPS.map((id) => appTile(id, 64))}
      </BlurView>
    ) : null;

  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: layout.width,
        height: layout.height,
        backgroundColor: colors.background,
      }}
    >
      <Wallpaper style={wallpaperStyle} color={wallpaperColor} />
      {statusBar}
      {body}
      {dock}
      <View
        style={{
          position: "absolute",
          left: layout.width / 2 - 60,
          top: layout.height - layout.homeIndicatorHeight + 8,
          width: 120,
          height: 5,
          borderRadius: 3,
          backgroundColor: colors.textSecondary,
        }}
      />
    </View>
  );
}
