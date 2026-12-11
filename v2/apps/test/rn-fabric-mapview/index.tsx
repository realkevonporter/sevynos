// Sevyn Maps S5 — the Fabric MapView probe: proves the typed JS
// wrapper (sevyn-map-view) over the host's native SevynMapView
// end to end, plus the S5 surface: markers (prop + command), the
// SevynMaps TurboModule, and host-side gesture ownership driven
// by synthetic headless input (test-fabric-mapview.sh feeds tap /
// drag / wheel / Ctrl-drag / Alt-drag and asserts the region,
// press, and painted-frame checksum changes in the log).
//
// Sequence: mount at Kingston with one marker -> onMapLoaded ->
// ref.setCamera to (17.98, -76.79, z12) + a second marker via
// ref.setMarkers + TurboModule getCamera readback -> synthetic
// gestures move the live camera (pan / zoom / rotate / tilt) and
// a tap fires onPress. Status Texts mirror every event so the
// headless log asserts the whole round-trip. Built with
// `--bundler metro --renderer fabric` like the TextInput probe.
import * as React from "react";
import { AppRegistry, View, Text } from "react-native";
import {
  MapView,
  MapAttribution,
  getSevynMapsModule,
  type MapViewHandle,
} from "sevyn-map-view";

function App(): React.ReactElement {
  const [status, setStatus] = React.useState("Map: waiting");
  const [region, setRegion] = React.useState("Region: none");
  const [press, setPress] = React.useState("Press: none");
  const [turbo, setTurbo] = React.useState("Turbo: none");
  const mapRef = React.useRef<MapViewHandle>(null);
  const moved = React.useRef(false);
  const turboRead = React.useRef(false);

  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#f9fafb" }}>
      <MapView
        ref={mapRef}
        initialCamera={{
          latitude: 17.997,
          longitude: -76.797,
          zoom: 14,
          bearing: 0,
          pitch: 0,
        }}
        markers={[
          {
            id: "kingston",
            latitude: 17.997,
            longitude: -76.797,
            title: "Kingston",
          },
        ]}
        onMapLoaded={(camera) => {
          setStatus(
            "Map loaded: " +
              camera.latitude.toFixed(3) +
              "," +
              camera.longitude.toFixed(3),
          );
          if (!moved.current && mapRef.current != null) {
            moved.current = true;
            mapRef.current.setCamera({
              latitude: 17.98,
              longitude: -76.79,
              zoom: 12,
              bearing: 0,
              pitch: 0,
            });
            mapRef.current.setMarkers([
              {
                id: "kingston",
                latitude: 17.997,
                longitude: -76.797,
                title: "Kingston",
              },
              {
                id: "halfway-tree",
                latitude: 18.01,
                longitude: -76.797,
                title: "Half Way Tree",
                color: "#0a84ff",
              },
            ]);
            // S6: the native route polyline (setRoute command).
            mapRef.current.setRoute({
              points: [
                { latitude: 17.997, longitude: -76.797 },
                { latitude: 18.003, longitude: -76.797 },
                { latitude: 18.01, longitude: -76.797 },
              ],
              color: "#0a84ff",
              width: 6,
            });
          }
        }}
        onRegionChange={(camera) => {
          if (!turboRead.current && mapRef.current != null) {
            // First region change = the setCamera command landed;
            // read the live camera back through the TurboModule.
            turboRead.current = true;
            const mod = getSevynMapsModule();
            const live = mapRef.current.getCamera();
            setTurbo(
              "Turbo: " +
                (mod != null ? "module" : "missing") +
                " camera " +
                (live != null
                  ? live.latitude.toFixed(3) +
                    "," +
                    live.longitude.toFixed(3) +
                    " z" +
                    live.zoom
                  : "null"),
            );
          }
          setRegion(
            "Region: " +
              camera.latitude.toFixed(3) +
              "," +
              camera.longitude.toFixed(3) +
              " z" +
              camera.zoom.toFixed(2) +
              " b" +
              camera.bearing.toFixed(1) +
              " p" +
              camera.pitch.toFixed(1),
          );
        }}
        onPress={(event) => {
          setPress(
            "Press: " + event.latitude.toFixed(3) + "," + event.longitude.toFixed(3),
          );
        }}
        style={{ height: 400, backgroundColor: "#e5e7eb" }}
      >
        <MapAttribution />
      </MapView>
      <Text style={{ marginTop: 16, fontSize: 16, color: "#111827" }}>{status}</Text>
      <Text style={{ marginTop: 8, fontSize: 16, color: "#111827" }}>{region}</Text>
      <Text style={{ marginTop: 8, fontSize: 16, color: "#111827" }}>{press}</Text>
      <Text style={{ marginTop: 8, fontSize: 16, color: "#111827" }}>{turbo}</Text>
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-mapview", () => App);
// The entry only registers the component. The native side starts the
// surface after the bundle evaluates, which invokes runApplication
// (AppRegistryBinding::startSurface) for rootTag 1 — the host's single
// root surface.
