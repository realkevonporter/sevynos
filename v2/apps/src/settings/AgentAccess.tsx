// Settings → AI: App access, Activity, Memory (A4).
//
// App access lists every declared action (sevyn agent actions)
// with its current grant mode (sevyn agent grants); changing a
// mode writes through `sevyn agent grant <app> <action> <mode>`
// and re-reads, so the row always shows what the daemon holds.
// Destructive actions get Ask/Never only — "always" does not
// exist for them (DESIGN.md §5.1). Activity renders the receipts
// (sevyn agent receipts). Memory is opt-in: the toggle runs
// memory enable/disable, entries list/add/delete through the
// same verbs, every entry visible and deletable (§7.5).
//
// The reconciler Settings has a twin of this file
// (../agent-access.tsx) over the host components; the CLI verbs
// and parsing (./agent-cli) are identical.

import * as React from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { VectorIcon } from "./vector-icon";
import { runCli } from "./cli";
import {
  agentCommands,
  parseActions,
  parseGrants,
  parseMemory,
  parseReceipts,
  riskLabel,
  type AgentActionInfo,
  type AgentReceipt,
  type MemoryState,
} from "./agent-cli";

export interface AgentAccessPalette {
  text: string;
  text2: string;
  text3: string;
  card: string;
  sep: string;
  field: string;
}

interface Row extends AgentActionInfo {
  mode: string;
}

