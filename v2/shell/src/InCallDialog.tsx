// SevynOS v2 — In-call dialog (notifications: incoming-call fan-out).
//
// The centred in-call card for an answered call: large avatar /
// initials, caller name, a live timer from 0:00, red "End call".
// It runs in the dialog client (`sevyn dialog incall`, app id
// sevyn-incall) — a plain --app host, like About / Force Quit.
//
// The overlay answers the call BEFORE launching this dialog, so
// the timer starts at mount. The call id comes from the
// `calls.activeCall` status key (read on mount, subscribed for
// changes — the App.tsx:1852 subscribeStatus/getStatusSnapshot
// pattern). The caller name resolves from the call's room via
// `sevyn comms rooms` when that read answers, else the peer id.
//
// The dialog subscribes to comms events (Sevyn.subscribeComms,
// typeof-guarded like Comms.tsx:2010 — the host may not offer it)
// and closes itself when a `call-ended` event for its call
// arrives. End runs `sevyn comms hangup <callId>`, clears
// `calls.activeCall`, then closes via the dialog's existing close
// mechanism (Sevyn.closeApp(), as About / Force Quit do).
//
// The timer is a self-rescheduling setTimeout — there is no
// setInterval in the app runtime (the useCallsPreview
// lease-renewal pattern in Comms.tsx).

import * as React from "react";
import { View, Text } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { subscribeStatus, getStatusSnapshot } from "../../rn/renderer/sevyn-renderer";
import { resolveAccent, typeStyle, type ThemeMode } from "./theme";
import { DialogShell, DialogButtons } from "./Dialog";

export interface InCallDialogProps {
  mode: ThemeMode;
  accent: string;
  onClose(): void;
}

type CallInfo = {
  callId: string;
  roomId: string;
  peer: string | null;
  video: boolean;
};

type RoomInfo = {
  roomId: string;
  name: string;
};

/** One comms push event, as the host delivers it. Only the call
 * kinds carry callId; message events carry roomId/eventId. */
type CommsPushEvent = {
  kind?: string;
  callId?: string;
  roomId?: string;
};

/** The host side of the push feed — optional until the socket
 * piece lands: the dialog guards with a typeof check and the
 * status-key close below is the fallback. */
type InCallHost = {
  subscribeComms?: (onEvent: (ev: CommsPushEvent) => void) => () => void;
};

/** Sevyn.exec returns "<exit-code>\n<output>": parse the JSON
 * body of a `sevyn comms ...` read, or null when the call failed
 * or the output is not JSON. */
function execJson<T>(cmd: string): T | null {
  const raw = Sevyn.exec(cmd);
  const nl = raw.indexOf("\n");
  if (nl < 0) return null;
  if (parseInt(raw.slice(0, nl), 10) !== 0) return null;
  try {
    return JSON.parse(raw.slice(nl + 1)) as T;
  } catch {
    return null;
  }
}

/** A Matrix ID's short handle ("@jordan:sevynid.com" -> "Jordan"). */
function shortPeer(peer: string): string {
  const bare = peer.startsWith("@") ? peer.slice(1) : peer;
  const local = bare.split(":")[0];
  return local ? local.charAt(0).toUpperCase() + local.slice(1) : peer;
}

/** m:ss, from 0:00. */
function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m + ":" + (s < 10 ? "0" + s : "" + s);
}

