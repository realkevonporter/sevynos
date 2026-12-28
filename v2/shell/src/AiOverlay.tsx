// SevynOS v2 — the AI overlay root (P9a) + the notification system.
//
// The overlay process's root (`sevyn-rn-host --overlay`): it renders
// the AI sidebar (ai.overlay === "open") AND the notification banner +
// Notification Center. The overlay is an Overlay layer surface (360px
// strip TOP|RIGHT), so the banner renders above app windows — the
// shell's Background layer surface could never raise one (why About
// became a toplevel window in #427). The overlay host runs with no
// --app, so it is trusted (every permission, sevyn-rn-host.cc:712) and
// can call Sevyn.subscribeComms with no host change.
//
// The overlay owns the notification store (notifications.ts): it is
// the only writer of /data/.sevyn/notifications.json. Cross-process
// signals are statusd keys only (NOTIFICATION_KEYS) — never JSON in a
// status value (statusd's value buffer is 64 chars).
//
// Banner rules (mockup annotation notes):
// - Message/app/download banners auto-dismiss after 6,500 ms; the
//   countdown ticks on a 250 ms loop and only ticks while the pointer
//   is outside the banner rect (hover holds it) and the banner is not
//   engaged (the user is not typing a reply).
// - Call banners are persistent (no timer) and are NEVER suppressed
//   by Focus. Message/download/app banners are suppressed while Focus
//   is on, and message banners are suppressed while Messages is the
//   focused app (the user sees the message live there) — the badge +
//   Center still collect in both cases.
// - Note 2: the badge clears for a thread only once that thread is
//   actually opened. Replying from the banner does NOT mark it read.
// - One banner at a time: a new arrival replaces the current banner
//   (the replaced item stays in the Center). A message arriving while
//   a call banner shows queues behind it.

import * as React from "react";
import { View } from "./host";
import { AiSidebar } from "./AiSidebar";
import { normalizeThemeMode } from "./theme";
import {
  subscribeStatus,
  getStatusSnapshot,
  subscribePointerMove,
} from "../../rn/renderer/sevyn-renderer";
import { NotificationBanner } from "./NotificationBanner";
import { NotificationCenter } from "./NotificationCenter";
import { Osd, type OsdKind } from "./Osd";
import {
  NOTIFICATION_KEYS,
  SYSTEM_NOTIFICATION_APP_ID,
  BANNER_DISMISS_MS,
  BANNER_HOLD_TICK_MS,
  addNotification,
  markRoomRead,
  markItemRead,
  clearAll,
  removeNotification,
  unreadTotal,
  newestUnreadMessageRoomId,
  truncatePreview,
  senderShortName,
  readNotificationFile,
  writeNotificationFile,
  readInboxPost,
  deleteInboxPost,
  verifyAppNotificationPermission,
  updateAvailableNotification,
  updateRestartNotification,
  readCommsStatus,
  readCommsRooms,
  recordNotificationEvent,
  type NotificationItem,
  type NotificationFile,
  type CommsRoom,
} from "./notifications";

interface AiOverlayStatusSnapshot {
  "ai.overlay"?: string;
  "notifications.unread"?: string;
  "notifications.center"?: string;
  "notifications.focus"?: string;
  "notifications.post"?: string;
  "notifications.newestUnread"?: string;
  "notifications.banner"?: string;
  "notifications.bannerEngaged"?: string;
  "notifications.dismiss"?: string;
  "messages.openRoom"?: string;
  "shell.focusedApp"?: string;
  "store.downloadComplete"?: string;
  "calls.activeCall"?: string;
  "update.available"?: string;
  "update.phase"?: string;
  "volume.osd"?: string;
  "brightness.osd"?: string;
  battery?: string;
  "battery.state"?: string;
}

interface CommsEvent {
  kind?: string;
  roomId?: string;
  eventId?: string;
  type?: string;
  sender?: string;
  body?: string;
  ts?: number;
  callId?: string;
  peer?: string;
  video?: boolean;
  reason?: string;
}

// One `sevyn settings get` field: the CLI prints `key=value` (the
// same shape `sevyn update status` prints, read with parseField in
// the apps). Null when the call fails or the field is absent — the
// normalizers repair that to the default. Mirrors Shell.tsx's
// readSetting: the overlay process reads the setting itself.
function readSetting(key: string): string | null {
  const raw = Sevyn.exec("sevyn settings get " + key);
  const nl = raw.indexOf("\n");
  if (nl < 0) return null;
  const m = raw.slice(nl + 1).match(new RegExp(key + "=([^\\s]+)"));
  return m ? m[1] : null;
}

