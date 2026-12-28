// Tokrah tab bar + feed header display probe (Kevon GF65 photo,
// 2026-12-28): on SevynOS the floating header pill was not visible
// and the tab pill painted flat — no shadow, wrong lift vs phone.
//
// This replicates Tokrah's exact structure/styles (dafae866):
// - Feed: ScrollView with contentContainerStyle paddingTop 76
//   (safe.top 0 + FEED_HEADER_CONTENT_OFFSET), stories row first.
// - Header overlay AFTER the list: absolute left/right/top 0,
//   zIndex 20, elevation 20 (elevation-ONLY — no shadow*), inner
//   Animated.View translateY 0, headerWrap relative zIndex 120,
//   header pill minHeight 58, marginHorizontal 10, radius 20,
//   hairline border, rgba(255,255,255,0.97), shadow 0/5/0.1/14,
//   elevation 3, "TOKRAH" text.
// - Sketch tab bar: absolute bottom 12, assembly 346x58 centred,
//   pillShadow wrapper (300x58, radius 29, NO background,
//   Shadows.raised 0/4/0.35/10, elevation 6) over a white pill,
//   selected wash rgba teal 0.28, separate create circle 52
//   accent fill, Shadows.fab 0/3/0.28/8, elevation 6.
//
// The probe script asserts the headless ops dump: header text/rect
// paint above the list at the top, stories start below the 76pt
// content padding, and layered shadow rects sit under the header
// pill, tab pill, and create circle (elevation-only overlay
// included — elevation used to be dropped at Fabric props parse).
import * as React from "react";
import { Animated, AppRegistry, ScrollView, StyleSheet, Text, View } from "react-native";

function App(): React.ReactElement {
  const headerTranslateY = React.useRef(new Animated.Value(0)).current;
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff" }}>
      <View style={{ flex: 1 }}>
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={[
            { paddingTop: 12, paddingBottom: 120 },
            { paddingTop: 76 },
          ]}
        >
          <Text style={{ fontSize: 16, color: "#111111" }}>STORIES</Text>
          <View style={{ height: 600, backgroundColor: "#f5eedd" }} />
        </ScrollView>
        <View
          pointerEvents="box-none"
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            zIndex: 20,
            elevation: 20,
          }}
        >
          <Animated.View style={{ transform: [{ translateY: headerTranslateY }] }}>
            <>
              <View style={{ position: "relative", zIndex: 120 }}>
                <View
                  style={{
                    minHeight: 58,
                    marginBottom: 10,
                    marginHorizontal: 10,
                    paddingHorizontal: 9,
                    borderRadius: 20,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: "rgba(17,17,17,0.08)",
                    backgroundColor: "rgba(255,255,255,0.97)",
                    flexDirection: "row",
                    alignItems: "center",
                    shadowColor: "#000000",
                    shadowOffset: { width: 0, height: 5 },
                    shadowOpacity: 0.1,
                    shadowRadius: 14,
                    elevation: 3,
                  }}
                >
                  <Text style={{ fontSize: 14, color: "#111111" }}>TOKRAH</Text>
                </View>
              </View>
            </>
          </Animated.View>
        </View>
      </View>
      <View
        pointerEvents="box-none"
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 12,
          height: 58,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View style={{ position: "relative", width: 346, height: 58 }}>
          <View
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: 300,
              height: 58,
              borderRadius: 29,
              shadowColor: "#000000",
              shadowOffset: { width: 0, height: 4 },
              shadowOpacity: 0.35,
              shadowRadius: 10,
              elevation: 6,
            }}
          >
            <View
              style={{
                width: 300,
                height: 58,
                borderRadius: 29,
                backgroundColor: "#ffffff",
              }}
            />
            <View
              style={{
                position: "absolute",
                top: 9,
                left: 28,
                width: 44,
                height: 40,
                borderRadius: 12,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: "rgba(128,128,128,0.4)",
                backgroundColor: "rgba(14,165,165,0.28)",
              }}
            />
          </View>
          <View
            style={{
              position: "absolute",
              left: 294,
              top: 3,
              width: 52,
              height: 52,
              borderRadius: 999,
              backgroundColor: "#0ea5a5",
              alignItems: "center",
              justifyContent: "center",
              shadowColor: "#000000",
              shadowOffset: { width: 0, height: 3 },
              shadowOpacity: 0.28,
              shadowRadius: 8,
              elevation: 6,
            }}
          >
            <Text style={{ fontSize: 20, color: "#000000" }}>+</Text>
          </View>
        </View>
      </View>
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-tabbar-header", () => App);
