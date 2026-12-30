// SevynOS — expo-auth-session: real PKCE + Browser auth session over
// the Linking redirect.
//
// PKCE verifier/state are security material: they are generated ONLY
// from a real CSPRNG. The old Math.random fallback is gone — without
// a CSPRNG, constructing an AuthRequest throws
// ERR_SEVYNOS_UNSUPPORTED instead of minting a predictable verifier
// that looks secure (same stance as expo-crypto). Note env.js
// installs a Math.random-backed crypto.getRandomValues when the host
// provides no crypto at all; that shim has no crypto.subtle and no
// randomUUID, so it is NOT trusted here — a getRandomValues is only
// accepted alongside subtle.digest or randomUUID, which only a real
// WebCrypto implementation provides. On a host with no real crypto
// this module therefore fails loud until the host grows one.
//
// No Buffer: Hermes has no Buffer guarantee, so base64url and UTF-8
// encoding are done by hand.
"use strict";
const WB = require("./stub-expo-web-browser.js");
const { unsupportedError, warnUnsupported } = require("./unsupported.js");

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function base64Url(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64URL[a >> 2];
    out += B64URL[((a & 3) << 4) | (b >> 4)];
    if (i + 1 < bytes.length) out += B64URL[((b & 15) << 2) | (c >> 6)];
    if (i + 2 < bytes.length) out += B64URL[c & 63];
  }
  return out;
}

function utf8(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000)
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
  }
  return new Uint8Array(bytes);
}

// A real CSPRNG, or null. See the header: a bare getRandomValues is
// not enough, because env.js shims one over Math.random.
function csprng() {
  const c = typeof crypto !== "undefined" ? crypto : null;
  if (!c || typeof c.getRandomValues !== "function") return null;
  const realWebCrypto =
    (c.subtle && typeof c.subtle.digest === "function") ||
    typeof c.randomUUID === "function";
  return realWebCrypto ? c : null;
}

function rand(n) {
  const c = csprng();
  if (!c)
    throw unsupportedError(
      "expo-auth-session PKCE verifier/state (no CSPRNG on this host; " +
        "refusing to fall back to Math.random)",
    );
  const bytes = new Uint8Array(n);
  c.getRandomValues(bytes);
  return base64Url(bytes);
}

async function sha256(s) {
  const c = csprng();
  if (!c || !c.subtle || typeof c.subtle.digest !== "function")
    throw unsupportedError(
      "expo-auth-session PKCE challenge (no crypto.subtle SHA-256 on this host)",
    );
  const digest = await c.subtle.digest("SHA-256", utf8(s));
  return base64Url(new Uint8Array(digest));
}

class AuthRequest {
  constructor(cfg) {
    this.config = cfg || {};
    // Throws loud without a CSPRNG — never a predictable verifier.
    this.codeVerifier = rand(32);
    this.state = rand(16);
  }

  async makeAuthUrlAsync(discovery) {
    const c = this.config;
    const challenge = await sha256(this.codeVerifier);
    const q = new URLSearchParams({
      client_id: c.clientId || "",
      redirect_uri: c.redirectUri || "",
      response_type: c.responseType || "code",
      scope: (c.scopes || []).join(" "),
      state: this.state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...(c.extraParams || {}),
    });
    return discovery.authorizationEndpoint + "?" + q.toString();
  }

  async promptAsync(discovery) {
    const url = await this.makeAuthUrlAsync(discovery);
    const r = await WB.openAuthSessionAsync(url, this.config.redirectUri);
    if (r.type !== "success") return { type: r.type };
    const u = new URL(r.url);
    const params = Object.fromEntries(u.searchParams.entries());
    if (params.state && params.state !== this.state)
      return { type: "error", error: { message: "state mismatch" } };
    return { type: "success", params, url: r.url, authentication: null };
  }
}

