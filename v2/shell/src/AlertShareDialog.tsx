// SevynOS v2 — RN P1 modules: the system Alert / Share dialog
// (2026-12-27). An app's Alert.alert / Share.share cannot render
// from inside its own window on the Fabric path (the native
// AlertManager / ActionSheetManager have no surface), so the
// request crosses to this dialog window — the same toplevel
// dialog client as About / Force Quit (`sevyn dialog alert|share`,
// spawned by `sevyn dialog request`). The exchange is the CLI
// file protocol in sevyn.c: this bundle fetches its request
// (`sevyn dialog fetch <kind>` -> "<id>\n<base64-json>"), renders
// the real dialog, and posts the user's choice back
// (`sevyn dialog answer <kind> <id> <base64-json>`) before
// closing. Closing the window without answering is a dismissal:
// the requesting app's poll sees the window gone and reports
// cancel/dismissed — never a fabricated button press.
//
// Share targets are only the ones SevynOS really has: Copy (the
// compositor clipboard, Sevyn.clipboardWrite — its boolean is
// honoured, a failed copy stays open with an error) and Open in
// Browser for a URL (`sevyn open`). No fake activity list.

import * as React from "react";
import { View, Text, TextInput } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { typeStyle, type ThemeMode } from "./theme";
import {
  DialogShell,
  DialogTitle,
  DialogMessage,
  DialogButton,
  DialogButtons,
  type DialogButtonKind,
} from "./Dialog";

