// SevynOS v2 M4 — the Terminal system app.
//
// The recovery path (locked rule): the Terminal exposes ONLY the
// `sevyn` CLI — no bash, no escape hatch. Every submitted line runs
// one-shot through the host's Sevyn.exec bridge (gated by the
// cli.exec permission), and the output lands in the scrollback. Kill
// the shell from here and start it again from here — that is the M4
// done-when, proven in CI.
//
// Passcode prompt (P4): `lock set-passcode` with no args cannot
// prompt through the bridge (the child gets stdin /dev/null, so
// the CLI's read fails instantly). The Terminal drives the prompt
// itself — it prints the CLI's prompts, takes the next lines as
// secret input (masked, never echoed, never history), and hands
// them to the argv form. The CLI's stdin form is unchanged for
// real terminals.
//
// The app also logs markers the harness reads off the serial:
//   TERMINAL update-status channel=<c>   (after `update status`)
//   TERMINAL code-status running=<y/n> serving=<y/n>
//            terminal-shell=<path>       (after `code status`)
//   TERMINAL settings-json defaultProfile=<name>
//                                        (after catting the
//                                        code-server settings file)
//   TERMINAL ai-status selected=<id> god_mode=<on|off>
//                                        (after `ai status`)
//   TERMINAL ai-audit lines=<n>         (after `ai audit ...`)
//   TERMINAL ai-ask allowed=<n> denied=<m>
//                                        (after `ai ask ...`)
//   TERMINAL browser-open title=<t> url=<u>
//                                        (after `browser open <url>`)
//   TERMINAL browser-tabs n=<n> titles=<t1|t2|...> ids=<id1|id2|...>
//                                        (after `browser tabs`)
//   TERMINAL browser-status running=<y/n> tabs=<n>
//                                        (after `browser status`)
//   TERMINAL net-status interface=<i> wifi=<w>
//                                        (after `net status`)
//   TERMINAL net-dns host=<h> ip=<ip>    (after `net dns <host>`)
// The host logs every exec itself (EXEC <cmd> -> <code>); these
// markers carry the parsed fields the harness asserts on.

import * as React from "react";
import { View, Text, ScrollView, TextInput } from "./host";
import { scrollTo } from "../../rn/renderer/sevyn-renderer";
import { runCli, parseField } from "./cli";
import { action, declareActions, param, ActionError } from "@sevynos/agent";
import { colorsFor, typeStyle } from "./theme";

// Typed actions (A3): a routine, read-only subset only. There is
// deliberately NO arbitrary-exec action — the agent gets the same
// fixed status verbs a person can type here, nothing wider. Each
// handler runs the identical `sevyn` verb through runCli (cli.ts),
// the bridge every submitted Terminal line uses.
const STATUS_VERBS: Record<string, string> = {
  update: "sevyn update status",
  ai: "sevyn ai status",
  network: "sevyn net status",
  browser: "sevyn browser status",
  code: "sevyn code status",
};

declareActions({
  description: "Terminal — read-only system status through the sevyn CLI.",
  state: () => ({ verbs: Object.keys(STATUS_VERBS) }),
  actions: [
    action("list_apps", {
      description: "List the installed apps",
      risk: "routine",
      run: () => {
        const { code, out } = runCli("sevyn app list");
        if (code !== 0) {
          throw new ActionError("failed", out.trim() || "could not list apps");
        }
        return { output: out.trim() };
      },
    }),
    action("get_status", {
      description: "Read a system status report (update, AI, network, browser, or code)",
      risk: "routine",
      params: {
        target: param.enum(["update", "ai", "network", "browser", "code"], {
          required: true,
          describe: "Which status report to read",
        }),
      },
      run: ({ target }) => {
        const verb = STATUS_VERBS[String(target)];
        if (!verb) throw new ActionError("bad_params", "Unknown status target");
        const { code, out } = runCli(verb);
        if (code !== 0) {
          throw new ActionError("failed", out.trim() || "status unavailable");
        }
        return { target: String(target), output: out.trim() };
      },
    }),
  ],
});

const MAX_LINES = 500;

// Render cap: the scrollback buffer keeps 500 lines, but only the
// last RENDERED_LINES render. A full 500-line render makes every
// keystroke present ~12x costlier (measured in the mock renderer:
// 15.6ms vs 1.35ms at 21 lines) and the M7 headless phases timed out
// typing into the Terminal at max accumulation under TCG (PR #98).
// 100 lines is still ~5 screens of scrollable history.
const RENDERED_LINES = 100;

