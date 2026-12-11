// Sevyn Maps S5 — the JS MapView: a hand-written TypeScript
// wrapper over the host's native SevynMapView Fabric component
// (S3), imported by apps as the bare module "sevyn-map-view"
// (metro.config.js + build-user-app.mjs resolve it to this file,
// the sevyn-renderer/sevyn-host shape). SevynOS has no codegen
// step for its own components, so the registration below is the
// spec: uiViewClassName, validAttributes, directEventTypes, and
// the command set must match sevyn-map-view.h/.cc exactly.
//
// validAttributes values are `true`, never `{}`: with `{}` the
// component mounts but Fabric never delivers the props (the S3
// finding — the map sat at its defaults with no style).
//
// Camera model (the react-native-maps split): `initialCamera` is
// uncontrolled — it positions the map at mount and gestures own it
// after. `camera` is controlled — a NEW value moves the map; an
// unchanged re-render never snaps a gestured map back (enforced
// host-side in SevynMapSessions::syncFromProps). The ref API
// (setCamera/setMarkers) drives the same sessions through Fabric
// commands; SevynMaps (the TurboModule) is the tag-based surface
// for code without a ref.
//
// Gestures are host-owned (S5): drag pans, wheel zooms around the
// pointer, Ctrl/Cmd-drag rotates, Alt-drag tilts, tap fires
// onPress with the tapped coordinate. Children render as app
// chrome over the map (attribution, buttons) and keep their own
// presses — only a pointer down on the map itself starts a map
// gesture.
//
// Tiles: OpenFreeMap Liberty by default (the tile decision); the
// style URL stays config. Attribution "© OpenStreetMap
// contributors" is required on every map — render
// <MapAttribution /> (or the string) as chrome over the map.
import * as React from "react";
import { Text, View, findNodeHandle } from "react-native";
// Deep imports: the public react-native entry does not export the
// native-component registry, the commands helper, or the
// TurboModule registry (codegen normally generates this wiring).
// @ts-ignore - no types for the deep path
import * as NativeComponentRegistry from "react-native/Libraries/NativeComponent/NativeComponentRegistry";
// @ts-ignore - no types for the deep path
import codegenNativeCommands from "react-native/Libraries/Utilities/codegenNativeCommands";
// @ts-ignore - no types for the deep path
import * as TurboModuleRegistry from "react-native/Libraries/TurboModule/TurboModuleRegistry";

export const DEFAULT_MAP_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";
export const MAP_ATTRIBUTION = "© OpenStreetMap contributors";

export interface MapCamera {
  latitude: number;
  longitude: number;
  /** Tile zoom level (0 = whole world, ~14 = neighbourhood). */
  zoom?: number;
  /** Degrees clockwise from north. */
  bearing?: number;
  /** Degrees from vertical (0 = top-down). */
  pitch?: number;
}

export interface MapMarker {
  id: string;
  latitude: number;
  longitude: number;
  title?: string;
  /** Pin colour: "#rrggbb" / "#rrggbbaa" or 0xRRGGBBAA. */
  color?: string | number;
}

/** A route polyline (S6 directions): native GeoJSON line layer
 * with a white casing, drawn under the markers. */
export interface MapRoute {
  points: Array<{ latitude: number; longitude: number }>;
  /** Line colour: "#rrggbb" / "#rrggbbaa" or 0xRRGGBBAA. */
  color?: string | number;
  /** Line width in device pixels (default 6). */
  width?: number;
}

export interface MapPressEvent {
  latitude: number;
  longitude: number;
  /** Map-local pixel position of the tap. */
  x: number;
  y: number;
}

export interface MapViewProps {
  style?: object;
  /** Style URL config; defaults to OpenFreeMap Liberty. */
  styleUrl?: string;
  /** Uncontrolled starting camera (gestures own it after mount). */
  initialCamera?: MapCamera;
  /** Controlled camera: a new value moves the map. */
  camera?: MapCamera;
  markers?: MapMarker[];
  /** Route polyline; null / fewer than 2 points clears it. */
  route?: MapRoute | null;
  onMapLoaded?: (camera: Required<MapCamera>) => void;
  onRegionChange?: (camera: Required<MapCamera>) => void;
  onPress?: (event: MapPressEvent) => void;
  /** App chrome painted over the map (attribution, controls). */
  children?: React.ReactNode;
}

