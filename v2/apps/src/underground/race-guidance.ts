// Sevyn Underground — race guidance (2026-12-29, Track 3).
//
// Road chevrons, checkpoint beacon, minimap route + heading,
// wrong-way detection, and the distance/position/lap HUD model.
// Pure logic, no React Native and no engine imports (structural
// types only) so it unit-tests standalone in
// v2/apps/test/race-guidance-test.mjs and stays disjoint from
// the graphics/Hartford tracks editing game.ts / hartford.ts.
//
// Colourblind-safe by construction: the palette is Okabe–Ito
// (blue/orange, distinguishable under deuteranopia, protanopia
// and tritanopia) and colour is NEVER the only signal — the
// next checkpoint is a diamond labelled NEXT, cleared gates
// are hollow with a check, upcoming gates are numbered
// circles, the player is a white heading wedge with a black
// outline, and wrong-way is a striped banner with text.

export interface GuidanceCheckpoint {
  x: number;
  z: number;
  /** Travel heading through the gate (forward = sin, cos). */
  heading: number;
}

export interface GuidanceVehicle {
  x: number;
  z: number;
  heading: number;
  vx: number;
  vz: number;
}

/** Okabe–Ito palette + shape/label redundancy (see header). */
export const GUIDANCE_COLORS = {
  /** Next checkpoint / route ahead: sky blue. */
  next: "#56B4E9",
  nextRgb: [0.34, 0.71, 0.91] as [number, number, number],
  /** Upcoming route: muted blue-grey, thinner than next. */
  upcoming: "#7C8DA6",
  /** Cleared this lap: hollow + check, never green-only. */
  done: "#E8EDF2",
  /** Wrong way: orange (not red) + stripes + text. */
  wrongWay: "#E69F00",
  wrongWayRgb: [0.9, 0.62, 0] as [number, number, number],
  /** Player wedge / HUD text: white on near-black panel. */
  player: "#FFFFFF",
  panel: "rgba(5,8,16,0.88)",
  outline: "#000000",
} as const;

export function wrapAngle(a: number): number {
  let r = a % (Math.PI * 2);
  if (r > Math.PI) r -= Math.PI * 2;
  if (r < -Math.PI) r += Math.PI * 2;
  return r;
}

/** Heading (forward = sin h, cos h) pointing from -> to. */
export function bearingTo(
  from: { x: number; z: number },
  to: { x: number; z: number },
): number {
  return Math.atan2(to.x - from.x, to.z - from.z);
}

export type CheckpointState = "done" | "next" | "upcoming" | "final";

export interface OrderedCheckpoint {
  /** Index into the route array. */
  index: number;
  /** 1-based number shown on the minimap / HUD. */
  number: number;
  state: CheckpointState;
  checkpoint: GuidanceCheckpoint;
}

/**
 * Checkpoint order for the current lap. `gate` is the next
 * checkpoint index the race logic will accept (racer.gate);
 * everything before it this lap is done, it is next, the rest
 * are upcoming in route order. On the last lap of a circuit
 * (or any sprint/drag) the last gate is the finish and is
 * flagged "final" when it becomes the target.
 */
export function checkpointOrder(
  route: GuidanceCheckpoint[],
  gate: number,
  lap: number,
  laps: number,
): OrderedCheckpoint[] {
  const n = route.length;
  if (n === 0) return [];
  const next = ((gate % n) + n) % n;
  const lastLap = lap + 1 >= Math.max(1, laps);
  return route.map((checkpoint, index) => {
    let state: CheckpointState;
    if (index === next) {
      state = lastLap && index === n - 1 ? "final" : "next";
    } else if (index < next) {
      state = "done";
    } else {
      state = "upcoming";
    }
    return { index, number: index + 1, state, checkpoint };
  });
}

/** Gates still to clear this lap, in the order they must be hit. */
export function remainingGateOrder(routeLength: number, gate: number): number[] {
  const out: number[] = [];
  for (let i = Math.max(0, gate); i < routeLength; i++) out.push(i);
  return out;
}

export function distanceToCheckpoint(
  vehicle: { x: number; z: number },
  checkpoint: GuidanceCheckpoint,
): number {
  return Math.hypot(checkpoint.x - vehicle.x, checkpoint.z - vehicle.z);
}