export function InCallDialog(props: InCallDialogProps): React.ReactElement {
  const { mode } = props;
  const palette = tokens.color[mode];
  const accent = resolveAccent(props.accent, mode);

  const snap = React.useSyncExternalStore(subscribeStatus, getStatusSnapshot);
  const callId = (snap as { "calls.activeCall"?: string })["calls.activeCall"] || "";

  const [elapsed, setElapsed] = React.useState(0);
  const [peer, setPeer] = React.useState<string | null>(null);
  const [displayName, setDisplayName] = React.useState<string | null>(null);

  // Close exactly once, however the end arrives (End button,
  // call-ended push, status key cleared out from under us). onClose
  // is carried in a ref so this callback stays stable (its identity
  // feeds the effects below) without an exhaustive-deps escape.
  const closedRef = React.useRef(false);
  const onCloseRef = React.useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const closeOnce = React.useCallback(() => {
    if (closedRef.current) return;
    closedRef.current = true;
    onCloseRef.current();
  }, []);

  const callIdRef = React.useRef(callId);
  callIdRef.current = callId;

  // Resolve the caller once per call: `sevyn comms calls` gives
  // the peer + room for the call id; `sevyn comms rooms` names
  // the room when it can. Either read failing leaves the peer id
  // (or "Unknown caller") as the display name — the dialog never
  // blocks on the lookup.
  React.useEffect(() => {
    if (!callId) return undefined;
    const data = execJson<{ calls?: CallInfo[] }>("sevyn comms calls");
    const call = data?.calls?.find((c) => c.callId === callId);
    if (!call) return undefined;
    const p = call.peer || null;
    setPeer(p);
    let name: string | null = null;
    if (call.roomId) {
      const rooms = execJson<{ rooms?: RoomInfo[] }>("sevyn comms rooms");
      const room = rooms?.rooms?.find((r) => r.roomId === call.roomId);
      if (room && room.name) name = room.name;
    }
    setDisplayName(name || (p ? shortPeer(p) : null));
    return undefined;
  }, [callId]);

  // Live timer from 0:00, one tick per second. Self-rescheduling
  // setTimeout (no setInterval anywhere in the runtime): each tick
  // schedules the next, and the cleanup clears the pending one.
  React.useEffect(() => {
    if (!callId) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tickFn = (): void => {
      if (stopped) return;
      setElapsed((s) => s + 1);
      timer = setTimeout(tickFn, 1000);
    };
    timer = setTimeout(tickFn, 1000);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [callId]);

  // The peer (or another device) ended the call: close. The
  // typeof guard is the Comms.tsx pattern — when the host has no
  // subscribeComms the status-key effect below is the fallback.
  React.useEffect(() => {
    if (!callId) return undefined;
    const host = Sevyn as unknown as InCallHost;
    if (typeof host.subscribeComms !== "function") return undefined;
    const unsub = host.subscribeComms((ev) => {
      if (!ev || ev.kind !== "call-ended") return;
      if (ev.callId !== callIdRef.current) return;
      Sevyn.setStatus("calls.activeCall", "");
      closeOnce();
    });
    return () => {
      unsub();
    };
  }, [callId, closeOnce]);

  // The status key cleared out from under us (the overlay cleared
  // it on the remote end, or the call was never there): close.
  // The mount read is exempt — the overlay SETs the key before
  // launching, so an empty key at mount means no call to show.
  const hadCallRef = React.useRef(false);
  React.useEffect(() => {
    if (callId) {
      hadCallRef.current = true;
      return undefined;
    }
    if (hadCallRef.current) closeOnce();
    return undefined;
  }, [callId, closeOnce]);

  function endCall(): void {
    const id = callIdRef.current;
    if (id) Sevyn.exec("sevyn comms hangup " + id);
    Sevyn.setStatus("calls.activeCall", "");
    closeOnce();
  }

  const name = displayName || (peer ? shortPeer(peer) : "Unknown caller");
  const initial = (name || "?").charAt(0).toUpperCase();
  return (
    <DialogShell mode={mode} bare>
      <View
        style={{
          alignItems: "center",
          paddingTop: 8,
          paddingBottom: 8,
        }}
      >
        <View
          style={{
            width: 96,
            height: 96,
            borderRadius: 48,
            backgroundColor: accent.fill,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              ...typeStyle("largeTitle"),
              color: accent.onFill,
            }}
          >
            {initial}
          </Text>
        </View>
        <Text
          style={{
            ...typeStyle("title2"),
            color: palette.textPrimary,
            marginTop: 16,
          }}
        >
          {name}
        </Text>
        <Text
          style={{
            ...typeStyle("largeTitle"),
            color: palette.textSecondary,
            marginTop: 8,
          }}
        >
          {formatElapsed(elapsed)}
        </Text>
        <View style={{ marginTop: 8, alignSelf: "stretch" }}>
          <DialogButtons
            mode={mode}
            accent={props.accent}
            buttons={[
              {
                label: "End call",
                testID: "incall-end-call",
                onPress: endCall,
                kind: "destructive",
              },
            ]}
          />
        </View>
      </View>
    </DialogShell>
  );
}
