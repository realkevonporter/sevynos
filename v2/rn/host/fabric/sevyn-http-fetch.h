// SevynOS v2 B2 — one HTTP(S) GET for the RN ImageManager.
//
// GET-only: the image loader never POSTs. Follows `sevyn net fetch`'s
// verified transport model (v2/update/sevyn.c) exactly — same
// verification steps, same CA bundle, same redirect policy — as a
// compact host-side implementation, not an extraction of sevyn.c's
// engine (see NOTES.md for why the engine stays in the CLI).
//
// Verification model (the existing model, applied consistently):
// SSL_VERIFY_PEER + SSL_CTX_load_verify_locations with the explicit
// staged bundle /etc/ssl/certs/ca-certificates.crt (OpenSSL's
// compiled-in default paths do not exist in the image) + SNI +
// SSL_set1_host, fail-closed, no insecure mode, no pinning.
// SEVYN_NET_CA_BUNDLE overrides the bundle path (test hook, same
// precedent as SEVYN_ID_CA_BUNDLE / SEVYN_UPDATE_CA_BUNDLE).
//
// Redirects: followed up to kMaxRedirects (5, the daemon precedent);
// an https->http downgrade is refused fail-closed. Bodies are
// capped at kMaxFetchBytes (32 MB — a compressed-image cap; the
// decode guard is separate). Never throws; safe to call from any
// thread (no shared state).
#pragma once

#include <cstdint>
#include <string>
#include <utility>
#include <vector>

namespace sevyn::fabric {

// Fetch `url` over HTTP/HTTPS. On HTTP 200 returns true and fills
// `out` with the raw body bytes and `status` with 200. On any failure
// (bad URL, DNS, connect/TLS, non-200, over-cap, timeout) returns
// false and fills `error` with the reason. `status` is the last HTTP
// status seen (0 when no response arrived).
bool fetchUrl(
    const std::string& url, std::vector<uint8_t>& out, long& status,
    std::string& error,
    const std::vector<std::pair<std::string, std::string>>& headers = {});

// Caps (see the .cc for the reasoning).
constexpr size_t kMaxFetchBytes = 32u * 1024u * 1024u; // 32 MB
constexpr int kMaxFetchRedirects = 5;
constexpr int kFetchConnectTimeoutS = 8;
constexpr int kFetchReadTimeoutS = 15;

// The staged CA bundle (same path sevyn.c uses). The
// SEVYN_NET_CA_BUNDLE environment variable overrides it (test hook).
const char* fetchCaBundle();

} // namespace sevyn::fabric
