// Sevyn Maps S3 — the Fabric MapView probe: the smallest bundle
// that proves a custom JS component mounts under this Fabric host
// and drives the native map end to end. No custom JS component has
// ever mounted here before (SCOPE.md S3), so this bundle is also
// that proof: NativeComponentRegistry.get registers the view config
// (uiViewClassName "SevynMapView", the map props as validAttributes,
// the map events as directEventTypes), the host descriptor creates
// the shadow node, the mount session starts the S2 MapLibre backend
// and publishes a Kingston frame into /sevyn-map-1, onMapLoaded
// fires back into JS, and the setCamera command moves the camera
// and fires onRegionChange. The status Texts mirror both events so
// the headless log asserts the whole round-trip. Built with
// `--bundler metro --renderer fabric` like the TextInput probe.
//
// The S5 JS wrapper will own this registration (a typed MapView
// component + Commands); the probe inlines it because S5 does not
// exist yet. Style URL is config passed as a prop (OpenFreeMap
// Liberty — the tile decision); attribution is app chrome (S6).
import * as React from "react";
import { AppRegistry, View, Text } from "react-native";
// Deep imports: the public react-native entry does not export the
// native-component registry or the commands helper (codegen normally
// generates this wiring; SevynOS has no codegen step for its own
// components, so the registration is hand-written — S5 formalizes).
// @ts-ignore - no types for the deep path
import * as NativeComponentRegistry from "react-native/Libraries/NativeComponent/NativeComponentRegistry";
// @ts-ignore - no types for the deep path
import codegenNativeCommands from "react-native/Libraries/Utilities/codegenNativeCommands";

const SevynMapView: any = NativeComponentRegistry.get("SevynMapView", () => ({
  uiViewClassName: "SevynMapView",
  validAttributes: {
    styleUrl: true,
    latitude: true,
    longitude: true,
    zoom: true,
    bearing: true,
    pitch: true,
  },
  directEventTypes: {
    topMapLoaded: { registrationName: "onMapLoaded" },
    topRegionChange: { registrationName: "onRegionChange" },
    topPress: { registrationName: "onPress" },
  },
}));

const Commands: any = codegenNativeCommands({
  supportedCommands: ["setCamera"],
});

function App(): React.ReactElement {
  const [status, setStatus] = React.useState("Map: waiting");
  const [region, setRegion] = React.useState("Region: none");
  const mapRef = React.useRef<any>(null);
  const moved = React.useRef(false);

  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#f9fafb" }}>
      <SevynMapView
        ref={mapRef}
        styleUrl="https://tiles.openfreemap.org/styles/liberty"
        latitude={17.997}
        longitude={-76.797}
        zoom={14}
        bearing={0}
        pitch={0}
        onMapLoaded={(event: any) => {
          const p = event.nativeEvent;
          setStatus(
            "Map loaded: " + p.latitude.toFixed(3) + "," + p.longitude.toFixed(3),
          );
          if (!moved.current && mapRef.current != null) {
            moved.current = true;
            Commands.setCamera(mapRef.current, 17.98, -76.79, 12, 0, 0);
          }
        }}
        onRegionChange={(event: any) => {
          const p = event.nativeEvent;
          setRegion(
            "Region: " +
              p.latitude.toFixed(3) +
              "," +
              p.longitude.toFixed(3) +
              " z" +
              p.zoom,
          );
        }}
        style={{ height: 400, backgroundColor: "#e5e7eb" }}
      />
      <Text style={{ marginTop: 16, fontSize: 16, color: "#111827" }}>{status}</Text>
      <Text style={{ marginTop: 8, fontSize: 16, color: "#111827" }}>{region}</Text>
      <Text style={{ marginTop: 8, fontSize: 12, color: "#6b7280" }}>
        © OpenStreetMap contributors
      </Text>
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-mapview", () => App);
// The entry only registers the component. The native side starts the
// surface after the bundle evaluates, which invokes runApplication
// (AppRegistryBinding::startSurface) for rootTag 1 — the host's single
// root surface.