export interface MapViewHandle {
  setCamera(camera: MapCamera): void;
  setMarkers(markers: MapMarker[]): void;
  setRoute(route: MapRoute | null): void;
  /** The live camera (gestures included), or null before mount. */
  getCamera(): Required<MapCamera> | null;
  coordinateForPoint(
    x: number,
    y: number,
  ): { latitude: number; longitude: number } | null;
  pointForCoordinate(
    latitude: number,
    longitude: number,
  ): { x: number; y: number } | null;
}

/** The SevynMaps TurboModule: the tag-based imperative surface. */
export interface SevynMapsModule {
  setCamera(
    tag: number,
    latitude: number,
    longitude: number,
    zoom: number,
    bearing: number,
    pitch: number,
  ): boolean;
  setMarkers(tag: number, markers: NativeMarker[]): boolean;
  setRoute(
    tag: number,
    points: Array<{ latitude: number; longitude: number }>,
    color: number,
    width: number,
  ): boolean;
  getCamera(tag: number): Required<MapCamera> | null;
  coordinateForPoint(
    tag: number,
    x: number,
    y: number,
  ): { latitude: number; longitude: number } | null;
  pointForCoordinate(
    tag: number,
    latitude: number,
    longitude: number,
  ): { x: number; y: number } | null;
}

interface NativeMarker {
  id: string;
  latitude: number;
  longitude: number;
  title?: string;
  color?: number;
}

const NativeMapView: any = NativeComponentRegistry.get("SevynMapView", () => ({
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
  supportedCommands: ["setCamera", "setMarkers", "setRoute"],
});

let cachedModule: SevynMapsModule | null | undefined;

/** The host SevynMaps TurboModule, or null when the host does not
 * provide it (a reconciler bundle, a node test). Looked up lazily
 * so the host only needs to exist by first use. */
export function getSevynMapsModule(): SevynMapsModule | null {
  if (cachedModule !== undefined) return cachedModule;
  try {
    const mod = TurboModuleRegistry.get("SevynMaps");
    cachedModule =
      mod != null &&
      typeof mod.setCamera === "function" &&
      typeof mod.setMarkers === "function" &&
      typeof mod.getCamera === "function"
        ? (mod as SevynMapsModule)
        : null;
  } catch {
    cachedModule = null;
  }
  return cachedModule;
}

const KINGSTON: Required<MapCamera> = {
  latitude: 17.997,
  longitude: -76.797,
  zoom: 14,
  bearing: 0,
  pitch: 0,
};

function withDefaults(camera?: MapCamera): Required<MapCamera> {
  return {
    latitude: camera?.latitude ?? KINGSTON.latitude,
    longitude: camera?.longitude ?? KINGSTON.longitude,
    zoom: camera?.zoom ?? KINGSTON.zoom,
    bearing: camera?.bearing ?? KINGSTON.bearing,
    pitch: camera?.pitch ?? KINGSTON.pitch,
  };
}

/** "#rrggbb" / "#rrggbbaa" / 0xRRGGBBAA -> 0xRRGGBBAA (0 = default pin). */
export function markerColorToNative(color?: string | number): number {
  if (typeof color === "number") return color >>> 0;
  if (typeof color !== "string") return 0;
  const hex = color.replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(hex)) return ((parseInt(hex, 16) << 8) | 0xff) >>> 0;
  if (/^[0-9a-fA-F]{8}$/.test(hex)) return parseInt(hex, 16) >>> 0;
  return 0;
}

function toNativeMarkers(markers: MapMarker[]): NativeMarker[] {
  return markers.map((marker) => ({
    id: marker.id,
    latitude: marker.latitude,
    longitude: marker.longitude,
    title: marker.title,
    color: markerColorToNative(marker.color),
  }));
}

