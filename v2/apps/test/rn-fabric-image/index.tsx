// B1d — the Fabric image probe bundle: the smallest bundle that proves
// the SevynOS ImageManager decodes and the Fabric mount emits image
// ops. Two <Image> nodes with file:// URIs to repo files — the probe
// script (v2/rn/host/test-fabric-image.sh) substitutes the absolute
// paths for the __SEVYN_IMAGE_JPEG__ / __SEVYN_IMAGE_PNG__ tokens
// before building. One JPEG photo (cover-fit, like the Camera photo
// viewer) and one PNG icon (stretch, like a dock icon). B2 adds a
// third <Image> with an http:// loopback URL (the
// __SEVYN_IMAGE_REMOTE__ token, substituted by the probe script with
// the loopback server's address) — the fetch path, served locally so
// the probe never touches the network. Built with `--bundler metro
// --renderer fabric`; the host logs SEVYN_IMAGE decode lines and
// FABRIC mount image lines headlessly, which is the B1d/B2 gate. The
// manifest names renderer "fabric".
import * as React from "react";
import { AppRegistry, View, Image } from "react-native";

function App(): React.ReactElement {
  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#f9fafb" }}>
      <Image
        source={{ uri: "__SEVYN_IMAGE_JPEG__" }}
        resizeMode="cover"
        style={{ width: 200, height: 150 }}
      />
      <Image
        source={{ uri: "__SEVYN_IMAGE_PNG__" }}
        style={{ width: 64, height: 64, marginTop: 16 }}
      />
      <Image
        source={{ uri: "__SEVYN_IMAGE_REMOTE__" }}
        style={{ width: 96, height: 96, marginTop: 16 }}
      />
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-image", () => App);
