// Native Modal probe: the REAL vendored RN Modal (no Metro shim in
// Fabric mode) over the host's ModalHostView implementation.
// Sequence (timers, headless gate in test-fabric-modal.sh):
//   0.5s identity-sheet shape: transparent + fade, dim backdrop
//        flex-end bottom sheet (Tokrah IdentitySwitcherModal)
//   2.0s dismiss (fade out, onDismiss)
//   3.0s opaque slide fullScreen
//   4.5s dismiss
//   5.5s stacked: two modals at once (later on top)
//   7.0s dismiss both
//   8.0s pageSheet inset sheet
//   9.5s dismiss
// Status text in the app tree records onShow/onDismiss/
// onRequestClose so the headless ops log proves the events fired.
import * as React from "react";
import { AppRegistry, Modal, Pressable, Text, View } from "react-native";

function App(): React.ReactElement {
  const [phase, setPhase] = React.useState(0);
  const [events, setEvents] = React.useState<string[]>([]);
  const note = (name: string) =>
    setEvents((prev) => [...prev.slice(-5), name]);

  React.useEffect(() => {
    const timers = [
      setTimeout(() => setPhase(1), 500),
      setTimeout(() => setPhase(0), 2000),
      setTimeout(() => setPhase(2), 3000),
      setTimeout(() => setPhase(0), 4500),
      setTimeout(() => setPhase(3), 5500),
      setTimeout(() => setPhase(0), 7000),
      setTimeout(() => setPhase(4), 8000),
      setTimeout(() => setPhase(0), 9500),
    ];
    return () => timers.forEach(clearTimeout);
  }, []);

  return (
    <View style={{ flex: 1, backgroundColor: "#101018", padding: 24 }}>
      <Text style={{ color: "#ffffff", fontSize: 20 }}>Modal probe home</Text>
      <Text style={{ color: "#9a9ab0", fontSize: 14 }}>
        {`events: ${events.join(" ")}`}
      </Text>

      {/* Identity-sheet shape: transparent fade, dim, bottom sheet. */}
      <Modal
        visible={phase === 1}
        transparent
        animationType="fade"
        onShow={() => note("sheet-show")}
        onDismiss={() => note("sheet-dismiss")}
        onRequestClose={() => note("sheet-close")}
      >
        <View
          style={{
            flex: 1,
            justifyContent: "flex-end",
            backgroundColor: "rgba(0,0,0,0.58)",
          }}
        >
          <Pressable
            style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
            onPress={() => setPhase(0)}
          />
          <View
            style={{
              backgroundColor: "#ffffff",
              borderTopLeftRadius: 25,
              borderTopRightRadius: 25,
              padding: 20,
              paddingBottom: 32,
            }}
          >
            <Text style={{ fontSize: 18, color: "#111111" }}>
              Identity sheet
            </Text>
            <Text style={{ fontSize: 14, color: "#555555" }}>
              Switch account row
            </Text>
          </View>
        </View>
      </Modal>

      <Modal
        visible={phase === 2}
        animationType="slide"
        onShow={() => note("slide-show")}
        onDismiss={() => note("slide-dismiss")}
        onRequestClose={() => note("slide-close")}
      >
        <View style={{ flex: 1, backgroundColor: "#20304a", padding: 24 }}>
          <Text style={{ color: "#ffffff", fontSize: 20 }}>
            Slide modal full screen
          </Text>
        </View>
      </Modal>

      <Modal
        visible={phase === 3}
        transparent
        animationType="none"
        onShow={() => note("stack-a-show")}
        onDismiss={() => note("stack-a-dismiss")}
      >
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: "rgba(0,0,0,0.4)",
          }}
        >
          <View style={{ backgroundColor: "#ffffff", padding: 24, borderRadius: 16 }}>
            <Text style={{ fontSize: 16, color: "#111111" }}>Stacked A</Text>
          </View>
        </View>
      </Modal>
      <Modal
        visible={phase === 3}
        transparent
        animationType="fade"
        onShow={() => note("stack-b-show")}
        onDismiss={() => note("stack-b-dismiss")}
      >
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: "rgba(0,0,0,0.4)",
          }}
        >
          <View style={{ backgroundColor: "#ffe9a8", padding: 24, borderRadius: 16 }}>
            <Text style={{ fontSize: 16, color: "#111111" }}>Stacked B on top</Text>
          </View>
        </View>
      </Modal>

      <Modal
        visible={phase === 4}
        presentationStyle="pageSheet"
        animationType="slide"
        onShow={() => note("page-show")}
        onDismiss={() => note("page-dismiss")}
        onRequestClose={() => note("page-close")}
      >
        <View style={{ flex: 1, backgroundColor: "#ffffff", padding: 24 }}>
          <Text style={{ fontSize: 18, color: "#111111" }}>Page sheet</Text>
        </View>
      </Modal>
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-modal", () => App);
