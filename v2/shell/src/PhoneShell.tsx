// SevynOS ARM A2 — phone shell (lock / home / texts / calls core).
// Same shared core as desktop: tokens, theme, Wallpaper, app icons
// (icons.ts staged paths), BlurView glass dock, host verifyPasscode
// (host enforces lockout). Telephony/battery honest-absent on
// QEMU/Pi: no fake modem, no fake battery %.
//
// Home and dock render the INSTALLED registry (appd, via the
// renderer's app store — the desktop shell's source), ordered by
// the phone preference in phone-shell-model.js. A tap launches
// the real app window through Sevyn.launchApp (focus when a
// single-instance app is already running): the same .sevyn
// bundles as the laptop, responsive at phone width, no mobile
// forks and no in-shell placeholder screens. A refused launch
// says so on the home screen instead of pretending to open.

import * as React from "react";
import { View, Text, Pressable, Image, BlurView, ScrollView } from "./host";
import { colorsFor, type ThemeMode } from "./theme";
import { Wallpaper } from "./Wallpaper";
import { normalizeWallpaperStyle, normalizeWallpaperColor } from "./wallpaper-variants";
import { appIconPath } from "./icons";
import { VectorIcon, batteryIconName } from "./vector-icon";
import { Onboarding } from "./Onboarding";
import { ToastOverlay } from "./ToastOverlay";
import {
  getAppsSnapshot,
  getStatusSnapshot,
  subscribeApps,
  subscribeStatus,
} from "../../rn/renderer/sevyn-renderer";
import {
  batteryLabel,
  createPasscodeEntry,
  createPhoneShell,
  createTelephony,
  formatPhoneClock,
  formatPhoneDate,
  launchPhoneApp,
  lockTapAction,
  parsePasscodeStatus,
  phoneDockApps,
  phoneHomeApps,
  phoneLayout,
  type InstalledPhoneApp,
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
  // Installed apps + running set from appd (the renderer's app
  // store re-LISTs until appd answers, so a first-boot registry
  // seed fills the grid seconds after mount — and INSTALLED /
  // UNINSTALLED events keep it current, e.g. a Store install).
  const appsSnap = React.useSyncExternalStore(subscribeApps, getAppsSnapshot);
  const homeApps = phoneHomeApps(appsSnap.apps);
  const dockApps = phoneDockApps(appsSnap.apps);
  const runningApps = new Set(appsSnap.running);
  const [launchError, setLaunchError] = React.useState("");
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

  const tapApp = (app: InstalledPhoneApp) => {
    const res = launchPhoneApp(
      app,
      appsSnap.running,
      typeof Sevyn.launchApp === "function" ? (id) => Sevyn.launchApp(id) : null,
      typeof Sevyn.focusApp === "function" ? (id) => Sevyn.focusApp(id) : null,
    );
    // Honest failure on the home screen; success clears any
    // earlier failure (the app window covers the shell).
    setLaunchError(
      res.ok
        ? ""
        : res.action === "focus"
          ? "Couldn't bring " + app.name + " to the front. Try again."
          : "Couldn't open " +
            app.name +
            ". The app service refused the launch — try again, or restart if it keeps happening.",
    );
  };

  const appTile = (
    app: InstalledPhoneApp,
    size: number,
    showLabel: boolean,
    marginRight = 0,
  ) => {
    const iconSize = size - 12;
    // Installed bundle icon for the theme, over the staged stock
    // icon, over the registry monogram (the desktop Dock's stack:
    // a missing file draws nothing and the layer under shows).
    const bundleIcon = mode === "light" ? app.iconLight : app.iconDark;
    return (
      <Pressable
        key={app.id}
        testID={"phone-app-" + app.id}
        onPress={() => tapApp(app)}
        style={{
          width: size,
          height: showLabel ? size + 26 : size + 8,
          alignItems: "center",
          justifyContent: "center",
          marginRight,
        }}
      >
        <View
          style={{
            width: iconSize,
            height: iconSize,
            backgroundColor: app.color,
            borderRadius: layout.radius,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text
            style={{
              color: "#ffffff",
              fontSize: Math.max(16, iconSize * 0.44),
              fontWeight: "bold",
              textAlign: "center",
            }}
          >
            {app.glyph}
          </Text>
          <Image
            source={appIconPath(app.id, mode)}
            style={{
              position: "absolute",
              left: -iconSize * 0.06,
              top: -iconSize * 0.06,
              width: iconSize * 1.12,
              height: iconSize * 1.12,
            }}
          />
          {bundleIcon && bundleIcon.startsWith("/") ? (
            <Image
              source={bundleIcon}
              style={{
                position: "absolute",
                left: -iconSize * 0.06,
                top: -iconSize * 0.06,
                width: iconSize * 1.12,
                height: iconSize * 1.12,
              }}
            />
          ) : null}
        </View>
        {showLabel ? (
          <Text style={{ color: colors.textPrimary, fontSize: 12, marginTop: 4 }}>
            {app.name}
          </Text>
        ) : null}
        <View
          style={{
            width: 5,
            height: 5,
            borderRadius: 3,
            marginTop: 3,
            backgroundColor: runningApps.has(app.id) ? colors.textPrimary : "transparent",
          }}
        />
      </Pressable>
    );
  };

  const sbHidden = status["statusBar.hidden"] === "true";
  const sbDark = status["statusBar.barStyle"] === "dark-content";
  const sbLight = status["statusBar.barStyle"] === "light-content";
  const sbFg = sbDark ? "#000000" : sbLight ? "#ffffff" : sbFg;
  const sbFg2 = sbDark ? "#333333" : sbLight ? "#e5e5e5" : sbFg2;
  const statusBar = sbHidden ? null : (
    <View
      style={{
        backgroundColor: status["statusBar.translucent"] === "true" ? "transparent" : (status["statusBar.backgroundColor"] || "transparent"),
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
      <Text style={{ color: sbFg, fontSize: 15 }}>{formatPhoneClock(now)}</Text>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <VectorIcon
          name={telephonyRef.current.hasModem ? "cellular" : "cellular-outline"}
          size={16}
          color={sbFg2}
          style={{ marginRight: 4 }}
        />
        <Text style={{ color: sbFg2, fontSize: 13 }}>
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
              color={sbFg2}
              style={{ marginLeft: 8, marginRight: 4 }}
            />
            <Text style={{ color: sbFg2, fontSize: 13 }}>{battery}</Text>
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
  } else {
    // Home: the installed registry as a scrolling grid (rows of
    // layout.columns, the Launcher's proven ScrollView pattern —
    // more apps than fit must scroll, not clip). An empty
    // registry is stated plainly; the app store keeps re-LISTing
    // while appd seeds, so this fills in on its own at first boot.
    const rows: InstalledPhoneApp[][] = [];
    for (let i = 0; i < homeApps.length; i += layout.columns) {
      rows.push(homeApps.slice(i, i + layout.columns));
    }
    body = (
      <ScrollView
        style={{
          position: "absolute",
          left: 0,
          top: layout.statusBarHeight,
          width: layout.width,
          height:
            layout.height - layout.statusBarHeight - layout.homeIndicatorHeight - layout.dockHeight,
        }}
      >
        {homeApps.length === 0 ? (
          <View
            style={{
              alignItems: "center",
              paddingLeft: 32,
              paddingRight: 32,
              marginTop: 120,
            }}
          >
            <Text
              style={{
                color: colors.textPrimary,
                fontSize: layout.titleSize,
                textAlign: "center",
              }}
            >
              No apps installed
            </Text>
            <Text
              style={{
                color: colors.textSecondary,
                fontSize: layout.bodySize,
                textAlign: "center",
                marginTop: 12,
              }}
            >
              Installed apps appear here. If this doesn&apos;t change, the app
              service may not be running — restart the device.
            </Text>
          </View>
        ) : (
          rows.map((row, ri) => (
            <View
              key={ri}
              style={{
                flexDirection: "row",
                width: layout.width,
                paddingLeft: layout.margin,
                paddingRight: layout.margin,
                marginTop: ri === 0 ? 16 : 8,
              }}
            >
              {row.map((app, i) =>
                appTile(
                  app,
                  layout.iconSize,
                  true,
                  i === layout.columns - 1
                    ? 0
                    : Math.max(
                        0,
                        (layout.width -
                          layout.margin * 2 -
                          layout.columns * layout.iconSize) /
                          (layout.columns - 1),
                      ),
                ),
              )}
            </View>
          ))
        )}
      </ScrollView>
    );
  }

  const dock =
    shell.screen === "home" && dockApps.length > 0 ? (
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
        {dockApps.map((app) => appTile(app, 64, false))}
      </BlurView>
    ) : null;

  const launchErrorBanner =
    shell.screen === "home" && launchError ? (
      <Pressable
        testID="phone-launch-error"
        onPress={() => setLaunchError("")}
        style={{
          position: "absolute",
          left: layout.margin,
          top:
            layout.height -
            layout.homeIndicatorHeight -
            layout.dockHeight -
            76,
          width: layout.width - layout.margin * 2,
          minHeight: 64,
          borderRadius: layout.radius,
          backgroundColor: colors.surface,
          alignItems: "center",
          justifyContent: "center",
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 10,
          paddingBottom: 10,
        }}
      >
        <Text
          style={{
            color: colors.textPrimary,
            fontSize: 14,
            textAlign: "center",
          }}
        >
          {launchError}
        </Text>
      </Pressable>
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
      {launchErrorBanner}
      <ToastOverlay width={layout.width} height={layout.height} />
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