// The banner zone, in overlay-surface coordinates: the strip is the
// surface (360px wide), and the banner sits at its top. Hovering
// anywhere in the top 160px holds the dismiss countdown.
const BANNER_HOLD_Y = 160;

export function AiOverlay(): React.ReactElement | null {
  const status = React.useSyncExternalStore(
    subscribeStatus,
    getStatusSnapshot,
  ) as AiOverlayStatusSnapshot;
  const sidebarOpen = status["ai.overlay"] === "open";
  const centerOpen = status[NOTIFICATION_KEYS.center] === "open";
  // Re-read on every render, so a mode/accent picked in Control
  // Center applies the next time the sidebar opens.
  const mode = normalizeThemeMode(readSetting("mode"));
  const accent = readSetting("accent");

  const [notif, setNotif] = React.useState<NotificationFile>(() =>
    readNotificationFile(),
  );
  const notifRef = React.useRef(notif);
  notifRef.current = notif;
  const [banner, setBanner] = React.useState<NotificationItem | null>(null);
  const bannerRef = React.useRef<NotificationItem | null>(null);
  bannerRef.current = banner;
  const queuedBannerRef = React.useRef<NotificationItem | null>(null);
  const [pointerOverBanner, setPointerOverBanner] = React.useState(false);
  const pointerOverBannerRef = React.useRef(false);
  const engagedRef = React.useRef(false);
  const roomsRef = React.useRef<CommsRoom[]>([]);
  const ownUserIdRef = React.useRef<string | null>(null);
  const lastPostRef = React.useRef<string>("");
  const lastDismissRef = React.useRef<string>("");
  const lastDownloadRef = React.useRef<string>("");
  const lastUpdateRef = React.useRef<string>("");
  const lastUpdatePhaseRef = React.useRef<string>("");
  const bannerRemainingRef = React.useRef(BANNER_DISMISS_MS);
  // OSD (gap unit 30): the shell SETs volume.osd / brightness.osd
  // ("<pct>:<nonce>") on hardware-key steps. The prev refs start
  // at the mount snapshot so an overlay restart never replays a
  // stale pill; a changed value shows the pill and (re)arms the
  // 1.5 s hide timer, so key repeat keeps it up.
  const [osd, setOsd] = React.useState<{ kind: OsdKind; value: number } | null>(null);
  const osdTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevVolumeOsdRef = React.useRef(status["volume.osd"] ?? "");
  const prevBrightnessOsdRef = React.useRef(status["brightness.osd"] ?? "");
  React.useEffect(() => {
    const show = (kind: OsdKind, raw: string): void => {
      const value = parseInt(raw.split(":")[0], 10);
      if (!Number.isFinite(value)) return;
      setOsd({ kind, value: Math.max(0, Math.min(100, value)) });
      if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
      osdTimerRef.current = setTimeout(() => setOsd(null), 1500);
    };
    const vol = status["volume.osd"] ?? "";
    const bright = status["brightness.osd"] ?? "";
    if (vol !== prevVolumeOsdRef.current) {
      prevVolumeOsdRef.current = vol;
      if (vol) show("volume", vol);
    } else if (bright !== prevBrightnessOsdRef.current) {
      prevBrightnessOsdRef.current = bright;
      if (bright) show("brightness", bright);
    }
  }, [status]);

  // --- publish helpers (stable: refs + setStatus only) -----------------
  const publishCounts = (file: NotificationFile): void => {
    Sevyn.setStatus(NOTIFICATION_KEYS.unread, String(unreadTotal(file)));
    Sevyn.setStatus(NOTIFICATION_KEYS.newestUnread, newestUnreadMessageRoomId(file));
  };
  const storeFile = (file: NotificationFile): void => {
    setNotif(file);
    writeNotificationFile(file);
    publishCounts(file);
  };

  // --- banner lifecycle ---------------------------------------------------
  const dismissBanner = React.useCallback((): void => {
    const current = bannerRef.current;
    bannerRef.current = null;
    setBanner(null);
    engagedRef.current = false;
    Sevyn.setStatus(NOTIFICATION_KEYS.banner, "0");
    Sevyn.setStatus(NOTIFICATION_KEYS.bannerEngaged, "0");
    // A message queued behind a call banner shows once the call
    // banner resolves.
    const queued = queuedBannerRef.current;
    queuedBannerRef.current = null;
    if (queued && current && current.kind === "call") {
      bannerRef.current = queued;
      setBanner(queued);
      Sevyn.setStatus(NOTIFICATION_KEYS.banner, "1");
      bannerRemainingRef.current = BANNER_DISMISS_MS;
    }
  }, []);

  const showBanner = React.useCallback((item: NotificationItem): void => {
    const current = bannerRef.current;
    if (current && current.kind === "call") {
      // A call banner is showing: the arrival queues behind it.
      queuedBannerRef.current = item;
      return;
    }
    bannerRef.current = item;
    setBanner(item);
    Sevyn.setStatus(NOTIFICATION_KEYS.banner, "1");
    bannerRemainingRef.current = BANNER_DISMISS_MS;
  }, []);

  const engageBanner = React.useCallback((): void => {
    if (engagedRef.current) return;
    engagedRef.current = true;
    Sevyn.setStatus(NOTIFICATION_KEYS.bannerEngaged, "1");
  }, []);

  // --- open an item's action ----------------------------------------------
  const openItem = React.useCallback(
    (item: NotificationItem): void => {
      // S4: a tap is the expo-notifications "response" — record it
      // for the app (kind "app" only; the helper filters).
      recordNotificationEvent(item, "response");
      if (item.action.type === "open-url") {
        // Deep-link registry: http(s) to the Browser, a registered
        // scheme to its app; unregistered schemes refuse in the CLI.
        Sevyn.exec(
          "sevyn open " +
            '"' +
            item.action.url.replace(/\\/g, "\\\\").replace(/"/g, '\\"') +
            '"',
        );
        storeFile(markItemRead(notifRef.current, item.id));
      } else if (item.action.type === "open-room") {
        Sevyn.setStatus(NOTIFICATION_KEYS.openRoom, item.action.roomId);
        Sevyn.launchApp("messages");
        storeFile(markRoomRead(notifRef.current, item.action.roomId));
      } else {
        // System update items deep-link into Settings → Software
        // Update (pane id "channel") via the gap-unit-20 key, set
        // before launch so a fresh Settings opens on the pane and a
        // running one switches to it.
        if (item.kind === "system") {
          Sevyn.setStatus(
            NOTIFICATION_KEYS.settingsSection,
            item.id.startsWith("battery-") ? "power" : "channel",
          );
        }
        // open-app: if the app is not installed yet (a download
        // banner before the install lands), fall back to the Store so
        // the user lands on the install dialog instead of nothing.
        const ok = Sevyn.launchApp(item.action.appId);
        if (!ok && item.action.appId !== "store") Sevyn.launchApp("store");
        storeFile(markItemRead(notifRef.current, item.id));
      }
      if (bannerRef.current && bannerRef.current.id === item.id) dismissBanner();
    },
    [dismissBanner],
  );

  // --- intake: one item into the store + (maybe) a banner -----------------
  const intake = React.useCallback(
    (item: NotificationItem, opts: { banner: boolean; force?: boolean }): void => {
      const next = addNotification(notifRef.current, item);
      if (next === notifRef.current) return; // duplicate id
      storeFile(next);
      recordNotificationEvent(item, "presented");
      if (!opts.banner) return;
      const focused = getStatusSnapshot()[NOTIFICATION_KEYS.focusedApp] as
        string | undefined;
      if (item.kind === "message" && focused === "messages") return;
      if (item.kind !== "call" && next.focus && !opts.force) return;
      showBanner(item);
    },
    [showBanner],
  );

  // --- mount: reads + subscriptions (once) --------------------------------
  React.useEffect(() => {
    // Publish the persisted counts on boot, so the shell's badge is
    // right after a reboot even before the first new arrival.
    publishCounts(notifRef.current);
    // S4 scheduler tick: the overlay is the always-running
    // notification owner, so it fires due scheduled notifications
    // (persistent store; overdue entries fire on this first tick).
    const tickDue = (): void => {
      try {
        Sevyn.exec("sevyn notify due");
      } catch {
        /* CLI absent in harness */
      }
    };
    tickDue();
    const dueTimer = setInterval(tickDue, 15000);
    // Push-relay tick: drain push.sevynos.org for every registered
    // app (`sevyn notify relay-poll` -> banner + remote event queue)
    // so remote push lands with the app closed. execAsync (off the
    // overlay thread — a network round trip must never freeze the
    // banner), in-flight guarded, slower than the due tick.
    let relayPollInFlight = false;
    const tickRelay = (): void => {
      if (relayPollInFlight) return;
      relayPollInFlight = true;
      try {
        Sevyn.execAsync("sevyn notify relay-poll")
          .catch(() => undefined)
          .then(() => {
            relayPollInFlight = false;
          });
      } catch {
        relayPollInFlight = false;
        /* CLI absent in harness */
      }
    };
    tickRelay();
    const relayTimer = setInterval(tickRelay, 30000);
    Sevyn.setStatus(NOTIFICATION_KEYS.focus, notifRef.current.focus ? "on" : "off");
    const st = readCommsStatus();
    ownUserIdRef.current = st && st.loggedIn ? st.userId : null;
    roomsRef.current = readCommsRooms();
    // Pointer moves (hover-hold): the strip IS the surface, so the
    // motion coordinates are surface-local — the banner zone is the
    // top of the strip.
    const unsubMove = subscribePointerMove((ev) => {
      const over = ev.y >= 0 && ev.y <= BANNER_HOLD_Y;
      if (over !== pointerOverBannerRef.current) {
        pointerOverBannerRef.current = over;
        setPointerOverBanner(over);
        // The move contract: return true when the listener changed
        // state, so the renderer re-presents (hover holds the banner
        // and reveals its X). Returning false here left the hover
        // state applied but never presented.
        return true;
      }
      return false;
    });
    // commsd push feed (P4): messages + call state. The typeof guard
    // leaves the mount reads as the fallback on a host without it.
    const host = Sevyn as unknown as {
      subscribeComms?: (fn: (ev: CommsEvent) => void) => () => void;
    };
    if (typeof host.subscribeComms !== "function")
      return () => {
        unsubMove();
        clearInterval(dueTimer);
        clearInterval(relayTimer);
      };
    const unsubComms = host.subscribeComms((ev) => {
      if (!ev || typeof ev.kind !== "string") return;
      if (ev.kind === "comms-event") {
        if (!ev.roomId || !ev.body || !ev.sender || !ev.eventId) return;
        // Own echoes are deduped by eventId in Messages; the shell
        // must not banner the user's own sent messages.
        if (ownUserIdRef.current && ev.sender === ownUserIdRef.current) return;
        const title = senderShortName(ev.sender);
        intake(
          {
            id: ev.eventId,
            kind: "message",
            appId: "messages",
            roomId: ev.roomId,
            sender: ev.sender,
            title,
            body: truncatePreview(ev.body),
            ts: typeof ev.ts === "number" ? ev.ts : Date.now(),
            read: false,
            action: { type: "open-room", roomId: ev.roomId },
          },
          { banner: true },
        );
        return;
      }
      if (ev.kind === "call-incoming") {
        if (!ev.callId || !ev.peer) return;
        roomsRef.current = readCommsRooms();
        const title = senderShortName(ev.peer);
        intake(
          {
            id: ev.callId,
            kind: "call",
            appId: "calls",
            roomId: ev.roomId,
            sender: ev.peer,
            title,
            body: ev.video ? "Incoming video call…" : "Incoming call…",
            ts: Date.now(),
            read: false,
            action: { type: "open-app", appId: "calls" },
          },
          { banner: true },
        );
        return;
      }
      if (ev.kind === "call-ended" || ev.kind === "call-answered") {
        const current = bannerRef.current;
        if (current && current.kind === "call" && current.id === ev.callId) {
          if (ev.kind === "call-ended") {
            Sevyn.setStatus(NOTIFICATION_KEYS.activeCall, "");
          }
          dismissBanner();
        }
        return;
      }
    });
    return () => {
      unsubMove();
      unsubComms();
      clearInterval(dueTimer);
      clearInterval(relayTimer);
    };
  }, []);

  // --- status-driven intake: post/download/update keys, focus key --------
  React.useEffect(() => {
    const postId = status[NOTIFICATION_KEYS.post] ?? "";
    if (postId !== "" && postId !== lastPostRef.current) {
      lastPostRef.current = postId;
      const post = readInboxPost(postId);
      if (post) {
        // Intake-side enforcement (the host API + CLI check first):
        // the app must be installed and its manifest must declare
        // the "notifications" permission. Anything else is dropped
        // and logged, never delivered. The one exemption is the
        // reserved system id (gap unit 23: `sevyn screenshot` posts
        // as the system — there is no app or manifest to check).
        const isSystem = post.appId === SYSTEM_NOTIFICATION_APP_ID;
        const known = (() => {
          try {
            return Sevyn.listApps().some((a) => a.id === post.appId);
          } catch {
            return false;
          }
        })();
        if (!isSystem && (!known || !verifyAppNotificationPermission(post.appId))) {
          Sevyn.log("NOTIFY drop post=" + postId + " app=" + post.appId);
        } else {
          const first = post.actions && post.actions[0];
          const action =
            first && first.type === "open-url"
              ? { type: "open-url" as const, url: first.url }
              : first && first.type === "open-room"
                ? { type: "open-room" as const, roomId: first.roomId }
                : first && first.type === "open-app"
                  ? { type: "open-app" as const, appId: first.appId }
                  : { type: "open-app" as const, appId: post.appId };
          intake(
            {
              // A scheduled/repeating notification keeps its
              // app-chosen identifier; the store id stays unique per
              // firing (postId) so repeats are not deduped away.
              id: postId,
              kind: "app",
              appId: post.appId,
              title: post.title,
              body: truncatePreview(post.body),
              ts: Date.now(),
              read: false,
              action,
              identifier: post.identifier,
              dataB64: post.dataB64,
            },
            { banner: true },
          );
        }
      } else {
        Sevyn.log("NOTIFY drop unreadable post=" + postId);
      }
      deleteInboxPost(postId);
    }
    const dl = status[NOTIFICATION_KEYS.downloadComplete] ?? "";
    if (dl !== "" && dl !== lastDownloadRef.current) {
      lastDownloadRef.current = dl;
      let display = dl;
      try {
        const found = Sevyn.listApps().find((a) => a.id === dl);
        if (found) display = found.name;
      } catch {
        // Fall back to the id.
      }
      intake(
        {
          id: "dl-" + dl + "-" + String(Date.now()),
          kind: "download",
          appId: "store",
          title: display,
          body: display + " finished downloading and is ready to play",
          ts: Date.now(),
          read: false,
          action: { type: "open-app", appId: dl },
        },
        { banner: true },
      );
    }
    // System update (2026-12-11): the daemon's background check
    // publishes update.available; post once per version (the store
    // dedupes by id, so this also holds across reboots). Never
    // while an apply is already running or waiting on restart —
    // the user is already acting on it. The channel for the body
    // copy comes from the status line (the keys carry only the
    // version/phase). Focus is respected by intake.
    const upd = status[NOTIFICATION_KEYS.updateAvailable] ?? "";
    const updPhase = status[NOTIFICATION_KEYS.updatePhase] ?? "";
    if (
      upd !== "" &&
      upd !== lastUpdateRef.current &&
      updPhase !== "downloading" &&
      updPhase !== "verifying" &&
      updPhase !== "installing" &&
      updPhase !== "esp-sync" &&
      updPhase !== "restart-pending"
    ) {
      lastUpdateRef.current = upd;
      let channel = "";
      const raw = Sevyn.exec("sevyn update status");
      const nl = raw.indexOf("\n");
      if (nl >= 0) {
        const m = raw.slice(nl + 1).match(/channel=([^\s]+)/);
        if (m) channel = m[1];
      }
      intake(updateAvailableNotification(upd, channel, Date.now()), {
        banner: true,
      });
      Sevyn.log("NOTIFY update-available=" + upd);
    }
    // Restart-needed: one notification on the transition into
    // restart-pending (not a repeating nag); the badge persists
    // until the user opens it or restarts.
    if (updPhase === "restart-pending" && lastUpdatePhaseRef.current !== updPhase) {
      intake(updateRestartNotification(upd, Date.now()), { banner: true });
      Sevyn.log("NOTIFY update-restart-pending=" + upd);
    }
    if (updPhase !== "") lastUpdatePhaseRef.current = updPhase;
    // S4 dismiss requests (`sevyn notify dismiss`): an item id, or
    // "all:<appId>". Remove, record dismissed events, clear the key.
    const dismissVal = status[NOTIFICATION_KEYS.dismiss] ?? "";
    if (dismissVal !== "" && dismissVal !== lastDismissRef.current) {
      lastDismissRef.current = dismissVal;
      const items = notifRef.current.items;
      const doomed = dismissVal.startsWith("all:")
        ? items.filter((n) => n.appId === dismissVal.slice(4))
        : items.filter((n) => n.id === dismissVal || n.identifier === dismissVal);
      if (doomed.length > 0) {
        let next = notifRef.current;
        for (const item of doomed) {
          next = removeNotification(next, item.id);
          recordNotificationEvent(item, "dismissed");
          if (bannerRef.current && bannerRef.current.id === item.id) dismissBanner();
        }
        storeFile(next);
      }
      Sevyn.setStatus(NOTIFICATION_KEYS.dismiss, "");
      lastDismissRef.current = "";
    }
    const focusVal = status[NOTIFICATION_KEYS.focus];
    if (
      (focusVal === "on" || focusVal === "off") &&
      focusVal !== (notifRef.current.focus ? "on" : "off")
    ) {
      // The shell's moon toggle is a command: adopt it into the file.
      const next = { ...notifRef.current, focus: focusVal === "on" };
      setNotif(next);
      writeNotificationFile(next);
    }
  }, [status]);

  // --- battery low/critical alerts (20 / 10 / 5 %) ---------------------
  // statusd publishes battery + battery.state (30 s re-read). While
  // discharging, crossing a threshold posts one system notification
  // (the lowest crossed, if it drops straight past several); the
  // threshold re-arms once charging/full or back above it + 2, so
  // each discharge episode alerts once per level. The 5% critical
  // alert forces its banner past Focus — a dying battery outranks
  // Do Not Disturb; 20/10 respect Focus like other system items.
  // No auto-poweroff: the alert is the whole feature.
  const batteryArmedRef = React.useRef<Set<number>>(new Set([20, 10, 5]));
  React.useEffect(() => {
    const raw = status.battery;
    const pct = raw == null || raw === "" || raw === "unknown" ? NaN : parseFloat(raw);
    if (!Number.isFinite(pct)) return;
    const state = status["battery.state"];
    const armed = batteryArmedRef.current;
    for (const t of [20, 10, 5]) {
      if (state === "charging" || state === "full" || pct > t + 2) {
        armed.add(t);
      }
    }
    if (state !== "discharging") return;
    const crossed = [20, 10, 5].filter((t) => pct <= t && armed.has(t));
    if (crossed.length === 0) return;
    const level = Math.min(...crossed);
    for (const t of crossed) armed.delete(t);
    const shown = Math.max(0, Math.min(100, Math.round(pct)));
    intake(
      {
        id: "battery-" + level + "-" + String(Date.now()),
        kind: "system",
        appId: "settings",
        title: level <= 5 ? "Battery critical" : "Battery low",
        body:
          shown +
          "% remaining. " +
          (level <= 5 ? "Connect power now." : "Connect power soon."),
        ts: Date.now(),
        read: false,
        action: { type: "open-app", appId: "settings" },
      },
      { banner: true, force: level <= 5 },
    );
    Sevyn.log("NOTIFY battery-" + level + " pct=" + shown);
  }, [status, intake]);

  // --- banner auto-dismiss countdown (messages/downloads/apps only) ------
  React.useEffect(() => {
    if (!banner || banner.kind === "call") return undefined;
    bannerRemainingRef.current = BANNER_DISMISS_MS;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      if (stopped) return;
      if (!pointerOverBannerRef.current && !engagedRef.current) {
        bannerRemainingRef.current -= BANNER_HOLD_TICK_MS;
        if (bannerRemainingRef.current <= 0) {
          dismissBanner();
          return;
        }
      }
      timer = setTimeout(tick, BANNER_HOLD_TICK_MS);
    };
    timer = setTimeout(tick, BANNER_HOLD_TICK_MS);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [banner, dismissBanner]);

  // --- banner actions -------------------------------------------------------
  const onBannerOpen = (): void => {
    if (banner) openItem(banner);
  };
  const onBannerReply = (text: string): void => {
    if (!banner || banner.action.type !== "open-room") return;
    // Same CLI Messages uses (`sevyn comms send`); the overlay has
    // cli.exec. Replying does NOT mark the thread read (note 2).
    const qq = (s: string): string =>
      '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
    Sevyn.exec("sevyn comms send " + qq(banner.action.roomId) + " " + qq(text));
    dismissBanner();
  };
  const onBannerAccept = (): void => {
    if (!banner || banner.kind !== "call") return;
    // Banner side only: the call itself is the separate calls work.
    // Answer through the existing verb, then open the in-call card.
    Sevyn.exec("sevyn comms answer " + banner.id);
    Sevyn.setStatus(NOTIFICATION_KEYS.activeCall, banner.id);
    storeFile(markItemRead(notifRef.current, banner.id));
    dismissBanner();
    Sevyn.exec("sevyn dialog incall");
  };
  const onBannerDecline = (): void => {
    if (!banner || banner.kind !== "call") return;
    Sevyn.exec("sevyn comms hangup " + banner.id);
    // Decline (or the banner X) leaves a "Missed call" entry in the
    // Center, unread (mockup).
    const next = {
      ...notifRef.current,
      items: notifRef.current.items.map((n) =>
        n.id === banner.id ? { ...n, body: "Missed call" } : n,
      ),
    };
    storeFile(next);
    dismissBanner();
  };

  // --- center actions ---------------------------------------------------------
  const closeCenter = (): void => {
    Sevyn.setStatus(NOTIFICATION_KEYS.center, "closed");
  };
  const toggleFocus = (): void => {
    const next = { ...notifRef.current, focus: !notifRef.current.focus };
    storeFile(next);
    Sevyn.setStatus(NOTIFICATION_KEYS.focus, next.focus ? "on" : "off");
  };

  // Show/hide the layer surface with the status — during render, not
  // in an effect: the renderer's present runs at commit, and an
  // effect fires after it. If the flag flipped only in the effect,
  // the open render's present would detach (see Wayland::doPresent)
  // and the sidebar would stay hidden until the next commit. The call
  // is idempotent (a no-op when the flag is already right), so
  // re-renders are harmless. Visible while the sidebar, a banner, or
  // the Center is showing.
  const visible = sidebarOpen || banner !== null || centerOpen || osd !== null;
  Sevyn.setOverlayVisible(visible);

  if (!visible) return null;
  return (
    <View style={{ flex: 1 }}>
      {banner ? (
        <NotificationBanner
          item={banner}
          mode={mode}
          accent={accent}
          pointerOver={pointerOverBanner}
          onOpen={onBannerOpen}
          onDismiss={() => {
            // The X on a call banner is a Decline (missed call);
            // on a message banner it just dismisses.
            if (banner.kind === "call") onBannerDecline();
            else dismissBanner();
          }}
          onReply={banner.kind === "message" ? onBannerReply : undefined}
          onAccept={banner.kind === "call" ? onBannerAccept : undefined}
          onDecline={banner.kind === "call" ? onBannerDecline : undefined}
          onEngage={engageBanner}
        />
      ) : null}
      {centerOpen ? (
        <NotificationCenter
          items={notif.items}
          mode={mode}
          accent={accent}
          focusOn={notif.focus}
          onToggleFocus={toggleFocus}
          onClearAll={() => {
            for (const item of notifRef.current.items)
              recordNotificationEvent(item, "dismissed");
            storeFile(clearAll(notifRef.current));
          }}
          onDismissItem={(item) => {
            recordNotificationEvent(item, "dismissed");
            storeFile(removeNotification(notifRef.current, item.id));
          }}
          onOpenItem={(item) => {
            openItem(item);
            closeCenter();
          }}
          onClose={closeCenter}
        />
      ) : null}
      {osd ? <Osd kind={osd.kind} value={osd.value} mode={mode} accent={accent} /> : null}
      {sidebarOpen ? (
        <AiSidebar
          mode={mode}
          top={0}
          onClose={() => {
            Sevyn.setStatus("ai.overlay", "closed");
          }}
          onFullscreenChange={(fullscreen: boolean) => {
            Sevyn.setOverlayFullscreen(fullscreen);
          }}
        />
      ) : null}
    </View>
  );
}