async function tokenRequest(body, endpoint, what) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const j = await res.json();
  if (!res.ok)
    throw new Error("expo-auth-session " + what + " failed: " + JSON.stringify(j));
  return {
    accessToken: j.access_token,
    refreshToken: j.refresh_token,
    idToken: j.id_token,
    expiresIn: j.expires_in,
    issuedAt: Date.now(),
    scope: j.scope,
    tokenType: j.token_type,
  };
}

async function exchangeCodeAsync(cfg, discovery) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: cfg.code || "",
    redirect_uri: cfg.redirectUri || "",
    client_id: cfg.clientId || "",
    code_verifier: cfg.codeVerifier || "",
    ...(cfg.extraParams || {}),
  });
  return tokenRequest(body, discovery.tokenEndpoint, "token exchange");
}

async function refreshAsync(cfg, discovery) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: cfg.refreshToken || "",
    client_id: cfg.clientId || "",
    ...(cfg.extraParams || {}),
  });
  return tokenRequest(body, discovery.tokenEndpoint, "token refresh");
}

async function revokeAsync(cfg, discovery) {
  if (!discovery || !discovery.revocationEndpoint)
    throw unsupportedError(
      "expo-auth-session.revokeAsync() (discovery document has no revocation endpoint)",
    );
  const body = new URLSearchParams({
    token: cfg.token || "",
    client_id: cfg.clientId || "",
    ...(cfg.extraParams || {}),
  });
  const res = await fetch(discovery.revocationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      "expo-auth-session token revocation failed: HTTP " +
        res.status +
        (text ? " " + text.slice(0, 200) : ""),
    );
  }
  return true;
}

async function fetchDiscoveryAsync(url) {
  const r = await fetch(
    String(url).replace(/\/$/, "") + "/.well-known/openid-configuration",
  );
  if (!r.ok)
    throw new Error(
      "expo-auth-session discovery failed: HTTP " + r.status + " for " + url,
    );
  const j = await r.json();
  return {
    authorizationEndpoint: j.authorization_endpoint,
    tokenEndpoint: j.token_endpoint,
    revocationEndpoint: j.revocation_endpoint,
    userInfoEndpoint: j.userinfo_endpoint,
    endSessionEndpoint: j.end_session_endpoint,
  };
}

function makeRedirectUri(o) {
  const S = typeof Sevyn !== "undefined" ? Sevyn : null;
  const scheme = (o && o.scheme) || (S && S.appId) || "sevynos";
  return scheme + "://" + ((o && o.path) || "auth");
}

// One AuthRequest per distinct config: recreating it every render
// minted a fresh PKCE verifier/state per render, so the verifier the
// caller stored never matched the one promptAsync used.
function useAuthRequest(cfg, discovery) {
  const React = require("react");
  const key = JSON.stringify(cfg || {});
  const ref = React.useRef(null);
  if (!ref.current || ref.current.key !== key)
    ref.current = { key, request: new AuthRequest(cfg || {}) };
  const request = ref.current.request;
  return [request, null, () => request.promptAsync(discovery)];
}

function useAutoDiscovery(url) {
  const React = require("react");
  const [discovery, setDiscovery] = React.useState(null);
  React.useEffect(() => {
    let live = true;
    fetchDiscoveryAsync(url)
      .then((d) => {
        if (live) setDiscovery(d);
      })
      .catch((e) => {
        // Loud, not swallowed: a null discovery with no explanation
        // reads as "still loading" forever.
        warnUnsupported(
          "expo-auth-session.useAutoDiscovery() discovery fetch failed: " +
            (e && e.message ? e.message : String(e)),
        );
        if (typeof console !== "undefined" && console.error) console.error(e);
      });
    return () => {
      live = false;
    };
  }, [url]);
  return discovery;
}

module.exports = {
  AuthRequest,
  exchangeCodeAsync,
  refreshAsync,
  revokeAsync,
  fetchDiscoveryAsync,
  makeRedirectUri,
  useAuthRequest,
  useAutoDiscovery,
  ResponseType: { Code: "code", Token: "token", IdToken: "id_token" },
};