export function AgentAccess(props: {
  palette: AgentAccessPalette;
  accent: string;
}): React.ReactElement {
  const p = props.palette;
  const [rows, setRows] = React.useState<Row[]>([]);
  const [receipts, setReceipts] = React.useState<AgentReceipt[]>([]);
  const [memory, setMemory] = React.useState<MemoryState>({ enabled: null, entries: [] });
  const [newMemory, setNewMemory] = React.useState("");
  const [error, setError] = React.useState("");
  const [loaded, setLoaded] = React.useState(false);

  const refresh = React.useCallback((): void => {
    const actionsRes = runCli(agentCommands.actions());
    const grantsRes = runCli(agentCommands.grants);
    const receiptsRes = runCli(agentCommands.receipts(20));
    const memoryRes = runCli(agentCommands.memoryList);
    if (actionsRes.code !== 0 && grantsRes.code !== 0) {
      setError(
        "App access is unavailable — the agent service did not answer. " +
          (actionsRes.out.trim() || grantsRes.out.trim()),
      );
    } else {
      setError("");
    }
    const grants = parseGrants(grantsRes.out);
    const modeFor = (app: string, name: string, risk: string): string => {
      const g =
        grants.find((x) => x.app === app && x.action === name) ??
        grants.find(
          (x) => x.app === app && x.action === "*" && (x.tier === "" || x.tier === risk),
        );
      if (g) return g.mode;
      return risk === "routine" ? "on" : "ask";
    };
    setRows(
      parseActions(actionsRes.out).map((a) => ({
        ...a,
        mode: a.mode !== "" ? a.mode : modeFor(a.app, a.name, a.risk),
      })),
    );
    setReceipts(parseReceipts(receiptsRes.out));
    setMemory(parseMemory(memoryRes.out));
    setLoaded(true);
  }, []);

  React.useEffect(() => {
    refresh();
  }, [refresh]);

  function setMode(row: Row, mode: string): void {
    const { code, out } = runCli(agentCommands.grant(row.app, row.name, mode));
    if (code !== 0) {
      setError(out.trim() || "Could not change that permission.");
      return;
    }
    refresh();
  }

  function toggleMemory(): void {
    const cmd =
      memory.enabled === true ? agentCommands.memoryDisable : agentCommands.memoryEnable;
    const { code, out } = runCli(cmd);
    if (code !== 0) {
      setError(out.trim() || "Could not change memory.");
      return;
    }
    refresh();
  }

  function addMemory(): void {
    const text = newMemory.trim();
    if (text === "") return;
    const { code, out } = runCli(agentCommands.memoryAdd(text));
    if (code !== 0) {
      setError(out.trim() || "Could not save that memory.");
      return;
    }
    setNewMemory("");
    refresh();
  }

  function deleteMemory(id: string): void {
    const { code, out } = runCli(agentCommands.memoryDelete(id));
    if (code !== 0) {
      setError(out.trim() || "Could not delete that memory.");
      return;
    }
    refresh();
  }

  const label = (text: string): React.ReactElement => (
    <Text
      style={{
        fontSize: 13,
        fontWeight: "bold",
        color: p.text3,
        marginTop: 20,
        marginBottom: 8,
      }}
    >
      {text.toUpperCase()}
    </Text>
  );

  const card = (children: React.ReactNode): React.ReactElement => (
    <View
      style={{
        backgroundColor: p.card,
        borderRadius: 14,
        paddingVertical: 6,
        paddingHorizontal: 16,
      }}
    >
      {children}
    </View>
  );

  const modeButton = (row: Row, mode: string, text: string): React.ReactElement => {
    const active = row.mode === mode;
    return (
      <Pressable
        key={mode}
        testID={"agent-grant-" + row.app + "-" + row.name + "-" + mode}
        onPress={() => setMode(row, mode)}
        style={{
          minHeight: 36,
          paddingHorizontal: 12,
          borderRadius: 9,
          marginLeft: 8,
          justifyContent: "center",
          alignItems: "center",
          backgroundColor: active ? props.accent : p.field,
        }}
      >
        <Text
          style={{
            fontSize: 13,
            fontWeight: "bold",
            color: active ? "#ffffff" : p.text,
          }}
        >
          {text}
        </Text>
      </Pressable>
    );
  };

  return (
    <View>
      {error !== "" ? (
        <Text style={{ fontSize: 13, lineHeight: 18, color: "#EF4444", marginTop: 12 }}>
          {error}
        </Text>
      ) : null}

      {label("App access")}
      {card(
        rows.length === 0 ? (
          <Text style={{ fontSize: 14, lineHeight: 20, color: p.text2, paddingVertical: 10 }}>
            {loaded
              ? "No apps have declared agent actions yet."
              : "Loading app access…"}
          </Text>
        ) : (
          rows.map((row, i) => (
            <View
              key={row.app + "/" + row.name}
              style={{
                paddingVertical: 10,
                borderTopWidth: i === 0 ? 0 : 1,
                borderTopColor: p.sep,
              }}
            >
              <Text style={{ fontSize: 14.5, fontWeight: "bold", color: p.text }}>
                {row.app} · {row.name}
              </Text>
              <Text style={{ fontSize: 12.5, lineHeight: 18, color: p.text2, marginTop: 2 }}>
                {(row.description !== "" ? row.description + " — " : "") +
                  riskLabel(row.risk)}
              </Text>
              <View style={{ flexDirection: "row", marginTop: 8 }}>
                {row.risk === "routine" ? (
                  modeButton(row, "on", "On")
                ) : (
                  modeButton(row, "ask", "Ask")
                )}
                {row.risk === "sensitive" ? modeButton(row, "always", "Always") : null}
                {modeButton(row, "never", "Never")}
              </View>
            </View>
          ))
        ),
      )}

      {label("Activity")}
      {card(
        receipts.length === 0 ? (
          <Text style={{ fontSize: 14, lineHeight: 20, color: p.text2, paddingVertical: 10 }}>
            No agent activity yet. Everything the AI does in your apps will appear here.
          </Text>
        ) : (
          receipts.map((r, i) => (
            <View
              key={i}
              style={{
                flexDirection: "row",
                alignItems: "center",
                paddingVertical: 6,
                borderTopWidth: i === 0 ? 0 : 1,
                borderTopColor: p.sep,
              }}
            >
              {r.ok === true || r.ok === false ? (
                <VectorIcon
                  name={r.ok === true ? "checkmark" : "close"}
                  size={14}
                  color={p.text}
                  style={{ marginRight: 5 }}
                />
              ) : null}
              <Text style={{ flex: 1, fontSize: 13.5, lineHeight: 19, color: p.text }}>
                {r.summary}
              </Text>
            </View>
          ))
        ),
      )}

      {label("Memory")}
      {card(
        <View style={{ paddingVertical: 10 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <View style={{ flex: 1, marginRight: 16 }}>
              <Text style={{ fontSize: 14.5, fontWeight: "bold", color: p.text }}>
                Remember things for me
              </Text>
              <Text style={{ fontSize: 12.5, lineHeight: 18, color: p.text2, marginTop: 2 }}>
                Off until you turn it on. Everything remembered is listed here and can be
                deleted.
              </Text>
            </View>
            <Pressable
              testID="agent-memory-toggle"
              onPress={toggleMemory}
              style={{
                minHeight: 36,
                paddingHorizontal: 14,
                borderRadius: 9,
                justifyContent: "center",
                alignItems: "center",
                backgroundColor: memory.enabled === true ? props.accent : p.field,
              }}
            >
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: "bold",
                  color: memory.enabled === true ? "#ffffff" : p.text,
                }}
              >
                {memory.enabled === true ? "On" : "Off"}
              </Text>
            </Pressable>
          </View>
          {memory.entries.map((entry) => (
            <View
              key={entry.id}
              style={{
                flexDirection: "row",
                alignItems: "center",
                paddingVertical: 8,
                borderTopWidth: 1,
                borderTopColor: p.sep,
                marginTop: 8,
              }}
            >
              <Text style={{ flex: 1, fontSize: 14, lineHeight: 19, color: p.text }}>
                {entry.text}
              </Text>
              <Pressable
                testID={"agent-memory-delete-" + entry.id}
                onPress={() => deleteMemory(entry.id)}
                style={{
                  minHeight: 36,
                  paddingHorizontal: 12,
                  borderRadius: 9,
                  justifyContent: "center",
                  alignItems: "center",
                  backgroundColor: p.field,
                }}
              >
                <Text style={{ fontSize: 13, fontWeight: "bold", color: "#EF4444" }}>
                  Delete
                </Text>
              </Pressable>
            </View>
          ))}
          <View style={{ flexDirection: "row", alignItems: "center", marginTop: 12 }}>
            <TextInput
              testID="agent-memory-input"
              value={newMemory}
              onChangeText={setNewMemory}
              onSubmitEditing={addMemory}
              placeholder="Something to remember…"
              placeholderTextColor={p.text3}
              style={{
                flex: 1,
                minHeight: 40,
                borderRadius: 9,
                backgroundColor: p.field,
                color: p.text,
                paddingHorizontal: 12,
                marginRight: 8,
              }}
            />
            <Pressable
              testID="agent-memory-add"
              onPress={addMemory}
              style={{
                minHeight: 40,
                paddingHorizontal: 14,
                borderRadius: 9,
                justifyContent: "center",
                alignItems: "center",
                backgroundColor: props.accent,
              }}
            >
              <Text style={{ fontSize: 13, fontWeight: "bold", color: "#ffffff" }}>
                Remember
              </Text>
            </Pressable>
          </View>
        </View>,
      )}
    </View>
  );
}