function segmentLength(a: { x: number; z: number }, b: { x: number; z: number }): number {
  return Math.hypot(b.x - a.x, b.z - a.z);
}

/** Full loop length (closing segment included) for circuits. */
export function routeLoopLength(route: GuidanceCheckpoint[]): number {
  let total = 0;
  for (let i = 0; i < route.length; i++) {
    total += segmentLength(route[i], route[(i + 1) % route.length]);
  }
  return total;
}

/**
 * Metres of route still to drive: player -> next gate -> …
 * -> end of lap, plus whole remaining laps on a circuit.
 * Straight gate-to-gate legs (the same legs the AI targets),
 * so it is a lower bound, labelled "~" in the HUD.
 */
export function routeDistanceRemaining(
  route: GuidanceCheckpoint[],
  gate: number,
  lap: number,
  laps: number,
  vehicle: { x: number; z: number },
  loop: boolean,
): number {
  if (route.length === 0 || gate >= route.length) return 0;
  let total = distanceToCheckpoint(vehicle, route[gate]);
  for (let i = gate; i + 1 < route.length; i++) {
    total += segmentLength(route[i], route[i + 1]);
  }
  if (loop) {
    // Close this lap back to gate 0, then whole laps left.
    total += segmentLength(route[route.length - 1], route[0]);
    const wholeLapsLeft = Math.max(0, laps - lap - 1);
    total += wholeLapsLeft * routeLoopLength(route);
  }
  return total;
}

export type TurnCue = "straight" | "left" | "right" | "hairpin-left" | "hairpin-right";

export interface GuidanceCue {
  turn: TurnCue;
  /** Big glyph readable at speed (shape, not colour). */
  glyph: string;
  /** Signed relative bearing to the next gate, radians.
   * Positive = target is to the driver's left in engine
   * heading terms (heading increases turning left). */
  relativeBearing: number;
  distanceM: number;
}

/** Direction cue from the car's nose to the next checkpoint. */
export function guidanceCue(
  route: GuidanceCheckpoint[],
  gate: number,
  vehicle: GuidanceVehicle,
): GuidanceCue {
  const target = route[Math.min(gate, route.length - 1)];
  const relative = wrapAngle(bearingTo(vehicle, target) - vehicle.heading);
  const deg = Math.abs((relative * 180) / Math.PI);
  // Engine heading increases to the left (steer +1 = right =
  // heading decreases), so a positive relative bearing means
  // the gate is on the driver's left.
  const side = relative > 0 ? "left" : "right";
  let turn: TurnCue;
  let glyph: string;
  if (deg <= 18) {
    turn = "straight";
    glyph = "▲";
  } else if (deg >= 135) {
    turn = side === "left" ? "hairpin-left" : "hairpin-right";
    glyph = side === "left" ? "↩" : "↪";
  } else {
    turn = side;
    glyph = side === "left" ? "◀" : "▶";
  }
  return {
    turn,
    glyph,
    relativeBearing: relative,
    distanceM: distanceToCheckpoint(vehicle, target),
  };
}

// ------------------------------------------------------------------
// Wrong way
// ------------------------------------------------------------------

export interface WrongWayState {
  /** Sustained wrong-way seconds accumulated. */
  wrongFor: number;
  /** Sustained correct/slow seconds while flagged. */
  clearFor: number;
  flagged: boolean;
}

export const initialWrongWay = (): WrongWayState => ({
  wrongFor: 0,
  clearFor: 0,
  flagged: false,
});

/**
 * Instant wrong-way test. The reference direction is toward
 * the next gate; inside 25 m of the gate it switches to the
 * gate's own travel heading (so cutting the corner across
 * the gate line does not false-trigger). Requires real speed
 * (> 6 m/s along the wrong axis) so reversing out of a spin
 * or parking never flags.
 */
export function isDrivingWrongWay(
  route: GuidanceCheckpoint[],
  gate: number,
  vehicle: GuidanceVehicle,
): boolean {
  if (route.length === 0) return false;
  const target = route[Math.min(gate, route.length - 1)];
  const dist = distanceToCheckpoint(vehicle, target);
  const ref = dist > 25 ? bearingTo(vehicle, target) : target.heading;
  const fx = Math.sin(ref);
  const fz = Math.cos(ref);
  const along = vehicle.vx * fx + vehicle.vz * fz;
  return along < -6;
}

