// SevynOS Flash — one-click phone flashing.
// Plug a Samsung phone in Download Mode into this computer.
// The app finds the phone, finds the right SevynOS image,
// downloads + verifies it and the stock restore pair, and
// flashes with one button. No terminal, no file picking.
// All logic lives in sevyn-flash (sevyn flash auto-*); this
// app only shows state and the button.
import * as React from "react";
import { View, Text, Pressable } from "./host";
import { runCliAsync, runCliStream } from "./cli";

type Status = {
  device: boolean;
  model: string;
  name: string;
  image: string;
  stock: string;
  prepared: boolean;
};

function parseStatus(out: string): Status {
  const get = (k: string) => {
    const m = out.match(new RegExp("^" + k + ": (.+)$", "m"));
    return m ? m[1].trim() : "";
  };
  return {
    device: get("device") === "download-mode",
    model: get("model"),
    name: get("name"),
    image: get("image"),
    stock: get("stock-firmware"),
    prepared: get("prepared") === "yes",
  };
}

export function Flash() {
  const [status, setStatus] = React.useState<Status | null>(null);
  const [phase, setPhase] = React.useState<
    "waiting" | "ready" | "working" | "done" | "error"
  >("waiting");
  const [message, setMessage] = React.useState("");
  const [pct, setPct] = React.useState(0);
  const busy = React.useRef(false);

  const refresh = React.useCallback(() => {
    if (busy.current) return;
    runCliAsync("sevyn flash auto-status").then((r) => {
      if (r.code !== 0) {
        setPhase("error");
        setMessage(
          "Flash tool error (" + r.code + "): " + (r.out || "").trim().slice(0, 200),
        );
        return;
      }
      const s = parseStatus(r.out);
      setStatus(s);
      setPhase(s.device ? "ready" : "waiting");
    });
  }, []);

  React.useEffect(() => {
    refresh();
    const t = setInterval(() => refresh(), 2000);
    return () => clearInterval(t);
  }, [refresh]);

  const run = (verb: "auto-flash" | "auto-restore") => {
    if (busy.current) return;
    busy.current = true;
    setPhase("working");
    setPct(0);
    setMessage(
      verb === "auto-flash"
        ? "Finding the right SevynOS image…"
        : "Finding stock firmware…",
    );
    runCliStream("sevyn flash " + verb + " --yes", (line) => {
      if (line.startsWith("progress: ")) {
        const body = line.slice(10);
        const m = body.match(/^(\d+)\/(\d+)$/);
        if (m) {
          const total = parseInt(m[2], 10) || 1;
          setPct(Math.min(100, Math.round((parseInt(m[1], 10) / total) * 100)));
          setMessage("Flashing… don't unplug the phone.");
        } else {
          setMessage(body);
        }
      } else if (line.startsWith("done: ")) {
        setMessage(line.slice(6));
      }
    }).then((r) => {
      busy.current = false;
      if (r.code === 0) {
        setPct(100);
        setPhase("done");
        setMessage(
          verb === "auto-flash"
            ? "Done — your phone is rebooting into SevynOS."
            : "Done — stock firmware restored, phone rebooting.",
        );
      } else {
        setPhase("error");
        const err = r.out.match(/error: (.+)/);
        setMessage(
          (err ? err[1] : "Something failed. Phone unchanged or restorable.") +
            "\nExit Download Mode, re-enter it fresh, replug USB, then try again.",
        );
      }
    });
  };

  const ready = phase === "ready" && status?.device;
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: "#0b0f14",
        padding: 40,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text style={{ color: "#ffffff", fontSize: 34, fontWeight: "700" }}>
        Flash SevynOS
      </Text>
      <Text
        style={{ color: "#9fb3c8", fontSize: 16, marginTop: 10, textAlign: "center" }}
      >
        {phase === "waiting"
          ? "Plug your phone in Download Mode into this computer.\n(Phone off, hold Volume Up + Volume Down + Power, then short-press Volume Up.)"
          : status
            ? status.name + " (" + status.model + ") found\n" + status.image
            : ""}
      </Text>

      {phase === "working" ? (
        <View style={{ width: 420, marginTop: 36 }}>
          <View style={{ height: 12, borderRadius: 6, backgroundColor: "#1c2733" }}>
            <View
              style={{
                height: 12,
                borderRadius: 6,
                backgroundColor: "#2563eb",
                width: pct + "%",
              }}
            />
          </View>
          <Text
            style={{ color: "#cfe3f5", fontSize: 15, marginTop: 14, textAlign: "center" }}
          >
            {message} {pct > 0 ? pct + "%" : ""}
          </Text>
        </View>
      ) : phase === "done" || phase === "error" ? (
        <Text
          style={{
            color: phase === "done" ? "#4ade80" : "#f87171",
            fontSize: 17,
            marginTop: 36,
            textAlign: "center",
          }}
        >
          {message}
        </Text>
      ) : (
        <View style={{ alignItems: "center", marginTop: 36 }}>
          <Pressable
            onPress={() => ready && run("auto-flash")}
            style={{
              backgroundColor: ready ? "#2563eb" : "#334155",
              borderRadius: 16,
              paddingVertical: 18,
              paddingHorizontal: 64,
            }}
          >
            <Text style={{ color: "#ffffff", fontSize: 20, fontWeight: "700" }}>
              {ready ? "Flash SevynOS" : "Waiting for phone…"}
            </Text>
          </Pressable>
          {ready ? (
            <Pressable
              onPress={() => run("auto-restore")}
              style={{ marginTop: 18, padding: 10 }}
            >
              <Text style={{ color: "#9fb3c8", fontSize: 15 }}>
                Restore stock firmware instead
              </Text>
            </Pressable>
          ) : null}
          {status ? (
            <Text
              style={{
                color: "#64748b",
                fontSize: 13,
                marginTop: 16,
                textAlign: "center",
              }}
            >
              Stock restore ({status.stock}) is downloaded and verified before anything is
              written.{"\n"}If a previous attempt failed, exit Download Mode, re-enter it
              fresh, and replug USB before tapping Flash — the phone answers once per entry.
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}
