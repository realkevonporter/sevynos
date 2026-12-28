// W6 — the Fabric TextInput probe: the smallest bundle that proves
// a TextInput mounts, focuses on tap, commits typed text, and fires
// onSubmitEditing. Two controlled single-line fields (email +
// secureTextEntry password) and two status Texts that mirror the
// committed state, so the headless log asserts the whole round-trip:
// tap -> focus, type -> onChangeText -> state, Enter -> onSubmitEditing.
// Built with `--bundler metro --renderer fabric` like the hello probe;
// the host logs the mount mutations (SEVYN_FABRIC_MOUNT) headlessly,
// which is W6's gate. The manifest names renderer "fabric" — the
// reconciler is never used for this bundle.
import * as React from "react";
import { AppRegistry, View, Text, TextInput } from "react-native";

const NOTE_LINES = Array.from(
  { length: 30 },
  (_, i) => "note line " + (i + 1),
).join("\n");

function App(): React.ReactElement {
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [submitted, setSubmitted] = React.useState("");
  const [note, setNote] = React.useState(NOTE_LINES);
  const [noteScroll, setNoteScroll] = React.useState(0);

  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#f9fafb" }}>
      <TextInput
        value={email}
        onChangeText={setEmail}
        onSubmitEditing={() => setSubmitted("email:" + email)}
        placeholder="Email"
        style={{
          height: 44,
          backgroundColor: "#ffffff",
          paddingHorizontal: 12,
          fontSize: 16,
        }}
      />
      <TextInput
        value={password}
        onChangeText={setPassword}
        onSubmitEditing={() => setSubmitted("password:" + password)}
        placeholder="Password"
        secureTextEntry={true}
        style={{
          height: 44,
          marginTop: 16,
          backgroundColor: "#ffffff",
          paddingHorizontal: 12,
          fontSize: 16,
        }}
      />
      <Text style={{ marginTop: 16, fontSize: 16, color: "#111827" }}>
        Typed: {email}
      </Text>
      <Text style={{ marginTop: 8, fontSize: 16, color: "#111827" }}>
        Submitted: {submitted}
      </Text>
      {/* Notes scroll fix: a flex-sized multiline field (the Notes
          editor shape — flex:1, padding, no fixed height; layer 2
          replaced the fixed height:120 probe, which never proved
          the flex frame stays bounded) whose content is taller
          than its frame — the headless scroll input over it must
          move its own offset and fire onScroll. */}
      <TextInput
        value={note}
        onChangeText={setNote}
        multiline={true}
        onScroll={(e: { nativeEvent: { contentOffset: { y: number } } }) =>
          setNoteScroll(Math.round(e.nativeEvent.contentOffset.y))
        }
        style={{
          flex: 1,
          minHeight: 0,
          marginTop: 16,
          backgroundColor: "#ffffff",
          padding: 16,
          fontSize: 16,
        }}
      />
      <Text style={{ marginTop: 8, fontSize: 16, color: "#111827" }}>
        NoteScroll: {noteScroll}
      </Text>
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-textinput", () => App);
// The entry only registers the component. The native side starts the
// surface after the bundle evaluates, which invokes runApplication
// (AppRegistryBinding::startSurface) for rootTag 1 — the host's single
// root surface.