/**
 * Hysteresis: flag only after 0.8 s sustained wrong-way
 * (a spin or a drift flick does not banner), clear after
 * 0.3 s driving correctly / slowly. Pure: returns new state.
 */
export function stepWrongWay(
  state: WrongWayState,
  route: GuidanceCheckpoint[],
  gate: number,
  vehicle: GuidanceVehicle,
  dt: number,
  racing: boolean,
): WrongWayState {
  if (!racing) return initialWrongWay();
  const wrong = isDrivingWrongWay(route, gate, vehicle);
  if (!state.flagged) {
    const wrongFor = wrong ? state.wrongFor + dt : 0;
    return { wrongFor, clearFor: 0, flagged: wrongFor >= 0.8 - 1e-9 };
  }
  const clearFor = wrong ? 0 : state.clearFor + dt;
  if (clearFor >= 0.3 - 1e-9) return initialWrongWay();
  return { wrongFor: state.wrongFor, clearFor, flagged: true };
}

// ------------------------------------------------------------------
// Minimap projection
// ------------------------------------------------------------------

export interface MinimapSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Segment length in px (for the rotated bar). */
  length: number;
  /** Screen rotation in degrees for a horizontal bar. */
  angleDeg: number;
  state: "done" | "next" | "upcoming";
}

export interface MinimapMarker {
  left: number;
  top: number;
  number: number;
  state: CheckpointState;
}

export type ProjectFn = (
  x: number,
  z: number,
  size: number,
) => { left: number; top: number };

/**
 * Route polyline + numbered markers in minimap pixels, using
 * the caller's world->map projection (game.ts minimapPoint:
 * x -> left, z -> top, both clamped). The segment into the
 * next gate is "next" (thick, cased), later legs "upcoming",
 * cleared legs "done". Circuits close the loop back to gate
 * 1; sprints/drag stay open.
 */
export function minimapRoute(
  route: GuidanceCheckpoint[],
  gate: number,
  lap: number,
  laps: number,
  size: number,
  project: ProjectFn,
  loop: boolean,
): { segments: MinimapSegment[]; markers: MinimapMarker[] } {
  const ordered = checkpointOrder(route, gate, lap, laps);
  const markers = ordered.map((o) => {
    const p = project(o.checkpoint.x, o.checkpoint.z, size);
    return { left: p.left, top: p.top, number: o.number, state: o.state };
  });
  const segments: MinimapSegment[] = [];
  const legCount = loop ? route.length : route.length - 1;
  for (let i = 0; i < legCount; i++) {
    const a = route[i];
    const b = route[(i + 1) % route.length];
    const pa = project(a.x, a.z, size);
    const pb = project(b.x, b.z, size);
    // Leg i ends at gate i+1 (closing leg ends at gate 0 of
    // the next lap). It is the "next" leg when it leads into
    // the target gate, done when it led into a cleared gate,
    // upcoming otherwise — the closing leg is future route
    // until gate 0 becomes the target.
    const endGate = (i + 1) % route.length;
    const closing = i === route.length - 1;
    const state: MinimapSegment["state"] =
      endGate === gate ? "next" : !closing && endGate < gate ? "done" : "upcoming";
    segments.push({
      x1: pa.left,
      y1: pa.top,
      x2: pb.left,
      y2: pb.top,
      length: Math.hypot(pb.left - pa.left, pb.top - pa.top),
      angleDeg: (Math.atan2(pb.top - pa.top, pb.left - pa.left) * 180) / Math.PI,
      state,
    });
  }
  return { segments, markers };
}

/**
 * Screen rotation (deg, clockwise) for a triangle that points
 * up at 0deg, so it shows the car's heading on the minimap
 * (x -> right, z -> down). Forward is (sin h, cos h) in map
 * pixels; an up-triangle rotated by t points (sin t, -cos t),
 * so t = 180deg - h.
 */
export function headingWedgeDeg(heading: number): number {
  const deg = 180 - (heading * 180) / Math.PI;
  return ((deg % 360) + 360) % 360;
}

// ------------------------------------------------------------------
// 3D guidance instances (road chevrons + checkpoint beacon)
// ------------------------------------------------------------------

export interface GuidanceInstance {
  model: string;
  pos: [number, number, number];
  rotY?: number;
  rotX?: number;
  scale3?: [number, number, number];
  neon?: [number, number, number];
  castShadow: boolean;
}