const HELP_LINES: string[] = [
  "SevynOS Terminal — the sevyn CLI only. No bash.",
  "",
  "  sevyn help                  this help",
  "  sevyn shell kill|start|restart|status",
  "  sevyn update status         version, channel, slots",
  "  sevyn update channel <c>    nightly | stable",
  "  sevyn files list [path]     list a directory",
  "  sevyn files cat <path>      print a file",
  "  sevyn code status           Sevyn Code status",
  "  sevyn ai list|status        which AI is plugged in",
  "  sevyn ai select <id>        plug in a different AI",
  "  sevyn ai ask <task...>      ask the AI to do something",
  "  sevyn ai session <task...>  ask the AI in a session (read -> fix -> re-check)",
  "  sevyn ai god on|off|status  god mode: full access for the AI",
  "  sevyn ai audit [n]          show the last n AI audit log entries",
  "  sevyn browser open [url]    open a page in Chromium",
  "  sevyn browser tabs          list open tabs",
  "  sevyn browser status        Chromium + CDP + tab count",
  "  sevyn net status            link, address, gateway, DNS",
  "  sevyn net dns <host>        resolve a name",
  "  sevyn lock set-passcode   set the device passcode (prompts,",
  "                            or <code> <confirm> as args)",
  "  Ctrl+C                      cancel the line you are typing",
  "  Ctrl+Shift+V                paste from the clipboard",
  "  Ctrl+Shift+C                copy the input line",
  "  Select scrollback           drag over text, Ctrl+C copies it",
  "  Up/Down                     recall the previous/next command",
  "",
  "History is saved on disk and survives restarts.",
  "",
  "Type a command below and press Enter.",
];

// P1 — command history, persisted on disk (Kevon, 2026-12-05).
// The file lives under /data/terminal, the same persist-via-files
// precedent as Camera's /data/camera/.consent and Notes' /data/notes
// (all through `sevyn files write` / `sevyn files cat`).
const HISTORY_FILE = "/data/terminal/.history";
const HISTORY_DIR = "/data/terminal";
const HISTORY_MAX = 100;
// Unit separator: the history file is written by one `files write`
// call, whose argv joins with spaces and appends one newline —
// newlines cannot be the separator. Entries are joined by a byte
// that is never whitespace (the host tokenizer splits on
// space/tab/newline) and never appears in a command, so the whole
// history is one token and survives the write/read round trip.
const HISTORY_SEP = "\u001f";

// Passcode prompt (P4): one pending `lock set-passcode` flow.
// `step` is which line the prompt is waiting for; `current` and
// `entry` hold the codes typed so far, and are dropped — never
// echoed, never history — when the flow completes or aborts.
type PasscodePrompt = {
  step: "current" | "entry" | "confirm";
  current: string;
  entry: string;
};

