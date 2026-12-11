// Ambient declarations for the bare module "sevyn-map-view" —
// the typed JS wrapper over the host's native SevynMapView
// Fabric component (v2/rn/renderer/sevyn-map-view.tsx, resolved
// by metro.config.js + build-user-app.mjs). The v2/apps tsconfig
// cannot see that file (include is ["src"] and Metro's
// watchFolders keep Fabric apps self-contained), so the used
// surface is declared here with the wrapper's real signatures.
// Keep in lockstep with sevyn-map-view.tsx.

declare module "sevyn-map-view" {
  import type * as React from "react";

  export const DEFAULT_MAP_STYLE_URL: string;
  export const MAP_ATTRIBUTION: string;

  export interface MapCamera {
    latitude: number;
    longitude: number;
    zoom?: number;
    bearing?: number;
    pitch?: number;
  }

  export interface MapMarker {
    id: string;
    latitude: number;
    longitude: number;
    title?: string;
    color?: string | number;
  }

  export interface MapRoute {
    points: Array<{ latitude: number; longitude: number }>;
    color?: string | number;
    width?: number;
  }

  export interface MapPressEvent {
    latitude: number;
    longitude: number;
    x: number;
    y: number;
  }

  export interface MapViewProps {
    style?: object;
    styleUrl?: string;
    initialCamera?: MapCamera;
    camera?: MapCamera;
    markers?: MapMarker[];
    route?: MapRoute | null;
    onMapLoaded?: (camera: Required<MapCamera>) => void;
    onRegionChange?: (camera: Required<MapCamera>) => void;
    onPress?: (event: MapPressEvent) => void;
    children?: React.ReactNode;
  }

  export interface MapViewHandle {
    setCamera(camera: MapCamera): void;
    setMarkers(markers: MapMarker[]): void;
    setRoute(route: MapRoute | null): void;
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

  export const MapView: React.ForwardRefExoticComponent<
    MapViewProps & React.RefAttributes<MapViewHandle>
  >;

  export function MapAttribution(): React.ReactElement;

  export default MapView;
}