/** One flattened barrier bar of a chevron, centred at (cx,cz)
 * with its long axis along world direction (dx,dz). Barrier
 * GLB is 2.4 x 1.13 x 0.56 m; scaleY flattens it to a road
 * marking. Local +x maps to (cos r, -sin r) under rotY r. */
function chevronBar(
  model: string,
  cx: number,
  cz: number,
  dx: number,
  dz: number,
  scale: number,
  rgb: [number, number, number],
): GuidanceInstance {
  return {
    model,
    pos: [cx, 0.06, cz],
    rotY: Math.atan2(-dz, dx),
    scale3: [scale, 0.07, scale * 1.6],
    neon: rgb,
    castShadow: false,
  };
}

/**
 * A ">" chevron on the road surface, apex pointing along
 * `heading`, apex at (x,z). Two bars swept back at 140deg.
 */
export function roadChevron(
  barrierModel: string,
  x: number,
  z: number,
  heading: number,
  scale: number,
  rgb: [number, number, number],
): GuidanceInstance[] {
  const out: GuidanceInstance[] = [];
  for (const side of [-1, 1]) {
    const wingHeading = heading + side * ((140 * Math.PI) / 180);
    const wx = Math.sin(wingHeading);
    const wz = Math.cos(wingHeading);
    const half = 1.2 * scale;
    out.push(chevronBar(barrierModel, x + wx * half, z + wz * half, wx, wz, scale, rgb));
  }
  return out;
}

/**
 * All 3D guidance for one frame: chevrons along the leg to
 * the next gate (and the first stretch of the following leg
 * so the turn reads before the gate), the checkpoint arch,
 * a vertical beacon beam + bobbing diamond over the gate so
 * it is findable over rooftops, and side pillars at the arch
 * feet. Chevron count is capped and spacing widens with
 * speed/distance so the dynamic instance count stays small.
 * `pulse` is seconds (for the beacon bob / arch breathing).
 */
export function guidanceInstances(opts: {
  route: GuidanceCheckpoint[];
  gate: number;
  lap: number;
  laps: number;
  vehicle: GuidanceVehicle;
  loop: boolean;
  pulse: number;
  model: (file: string) => string;
}): GuidanceInstance[] {
  const { route, gate, vehicle, model } = opts;
  if (route.length === 0) return [];
  const target = route[Math.min(gate, route.length - 1)];
  const out: GuidanceInstance[] = [];
  const blue = GUIDANCE_COLORS.nextRgb;

  // --- Road chevrons: player leg, then through the turn. ---
  const legs: { from: { x: number; z: number }; to: GuidanceCheckpoint }[] = [
    { from: vehicle, to: target },
  ];
  const afterIndex = gate + 1 < route.length ? gate + 1 : opts.loop ? 0 : -1;
  if (afterIndex >= 0) legs.push({ from: target, to: route[afterIndex] });

  let chevrons = 0;
  legs.forEach((leg, legIndex) => {
    const dx = leg.to.x - leg.from.x;
    const dz = leg.to.z - leg.from.z;
    const legLen = Math.hypot(dx, dz);
    if (legLen < 12) return;
    const heading = Math.atan2(dx, dz);
    // First leg: start ahead of the car, stop short of the
    // arch. Second leg: only the turn exit, so the driver
    // sees where the route goes after the gate.
    const start = legIndex === 0 ? 16 : 14;
    const end = legIndex === 0 ? Math.min(legLen - 10, 150) : Math.min(legLen - 8, 64);
    const spacing = legIndex === 0 ? 22 : 24;
    for (let d = start; d <= end && chevrons < 9; d += spacing) {
      const t = d / legLen;
      // Nearer chevrons bigger: readable at speed, no clutter far off.
      const scale = legIndex === 0 && d < 45 ? 1.5 : 1.15;
      out.push(
        ...roadChevron(
          model("barrier.glb"),
          leg.from.x + dx * t,
          leg.from.z + dz * t,
          heading,
          scale,
          blue,
        ),
      );
      chevrons++;
    }
  });

  // --- Checkpoint arch + beacon. ---
  // Arch centre snapped to the road centreline (city grid:
  // first line -266, pitch 76 — mirror of engine city.rs):
  // gates sit in a lane, and an arch centred there stands
  // one leg in the opposite driving lane. The arch is a
  // guidance hologram (no collider); legs at the curbs.
  const snapLine = (v: number): number =>
    -266 + Math.max(0, Math.min(7, Math.round((v + 266) / 76))) * 76;
  const archX =
    Math.abs(Math.sin(target.heading)) < 0.5 ? snapLine(target.x) : target.x;
  const archZ =
    Math.abs(Math.sin(target.heading)) < 0.5 ? target.z : snapLine(target.z);
  const breathe = 0.85 + 0.15 * Math.sin(opts.pulse * 4);
  out.push({
    model: model("arch.glb"),
    pos: [archX, 0, archZ],
    rotY: target.heading,
    neon: [blue[0] * breathe, blue[1] * breathe, blue[2] * breathe],
    castShadow: false,
  });
  // Vertical beam: glow-cone is 9.5 m along +z; rotX -90deg
  // stands it up (+z -> +y). ~38 m tall, visible over roofs.
  out.push({
    model: model("glow-cone.glb"),
    pos: [target.x, 6.5, target.z],
    rotY: target.heading,
    rotX: -Math.PI / 2,
    scale3: [0.55, 0.55, 4],
    neon: blue,
    castShadow: false,
  });
  // Bobbing diamond over the arch centre (shape cue).
  out.push({
    model: model("shard.glb"),
    pos: [target.x, 9.5 + Math.sin(opts.pulse * 3) * 0.7, target.z],
    rotY: opts.pulse * 2.2,
    scale3: [2.2, 2.2, 2.2],
    neon: [1, 1, 1],
    castShadow: false,
  });
  // Arch-foot pillars (arch half-width is 7.58 m).
  const rx = Math.cos(target.heading);
  const rz = -Math.sin(target.heading);
  for (const side of [-7.58, 7.58]) {
    out.push({
      model: model("glow-cone.glb"),
      pos: [archX + rx * side, 0, archZ + rz * side],
      rotY: target.heading,
      rotX: -Math.PI / 2,
      scale3: [0.3, 0.3, 0.75],
      neon: [1, 1, 1],
      castShadow: false,
    });
  }
  return out;
}

