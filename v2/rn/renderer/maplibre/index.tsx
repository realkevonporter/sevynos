// SevynOS one-map-platform slice 1 — @sevynos/react-native-maplibre:
// the React Native MapLibre API (@maplibre/maplibre-react-native
// v11 shapes) over the native SevynMapView engine (MapLibre
// Native C++, OpenFreeMap vector tiles — the same engine Sevyn
// Maps uses). Apps import either name; metro aliases in
// v2/app-build (user apps) and v2/tokrah (Tokrah) resolve both
// here, so a developer using RN MapLibre builds a .sevyn app
// with no code changes for the implemented surface.
//
// Implemented (Tokrah's used surface + the common core):
//   Map{mapStyle,style,logo,attribution,compass,onPress,
//       onRegionDidChange,onRegionWillChange,onDidFinishLoadingMap}
//   Camera{initialViewState,center,zoom,bearing,pitch,
//          ref easeTo/flyTo/jumpTo/setCamera/fitBounds}
//   Marker{lngLat,anchor,onPress,children}
//   GeoJSONSource{id,data} > Layer{id,type,paint}
//   Map ref getBounds/getVisibleBounds/getCenter/getZoom/
//           getPointInView/getCoordinateFromView/
//           queryRenderedFeatures (all Promises)
//
// Honest slice-1 limits (scope: ~/workspace/sevyn-map-platform/
// SCOPE.md): camera moves jump (host animation is slice 2);
// GeoJSON layers render as a JS overlay (discs + outline dot
// trails) until the host setGeoJSONSource command lands
// (slice 2); custom Marker children are JS-overlay positioned
// by reprojection (host annotation views are slice 3);
// gesture-enable props (dragPan/touchZoom/...) are accepted
// but not yet enforced host-side (slice 2). Attribution is
// always rendered (OpenStreetMap license), whatever the
// attribution prop says.
import * as React from "react";
import { Pressable, View } from "react-native";
import { MapAttribution, MapView } from "../sevyn-map-view";
import type { MapCamera, MapViewHandle } from "../sevyn-map-view";
// Pure adapters (node-tested in test/maplibre-test.js).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const A = require("./adapters.js");

export type LngLat = [number, number];

export interface ViewState {
  center?: LngLat;
  zoom?: number;
  bearing?: number;
  pitch?: number;
}

export interface MapRef {
  getBounds(): Promise<[number, number, number, number]>;
  getVisibleBounds(): Promise<[LngLat, LngLat]>;
  getCenter(): Promise<LngLat>;
  getZoom(): Promise<number>;
  getPointInView(lngLat: LngLat): Promise<[number, number]>;
  getCoordinateFromView(point: [number, number]): Promise<LngLat>;
  queryRenderedFeatures(): Promise<Array<Record<string, unknown>>>;
}

export interface CameraRef {
  easeTo(viewState: ViewState & { duration?: number }): void;
  flyTo(viewState: ViewState & { duration?: number }): void;
  jumpTo(viewState: ViewState): void;
  setCamera(viewState: ViewState): void;
  fitBounds(bounds: [number, number, number, number], padding?: number): void;
}

export interface MapProps {
  style?: object;
  mapStyle?: string | Record<string, unknown>;
  logo?: boolean;
  attribution?: boolean;
  compass?: boolean;
  dragPan?: boolean;
  touchZoom?: boolean;
  touchRotate?: boolean;
  touchPitch?: boolean;
  doubleTapZoom?: boolean;
  minZoom?: number;
  maxZoom?: number;
  onPress?: (event: { nativeEvent: { lngLat: LngLat; point: [number, number] } }) => void;
  onRegionDidChange?: (event: {
    nativeEvent: {
      userInteraction: boolean;
      center: LngLat;
      zoom: number;
      bearing: number;
      pitch: number;
    };
  }) => void;
  onRegionWillChange?: (event: { nativeEvent: { userInteraction: boolean } }) => void;
  onDidFinishLoadingMap?: () => void;
  children?: React.ReactNode;
}

