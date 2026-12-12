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
//     <media-id>.avif) and the host decoder covers PNG/JPEG/WebP
//     only, so every feed photo / event cover / profile original
//     painted grey while WebP thumbnails rendered. The pipeline
//     also writes a WebP thumbnail next to every original
//     (…/thumbnails/<media-id>.webp; profile photos get
//     …/variants/<media-id>-512.webp instead), so rewrite AVIF
//     originals under the Tokrah /users/ storage shape to the
//     WebP sibling. Interim until the host grows an AVIF decoder
//     (thumbnail is a 420px crop — softer, but visible).
//
// candidatesFor(source) returns the ordered URI list to try:
// rewritten WebP first, then the other sibling shape, then the
// original (in case a future host decodes AVIF or a thumbnail is
// missing and the error event fires).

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
  return isProfilePhoto ? [variant, thumbnail, uri] : [thumbnail, variant, uri];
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