// ------------------------------------------------------------------
// HUD model
// ------------------------------------------------------------------

export interface GuidanceHud {
  glyph: string;
  turn: TurnCue;
  /** e.g. "120 m" — metres to the next checkpoint. */
  distanceLabel: string;
  /** e.g. "Checkpoint 3/8" or "FINISH" on the final gate. */
  checkpointLabel: string;
  /** e.g. "P2/6". */
  positionLabel: string;
  /** e.g. "Lap 2/3"; empty for sprint/drag/drift. */
  lapLabel: string;
  /** e.g. "~1.2 km to go". */
  remainingLabel: string;
}

export function guidanceHud(opts: {
  route: GuidanceCheckpoint[];
  gate: number;
  lap: number;
  laps: number;
  mode: string;
  position: number;
  fieldSize: number;
  vehicle: GuidanceVehicle;
}): GuidanceHud {
  const cue = guidanceCue(opts.route, opts.gate, opts.vehicle);
  const ordered = checkpointOrder(opts.route, opts.gate, opts.lap, opts.laps);
  const next = ordered.find((o) => o.state === "next" || o.state === "final");
  const loop = opts.mode === "circuit";
  const remaining = routeDistanceRemaining(
    opts.route,
    opts.gate,
    opts.lap,
    opts.laps,
    opts.vehicle,
    loop,
  );
  return {
    glyph: cue.glyph,
    turn: cue.turn,
    distanceLabel: `${Math.max(0, Math.round(cue.distanceM))} m`,
    checkpointLabel:
      next?.state === "final"
        ? "FINISH"
        : `Checkpoint ${Math.min(opts.gate + 1, opts.route.length)}/${opts.route.length}`,
    positionLabel: `P${opts.position}/${opts.fieldSize}`,
    lapLabel: loop ? `Lap ${Math.min(opts.laps, opts.lap + 1)}/${opts.laps}` : "",
    remainingLabel:
      remaining >= 1000
        ? `~${(remaining / 1000).toFixed(1)} km to go`
        : `~${Math.round(remaining)} m to go`,
  };
}
