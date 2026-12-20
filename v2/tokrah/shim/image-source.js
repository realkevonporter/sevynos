"use strict";
// SevynOS — Tokrah image-source normalization (2026-12-12 GF65:
// "not all our images are showing").
//
// Two source shapes Tokrah passes that the host RN Image drops:
//   * bare strings — expo-image accepts source="https://…"
//     (EventCard, event detail hero, tickets); RN Image requires
//     {uri} and renders nothing for a string.
//   * AVIF originals — Tokrah's media pipeline stores still
//     images as AVIF (media.url …/users/<id>/<purpose>/<y>/<m>/
//     <media-id>.avif). The host now decodes AVIF (S3: system
//     libavif dlopen in image-decode.h), so the original paints
//     at full resolution. The pipeline's WebP siblings
//     (…/thumbnails/<media-id>.webp; profile photos get
//     …/variants/<media-id>-512.webp instead) stay as error
//     fallbacks for hosts without libavif — the rewrite is no
//     longer the primary path (it served a softer 420px crop).
//
// candidatesFor(source) returns the ordered URI list to try:
// AVIF original first, then the WebP siblings on error.

function avifCandidates(uri) {
  const match = /^(https?:\/\/[^/]+\/users\/.+)\/([^/]+)\.avif(\?.*)?$/i.exec(uri);
  if (!match) return null;
  const dir = match[1];
  const id = match[2];
  const query = match[3] || "";
  const thumbnail = dir + "/thumbnails/" + id + ".webp" + query;
  const variant = dir + "/variants/" + id + "-512.webp" + query;
  // Profile-photo uploads (purpose PROFILE_PHOTO -> profile_photo
  // folder) write variants, not thumbnails; everything else
  // writes thumbnails. Try the expected sibling first.
  const isProfilePhoto = /\/(profile_photo|profile-photo)(\/|$)/.test(dir + "/");
  return isProfilePhoto ? [uri, variant, thumbnail] : [uri, thumbnail, variant];
}

function candidatesFor(source) {
  const uri =
    typeof source === "string"
      ? source
      : source && typeof source === "object" && typeof source.uri === "string"
        ? source.uri
        : null;
  if (!uri) return [];
  return avifCandidates(uri) || [uri];
}

// Normalize any expo-image source into an RN Image source, using
// candidate `attempt` (0 = best) when the URI has fallbacks.
// Numbers (Metro asset ids) and non-URI objects pass through.
function normalizeSource(source, attempt) {
  if (Array.isArray(source)) {
    return source.map((entry) => normalizeSource(entry, attempt));
  }
  if (typeof source === "string") {
    const candidates = candidatesFor(source);
    return { uri: candidates[Math.min(attempt || 0, candidates.length - 1)] };
  }
  if (source && typeof source === "object" && typeof source.uri === "string") {
    const candidates = candidatesFor(source);
    if (candidates.length <= 1) return source;
    return {
      ...source,
      uri: candidates[Math.min(attempt || 0, candidates.length - 1)],
    };
  }
  return source;
}

module.exports = { avifCandidates, candidatesFor, normalizeSource };