export interface CameraProps {
  initialViewState?: ViewState;
  center?: LngLat;
  zoom?: number;
  bearing?: number;
  pitch?: number;
}

export interface MarkerProps {
  id?: string;
  lngLat: LngLat;
  anchor?: string;
  title?: string;
  onPress?: () => void;
  children?: React.ReactNode;
}

export interface GeoJSONSourceProps {
  id: string;
  data: Record<string, unknown>;
  children?: React.ReactNode;
}

export interface LayerProps {
  id?: string;
  type?: "fill" | "line" | "circle" | "symbol" | string;
  paint?: Record<string, unknown>;
  layout?: Record<string, unknown>;
  filter?: unknown;
}

// Child marker components: Map interprets these element types
// itself; rendered standalone they paint nothing (the RN
// MapLibre shape — Camera/Marker/Source are declarations).
export function Camera(_props: CameraProps): null {
  return null;
}
export function Marker(_props: MarkerProps): null {
  return null;
}
export function GeoJSONSource(_props: GeoJSONSourceProps): null {
  return null;
}
export function Layer(_props: LayerProps): null {
  return null;
}
export const ShapeSource = GeoJSONSource;

function layerComponent(type: string) {
  return function TypedLayer(props: LayerProps) {
    return <Layer {...props} type={type} />;
  };
}
export const CircleLayer = layerComponent("circle");
export const FillLayer = layerComponent("fill");
export const LineLayer = layerComponent("line");
export const SymbolLayer = layerComponent("symbol");

export function UserLocation(): null {
  return null;
}
export function Images(): null {
  return null;
}

function flattenChildren(children: React.ReactNode, out: React.ReactElement[] = []) {
  React.Children.forEach(children, (child) => {
    if (!child || typeof child !== "object") return;
    const el = child as React.ReactElement;
    if (el.type === React.Fragment) {
      flattenChildren((el.props as { children?: React.ReactNode })?.children, out);
    } else {
      out.push(el);
    }
  });
  return out;
}