// Double-quote one argument for a `sevyn files` command line, so a
// command with spaces stays one token (the host's exec honours
// quotes) — the same escaping as quotePath in App.tsx.
function quoteArg(arg: string): string {
  return '"' + arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// Read the history file. A missing file (first run) is an empty
// history, not an error.
function loadHistory(): string[] {
  const { code, out } = runCli("sevyn files cat " + HISTORY_FILE);
  if (code !== 0) return [];
  // `files write` appends one trailing newline; strip it before
  // splitting so the last entry does not carry it.
  const body = out.endsWith("\n") ? out.slice(0, -1) : out;
  if (body === "") return [];
  return body.split(HISTORY_SEP).filter((e) => e !== "");
}

function saveHistory(entries: string[]): void {
  const payload = entries.join(HISTORY_SEP);
  const { code } = runCli("sevyn files write " + HISTORY_FILE + " " + quoteArg(payload));
  if (code !== 0) {
    // First run: the directory does not exist yet. Make it and
    // retry once; a second failure is silent (history stays
    // in-memory for the session).
    runCli("sevyn files mkdir " + HISTORY_DIR);
    runCli("sevyn files write " + HISTORY_FILE + " " + quoteArg(payload));
  }
}

function logMarkers(cmd: string, out: string): void {
  if (cmd === "update status" || cmd.startsWith("update status ")) {
    Sevyn.log(
      "TERMINAL update-status channel=" + (parseField(out, "channel") ?? "unknown"),
    );
  } else if (cmd === "code status" || cmd.startsWith("code status ")) {
    Sevyn.log(
      "TERMINAL code-status running=" +
        (parseField(out, "running") ?? "unknown") +
        " serving=" +
        (parseField(out, "serving") ?? "unknown") +
        " terminal-shell=" +
        (parseField(out, "terminal-shell") ?? "unknown"),
    );
  } else if (cmd.startsWith("files cat ") && cmd.includes("settings.json")) {
    const profile = out.includes('"terminal.integrated.defaultProfile.linux": "sevyn"')
      ? "sevyn"
      : "other";
    Sevyn.log("TERMINAL settings-json defaultProfile=" + profile);
  } else if (cmd === "ai status" || cmd.startsWith("ai status ")) {
    // P2: the marker gains god_mode (substring-compatible with the
    // existing e2e assertion on "TERMINAL ai-status selected=...").
    Sevyn.log(
      "TERMINAL ai-status selected=" +
        (parseField(out, "selected") ?? "unknown") +
        " god_mode=" +
        (parseField(out, "god_mode") ?? "unknown"),
    );
  } else if (cmd === "ai audit" || cmd.startsWith("ai audit ")) {
    // P2: the count of audit lines shown (the CLI prints one entry
    // per line, or "No AI activity yet.").
    const lines = out
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "");
    const count =
      lines.length === 1 && lines[0] === "No AI activity yet." ? 0 : lines.length;
    Sevyn.log("TERMINAL ai-audit lines=" + count);
  } else if (cmd === "ai ask" || cmd.startsWith("ai ask ")) {
    Sevyn.log(
      "TERMINAL ai-ask allowed=" +
        (parseField(out, "allowed") ?? "?") +
        " denied=" +
        (parseField(out, "denied") ?? "?"),
    );
  } else if (cmd === "ai session" || cmd.startsWith("ai session ")) {
    // P1: same shape as ai ask — the session reply carries the
    // counts of the actions the daemon ran across the session.
    Sevyn.log(
      "TERMINAL ai-session allowed=" +
        (parseField(out, "allowed") ?? "?") +
        " denied=" +
        (parseField(out, "denied") ?? "?"),
    );
  } else if (cmd === "browser open" || cmd.startsWith("browser open ")) {
    const tabLine = out.split("\n").find((l) => l.startsWith("tab: "));
    const parts = tabLine ? tabLine.slice(5).split("\t") : [];
    Sevyn.log(
      "TERMINAL browser-open title=" +
        (parts[1] ?? "unknown") +
        " url=" +
        (parts[2] ?? "unknown"),
    );
  } else if (cmd === "browser tabs" || cmd.startsWith("browser tabs ")) {
    const titles: string[] = [];
    const ids: string[] = [];
    for (const line of out.split("\n")) {
      if (!line.startsWith("TAB ")) continue;
      const parts = line.slice(4).split("\t");
      if (parts.length >= 2) {
        ids.push(parts[0]);
        titles.push(parts[1]);
      }
    }
    Sevyn.log(
      "TERMINAL browser-tabs n=" +
        titles.length +
        " titles=" +
        titles.join("|") +
        " ids=" +
        ids.join("|"),
    );
  } else if (cmd === "browser status" || cmd.startsWith("browser status ")) {
    // Stage 5: the echo carries the adopted state too, so the
    // harness can assert `embedded: no` in the Weston guest
    // (no compositor socket there) and `embedded: yes <rect>`
    // on the GF65. "unknown" when the CLI predates the line.
    Sevyn.log(
      "TERMINAL browser-status running=" +
        (parseField(out, "running") ?? "unknown") +
        " tabs=" +
        (parseField(out, "tabs") ?? "?") +
        " embedded=" +
        (parseField(out, "embedded") ?? "unknown"),
    );
  } else if (cmd === "web tabs" || cmd.startsWith("web tabs ")) {
    // Sevyn Code editor proof (2026-12-25): webd tab titles, so CI
    // can assert the code-server workbench actually loaded in WPE
    // (title arrives from the page), not just that code-server
    // serves HTML on :8080.
    let titles: string[] = [];
    try {
      const d = JSON.parse(out) as { tabs?: { title?: string }[] };
      titles = (d.tabs ?? []).map((t) => t.title ?? "");
    } catch { titles = []; }
    Sevyn.log(
      "TERMINAL web-tabs n=" + titles.length + " titles=" + titles.join("|"),
    );
  } else if (cmd === "net status" || cmd.startsWith("net status ")) {
    Sevyn.log(
      "TERMINAL net-status interface=" +
        (parseField(out, "interface") ?? "unknown") +
        " wifi=" +
        (parseField(out, "wifi") ?? "unknown"),
    );
  } else if (cmd === "net dns" || cmd.startsWith("net dns ")) {
    const bits = out.trim().split(/\s+/);
    Sevyn.log(
      "TERMINAL net-dns host=" + (bits[0] ?? "unknown") + " ip=" + (bits[1] ?? "unknown"),
    );
  } else if (cmd === "tailscale status" || cmd.startsWith("tailscale status ")) {
    // Relay 1a/1b: the guest check asserts on this marker — the CLI
    // prints "status: not logged in" (words) when no tailnet was
    // ever joined, "status: stopped" after `tailscale down` (the
    // daemon is stopped, not logged out — the real `tailscale
    // status` prints "Tailscale is stopped."), and "status:
    // running" + tailnet/peers while joined. logged_in is a string
    // check, not parseField (which only takes the first token).
    // tailnet/peers are single tokens, so parseField reads them.
    const loggedIn = out.includes("not logged in")
      ? "no"
      : out.includes("stopped")
        ? "stopped"
        : "yes";
    Sevyn.log(
      "TERMINAL tailscale-status logged_in=" +
        loggedIn +
        " tailnet=" +
        (parseField(out, "tailnet") ?? "none") +
        " peers=" +
        (parseField(out, "peers") ?? "none"),
    );
  }
}

