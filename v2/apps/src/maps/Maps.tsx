// SevynOS Maps — rebuilt on React Native (Fabric) over the native
// MapLibre surface (S6 app port, 2026-12-11; scope R1).
//
// The WebView shell is gone: the map is the host's SevynMapView
// (S3–S5) through the typed `sevyn-map-view` wrapper — native
// vector tiles (OpenFreeMap Liberty, style URL as config in
// maps-lib), host-owned pan / zoom / rotate / tilt gestures,
// native markers, and the native route polyline. App chrome
// (search panel, place card, directions, controls, attribution)
// renders as children over the map and keeps its own presses.
//
//   search     — Photon autocomplete (interim, labelled in the
//                panel footer): debounced, throttled, cached,
//                biased to the camera centre. A result moves the
//                camera and drops a pin.
//   pins       — tap the map to drop a pin; Nominatim reverse
//                geocode names it (≤1 req/s, serialised + cached).
//   saved      — Home / Work / favourites, persisted to
//                /data/.maps-state.json, native markers.
//   directions — OSRM demo car / bike / foot (interim, labelled):
//                route polyline + summary + step list, camera
//                fitted to the route.
//   location   — sevyn-locationd via `sevyn location get --app
//                maps` (GPS/manual/IP, source + accuracy labelled),
//                plus manual set + saved places as the fallback.
//                Needs Location Services on in Settings > Privacy.
//   navigation — turn-by-turn (Kevon, 2026-12-11): next-turn
//                banner, remaining distance + ETA, off-route
//                recalculation, over a location-provider
//                interface. Providers are simulated (drive the
//                route) and manual (tap to place yourself),
//                labelled as such; the location service fix sets
//                My Location from the browse panel. Voice prompts
//                need a speech service
//                SevynOS does not have yet — visual only, named.
//
// Service calls ride `sevyn net fetch` through cli.exec (the
// Store precedent; there is no JS fetch in a Fabric app) — so the
// manifest is ["cli.exec"] and `browser` is dropped: the native
// surface fetches tiles host-side. Pure logic (state, service
// contracts, camera fitting, formatters) lives in ./maps-lib.ts,
// unit-tested without a daemon. Attribution "© OpenStreetMap
// contributors" is on the map at all times (MapAttribution).
//
// Follow-on phases (scope R2, not v1): 3D + satellite, voice
// guidance (needs a speech service), traffic, transit, offline.

