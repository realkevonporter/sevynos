// SevynOS v2 — generated album art + time formatting for the Music
// mini player (reconciler). Extracted from the old Music.tsx when
// Music was rebuilt on Fabric (2026-12-11, src/music/): the full
// window carries its own RN copy of this art language, and the mini
// player — still reconciler this PR — keeps this one. One scheme
// table, two renderers; keep them in step until the MiniPlayer
// Fabric port deletes this file.
//
// Embedded cover first (audiod scan artworkPath, cached by the
// daemon — Kevon, 2026-12-16); generated blobs only when the file
// carries no artwork — a vivid base colour with translucent
// abstract blobs, hashed from the album so an album always gets
// the same tile.

import * as React from "react";
import { Image, View } from "./host";

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "–:––";
  const total = Math.floor(sec);
  return String(Math.floor(total / 60)) + ":" + String(total % 60).padStart(2, "0");
}

function hashOf(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h;
}

const ART_SCHEMES: { base: string; blobs: string[] }[] = [
  {
    base: "#7c3aed",
    blobs: ["rgba(167,139,250,0.85)", "rgba(109,40,217,0.7)", "rgba(196,181,253,0.6)"],
  },
  {
    base: "#0d9488",
    blobs: ["rgba(45,212,191,0.85)", "rgba(13,148,136,0.7)", "rgba(153,246,228,0.6)"],
  },
  {
    base: "#ea580c",
    blobs: ["rgba(249,115,22,0.85)", "rgba(154,52,18,0.7)", "rgba(253,186,116,0.6)"],
  },
  {
    base: "#db2777",
    blobs: ["rgba(244,114,182,0.85)", "rgba(190,24,93,0.7)", "rgba(251,207,232,0.6)"],
  },
  {
    base: "#059669",
    blobs: ["rgba(52,211,153,0.85)", "rgba(5,150,105,0.7)", "rgba(167,243,208,0.6)"],
  },
  {
    base: "#e11d48",
    blobs: ["rgba(251,113,133,0.85)", "rgba(225,29,72,0.7)", "rgba(254,205,211,0.6)"],
  },
];

const BLOB_LAYOUTS: { d: number; x: number; y: number }[][] = [
  [
    { d: 0.68, x: 0.3, y: 0.02 },
    { d: 0.64, x: 0.02, y: 0.36 },
    { d: 0.4, x: 0.38, y: 0.3 },
  ],
  [
    { d: 0.7, x: 0.02, y: 0.02 },
    { d: 0.64, x: 0.34, y: 0.36 },
    { d: 0.38, x: 0.32, y: 0.08 },
  ],
];

export function albumArt(
  key: string,
  size: number,
  artworkPath: string = "",
): React.ReactElement {
  if (artworkPath !== "") {
    return (
      <Image
        source={artworkPath}
        resizeMode="cover"
        style={{
          width: size,
          height: size,
          borderRadius: Math.max(6, Math.round(size * 0.1)),
        }}
      />
    );
  }
  const h = hashOf(key);
  const scheme = ART_SCHEMES[h % ART_SCHEMES.length] ?? ART_SCHEMES[0];
  const layout = BLOB_LAYOUTS[h % BLOB_LAYOUTS.length] ?? BLOB_LAYOUTS[0];
  const radius = Math.max(6, Math.round(size * 0.1));
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        backgroundColor: scheme.base,
      }}
    >
      {(layout ?? []).map((b, i) => {
        const d = Math.round(size * b.d);
        return (
          <View
            key={i}
            style={{
              position: "absolute",
              left: Math.round(size * b.x),
              top: Math.round(size * b.y),
              width: d,
              height: d,
              borderRadius: Math.round(d / 2),
              backgroundColor: scheme.blobs[i] ?? scheme.blobs[0],
            }}
          />
        );
      })}
    </View>
  );
}