export const Map = React.forwardRef<MapRef, MapProps>(function Map(props, ref) {
  const children = flattenChildren(props.children);
  const cameraChild = children.find((child) => child.type === Camera);
  const cameraProps = (cameraChild?.props ?? {}) as CameraProps;
  const markerChildren = children.filter((child) => child.type === Marker);
  const sourceChildren = children.filter(
    (child) => child.type === GeoJSONSource || child.type === ShapeSource,
  );
  const chromeChildren = children.filter(
    (child) =>
      child.type !== Camera &&
      child.type !== Marker &&
      child.type !== GeoJSONSource &&
      child.type !== ShapeSource,
  );

  const initialCamera = React.useMemo(
    () =>
      A.viewStateToCamera(
        cameraProps.initialViewState ?? cameraProps,
        undefined,
      ) as Required<MapCamera>,
    // Initial camera only — gestures own it after mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [camera, setCameraState] = React.useState<Required<MapCamera>>(initialCamera);
  const [size, setSize] = React.useState({ width: 480, height: 500 });
  const nativeRef = React.useRef<MapViewHandle | null>(null);
  const latest = React.useRef({ camera, size, props });
  latest.current = { camera, size, props };

  const minZoom = typeof props.minZoom === "number" ? props.minZoom : 0;
  const maxZoom = typeof props.maxZoom === "number" ? props.maxZoom : 19;

  const moveCamera = React.useCallback(
    (viewState: ViewState) => {
      const next = A.viewStateToCamera(
        viewState,
        latest.current.camera,
      ) as Required<MapCamera>;
      next.zoom = A.clamp(next.zoom, minZoom, maxZoom);
      latest.current.props.onRegionWillChange?.({
        nativeEvent: { userInteraction: false },
      });
      setCameraState(next);
      nativeRef.current?.setCamera(next);
      // Programmatic moves are not user interaction (Tokrah's
      // recenter must not arm "Search this area").
      latest.current.props.onRegionDidChange?.(A.regionEvent(next, false));
    },
    [minZoom, maxZoom],
  );

  // Controlled Camera center/zoom props move the map.
  const controlledKey = JSON.stringify([
    cameraProps.center,
    cameraProps.zoom,
    cameraProps.bearing,
    cameraProps.pitch,
  ]);
  const firstControlled = React.useRef(true);
  React.useEffect(() => {
    if (firstControlled.current) {
      firstControlled.current = false;
      return;
    }
    if (cameraProps.center || typeof cameraProps.zoom === "number") {
      moveCamera(cameraProps);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controlledKey]);

  const cameraRef =
    cameraChild &&
    ((cameraChild as { ref?: React.Ref<CameraRef> }).ref ??
      (cameraChild.props as { ref?: React.Ref<CameraRef> })?.ref);
  React.useImperativeHandle(
    cameraRef as React.Ref<CameraRef>,
    () => ({
      easeTo: moveCamera,
      flyTo: moveCamera,
      jumpTo: moveCamera,
      setCamera: moveCamera,
      fitBounds: (bounds, padding) => {
        if (!Array.isArray(bounds) || bounds.length < 4) return;
        const next = A.cameraForBounds(bounds, latest.current.size, padding);
        moveCamera(A.cameraToViewState(next));
      },
    }),
    [moveCamera],
  );

  React.useImperativeHandle(ref, () => ({
    getBounds: () =>
      Promise.resolve(A.boundsForCamera(latest.current.camera, latest.current.size)),
    getVisibleBounds: () => {
      const [west, south, east, north] = A.boundsForCamera(
        latest.current.camera,
        latest.current.size,
      );
      return Promise.resolve([
        [east, north],
        [west, south],
      ] as [LngLat, LngLat]);
    },
    getCenter: () =>
      Promise.resolve([
        latest.current.camera.longitude,
        latest.current.camera.latitude,
      ] as LngLat),
    getZoom: () => Promise.resolve(latest.current.camera.zoom),
    getPointInView: (lngLat) => {
      const p = A.project(lngLat, latest.current.camera, latest.current.size);
      return Promise.resolve([p.x, p.y] as [number, number]);
    },
    getCoordinateFromView: (point) =>
      Promise.resolve(A.unproject(point, latest.current.camera, latest.current.size)),
    queryRenderedFeatures: () => {
      const [west, south, east, north] = A.boundsForCamera(
        latest.current.camera,
        latest.current.size,
      );
      const inside = (lng: number, lat: number) =>
        lng >= west && lng <= east && lat >= south && lat <= north;
      const features: Array<Record<string, unknown>> = [];
      for (const child of flattenChildren(latest.current.props.children)) {
        if (child.type === Marker) {
          const p = child.props as MarkerProps;
          if (A.isLngLat(p.lngLat) && inside(p.lngLat[0], p.lngLat[1])) {
            features.push({
              type: "Feature",
              id: p.id,
              geometry: { type: "Point", coordinates: p.lngLat },
              properties: { id: p.id, title: p.title },
            });
          }
        } else if (child.type === GeoJSONSource || child.type === ShapeSource) {
          const data = (child.props as GeoJSONSourceProps).data;
          for (const feature of A.featuresOf(data)) {
            const g = feature && feature.geometry;
            if (g && g.type === "Point" && inside(g.coordinates[0], g.coordinates[1])) {
              features.push(feature);
            }
          }
        }
      }
      return Promise.resolve(features);
    },
  }));

  const { styleUrl, dark } = A.styleForMapStyle(props.mapStyle);

  // Markers without custom children are native pins; markers
  // with children render as JS overlay (slice 3: host views).
  const nativeMarkers = markerChildren
    .filter((child) => !(child.props as MarkerProps).children)
    .map((child, i) => A.markerToNative(child.props, i));
  const overlayMarkers = markerChildren.filter(
    (child) => (child.props as MarkerProps).children,
  );

  const shapes: Array<Record<string, unknown>> = [];
  for (const source of sourceChildren) {
    const sourceProps = source.props as GeoJSONSourceProps;
    const layers = flattenChildren(sourceProps.children).map((layer) => ({
      type: (layer.props as LayerProps).type,
      paint: (layer.props as LayerProps).paint,
    }));
    shapes.push(...A.overlayShapes(sourceProps.data, layers));
  }

  return (
    <View
      style={[{ flex: 1 }, props.style]}
      onLayout={(event: {
        nativeEvent: { layout: { width: number; height: number } };
      }) => {
        const { width, height } = event.nativeEvent.layout;
        if (width > 0 && height > 0) setSize({ width, height });
      }}
    >
      <MapView
        ref={nativeRef}
        style={{ flex: 1 }}
        styleUrl={styleUrl}
        initialCamera={initialCamera}
        markers={nativeMarkers}
        onMapLoaded={(loaded) => {
          setCameraState(loaded);
          props.onDidFinishLoadingMap?.();
        }}
        onRegionChange={(next) => {
          setCameraState(next);
          props.onRegionDidChange?.(A.regionEvent(next, true));
        }}
        onPress={(event) => props.onPress?.(A.pressEvent(event))}
      >
        {dark ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              right: 0,
              bottom: 0,
              backgroundColor: "rgba(10,14,24,0.45)",
            }}
          />
        ) : null}
        {shapes.map((shape, i) => {
          if (shape.kind === "disc") {
            const p = A.project(shape.lngLat, camera, size);
            const r = shape.radius as number;
            return (
              <View
                key={`shape-${i}`}
                pointerEvents="none"
                style={{
                  position: "absolute",
                  left: p.x - r,
                  top: p.y - r,
                  width: r * 2,
                  height: r * 2,
                  borderRadius: r,
                  backgroundColor: shape.color as string,
                  borderWidth: 1,
                  borderColor: shape.stroke as string,
                }}
              />
            );
          }
          const dots = A.densify(shape.points, shape.closed, camera, 10) as LngLat[];
          const w = Math.max(2, (shape.width as number) || 2);
          return (
            <React.Fragment key={`shape-${i}`}>
              {dots.map((point, j) => {
                const p = A.project(point, camera, size);
                return (
                  <View
                    key={j}
                    pointerEvents="none"
                    style={{
                      position: "absolute",
                      left: p.x - w / 2,
                      top: p.y - w / 2,
                      width: w,
                      height: w,
                      borderRadius: w / 2,
                      backgroundColor: shape.color as string,
                    }}
                  />
                );
              })}
            </React.Fragment>
          );
        })}
        {overlayMarkers.map((child, i) => {
          const p = child.props as MarkerProps;
          if (!A.isLngLat(p.lngLat)) return null;
          const point = A.project(p.lngLat, camera, size);
          return (
            <Pressable
              key={p.id ?? `marker-${i}`}
              onPress={p.onPress}
              style={{
                position: "absolute",
                left: point.x,
                top: point.y,
                transform: [{ translateX: -12 }, { translateY: -24 }],
              }}
            >
              {p.children}
            </Pressable>
          );
        })}
        {chromeChildren}
        <MapAttribution />
      </MapView>
    </View>
  );
});

export const MapViewCompat = Map;
export { Map as MapView };

export const setAccessToken = (): Promise<void> => Promise.resolve();
export const Logger = {
  setLogLevel: (): void => {},
  setLogCallback: (): void => {},
};
export const OfflineManager = {
  createPack: (): Promise<void> => Promise.resolve(),
  getPacks: (): Promise<never[]> => Promise.resolve([]),
  deletePack: (): Promise<void> => Promise.resolve(),
};

export default Map;