import * as React from "react";
import {
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import {
  MapAttribution,
  MapView,
  type MapCamera,
  type MapMarker,
  type MapViewHandle,
} from "sevyn-map-view";
import { runCli, runCliAsync } from "./cli";
import { VectorIcon } from "./vector-icon";
import {
  DEFAULT_CAMERA,
  MAP_STYLE_URL,
  MODE_SPEED_MPS,
  OFF_ROUTE_METERS,
  NOMINATIM_MIN_INTERVAL_MS,
  OSRM_MIN_INTERVAL_MS,
  PHOTON_MIN_INTERVAL_MS,
  SEARCH_DEBOUNCE_MS,
  STATE_FILE,
  TRAVEL_MODES,
  addRecent,
  cameraFittingPoints,
  clamp,
  distanceMeters,
  emptyMapsState,
  favoritesOf,
  formatCoordinate,
  formatDistance,
  formatDuration,
  homeOf,
  isSaved,
  navBannerText,
  navProgress,
  netFetchCommand,
  nominatimReverseUrl,
  osrmRouteUrl,
  parseMapsState,
  parseNetFetchJson,
  parseNominatimReverse,
  parseOsrmRoute,
  parsePhotonResults,
  photonSearchUrl,
  placeIdFor,
  pointAlongRoute,
  quoteArg,
  removeSaved,
  reverseCacheKey,
  savePlace,
  scaleBar,
  serializeMapsState,
  workOf,
  zoomForPlace,
} from "./maps-lib";
import type {
  Camera,
  Coordinate,
  LocationFix,
  MapsState,
  NavProgress,
  Place,
  Route,
  TravelMode,
} from "./maps-lib";
import { resolveAccent, tokens, typeStyle, useTheme } from "./theme";

const PANEL_WIDTH = 352;
const PIN_RED = "#e52b42";
const HOME_GREEN = "#16a34a";
const WORK_VIOLET = "#7c3aed";
const FAVORITE_AMBER = "#f59e0b";
const LOCATION_BLUE = "#0a84ff";

type PanelMode = "browse" | "place" | "directions" | "nav";
type EndpointField = "from" | "to";

function loadMapsState(): MapsState {
  try {
    const { code, out } = runCli("sevyn files cat " + quoteArg(STATE_FILE));
    if (code !== 0) return emptyMapsState();
    return parseMapsState(out);
  } catch (e) {
    Sevyn.log("MAPS state read failed: " + (e instanceof Error ? e.message : String(e)));
    return emptyMapsState();
  }
}

function persistMapsState(state: MapsState): void {
  try {
    runCli(
      "sevyn files write " +
        quoteArg(STATE_FILE) +
        " " +
        quoteArg(serializeMapsState(state)),
    );
  } catch (e) {
    Sevyn.log("MAPS state write failed: " + (e instanceof Error ? e.message : String(e)));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function Maps(): React.ReactElement {
  // Mockup-locked dark theme (Kevon 2026-12-12: app must look exactly
  // like the approved dark mockup) — NOT the OS light/dark mode. The
  // user accent still applies, resolved for dark.
  const osTheme = useTheme();
  const theme = { ...osTheme, mode: "dark" as "light" | "dark", colors: tokens.color.dark };
  const colors = theme.colors;
  const accent = resolveAccent(theme.accent, theme.mode);
  const window = useWindowDimensions();
  const mapRef = React.useRef<MapViewHandle>(null);

  const [state, setState] = React.useState<MapsState>(() => loadMapsState());
  const stateRef = React.useRef(state);
  const [initialCamera] = React.useState<Camera>(() => {
    const loaded = stateRef.current;
    if (loaded.myLocation !== null) {
      return {
        latitude: loaded.myLocation.latitude,
        longitude: loaded.myLocation.longitude,
        zoom: 14,
        bearing: 0,
        pitch: 0,
      };
    }
    return loaded.lastCamera ?? DEFAULT_CAMERA;
  });
  const [camera, setCamera] = React.useState<Camera>(initialCamera);
  const cameraRef = React.useRef<Camera>(initialCamera);
  const [loaded, setLoaded] = React.useState(false);

  const [panel, setPanel] = React.useState<PanelMode>("browse");
  const [query, setQuery] = React.useState("");
  const [results, setResults] = React.useState<Place[]>([]);
  const [searching, setSearching] = React.useState(false);
  const [selected, setSelected] = React.useState<Place | null>(null);
  const [status, setStatus] = React.useState("");

  const [fromPlace, setFromPlace] = React.useState<Place | null>(null);
  const [toPlace, setToPlace] = React.useState<Place | null>(null);
  const [fromText, setFromText] = React.useState("");
  const [toText, setToText] = React.useState("");
  const [endpointResults, setEndpointResults] = React.useState<Place[]>([]);
  const [endpointField, setEndpointField] = React.useState<EndpointField>("to");
  const [travelMode, setTravelMode] = React.useState<TravelMode>("car");
  const [route, setRoute] = React.useState<Route | null>(null);
  const [routing, setRouting] = React.useState(false);
  // Turn-by-turn session (provider-fed; simulated/manual in V1).
  const [navFix, setNavFix] = React.useState<LocationFix | null>(null);
  const [navState, setNavState] = React.useState<NavProgress | null>(null);
  const [simulating, setSimulating] = React.useState(false);
  const [simSpeed, setSimSpeed] = React.useState(4);
  const [rerouting, setRerouting] = React.useState(false);
  const simDistance = React.useRef(0);

  // Service throttle/cache bookkeeping (refs: never render state).
  const searchCache = React.useRef(new Map<string, Place[]>());
  const reverseCache = React.useRef(new Map<string, Place | null>());
  const routeCache = React.useRef(new Map<string, Route | null>());
  const lastPhotonAt = React.useRef(0);
  const lastOsrmAt = React.useRef(0);
  const nominatimChain = React.useRef<Promise<unknown>>(Promise.resolve());
  const lastNominatimAt = React.useRef(0);
  const searchSeq = React.useRef(0);
  const endpointSeq = React.useRef(0);
  const lastCameraPersistAt = React.useRef(0);

  const updateState = React.useCallback((next: MapsState) => {
    stateRef.current = next;
    setState(next);
    persistMapsState(next);
  }, []);

  const moveCamera = React.useCallback((next: Camera) => {
    cameraRef.current = next;
    setCamera(next);
    mapRef.current?.setCamera(next);
  }, []);

  const goToPlace = React.useCallback(
    (place: Place, zoom?: number) => {
      moveCamera({
        latitude: place.latitude,
        longitude: place.longitude,
        zoom: zoom ?? zoomForPlace(place),
        bearing: 0,
        pitch: cameraRef.current.pitch,
      });
    },
    [moveCamera],
  );

  // Current location from sevyn-locationd (GPS/manual/IP). The
  // status line names the source + accuracy honestly; a refusal
  // (Location Services off, no fix) says so and manual set remains.
  const locateMe = React.useCallback(async () => {
    setStatus("Finding your location…");
    try {
      const { code, out } = await runCliAsync("sevyn location get --app maps");
      const fix = JSON.parse(out.trim().split("\n").pop() ?? "{}");
      if (code !== 0 || !fix.ok) {
        setStatus(
          fix.error ??
            "Location unavailable. Turn on Location Services in Settings > Privacy, or set your location manually.",
        );
        return;
      }
      const place: Place = {
        id: "my-location",
        name: fix.city ? fix.city : "My Location",
        subtitle:
          (fix.source === "gps"
            ? "GPS"
            : fix.source === "manual"
              ? "Set manually"
              : "Approximate (IP)") +
          " · ±" +
          Math.round(fix.accuracy) +
          " m",
        latitude: fix.latitude,
        longitude: fix.longitude,
      };
      updateState({ ...stateRef.current, myLocation: place });
      goToPlace(place, fix.source === "gps" ? 16 : 12);
      setStatus("My Location updated — " + place.subtitle + ".");
      Sevyn.log("MAPS my-location service source=" + fix.source);
    } catch (e) {
      setStatus(
        "Location unavailable right now. Set your location manually from any pin.",
      );
      Sevyn.log("MAPS locate failed: " + (e instanceof Error ? e.message : String(e)));
    }
  }, [goToPlace, updateState]);

  // --- interim services -------------------------------------------

  const photonSearch = React.useCallback(async (text: string): Promise<Place[]> => {
    const key = text.trim().toLowerCase();
    const cached = searchCache.current.get(key);
    if (cached !== undefined) return cached;
    const wait = lastPhotonAt.current + PHOTON_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastPhotonAt.current = Date.now();
    const url = photonSearchUrl(text, cameraRef.current);
    const { code, out } = await runCliAsync(netFetchCommand(url));
    if (code !== 0) throw new Error("search service unreachable");
    const json = parseNetFetchJson(out);
    if (json === null) throw new Error("search service error");
    const places = parsePhotonResults(json);
    searchCache.current.set(key, places);
    return places;
  }, []);

  const reverseGeocode = React.useCallback((coord: Coordinate): Promise<Place | null> => {
    const key = reverseCacheKey(coord);
    const cached = reverseCache.current.get(key);
    if (cached !== undefined) return Promise.resolve(cached);
    // Serialised at ≤1 req/s app-wide (Nominatim policy).
    const task = nominatimChain.current.then(async () => {
      const wait = lastNominatimAt.current + NOMINATIM_MIN_INTERVAL_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastNominatimAt.current = Date.now();
      const { code, out } = await runCliAsync(
        netFetchCommand(nominatimReverseUrl(coord)),
      );
      if (code !== 0) return null;
      const json = parseNetFetchJson(out);
      const place = json === null ? null : parseNominatimReverse(json, coord);
      reverseCache.current.set(key, place);
      return place;
    });
    nominatimChain.current = task.catch(() => null);
    return task;
  }, []);

  const fetchRoute = React.useCallback(
    async (mode: TravelMode, from: Place, to: Place): Promise<Route | null> => {
      const key =
        mode +
        ":" +
        from.latitude.toFixed(5) +
        "," +
        from.longitude.toFixed(5) +
        ">" +
        to.latitude.toFixed(5) +
        "," +
        to.longitude.toFixed(5);
      const cached = routeCache.current.get(key);
      if (cached !== undefined) return cached;
      const wait = lastOsrmAt.current + OSRM_MIN_INTERVAL_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastOsrmAt.current = Date.now();
      const { code, out } = await runCliAsync(
        netFetchCommand(osrmRouteUrl(mode, from, to)),
      );
      if (code !== 0) throw new Error("routing service unreachable");
      const json = parseNetFetchJson(out);
      const parsed = json === null ? null : parseOsrmRoute(json, mode);
      routeCache.current.set(key, parsed);
      return parsed;
    },
    [],
  );

  // --- search ------------------------------------------------------

  React.useEffect(() => {
    const text = query.trim();
    if (text.length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }
    const seq = ++searchSeq.current;
    setSearching(true);
    const timer = setTimeout(() => {
      photonSearch(text)
        .then((places) => {
          if (searchSeq.current !== seq) return;
          setResults(places);
          setSearching(false);
          setStatus(places.length === 0 ? "No places found for “" + text + "”." : "");
          Sevyn.log("MAPS search q=" + text + " results=" + places.length);
        })
        .catch(() => {
          if (searchSeq.current !== seq) return;
          setResults([]);
          setSearching(false);
          setStatus("Search is unavailable right now. Check your connection.");
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, photonSearch]);

  const selectPlace = React.useCallback(
    (place: Place, recordRecent: boolean) => {
      setSelected(place);
      setPanel("place");
      setStatus("");
      goToPlace(place);
      if (recordRecent) updateState(addRecent(stateRef.current, place));
      Sevyn.log("MAPS place " + place.name);
    },
    [goToPlace, updateState],
  );

  // --- map events --------------------------------------------------

  const onMapLoaded = React.useCallback((loadedCamera: Required<MapCamera>) => {
    setLoaded(true);
    cameraRef.current = loadedCamera;
    setCamera(loadedCamera);
    Sevyn.log(
      "MAPS loaded lat=" +
        loadedCamera.latitude.toFixed(3) +
        " lng=" +
        loadedCamera.longitude.toFixed(3),
    );
  }, []);

  const onRegionChange = React.useCallback((next: Required<MapCamera>) => {
    cameraRef.current = next;
    setCamera(next);
    const now = Date.now();
    if (now - lastCameraPersistAt.current > 3000) {
      lastCameraPersistAt.current = now;
      const withCamera = { ...stateRef.current, lastCamera: next };
      stateRef.current = withCamera;
      persistMapsState(withCamera);
    }
  }, []);

  // --- turn-by-turn navigation ------------------------------------
  // Provider-fed session: simulated fixes drive the route at the
  // mode's typical speed (speed multiplier for demo/proof); a map
  // tap during navigation is a manual fix — off-route past the
  // threshold recalculates from there. A GPS provider later feeds
  // the same applyNavFix path.

  const applyNavFix = React.useCallback(
    (fix: LocationFix, activeRoute: Route) => {
      const progress = navProgress(activeRoute, fix);
      setNavFix(fix);
      setNavState(progress);
      moveCamera({
        latitude: progress.snapped.latitude,
        longitude: progress.snapped.longitude,
        zoom: 16,
        bearing: progress.heading,
        pitch: 45,
      });
      if (progress.arrived) {
        setSimulating(false);
        Sevyn.log("MAPS nav arrived");
      }
      return progress;
    },
    [moveCamera],
  );

  const startNavigation = React.useCallback(() => {
    if (route === null || fromPlace === null || toPlace === null) return;
    simDistance.current = 0;
    setPanel("nav");
    setSimulating(true);
    setStatus("");
    applyNavFix(
      {
        latitude: fromPlace.latitude,
        longitude: fromPlace.longitude,
        source: "simulated",
      },
      route,
    );
    Sevyn.log("MAPS nav start mode=" + travelMode);
  }, [route, fromPlace, toPlace, travelMode, applyNavFix]);

  const endNavigation = React.useCallback(() => {
    setSimulating(false);
    setNavFix(null);
    setNavState(null);
    setPanel("directions");
    moveCamera({ ...cameraRef.current, bearing: 0, pitch: 0, zoom: 14 });
    Sevyn.log("MAPS nav end");
  }, [moveCamera]);

  // Simulated provider tick: advance along the route once a second.
  React.useEffect(() => {
    if (panel !== "nav" || !simulating || route === null) return;
    const timer = setInterval(() => {
      simDistance.current += MODE_SPEED_MPS[travelMode] * simSpeed;
      const position = pointAlongRoute(route.points, simDistance.current);
      applyNavFix({ ...position, source: "simulated" }, route);
    }, 1000);
    return () => clearInterval(timer);
  }, [panel, simulating, route, travelMode, simSpeed, applyNavFix]);

  // Manual fix during navigation (map tap): on-route snaps;
  // off-route recalculates from the tapped position.
  const manualNavFix = React.useCallback(
    (coord: Coordinate) => {
      if (route === null || toPlace === null) return;
      const progress = applyNavFix({ ...coord, source: "manual" }, route);
      if (progress.offRouteMeters <= OFF_ROUTE_METERS || progress.arrived) return;
      setRerouting(true);
      setSimulating(false);
      Sevyn.log(
        "MAPS nav off-route " + Math.round(progress.offRouteMeters) + "m, rerouting",
      );
      const origin: Place = {
        id: placeIdFor("Current position", coord.latitude, coord.longitude),
        name: "Current position",
        subtitle: formatCoordinate(coord),
        ...coord,
      };
      fetchRoute(travelMode, origin, toPlace)
        .then((parsed) => {
          setRerouting(false);
          if (parsed === null) {
            setStatus("Could not find a new route from here.");
            return;
          }
          setRoute(parsed);
          setFromPlace(origin);
          setFromText(origin.name);
          simDistance.current = 0;
          setSimulating(true);
          applyNavFix({ ...coord, source: "manual" }, parsed);
          Sevyn.log("MAPS nav rerouted distance=" + Math.round(parsed.distanceMeters));
        })
        .catch(() => {
          setRerouting(false);
          setStatus("Rerouting is unavailable right now.");
        });
    },
    [route, toPlace, travelMode, fetchRoute, applyNavFix],
  );

  const onMapPress = React.useCallback(
    (event: { latitude: number; longitude: number }) => {
      if (panel === "nav") {
        manualNavFix({ latitude: event.latitude, longitude: event.longitude });
        return;
      }
      const coord: Coordinate = {
        latitude: event.latitude,
        longitude: event.longitude,
      };
      const pin: Place = {
        id: placeIdFor("Dropped Pin", coord.latitude, coord.longitude),
        name: "Dropped Pin",
        subtitle: formatCoordinate(coord),
        ...coord,
      };
      setSelected(pin);
      setPanel("place");
      setStatus("Looking up this spot…");
      Sevyn.log(
        "MAPS pin lat=" +
          coord.latitude.toFixed(5) +
          " lng=" +
          coord.longitude.toFixed(5),
      );
      reverseGeocode(coord)
        .then((place) => {
          setSelected((current) =>
            current !== null && current.id === pin.id && place !== null ? place : current,
          );
          setStatus(
            place === null
              ? "No address found here — the pin is at " + formatCoordinate(coord) + "."
              : "",
          );
        })
        .catch(() => setStatus("Address lookup is unavailable right now."));
    },
    [reverseGeocode, panel, manualNavFix],
  );

  // --- directions --------------------------------------------------

  const runRoute = React.useCallback(
    (mode: TravelMode, from: Place | null, to: Place | null) => {
      if (from === null || to === null) {
        setRoute(null);
        return;
      }
      setRouting(true);
      setStatus("");
      fetchRoute(mode, from, to)
        .then((parsed) => {
          setRouting(false);
          setRoute(parsed);
          if (parsed === null) {
            setStatus("No route found between those places.");
            return;
          }
          Sevyn.log(
            "MAPS route mode=" +
              mode +
              " distance=" +
              Math.round(parsed.distanceMeters) +
              " duration=" +
              Math.round(parsed.durationSeconds),
          );
          const fit = cameraFittingPoints(
            parsed.points,
            Math.max(window.width - PANEL_WIDTH - 32, 200),
            window.height,
            70,
          );
          // The panel covers the left of the map; shift the centre
          // west so the route frames in the visible area.
          const lngShift = ((PANEL_WIDTH / 2) * 360) / (512 * Math.pow(2, fit.zoom));
          moveCamera({ ...fit, longitude: fit.longitude - lngShift });
        })
        .catch(() => {
          setRouting(false);
          setRoute(null);
          setStatus("Directions are unavailable right now. Check your connection.");
        });
    },
    [fetchRoute, moveCamera, window.width, window.height],
  );

  const openDirections = React.useCallback(
    (destination: Place) => {
      const origin = stateRef.current.myLocation;
      setToPlace(destination);
      setToText(destination.name);
      setFromPlace(origin);
      setFromText(origin !== null ? origin.name : "");
      setEndpointResults([]);
      setPanel("directions");
      setStatus(
        origin === null
          ? "Set your location (or search a starting point) to get directions."
          : "",
      );
      runRoute(travelMode, origin, destination);
    },
    [runRoute, travelMode],
  );

  const endpointSearch = React.useCallback(
    (field: EndpointField, text: string) => {
      setEndpointField(field);
      if (field === "from") {
        setFromText(text);
        setFromPlace(null);
      } else {
        setToText(text);
        setToPlace(null);
      }
      const trimmed = text.trim();
      if (trimmed.length < 2) {
        setEndpointResults([]);
        return;
      }
      const seq = ++endpointSeq.current;
      setTimeout(() => {
        if (endpointSeq.current !== seq) return;
        photonSearch(trimmed)
          .then((places) => {
            if (endpointSeq.current === seq) setEndpointResults(places);
          })
          .catch(() => {
            if (endpointSeq.current === seq) setEndpointResults([]);
          });
      }, SEARCH_DEBOUNCE_MS);
    },
    [photonSearch],
  );

  const pickEndpoint = React.useCallback(
    (place: Place) => {
      setEndpointResults([]);
      if (endpointField === "from") {
        setFromPlace(place);
        setFromText(place.name);
        runRoute(travelMode, place, toPlace);
      } else {
        setToPlace(place);
        setToText(place.name);
        setSelected(place);
        runRoute(travelMode, fromPlace, place);
      }
    },
    [endpointField, fromPlace, toPlace, runRoute, travelMode],
  );

  const swapEndpoints = React.useCallback(() => {
    setFromPlace(toPlace);
    setToPlace(fromPlace);
    setFromText(toText);
    setToText(fromText);
    runRoute(travelMode, toPlace, fromPlace);
  }, [fromPlace, toPlace, fromText, toText, runRoute, travelMode]);

  // --- markers -----------------------------------------------------

  const markers: MapMarker[] = [];
  if (state.myLocation !== null) {
    markers.push({
      id: "my-location",
      latitude: state.myLocation.latitude,
      longitude: state.myLocation.longitude,
      title: "My Location",
      color: LOCATION_BLUE,
    });
  }
  for (const saved of state.saved) {
    markers.push({
      id: "saved:" + saved.id,
      latitude: saved.latitude,
      longitude: saved.longitude,
      title: saved.name,
      color:
        saved.kind === "home"
          ? HOME_GREEN
          : saved.kind === "work"
            ? WORK_VIOLET
            : FAVORITE_AMBER,
    });
  }
  if (panel === "directions" && fromPlace !== null) {
    markers.push({
      id: "route-from",
      latitude: fromPlace.latitude,
      longitude: fromPlace.longitude,
      title: fromPlace.name,
      color: HOME_GREEN,
    });
  }
  if (panel === "nav" && navState !== null) {
    markers.push({
      id: "nav-puck",
      latitude: navState.snapped.latitude,
      longitude: navState.snapped.longitude,
      title: "You",
      color: LOCATION_BLUE,
    });
  }
  if (selected !== null && panel !== "browse" && panel !== "nav") {
    markers.push({
      id: "selected",
      latitude: selected.latitude,
      longitude: selected.longitude,
      title: selected.name,
      color: PIN_RED,
    });
  }

  // --- small building blocks --------------------------------------


  const sectionTitle = (text: string): React.ReactElement => (
    <Text
      style={{
        ...typeStyle("caption"),
        color: colors.textMuted,
        marginTop: 18,
        marginBottom: 6,
        letterSpacing: 0.6,
      }}
    >
      {text.toUpperCase()}
    </Text>
  );

  const placeRow = (
    place: Place,
    badge: string | null,
    badgeColor: string,
    onPress: () => void,
    trailing?: React.ReactElement,
  ): React.ReactElement => (
    <View
      key={place.id + (badge ?? "")}
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderColor: colors.borderHairline,
      }}
    >
      <Pressable
        onPress={onPress}
        style={{ flex: 1, flexDirection: "row", alignItems: "center" }}
      >
        <View
          style={{
            width: 30,
            height: 30,
            borderRadius: 15,
            backgroundColor: badgeColor,
            justifyContent: "center",
            alignItems: "center",
            marginRight: 10,
          }}
        >
          {badge === "star" || badge === "locate" ? (
            <VectorIcon name={badge} size={15} color="#ffffff" />
          ) : (
            <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "bold" }}>
              {badge ?? place.name.slice(0, 1).toUpperCase()}
            </Text>
          )}
        </View>
        <View style={{ flex: 1 }}>
          <Text
            numberOfLines={1}
            style={{ ...typeStyle("body"), color: colors.textPrimary }}
          >
            {place.name}
          </Text>
          {place.subtitle !== "" ? (
            <Text
              numberOfLines={1}
              style={{ ...typeStyle("caption"), color: colors.textSecondary }}
            >
              {place.subtitle}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {trailing}
    </View>
  );

  const actionButton = (
    label: string,
    primary: boolean,
    onPress: () => void,
  ): React.ReactElement => (
    <Pressable
      key={label}
      onPress={onPress}
      style={{
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 9,
        backgroundColor: primary ? accent.fill : colors.sunken,
        justifyContent: "center",
        alignItems: "center",
        marginRight: 8,
        marginBottom: 8,
      }}
    >
      <Text
        style={{
          ...typeStyle("body"),
          fontWeight: "semibold",
          color: primary ? accent.onFill : colors.textPrimary,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );

  const controlButton = (
    label: string,
    onPress: () => void,
    active: boolean = false,
  ): React.ReactElement => (
    <Pressable
      key={label}
      onPress={onPress}
      style={{
        width: 40,
        height: 40,
        borderRadius: 10,
        backgroundColor: active ? accent.fill : colors.surface,
        borderWidth: 1,
        borderColor: colors.border,
        justifyContent: "center",
        alignItems: "center",
        marginBottom: 8,
      }}
    >
      {label === "+" || label === "−" || label === "locate" ? (
        <VectorIcon
          name={label === "+" ? "add" : label === "−" ? "remove" : "locate"}
          size={18}
          color={active ? accent.onFill : colors.textPrimary}
        />
      ) : (
        <Text
          style={{
            fontSize: label.length > 2 ? 11 : 17,
            fontWeight: "bold",
            color: active ? accent.onFill : colors.textPrimary,
          }}
        >
          {label}
        </Text>
      )}
    </Pressable>
  );

  const home = homeOf(state);
  const work = workOf(state);
  const favorites = favoritesOf(state);
  const bar = scaleBar(camera.latitude, camera.zoom);

  // --- panel bodies ------------------------------------------------

  const browseBody = (
    <ScrollView style={{ flex: 1 }}>
      {query.trim().length >= 2 ? (
        <View>
          {sectionTitle(searching ? "Searching…" : "Results")}
          {results.map((place) =>
            placeRow(place, null, PIN_RED, () => selectPlace(place, true)),
          )}
          {!searching && results.length === 0 ? (
            <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
              No matches yet — keep typing, or tap the map to drop a pin.
            </Text>
          ) : null}
        </View>
      ) : (
        <View>
          {sectionTitle("Saved Places")}
          {home !== null
            ? placeRow(home, "H", HOME_GREEN, () => selectPlace(home, false))
            : placeRow(
                {
                  id: "set-home",
                  name: "Set Home",
                  subtitle: "Search or drop a pin, then save it as Home",
                  latitude: camera.latitude,
                  longitude: camera.longitude,
                },
                "H",
                colors.textMuted,
                () => setStatus("Search for your home, open it, and tap “Save as Home”."),
              )}
          {work !== null
            ? placeRow(work, "W", WORK_VIOLET, () => selectPlace(work, false))
            : placeRow(
                {
                  id: "set-work",
                  name: "Set Work",
                  subtitle: "Search or drop a pin, then save it as Work",
                  latitude: camera.latitude,
                  longitude: camera.longitude,
                },
                "W",
                colors.textMuted,
                () =>
                  setStatus(
                    "Search for your workplace, open it, and tap “Save as Work”.",
                  ),
              )}
          {favorites.map((place) =>
            placeRow(place, "star", FAVORITE_AMBER, () => selectPlace(place, false)),
          )}
          {sectionTitle("My Location")}
          {placeRow(
            {
              id: "locate-me",
              name: "Use Current Location",
              subtitle: "From the location service (GPS when available)",
              latitude: camera.latitude,
              longitude: camera.longitude,
            },
            "locate",
            LOCATION_BLUE,
            () => {
              void locateMe();
            },
          )}
          {state.myLocation !== null ? (
            placeRow(state.myLocation, "locate", LOCATION_BLUE, () => {
              if (state.myLocation !== null) goToPlace(state.myLocation, 15);
            })
          ) : (
            <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
              Not set. Use Current Location above, or set it manually from any pin or
              search result, and directions will start there.
            </Text>
          )}
          {state.recents.length > 0 ? (
            <View>
              {sectionTitle("Recents")}
              {state.recents.map((place) =>
                placeRow(place, null, colors.textMuted, () => selectPlace(place, true)),
              )}
            </View>
          ) : null}
        </View>
      )}
    </ScrollView>
  );

  const placeBody =
    selected === null ? null : (
      <ScrollView style={{ flex: 1 }}>
        <Pressable
          onPress={() => setPanel("browse")}
          style={{ flexDirection: "row", alignItems: "center", marginBottom: 10 }}
        >
<VectorIcon name="chevron-back" size={14} color={accent.fill} style={{ marginRight: 4 }} />
          <Text style={{ ...typeStyle("body"), color: accent.fill }}>Back</Text>
        </Pressable>
        <Text style={{ ...typeStyle("title1"), color: colors.textPrimary }}>
          {selected.name}
        </Text>
        {selected.subtitle !== "" ? (
          <Text
            style={{
              ...typeStyle("body"),
              color: colors.textSecondary,
              marginTop: 4,
            }}
          >
            {selected.subtitle}
          </Text>
        ) : null}
        <Text style={{ ...typeStyle("caption"), color: colors.textMuted, marginTop: 6 }}>
          {formatCoordinate(selected)}
          {state.myLocation !== null
            ? "  ·  " +
              formatDistance(distanceMeters(state.myLocation, selected)) +
              " from My Location"
            : ""}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 16 }}>
          {actionButton("Directions", true, () => openDirections(selected))}
          {isSaved(state, selected)
            ? actionButton("Remove from Saved", false, () => {
                updateState(removeSaved(stateRef.current, selected.id));
                setStatus("Removed from Saved Places.");
              })
            : actionButton("Save", false, () => {
                updateState(savePlace(stateRef.current, selected, "favorite"));
                setStatus("Saved to Favourites.");
                Sevyn.log("MAPS saved favorite " + selected.name);
              })}
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {actionButton("Save as Home", false, () => {
            updateState(savePlace(stateRef.current, selected, "home"));
            setStatus("Home set to " + selected.name + ".");
          })}
          {actionButton("Save as Work", false, () => {
            updateState(savePlace(stateRef.current, selected, "work"));
            setStatus("Work set to " + selected.name + ".");
          })}
          {actionButton("Set as My Location", false, () => {
            updateState({ ...stateRef.current, myLocation: selected });
            setStatus(
              "My Location set manually — it stays where you put it until you use Current Location.",
            );
            Sevyn.log("MAPS my-location set " + selected.name);
          })}
        </View>
        <Text style={{ ...typeStyle("caption"), color: colors.textMuted, marginTop: 10 }}>
          Tap anywhere on the map to move the pin. Drag to pan, scroll to zoom, Ctrl-drag
          to rotate, Alt-drag to tilt.
        </Text>
      </ScrollView>
    );

  const directionsBody = (
    <View style={{ flex: 1 }}>
      <Pressable
        onPress={() => {
          setPanel(selected !== null ? "place" : "browse");
          setRoute(null);
        }}
        style={{ flexDirection: "row", alignItems: "center", marginBottom: 10 }}
      >
<VectorIcon name="chevron-back" size={14} color={accent.fill} style={{ marginRight: 4 }} />
        <Text style={{ ...typeStyle("body"), color: accent.fill }}>Back</Text>
      </Pressable>
      <Text style={{ ...typeStyle("title1"), color: colors.textPrimary }}>
        Directions
      </Text>
      <View style={{ marginTop: 12 }}>
        <TextInput
          value={fromText}
          onChangeText={(text) => endpointSearch("from", text)}
          placeholder="Start (My Location, or search)"
          returnKeyType="search"
          style={{
            ...typeStyle("body"),
            color: colors.textPrimary,
            backgroundColor: colors.sunken,
            borderRadius: 9,
            paddingHorizontal: 12,
            paddingVertical: 10,
            marginBottom: 8,
          }}
        />
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <View style={{ flex: 1 }}>
            <TextInput
              value={toText}
              onChangeText={(text) => endpointSearch("to", text)}
              placeholder="Destination"
              returnKeyType="search"
              style={{
                ...typeStyle("body"),
                color: colors.textPrimary,
                backgroundColor: colors.sunken,
                borderRadius: 9,
                paddingHorizontal: 12,
                paddingVertical: 10,
              }}
            />
          </View>
          <Pressable
            onPress={swapEndpoints}
            style={{
              marginLeft: 8,
              paddingHorizontal: 12,
              paddingVertical: 10,
              borderRadius: 9,
              backgroundColor: colors.sunken,
            }}
          >
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>Swap</Text>
          </Pressable>
        </View>
      </View>
      {endpointResults.length > 0 ? (
        <ScrollView style={{ maxHeight: 220, marginTop: 6 }}>
          {endpointResults.map((place) =>
            placeRow(place, null, PIN_RED, () => pickEndpoint(place)),
          )}
        </ScrollView>
      ) : null}
      <View
        style={{
          flexDirection: "row",
          backgroundColor: colors.sunken,
          borderRadius: 9,
          padding: 3,
          marginTop: 12,
        }}
      >
        {TRAVEL_MODES.map(({ mode, label }) => (
          <Pressable
            key={mode}
            onPress={() => {
              setTravelMode(mode);
              runRoute(mode, fromPlace, toPlace);
            }}
            style={{
              flex: 1,
              paddingVertical: 7,
              borderRadius: 7,
              backgroundColor: travelMode === mode ? colors.surface : "transparent",
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text
              style={{
                ...typeStyle("body"),
                fontWeight: travelMode === mode ? "semibold" : "normal",
                color: colors.textPrimary,
              }}
            >
              {label}
            </Text>
          </Pressable>
        ))}
      </View>
      {routing ? (
        <Text
          style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 14 }}
        >
          Finding the best route…
        </Text>
      ) : route !== null ? (
        <View style={{ flex: 1, marginTop: 14 }}>
          <Text style={{ ...typeStyle("headline"), color: colors.textPrimary }}>
            {formatDuration(route.durationSeconds)}
            {"  ·  "}
            {formatDistance(route.distanceMeters)}
          </Text>
          <View style={{ flexDirection: "row", marginTop: 10 }}>
            {actionButton("Start", true, startNavigation)}
          </View>
          {route.summary !== "" ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 2 }}
            >
              via {route.summary}
            </Text>
          ) : null}
          <ScrollView style={{ flex: 1, marginTop: 10 }}>
            {route.steps.map((step, index) => (
              <View
                key={index}
                style={{
                  flexDirection: "row",
                  paddingVertical: 8,
                  borderBottomWidth: 1,
                  borderColor: colors.borderHairline,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("caption"),
                    color: colors.textMuted,
                    width: 26,
                  }}
                >
                  {index + 1}
                </Text>
                <View style={{ flex: 1 }}>
                  <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                    {step.instruction}
                  </Text>
                  {step.distanceMeters > 0 ? (
                    <Text
                      style={{ ...typeStyle("caption"), color: colors.textSecondary }}
                    >
                      {formatDistance(step.distanceMeters)}
                    </Text>
                  ) : null}
                </View>
              </View>
            ))}
          </ScrollView>
        </View>
      ) : (
        <Text
          style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 14 }}
        >
          {fromPlace === null
            ? "Choose a starting point — My Location if you have set it, or search above."
            : "Choose a destination to see the route."}
        </Text>
      )}
    </View>
  );

  const panelWidth = Math.min(PANEL_WIDTH, Math.max(window.width - 96, 240));

  return (
    <View style={{ flex: 1, backgroundColor: colors.appBody }}>
      <MapView
        ref={mapRef}
        style={{ flex: 1 }}
        styleUrl={MAP_STYLE_URL}
        initialCamera={initialCamera}
        markers={markers}
        route={
          (panel === "directions" || panel === "nav") && route !== null
            ? { points: route.points, color: accent.fill, width: 6 }
            : null
        }
        onMapLoaded={onMapLoaded}
        onRegionChange={onRegionChange}
        onPress={onMapPress}
      >
        {/* Search / place / directions panel (Apple Maps sidebar card). */}
        {panel !== "nav" ? (
          <View
            style={{
              position: "absolute",
              left: 16,
              top: 16,
              bottom: 16,
              width: panelWidth,
              backgroundColor: colors.surface,
              borderRadius: 16,
              borderWidth: 1,
              borderColor: colors.border,
              padding: 16,
            }}
          >
            {panel === "browse" ? (
              <View style={{ flex: 1 }}>
                <Text style={{ ...typeStyle("title1"), color: colors.textPrimary }}>
                  Maps
                </Text>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    backgroundColor: colors.sunken,
                    borderRadius: 10,
                    paddingHorizontal: 10,
                    marginTop: 12,
                  }}
                >
<VectorIcon name="search" size={16} color={colors.textPrimary} style={{ marginRight: 8 }} />
                  <TextInput
                    value={query}
                    onChangeText={setQuery}
                    onSubmitEditing={() => {
                      if (results.length > 0) selectPlace(results[0], true);
                    }}
                    placeholder="Search places"
                    returnKeyType="search"
                    style={{
                      ...typeStyle("body"),
                      flex: 1,
                      color: colors.textPrimary,
                      paddingVertical: 10,
                    }}
                  />
                  {query !== "" ? (
                    <Pressable onPress={() => setQuery("")}>
<VectorIcon name="close" size={14} color={colors.textPrimary} />
                    </Pressable>
                  ) : null}
                </View>
                {browseBody}
              </View>
            ) : panel === "place" ? (
              placeBody
            ) : (
              directionsBody
            )}
            {status !== "" ? (
              <Text
                style={{
                  ...typeStyle("caption"),
                  color: colors.textSecondary,
                  marginTop: 10,
                }}
              >
                {status}
              </Text>
            ) : null}
            <Text
              style={{ ...typeStyle("caption"), color: colors.textMuted, marginTop: 8 }}
            >
              {loaded ? "" : "Loading map…  "}
              Search: Photon (interim) · Directions: OSRM demo (interim)
            </Text>
          </View>
        ) : null}

        {/* Turn-by-turn: next-turn banner + trip bar (mockup). */}
        {panel === "nav" && route !== null && navState !== null ? (
          <View
            style={{
              position: "absolute",
              left: 16,
              right: 72,
              top: 16,
              backgroundColor: accent.fill,
              borderRadius: 16,
              padding: 16,
            }}
          >
            <Text
              style={{
                ...typeStyle("title1"),
                color: accent.onFill,
              }}
            >
              {rerouting ? "Rerouting…" : navBannerText(route, navState)}
            </Text>
            <Text
              style={{
                ...typeStyle("body"),
                color: accent.onFill,
                marginTop: 4,
              }}
            >
              {navState.arrived
                ? toPlace !== null
                  ? toPlace.name
                  : ""
                : route.steps[navState.nextStepIndex + 1] !== undefined
                  ? "Then " +
                    route.steps[navState.nextStepIndex + 1].instruction.toLowerCase()
                  : "Final stretch"}
              {"  ·  "}
              {navFix !== null && navFix.source === "manual"
                ? "Manual position"
                : "Simulated drive (no GPS yet)"}
            </Text>
          </View>
        ) : null}
        {panel === "nav" && route !== null && navState !== null ? (
          <View
            style={{
              position: "absolute",
              left: 16,
              right: 16,
              bottom: 16,
              backgroundColor: colors.surface,
              borderRadius: 16,
              borderWidth: 1,
              borderColor: colors.border,
              padding: 16,
              flexDirection: "row",
              alignItems: "center",
            }}
          >
            <View style={{ flex: 1 }}>
              <Text style={{ ...typeStyle("headline"), color: colors.textPrimary }}>
                {navState.arrived
                  ? "Arrived"
                  : formatDuration(navState.etaSeconds) +
                    "  ·  " +
                    formatDistance(navState.remainingMeters) +
                    " left"}
              </Text>
              <Text
                style={{
                  ...typeStyle("caption"),
                  color: colors.textSecondary,
                  marginTop: 2,
                }}
              >
                {status !== ""
                  ? status
                  : "Tap the map to move yourself — off-route recalculates. Voice prompts need a speech service (follow-up)."}
              </Text>
            </View>
            {actionButton(simulating ? "Pause" : "Resume", false, () =>
              setSimulating(!simulating),
            )}
            {actionButton(simSpeed + "×", false, () =>
              setSimSpeed(simSpeed >= 16 ? 1 : simSpeed * 4),
            )}
            {actionButton("End", true, endNavigation)}
          </View>
        ) : null}

        {/* Map controls. */}
        <View style={{ position: "absolute", right: 16, top: 16 }}>
          {controlButton("+", () =>
            moveCamera({
              ...cameraRef.current,
              zoom: clamp(cameraRef.current.zoom + 1, 0, 20),
            }),
          )}
          {controlButton("−", () =>
            moveCamera({
              ...cameraRef.current,
              zoom: clamp(cameraRef.current.zoom - 1, 0, 20),
            }),
          )}
          {controlButton(
            Math.abs(camera.bearing) < 0.5 && camera.pitch < 0.5
              ? "N"
              : Math.round(((camera.bearing % 360) + 360) % 360) + "°",
            () => moveCamera({ ...cameraRef.current, bearing: 0, pitch: 0 }),
          )}
          {controlButton(
            "3D",
            () =>
              moveCamera({
                ...cameraRef.current,
                pitch: cameraRef.current.pitch > 1 ? 0 : 45,
              }),
            camera.pitch > 1,
          )}
          {controlButton("locate", () => {
            if (state.myLocation !== null) {
              goToPlace(state.myLocation, 15);
            } else {
              setPanel("browse");
              setStatus(
                "My Location is not set. Search or drop a pin, then “Set as My Location” — SevynOS has no GPS yet.",
              );
            }
          })}
        </View>

        {/* Scale bar. */}
        <View
          style={{
            position: "absolute",
            right: 16,
            bottom: 36,
            alignItems: "flex-end",
          }}
        >
          <View
            style={{
              width: bar.widthPx,
              height: 4,
              backgroundColor: "rgba(20,20,26,0.65)",
              borderRadius: 2,
            }}
          />
          <Text style={{ fontSize: 11, color: "#374151", marginTop: 2 }}>
            {bar.label}
          </Text>
        </View>

        <MapAttribution />
      </MapView>
    </View>
  );
}