export const MapView = React.forwardRef<MapViewHandle, MapViewProps>(
  function MapView(props, ref) {
    const nativeRef = React.useRef<any>(null);
    const camera = withDefaults(props.camera ?? props.initialCamera);
    const markers = props.markers ?? [];
    const markersKey = JSON.stringify(markers);
    const sentMarkersKey = React.useRef<string | null>(null);
    const route = props.route ?? null;
    const routeKey = JSON.stringify(route);
    const sentRouteKey = React.useRef<string | null>(null);

    const sendMarkers = React.useCallback(() => {
      if (nativeRef.current == null) return;
      Commands.setMarkers(nativeRef.current, toNativeMarkers(markers));
      sentMarkersKey.current = markersKey;
      // markers/markersKey are the same value; key drives the effect.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [markersKey]);

    // Markers ride a command, not a prop (a list prop would need a
    // Fabric array prop type; the command is the S5 design). Send
    // on mount and whenever the set changes.
    React.useEffect(() => {
      if (sentMarkersKey.current !== markersKey) sendMarkers();
    }, [markersKey, sendMarkers]);

    // The route rides a command like the markers (S6).
    const sendRoute = React.useCallback(() => {
      if (nativeRef.current == null) return;
      Commands.setRoute(
        nativeRef.current,
        route?.points ?? [],
        markerColorToNative(route?.color),
        route?.width ?? 6,
      );
      sentRouteKey.current = routeKey;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [routeKey]);

    React.useEffect(() => {
      if (sentRouteKey.current !== routeKey) sendRoute();
    }, [routeKey, sendRoute]);

    React.useImperativeHandle(ref, () => ({
      setCamera(next: MapCamera) {
        if (nativeRef.current == null) return;
        const full = withDefaults(next);
        Commands.setCamera(
          nativeRef.current,
          full.latitude,
          full.longitude,
          full.zoom,
          full.bearing,
          full.pitch,
        );
      },
      setMarkers(next: MapMarker[]) {
        if (nativeRef.current == null) return;
        Commands.setMarkers(nativeRef.current, toNativeMarkers(next));
        sentMarkersKey.current = JSON.stringify(next);
      },
      setRoute(next: MapRoute | null) {
        if (nativeRef.current == null) return;
        Commands.setRoute(
          nativeRef.current,
          next?.points ?? [],
          markerColorToNative(next?.color),
          next?.width ?? 6,
        );
        sentRouteKey.current = JSON.stringify(next);
      },
      getCamera() {
        const mod = getSevynMapsModule();
        const tag = nativeRef.current ? findNodeHandle(nativeRef.current) : null;
        return mod != null && tag != null ? mod.getCamera(tag) : null;
      },
      coordinateForPoint(x: number, y: number) {
        const mod = getSevynMapsModule();
        const tag = nativeRef.current ? findNodeHandle(nativeRef.current) : null;
        return mod != null && tag != null ? mod.coordinateForPoint(tag, x, y) : null;
      },
      pointForCoordinate(latitude: number, longitude: number) {
        const mod = getSevynMapsModule();
        const tag = nativeRef.current ? findNodeHandle(nativeRef.current) : null;
        return mod != null && tag != null
          ? mod.pointForCoordinate(tag, latitude, longitude)
          : null;
      },
    }));

    return (
      <NativeMapView
        ref={nativeRef}
        style={props.style}
        styleUrl={props.styleUrl ?? DEFAULT_MAP_STYLE_URL}
        latitude={camera.latitude}
        longitude={camera.longitude}
        zoom={camera.zoom}
        bearing={camera.bearing}
        pitch={camera.pitch}
        onMapLoaded={(event: any) => props.onMapLoaded?.(event.nativeEvent)}
        onRegionChange={(event: any) => props.onRegionChange?.(event.nativeEvent)}
        onPress={(event: any) => props.onPress?.(event.nativeEvent)}
      >
        {props.children}
      </NativeMapView>
    );
  },
);

/** The required OpenStreetMap attribution, as map chrome. */
export function MapAttribution(): React.ReactElement {
  return (
    <View
      style={{
        position: "absolute",
        right: 8,
        bottom: 8,
        backgroundColor: "rgba(255,255,255,0.8)",
        borderRadius: 4,
        paddingHorizontal: 6,
        paddingVertical: 2,
      }}
    >
      <Text style={{ fontSize: 11, color: "#374151" }}>{MAP_ATTRIBUTION}</Text>
    </View>
  );
}

export default MapView;