export function Terminal(): React.ReactElement {
  // The terminal stays dark in both modes (it is a terminal, not a
  // light body) — the dark palette pair, read from the theme module
  // rather than hardcoded. There is no monospace face in the stack
  // (no fontFamily anywhere in apps/shell), so the type is body 13
  // on the renderer's default face.
  const dark = colorsFor("dark");
  const [lines, setLines] = React.useState<string[]>(HELP_LINES);
  const [input, setInput] = React.useState("");
  const scrollRef = React.useRef<any>(null);
  // History browsing: -1 = editing a fresh line (the input is the
  // user's own text); >= 0 = recalling history[i]. The text being
  // edited when browsing started is stashed so Down past the newest
  // entry restores it. The history itself lives in a ref, not state
  // — it is never rendered, and it is loaded lazily (see
  // ensureHistory): the Terminal's mount performs no exec, so a
  // cancelled line still runs nothing and the harness's EXEC log
  // stays clean until a command actually runs.
  const historyRef = React.useRef<string[] | null>(null);
  const historyIndexRef = React.useRef(-1);
  const draftRef = React.useRef("");
  // Pending passcode prompt (null when no prompt is active).
  const [passcodePrompt, setPasscodePrompt] = React.useState<PasscodePrompt | null>(null);

  function ensureHistory(): string[] {
    if (historyRef.current === null) {
      historyRef.current = loadHistory();
    }
    return historyRef.current;
  }

  // Up — recall the previous command (older). The first Up stashes
  // the line being edited; further Ups walk older, stopping at the
  // oldest entry.
  function recallPrev(): void {
    // A pending passcode prompt owns the input: recalling a
    // command into a secret field would leak it into the code.
    if (passcodePrompt) return;
    const list = ensureHistory();
    if (list.length === 0) return;
    if (historyIndexRef.current === -1) {
      draftRef.current = input;
      historyIndexRef.current = list.length - 1;
    } else if (historyIndexRef.current > 0) {
      historyIndexRef.current -= 1;
    }
    setInput(list[historyIndexRef.current]);
  }

  // Down — recall the next command (newer). Past the newest entry
  // the stashed line comes back and browsing ends.
  function recallNext(): void {
    // A pending passcode prompt owns the input (see recallPrev).
    if (passcodePrompt) return;
    if (historyIndexRef.current === -1) return;
    const list = ensureHistory();
    historyIndexRef.current += 1;
    if (historyIndexRef.current >= list.length) {
      historyIndexRef.current = -1;
      setInput(draftRef.current);
    } else {
      setInput(list[historyIndexRef.current]);
    }
  }

  // Typing abandons a recall: the line is the user's own text again.
  function onInputChange(t: string): void {
    historyIndexRef.current = -1;
    setInput(t);
  }

  function append(more: string[]): void {
    setLines((prev) => [...prev, ...more].slice(-MAX_LINES));
  }

  function appendOutput(out: string): void {
    const outLines = out.split("\n");
    // Drop the single trailing "" from a trailing newline.
    if (outLines.length > 0 && outLines[outLines.length - 1] === "") outLines.pop();
    append(outLines);
  }

  // Start the passcode prompt: `lock status` first, so the flow
  // asks for the current code exactly when a record exists (the
  // CLI's contract). The prompt lines are the CLI's own prompts,
  // printed here because the bridge cannot deliver them.
  function startPasscodePrompt(): void {
    const { code, out } = runCli("sevyn lock status");
    const state = code === 0 ? parseField(out, "passcode") : null;
    if (state === "corrupt") {
      append([
        "The passcode record is unreadable. Clear it from the recovery console, then set a new one.",
      ]);
      return;
    }
    if (state === "yes") {
      setPasscodePrompt({ step: "current", current: "", entry: "" });
      append(["Enter current passcode: "]);
    } else if (state === "no") {
      setPasscodePrompt({ step: "entry", current: "", entry: "" });
      append(["Enter new passcode: "]);
    } else {
      append(["Could not read the passcode state."]);
    }
  }

  // A line typed while a passcode prompt is pending: it is a
  // secret, not a command. It is never echoed to the scrollback,
  // never recorded in history, and the stored codes are dropped
  // the moment the flow ends. The final line runs the argv form —
  // the same backend the Settings screen calls.
  function consumePasscodeLine(line: string): void {
    const p = passcodePrompt;
    if (!p) return;
    if (p.step === "current") {
      setPasscodePrompt({ step: "entry", current: line, entry: "" });
      append(["Enter new passcode: "]);
      return;
    }
    if (p.step === "entry") {
      setPasscodePrompt({ step: "confirm", current: p.current, entry: line });
      append(["Confirm new passcode: "]);
      return;
    }
    const cmd =
      p.current !== ""
        ? "sevyn lock set-passcode " +
          quoteArg(p.current) +
          " " +
          quoteArg(p.entry) +
          " " +
          quoteArg(line)
        : "sevyn lock set-passcode " + quoteArg(p.entry) + " " + quoteArg(line);
    setPasscodePrompt(null);
    const { out } = runCli(cmd);
    appendOutput(out);
  }

  function run(cmd: string): void {
    const trimmed = cmd.trim();
    append(["sevyn> " + trimmed]);
    // GF65 scroll fix: keep the tail visible. The timer fires on
    // the next host tick, after the state flush + present, so the
    // scroll clamps against the fresh content height (a same-tick
    // scrollTo would clamp against the stale one). scrollTo clamps,
    // so a huge Y lands exactly at the bottom. Scheduled here so
    // even an empty command (echo only) scrolls.
    scrollToBottom();
    if (!trimmed) return;
    // Bare `lock set-passcode` starts the prompt flow (the CLI
    // itself cannot prompt through this bridge — see the header
    // comment). With args it is the argv form, run as-is.
    if (trimmed === "lock set-passcode") {
      startPasscodePrompt();
      return;
    }
    const { out } = runCli("sevyn " + trimmed);
    const outLines = out.split("\n");
    // Drop the single trailing "" from a trailing newline.
    if (outLines.length > 0 && outLines[outLines.length - 1] === "") outLines.pop();
    append(outLines);
    logMarkers(trimmed, out);
  }

  function scrollToBottom(): void {
    setTimeout(() => {
      const inst = scrollRef.current;
      if (inst) scrollTo(inst, 0, 1000000);
    }, 0);
  }

  // Ctrl+C — line-cancel (gap unit 8, audit #10). The Terminal
  // runs commands one-shot through the synchronous Sevyn.exec
  // bridge (runCli), so there is no foreground child to signal,
  // and no key event can even arrive mid-command — the JS thread
  // is inside exec until the command returns. What Ctrl+C can
  // cancel is the line being typed: the partial line is echoed
  // with ^C, like a real terminal, and the prompt comes back
  // fresh. At an empty prompt the echo is just `sevyn> ^C`.
  // A process interrupt is a follow-up for when exec grows a
  // cancellable path; it cannot be built on this bridge. In
  // Terminal Ctrl+C is interrupt, never copy (the renderer's
  // onInterruptRequest opt-in) and never a typed 'c'. Ctrl+Shift+C
  // copies instead — the renderer's interrupt fires on plain Ctrl+C
  // only — so the Terminal finally has a copy chord for the shared
  // clipboard, and Ctrl+Shift+V pastes from it. Scrollback lines
  // are selectable Text (fix 4d): a drag over one selects it, and
  // plain Ctrl+C copies that selection when one exists — the
  // renderer's read-only-selection chord runs before the interrupt.
  function interrupt(): void {
    // A cancelled line is not a recalled one: browsing ends here.
    historyIndexRef.current = -1;
    draftRef.current = "";
    // A pending passcode prompt is aborted, like Ctrl+C in a real
    // terminal — the partial codes are dropped with the state. The
    // partial line is NOT echoed: it is a secret, and the input
    // must never reach the scrollback.
    if (passcodePrompt) {
      setPasscodePrompt(null);
      append(["sevyn> ^C"]);
      setInput("");
      scrollToBottom();
      return;
    }
    append(["sevyn> " + input + "^C"]);
    setInput("");
    scrollToBottom();
  }

  function submit(): void {
    const cmd = input;
    setInput("");
    // Submitting ends a recall: the next line is fresh.
    historyIndexRef.current = -1;
    draftRef.current = "";
    // A pending passcode prompt owns the next lines: the line is
    // a secret, not a command — it is never echoed, never history,
    // and never parsed as a command.
    if (passcodePrompt) {
      consumePasscodeLine(cmd.trim());
      return;
    }
    run(cmd);
    // Record the command (empty lines are not history; a repeat of
    // the last command is not recorded twice). The write is
    // synchronous, so a restart right after a command still recalls
    // it. The list is capped; the oldest entries drop first.
    // `lock set-passcode` lines are never history: the argv form
    // carries the codes on the line, and they must never reach the
    // history file (or Up-recall).
    const trimmed = cmd.trim();
    if (trimmed === "") return;
    if (trimmed === "lock set-passcode" || trimmed.startsWith("lock set-passcode "))
      return;
    // Same for passkey ceremonies: `passkey create|get|remove`
    // carries the device passcode on the line.
    if (
      trimmed.startsWith("passkey create ") ||
      trimmed.startsWith("passkey get ") ||
      trimmed.startsWith("passkey remove ")
    )
      return;
    const list = ensureHistory();
    if (trimmed === list[list.length - 1]) return;
    const next = [...list, trimmed].slice(-HISTORY_MAX);
    historyRef.current = next;
    saveHistory(next);
  }

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "column",
        backgroundColor: dark.appBody,
      }}
    >
      {/* GF65 scroll fix: the scrollback renders in a ScrollView
          (was: only the last 21 lines, earlier output unreachable).
          Only the last RENDERED_LINES render (see the cap above) —
          the buffer still keeps 500. The input row stays pinned
          below it. */}
      <ScrollView
        ref={scrollRef}
        style={{
          flex: 1,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 12,
          paddingBottom: 12,
        }}
      >
        {lines.slice(-RENDERED_LINES).map((line, i) => (
          // Read-only selection (fix 4d): scrollback lines are
          // selectable Text — drag over one to select it, Ctrl+C
          // copies the selection (plain Ctrl+C stays interrupt
          // when nothing is selected), right-click opens Copy.
          // One line at a time: a drag never spans lines.
          <Text
            key={i}
            selectable
            style={{ ...typeStyle("body"), color: dark.textSecondary }}
          >
            {line || " "}
          </Text>
        ))}
      </ScrollView>
      <View
        style={{
          flexDirection: "row",
          height: 44,
          alignItems: "center",
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 8,
          paddingBottom: 8,
        }}
      >
        {/* The prompt and the input stay 15px: the e2e drag test
            measures the input's character width at 15px. */}
        <Text style={{ fontSize: 15, color: dark.textMuted }}>sevyn&gt; </Text>
        <TextInput
          value={input}
          onChangeText={onInputChange}
          onSubmitEditing={submit}
          onInterruptRequest={interrupt}
          onArrowUp={recallPrev}
          onArrowDown={recallNext}
          placeholder="type a sevyn command"
          autoFocus
          secureTextEntry={passcodePrompt !== null}
          style={{
            flex: 1,
            height: 28,
            backgroundColor: dark.surface,
            fontSize: 15,
            color: dark.textSecondary,
          }}
        />
      </View>
    </View>
  );
}