// Base64 of UTF-8 JSON, hand-rolled: Hermes has no btoa/atob
// guarantee in this bundle and the payload must survive the
// whitespace-split exec bridge. The requesting JS modules carry
// the identical codec.
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
export function encodeDialogPayload(value: unknown): string {
  const json = JSON.stringify(value);
  const bytes: number[] = [];
  for (let i = 0; i < json.length; i++) {
    let code = json.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < json.length) {
      const next = json.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[a >> 2];
    out += B64[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? B64[((b & 15) << 2) | (c >> 6)] : "=";
    out += i + 2 < bytes.length ? B64[c & 63] : "=";
  }
  return out;
}

export function decodeDialogPayload(b64: string): unknown {
  const bytes: number[] = [];
  let acc = 0;
  let accBits = 0;
  for (let i = 0; i < b64.length; i++) {
    const ch = b64[i];
    if (ch === "=") break;
    const v = B64.indexOf(ch);
    if (v < 0) continue;
    acc = (acc << 6) | v;
    accBits += 6;
    if (accBits >= 8) {
      accBits -= 8;
      bytes.push((acc >> accBits) & 0xff);
    }
  }
  let json = "";
  for (let i = 0; i < bytes.length;) {
    const a = bytes[i];
    if (a < 0x80) {
      json += String.fromCharCode(a);
      i += 1;
    } else if ((a & 0xe0) === 0xc0 && i + 1 < bytes.length) {
      json += String.fromCharCode(((a & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if ((a & 0xf0) === 0xe0 && i + 2 < bytes.length) {
      json += String.fromCharCode(
        ((a & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f),
      );
      i += 3;
    } else if ((a & 0xf8) === 0xf0 && i + 3 < bytes.length) {
      const code =
        ((a & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      const c = code - 0x10000;
      json += String.fromCharCode(0xd800 + (c >> 10), 0xdc00 + (c & 0x3ff));
      i += 4;
    } else {
      json += "�";
      i += 1;
    }
  }
  return JSON.parse(json);
}

export interface AlertButtonRequest {
  text?: string;
  style?: string;
  isPreferred?: boolean;
  disabled?: boolean;
}

export interface AlertRequest {
  title?: string;
  message?: string;
  buttons?: AlertButtonRequest[];
  type?: string;
  defaultValue?: string;
  keyboardType?: string;
  userInterfaceStyle?: string;
  // Wave D: ActionSheetIOS tintColor paints the action buttons;
  // cancelable:false is enforced shim-side by re-presenting.
  tintColor?: string;
  cancelable?: boolean;
}

export interface ShareRequest {
  title?: string;
  message?: string;
  url?: string;
  subject?: string;
  dialogTitle?: string;
  excludedActivityTypes?: string[];
}

function execOutput(raw: string): { code: number; out: string } {
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: 1, out: raw };
  return { code: parseInt(raw.slice(0, nl), 10), out: raw.slice(nl + 1) };
}

function quoteArg(s: string): string {
  return (
    '"' +
    s
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\$/g, "\\$")
      .replace(/`/g, "\\`") +
    '"'
  );
}

export interface AlertShareDialogProps {
  mode: ThemeMode;
  accent: string;
  kind: "alert" | "share";
}

export function AlertShareDialog(props: AlertShareDialogProps): React.ReactElement {
  const { mode, kind } = props;
  const palette = tokens.color[mode];
  const [requestId] = React.useState<string>(() => {
    const { code, out } = execOutput(Sevyn.exec("sevyn dialog fetch " + kind));
    if (code !== 0) return "";
    const nl = out.indexOf("\n");
    return nl >= 0 ? out.slice(0, nl).trim() : "";
  });
  const [request] = React.useState<AlertRequest & ShareRequest>(() => {
    const { code, out } = execOutput(Sevyn.exec("sevyn dialog fetch " + kind));
    if (code !== 0) return {};
    const nl = out.indexOf("\n");
    if (nl < 0) return {};
    try {
      return decodeDialogPayload(out.slice(nl + 1).trim()) as AlertRequest & ShareRequest;
    } catch {
      return {};
    }
  });
  const [value, setValue] = React.useState<string>(request.defaultValue || "");
  const [login, setLogin] = React.useState<string>("");
  const filterKeyboard = (text: string): string => {
    switch (request.keyboardType) {
      case "number-pad":
      case "numeric":
        return text.replace(/[^0-9]/g, "");
      case "decimal-pad":
        return text.replace(/[^0-9.]/g, "");
      case "phone-pad":
        return text.replace(/[^0-9+*#\-() ]/g, "");
      default:
        return text;
    }
  };
  const [error, setError] = React.useState<string>("");
  const [answering, setAnswering] = React.useState<boolean>(false);

  const answer = (result: unknown): void => {
    if (answering) return;
    setAnswering(true);
    const payload = encodeDialogPayload(result);
    Sevyn.execAsync("sevyn dialog answer " + kind + " " + requestId + " " + payload).then(
      (raw) => {
        if (execOutput(raw).code === 0) {
          Sevyn.closeApp();
        } else {
          setAnswering(false);
          setError("Could not deliver your choice to the app. Try again.");
        }
      },
      () => {
        setAnswering(false);
        setError("Could not deliver your choice to the app. Try again.");
      },
    );
  };

  if (!requestId) {
    return (
      <DialogShell mode={mode} bare>
        <DialogTitle mode={mode}>Nothing to show</DialogTitle>
        <View style={{ marginTop: 8 }}>
          <DialogMessage mode={mode}>
            This dialog was opened without a request from an app.
          </DialogMessage>
        </View>
        <DialogButtons
          mode={mode}
          accent={props.accent}
          buttons={[{ label: "Close", kind: "cancel", onPress: () => Sevyn.closeApp() }]}
        />
      </DialogShell>
    );
  }

  if (kind === "share") {
    const excluded = request.excludedActivityTypes || [];
    const copyExcluded =
      excluded.indexOf("copy") >= 0 ||
      excluded.indexOf("com.apple.UIKit.activity.CopyToPasteboard") >= 0;
    const browserExcluded = excluded.indexOf("browser") >= 0;
    const text = [request.message, request.url].filter(Boolean).join("\n");
    const preview = request.message || request.url || "";
    const buttons: {
      label: string;
      testID: string;
      kind: DialogButtonKind;
      onPress(): void;
    }[] = [
      {
        label: "Cancel",
        testID: "share-cancel",
        kind: "cancel",
        onPress: () => answer({ action: "dismissedAction", activityType: null }),
      },
    ];
    if (!copyExcluded) {
      buttons.push({
        label: "Copy",
        testID: "share-copy",
        kind: "default",
        onPress: () => {
          if (Sevyn.clipboardWrite(text)) {
            answer({ action: "sharedAction", activityType: "copy" });
          } else {
            setError("Copy did not land on the clipboard. Try again.");
          }
        },
      });
    }
    if (request.url && !browserExcluded) {
      buttons.push({
        label: "Open in Falcon",
        testID: "share-browser",
        kind: "default",
        onPress: () => {
          Sevyn.execAsync("sevyn open " + quoteArg(request.url as string)).then(
            (raw) => {
              if (execOutput(raw).code === 0) {
                answer({ action: "sharedAction", activityType: "browser" });
              } else {
                setError("Could not open the link in Falcon.");
              }
            },
            () => setError("Could not open the link in Falcon."),
          );
        },
      });
    }
    return (
      <DialogShell mode={mode} bare>
        <DialogTitle mode={mode}>
          {request.dialogTitle || request.title || "Share"}
        </DialogTitle>
        {preview ? (
          <View style={{ marginTop: 8 }}>
            <DialogMessage mode={mode}>{preview}</DialogMessage>
          </View>
        ) : null}
        {error ? (
          <Text
            style={{
              ...typeStyle("body"),
              color: tokens.color.danger[mode],
              marginTop: 8,
            }}
          >
            {error}
          </Text>
        ) : null}
        <DialogButtons mode={mode} accent={props.accent} buttons={buttons} />
      </DialogShell>
    );
  }

  const buttons: AlertButtonRequest[] =
    request.buttons && request.buttons.length > 0 ? request.buttons : [{ text: "OK" }];
  const isPrompt = !!request.type && request.type !== "default";
  const secure = request.type === "secure-text" || request.type === "login-password";
  const specs = buttons.map((b, index) => ({
    label: b.text || "OK",
    testID: "alert-button-" + index,
    kind: (b.style === "cancel"
      ? "cancel"
      : b.style === "destructive"
        ? "destructive"
        : "default") as DialogButtonKind,
    disabled: !!b.disabled || answering,
    onPress: () =>
      answer({ index, value: isPrompt ? value : "", login: isPrompt ? login : "" }),
  }));
  return (
    <DialogShell mode={mode} bare>
      <DialogTitle mode={mode}>{request.title || ""}</DialogTitle>
      {request.message ? (
        <View style={{ marginTop: 8 }}>
          <DialogMessage mode={mode}>{request.message}</DialogMessage>
        </View>
      ) : null}
      {request.type === "login-password" ? (
        <TextInput
          testID="alert-login-input"
          value={login}
          onChangeText={setLogin}
          placeholder="Login"
          autoFocus
          style={{
            height: 36,
            backgroundColor: palette.sunken,
            borderRadius: tokens.radii.input,
            paddingLeft: 12,
            paddingRight: 12,
            marginTop: 12,
            ...typeStyle("body"),
            color: palette.textPrimary,
          }}
        />
      ) : null}
      {isPrompt ? (
        <TextInput
          testID="alert-input"
          value={value}
          onChangeText={(t: string) => setValue(filterKeyboard(t))}
          keyboardType={request.keyboardType}
          placeholder={request.type === "login-password" ? "Password" : undefined}
          secureTextEntry={secure}
          autoFocus={request.type !== "login-password"}
          style={{
            height: 36,
            backgroundColor: palette.sunken,
            borderRadius: tokens.radii.input,
            paddingLeft: 12,
            paddingRight: 12,
            marginTop: 12,
            ...typeStyle("body"),
            color: palette.textPrimary,
          }}
        />
      ) : null}
      {error ? (
        <Text
          style={{ ...typeStyle("body"), color: tokens.color.danger[mode], marginTop: 8 }}
        >
          {error}
        </Text>
      ) : null}
      {specs.length <= 3 ? (
        <DialogButtons
          mode={mode}
          accent={request.tintColor || props.accent}
          buttons={specs}
        />
      ) : (
        <View style={{ marginTop: 16 }}>
          {specs.map((spec, i) => (
            <View key={spec.testID} style={{ marginTop: i === 0 ? 0 : 8 }}>
              <DialogButton
                mode={props.mode}
                accent={request.tintColor || props.accent}
                {...spec}
              />
            </View>
          ))}
        </View>
      )}
    </DialogShell>
  );
}
