// SevynOS — expo-image, real rendering on both render paths.
//
// Wave B parity (RN-GAP-AUDIT-20261230 §5): remote/data/file URIs
// used to render a grey placeholder rect on the default
// (reconciler/esbuild) path and prefetch/clear*/loadAsync resolved
// success without doing anything. That was a silent fake. Now this
// adapter delegates every source to the RN Image component, which
// is real in both modes:
//   * reconciler: react-native.js SevynImage fetches http(s)/data:
//     (headers honoured), writes the disk image cache, probes via
//     Sevyn.imageInfo (host decode incl. AVIF), paints the cached
//     file, and fires real onLoadStart/onProgress/onLoad/onError.
//   * Fabric: the vendored RN Image renders through the host
//     ImageManager (same cache-dir contract).
// Bare "react-native" resolves per-mode (vendored in Fabric, the
// shim in reconciler mode), so one adapter stays correct in both;
// stub-expo-image-fabric.js is the older Fabric-only copy Tokrah's
// metro config still points at.
//
// Real here:
//   * source: string | number (Metro asset) | {uri, headers} |
//     ImageRef from loadAsync | sevyn-app://documents|cache URI
//     (read byte-exact through expo-file-system, handed to RN
//     Image as a data: URI) | {blurhash}/{thumbhash} (DC average
//     colour only — full hash decode is a named limit, warned).
//     AVIF originals fall back to WebP siblings on error
//     (image-source candidates), like the Fabric adapter.
//   * contentFit cover/contain/fill/none -> RN resizeMode;
//     scale-down and contentPosition use exact object-fit
//     geometry (wrapper View + sized/offset inner Image) once
//     onLayout + onLoad report box and natural sizes; before
//     that, centred fit is the interim paint.
//   * placeholder: colour / blurhash DC colour / image source
//     behind the image until load. transition: opacity cross-fade
//     on load. recyclingKey/source change resets load state.
//   * cachePolicy: none -> source.cache "reload" (bypasses both
//     cache levels in SevynImage); memory/disk/memory-disk ->
//     "force-cache" (memory-then-disk; per-level separation is
//     not available from the host and is warned once, not faked).
//   * events translated to expo shapes: onLoadStart(),
//     onProgress({loaded,total}), onLoad({source:{width,height,
//     url,mediaType},cacheType}), onError({error}). A nativeEvent
//     mirror rides along for RN-shaped callers.
//   * prefetch(): real fetch+decode+cache via RN Image.prefetch
//     (SevynImage.prefetch) / getSize; resolves true only after
//     that work succeeds, false when a source fails to load, and
//     rejects ERR_SEVYNOS_UNSUPPORTED when no host image surface
//     exists or cachePolicy "none" asks for an uncached prefetch
//     the host cannot express.
//   * loadAsync(): real load; resolves an ImageRef-shaped
//     {uri,width,height,mediaType,scale} that this component can
//     render back; rejects with the real load error.
//   * clearMemoryCache()/clearDiskCache(): the host exposes no
//     cache-clear verb and SevynImage's memory cache is not
//     reachable from here, so both resolve false and warn loudly
//     instead of fake-succeeding. (Deleting the disk cache dir
//     via the CLI while the memory cache still points into it
//     would break later renders, so that is not done either.)
// Named limits (warned once, never silent): priority (host fetch
// has no priority queue), source.cacheKey (cache key is
// uri+headers), blurRadius passes through to RN Image (host
// painter may not blur), allowDownscaling/autoplay/decodeFormat/
// enableLiveTextInteraction and other expo-only props are not
// implemented. generateBlurhashAsync/generateThumbhashAsync
// reject ERR_SEVYNOS_UNSUPPORTED (no encoder on host).
"use strict";
const React = require("react");
const { Image, View } = require("react-native");
const { candidatesFor, normalizeSource } = require("./image-source");
const { unsupportedError, warnUnsupported } = require("./unsupported");

const CONTENT_FIT_TO_RESIZE_MODE = {
  cover: "cover",
  contain: "contain",
  fill: "stretch",
  none: "center",
  "scale-down": "contain",
};

const warnedOnce = new Set();
function warnOnce(what) {
  if (warnedOnce.has(what)) return;
  warnedOnce.add(what);
  if (typeof console !== "undefined" && console.warn)
    console.warn("[SevynOS expo-image] " + what);
}

function cacheFor(cachePolicy) {
  if (cachePolicy === undefined || cachePolicy === null) return undefined;
  if (cachePolicy === "none") return "reload";
  if (cachePolicy === "memory-disk") return "force-cache";
  if (cachePolicy === "memory" || cachePolicy === "disk") {
    warnOnce(
      "cachePolicy " +
        JSON.stringify(cachePolicy) +
        " cannot be separated from the other cache level on SevynOS; " +
        "using memory-then-disk (force-cache).",
    );
    return "force-cache";
  }
  warnOnce("unknown cachePolicy " + JSON.stringify(cachePolicy) + " ignored.");
  return undefined;
}
function withCache(source, cachePolicy) {
  const cache = cacheFor(cachePolicy);
  if (!cache || !source || typeof source !== "object") return source;
  if (Array.isArray(source)) return source.map((s) => withCache(s, cachePolicy));
  return { ...source, cache };
}

// contentPosition -> {x, y} fractions (object-position semantics).
function positionOf(contentPosition) {
  let x = 0.5,
    y = 0.5;
  if (!contentPosition) return { x, y };
  const coord = (tok) => {
    if (tok === "left" || tok === "top") return 0;
    if (tok === "right" || tok === "bottom") return 1;
    if (tok === "center") return 0.5;
    if (typeof tok === "string" && tok.endsWith("%")) return parseFloat(tok) / 100;
    if (typeof tok === "number") return tok;
    return 0.5;
  };
  if (typeof contentPosition === "string") {
    const toks = contentPosition.trim().toLowerCase().split(/\s+/);
    if (toks[0] === "top" || toks[0] === "bottom") {
      y = coord(toks[0]);
      if (toks[1]) x = coord(toks[1]);
    } else {
      x = coord(toks[0]);
      if (toks[1]) y = coord(toks[1]);
    }
  } else if (typeof contentPosition === "object") {
    if (contentPosition.left !== undefined) x = coord(contentPosition.left);
    else if (contentPosition.right !== undefined) x = 1 - coord(contentPosition.right);
    if (contentPosition.top !== undefined) y = coord(contentPosition.top);
    else if (contentPosition.bottom !== undefined) y = 1 - coord(contentPosition.bottom);
  }
  return {
    x: Math.max(0, Math.min(1, x)),
    y: Math.max(0, Math.min(1, y)),
  };
}

// Object-fit geometry (mirrors resolveImageFit in host common.h).
function fitRect(boxW, boxH, natW, natH, contentFit, pos) {
  if (!boxW || !boxH || !natW || !natH) return null;
  if (contentFit === "fill") return { left: 0, top: 0, width: boxW, height: boxH };
  if (contentFit === "none")
    return {
      left: (boxW - natW) * pos.x,
      top: (boxH - natH) * pos.y,
      width: natW,
      height: natH,
    };
  const scaleCover = Math.max(boxW / natW, boxH / natH);
  const scaleContain = Math.min(boxW / natW, boxH / natH);
  let scale = scaleCover;
  if (contentFit === "contain") scale = scaleContain;
  else if (contentFit === "scale-down") scale = Math.min(1, scaleContain);
  const width = natW * scale,
    height = natH * scale;
  return {
    left: (boxW - width) * pos.x,
    top: (boxH - height) * pos.y,
    width,
    height,
  };
}

const B83 =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";
function blurhashDcColor(hash) {
  // Blurhash layout: [size][quant][DC 4 chars][AC...]; DC is an
  // sRGB colour encoded base83. Paint that average colour.
  if (typeof hash !== "string" || hash.length < 6) return null;
  let dc = 0;
  for (let i = 2; i < 6; i++) {
    const v = B83.indexOf(hash[i]);
    if (v < 0) return null;
    dc = dc * 83 + v;
  }
  const r = (dc >> 16) & 255,
    g = (dc >> 8) & 255,
    b = dc & 255;
  return `rgb(${r},${g},${b})`;
}
function placeholderOf(placeholder) {
  if (!placeholder) return null;
  if (Array.isArray(placeholder)) return placeholderOf(placeholder[0]);
  if (typeof placeholder === "number") return { source: placeholder };
  if (typeof placeholder === "string") {
    if (/^(#|rgb|hsl)/.test(placeholder)) return { color: placeholder };
    if (/^(https?|data|file|sevyn-app):/i.test(placeholder))
      return { source: { uri: placeholder } };
    const dc = blurhashDcColor(placeholder);
    return dc ? { color: dc } : { source: { uri: placeholder } };
  }
  if (typeof placeholder === "object") {
    if (placeholder.blurhash) {
      const dc = blurhashDcColor(placeholder.blurhash);
      return dc ? { color: dc } : null;
    }
    if (placeholder.thumbhash) {
      warnOnce(
        "thumbhash placeholder decode is not implemented; no placeholder painted.",
      );
      return null;
    }
    if (placeholder.uri) return { source: placeholder };
  }
  return null;
}

const MIME_BY_EXT = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  svg: "image/svg+xml",
};
function mediaTypeOf(uri) {
  if (typeof uri !== "string") return null;
  if (uri.startsWith("data:")) {
    const semi = uri.indexOf(";");
    const comma = uri.indexOf(",");
    const end = semi === -1 ? comma : semi;
    return end > 5 ? uri.slice(5, end) : null;
  }
  const clean = uri.split(/[?#]/)[0];
  const dot = clean.lastIndexOf(".");
  if (dot === -1) return null;
  return MIME_BY_EXT[clean.slice(dot + 1).toLowerCase()] || null;
}

// sevyn-app://documents|cache/... files live behind the
// expo-file-system text API (base64 envelope for binary), so the
// paintable form is a data: URI built from the exact bytes.
function resolveAppUri(uri) {
  const FS = require("./stub-expo-file-system");
  return FS.readAsStringAsync(uri, { encoding: "base64" }).then((b64) => {
    const mime = mediaTypeOf(uri) || "application/octet-stream";
    return "data:" + mime + ";base64," + b64;
  });
}

// Normalize an expo-image source into {rnSource, uri, headers,
// candidates, hashColor}. rnSource is what RN Image receives for
// candidate `attempt` (AVIF fallback ladder).
function sourceInfo(source, attempt) {
  if (source == null) return null;
  if (Array.isArray(source)) {
    // expo-image source is a single source; arrays appear in
    // placeholder. Take the first entry rather than dropping all.
    return source.length ? sourceInfo(source[0], attempt) : null;
  }
  if (typeof source === "number")
    return { rnSource: source, uri: null, headers: undefined, candidates: [] };
  if (typeof source === "object" && !source.uri) {
    if (source.blurhash) {
      warnOnce(
        "blurhash source paints its DC average colour only; full blurhash decode is not implemented.",
      );
      return { rnSource: null, uri: null, hashColor: blurhashDcColor(source.blurhash) };
    }
    if (source.thumbhash) {
      warnOnce("thumbhash source decode is not implemented; nothing painted.");
      return { rnSource: null, uri: null, hashColor: null, unsupportedHash: true };
    }
    return null;
  }
  const normalized = normalizeSource(source, attempt || 0);
  const uri =
    typeof normalized === "string"
      ? normalized
      : normalized && typeof normalized.uri === "string"
        ? normalized.uri
        : null;
  if (source && typeof source === "object" && source.cacheKey !== undefined)
    warnOnce(
      "source.cacheKey is not honoured; the SevynOS image cache key is uri+headers.",
    );
  return {
    rnSource: typeof normalized === "string" ? { uri: normalized } : normalized,
    uri,
    headers:
      normalized && typeof normalized === "object" ? normalized.headers : undefined,
    candidates: candidatesFor(source),
  };
}

const UNSUPPORTED_PROPS = [
  "allowDownscaling",
  "autoplay",
  "decodeFormat",
  "enableLiveTextInteraction",
  "enforceEarlyResizing",
];

function ExpoImage(props) {
  const p = props || {};
  const {
    contentFit,
    contentPosition,
    transition,
    cachePolicy,
    placeholder,
    placeholderContentFit,
    recyclingKey,
    priority,
    children,
    ...rest
  } = p;
  if (priority !== undefined && priority !== "normal")
    warnOnce("priority is ignored; the host image fetch has no priority queue.");
  for (const name of UNSUPPORTED_PROPS)
    if (p[name] !== undefined)
      warnOnce("prop " + name + " is not implemented on SevynOS; it is ignored.");

  const baseInfo = sourceInfo(rest.source, 0);
  const sourceKey =
    (baseInfo
      ? baseInfo.uri || String(baseInfo.rnSource) || baseInfo.hashColor || ""
      : "") +
    "#" +
    (recyclingKey || "");
  const [attemptState, setAttempt] = React.useState(0);
  const [seenKey, setSeenKey] = React.useState(sourceKey);
  const [loadedState, setLoaded] = React.useState(false);
  const [naturalState, setNatural] = React.useState(null);
  const [box, setBox] = React.useState(null);
  const [fade, setFade] = React.useState(1);
  const [appUriState, setAppUri] = React.useState(null);
  const [placeholderUriState, setPlaceholderUri] = React.useState(null);
  const startedRef = React.useRef(null);
  // Derived reset on source/recyclingKey change (no render-phase
  // setState: the reconciler renderer is not full React).
  const stale = seenKey !== sourceKey;
  const attempt = stale ? 0 : attemptState;
  const loaded = stale ? false : loadedState;
  const natural = stale ? null : naturalState;
  const appUri = stale ? null : appUriState;
  const markSeen = () => {
    if (stale) setSeenKey(sourceKey);
  };

  const info = sourceInfo(rest.source, attempt);
  const uri = info ? info.uri : null;
  const isAppUri = typeof uri === "string" && uri.startsWith("sevyn-app://");

  React.useEffect(() => {
    if (!isAppUri) return undefined;
    let cancelled = false;
    resolveAppUri(uri).then(
      (dataUri) => {
        if (!cancelled) {
          setSeenKey(sourceKey);
          setAppUri(dataUri);
        }
      },
      (e) => {
        if (cancelled) return;
        const message = String((e && e.message) || e);
        if (typeof rest.onError === "function")
          rest.onError({ error: message, nativeEvent: { error: message } });
        if (typeof rest.onLoadEnd === "function") rest.onLoadEnd();
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uri, sourceKey]);

  const placeholderInfo = placeholderOf(placeholder);
  const placeholderRawUri =
    placeholderInfo &&
    placeholderInfo.source &&
    typeof placeholderInfo.source === "object"
      ? placeholderInfo.source.uri
      : null;
  React.useEffect(() => {
    if (!placeholderRawUri || !placeholderRawUri.startsWith("sevyn-app://"))
      return undefined;
    let cancelled = false;
    resolveAppUri(placeholderRawUri).then(
      (dataUri) => {
        if (!cancelled) setPlaceholderUri(dataUri);
      },
      (e) => warnOnce("placeholder failed to load: " + String((e && e.message) || e)),
    );
    return () => {
      cancelled = true;
    };
  }, [placeholderRawUri]);

  const transitionMs =
    typeof transition === "number"
      ? transition
      : transition && typeof transition.duration === "number"
        ? transition.duration
        : 0;
  React.useEffect(() => {
    if (!loaded || !transitionMs) {
      setFade(loaded || !transitionMs ? 1 : 0);
      return undefined;
    }
    const start = Date.now();
    setFade(0);
    const timer = setInterval(() => {
      const t = Math.min(1, (Date.now() - start) / transitionMs);
      setFade(t);
      if (t >= 1) clearInterval(timer);
    }, 16);
    return () => clearInterval(timer);
  }, [loaded, transitionMs, sourceKey]);

  const pos = positionOf(contentPosition);
  const needsWrapper =
    contentPosition !== undefined ||
    transition !== undefined ||
    placeholder !== undefined ||
    contentFit === "scale-down" ||
    children !== undefined ||
    !info ||
    !info.rnSource;
  const resizeMode =
    (contentFit && CONTENT_FIT_TO_RESIZE_MODE[contentFit]) || rest.resizeMode;
  if (contentFit !== undefined && !CONTENT_FIT_TO_RESIZE_MODE[contentFit])
    warnOnce("unknown contentFit " + JSON.stringify(contentFit) + " ignored.");

  const callerOnError = rest.onError;
  const callerOnLoad = rest.onLoad;
  const callerOnLoadStart = rest.onLoadStart;
  const callerOnProgress = rest.onProgress;
  const callerOnLoadEnd = rest.onLoadEnd;
  const candidates = info ? info.candidates || [] : [];
  const onError = (event) => {
    if (attempt + 1 < candidates.length) {
      markSeen();
      setAttempt(attempt + 1);
      return;
    }
    const message =
      (event && event.nativeEvent && event.nativeEvent.error) ||
      (event && event.error) ||
      "image failed to load";
    if (typeof callerOnError === "function")
      callerOnError({
        error: String(message),
        nativeEvent: { error: String(message) },
      });
    if (typeof callerOnLoadEnd === "function") callerOnLoadEnd();
  };
  const onLoad = (event) => {
    const src = event && event.nativeEvent && event.nativeEvent.source;
    markSeen();
    if (src && src.width && src.height)
      setNatural({ width: src.width, height: src.height });
    setLoaded(true);
    if (typeof callerOnLoad === "function")
      callerOnLoad({
        source: {
          width: (src && src.width) || 0,
          height: (src && src.height) || 0,
          url: uri,
          mediaType: mediaTypeOf(uri),
        },
        cacheType: "unknown",
        nativeEvent: {
          source: {
            uri,
            width: (src && src.width) || 0,
            height: (src && src.height) || 0,
          },
        },
      });
    if (typeof callerOnLoadEnd === "function") callerOnLoadEnd();
  };
  const onLoadStart = () => {
    if (startedRef.current === sourceKey) return;
    startedRef.current = sourceKey;
    if (typeof callerOnLoadStart === "function") callerOnLoadStart();
  };
  const onProgress = (event) => {
    const ne = (event && event.nativeEvent) || {};
    if (typeof callerOnProgress === "function")
      callerOnProgress({
        loaded: ne.loaded || 0,
        total: ne.total || 0,
        nativeEvent: { loaded: ne.loaded || 0, total: ne.total || 0 },
      });
  };

  // The source RN Image actually receives. sevyn-app:// waits for
  // its data: URI; until then only the placeholder paints.
  let rnSource = info ? withCache(info.rnSource, cachePolicy) : null;
  if (isAppUri)
    rnSource = appUri
      ? withCache({ uri: appUri, headers: info.headers }, cachePolicy)
      : null;

  const { source: _source, style, onLayout, tintColor, ...imageRest } = rest;
  delete imageRest.onError;
  delete imageRest.onLoad;
  delete imageRest.onLoadStart;
  delete imageRest.onProgress;
  delete imageRest.onLoadEnd;
  for (const name of UNSUPPORTED_PROPS) delete imageRest[name];
  const tintStyle = tintColor !== undefined ? { tintColor } : null;

  if (!needsWrapper && rnSource) {
    const imageProps = {
      ...imageRest,
      source: rnSource,
      style: tintStyle ? [style, tintStyle] : style,
      onError,
      onLoad,
      onLoadStart,
      onProgress,
    };
    if (resizeMode !== undefined) imageProps.resizeMode = resizeMode;
    if (onLayout !== undefined) imageProps.onLayout = onLayout;
    return React.createElement(Image, imageProps);
  }

  const rect =
    box && natural
      ? fitRect(
          box.width,
          box.height,
          natural.width,
          natural.height,
          contentFit || "cover",
          pos,
        )
      : null;
  const ph = !loaded ? placeholderOf(placeholder) : null;
  const hashColor = info && info.hashColor ? info.hashColor : null;
  const innerStyle = rect
    ? {
        position: "absolute",
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        opacity: fade,
      }
    : {
        position: "absolute",
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        opacity: transitionMs && !loaded ? 0 : fade,
      };
  return React.createElement(
    View,
    {
      style: [{ overflow: "hidden" }, style],
      onLayout: (event) => {
        const layout = event && event.nativeEvent && event.nativeEvent.layout;
        if (layout) setBox({ width: layout.width, height: layout.height });
        if (typeof onLayout === "function") onLayout(event);
      },
      accessibilityLabel: rest.accessibilityLabel,
      accessible: rest.accessible,
      testID: rest.testID,
    },
    hashColor
      ? React.createElement(View, {
          key: "hash",
          style: {
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            backgroundColor: hashColor,
          },
        })
      : null,
    ph && ph.color
      ? React.createElement(View, {
          key: "ph",
          style: {
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            backgroundColor: ph.color,
          },
        })
      : ph &&
          ph.source &&
          !(
            placeholderRawUri &&
            placeholderRawUri.startsWith("sevyn-app://") &&
            !placeholderUriState
          )
        ? React.createElement(Image, {
            key: "ph",
            source:
              placeholderRawUri && placeholderRawUri.startsWith("sevyn-app://")
                ? { uri: placeholderUriState }
                : ph.source,
            resizeMode: CONTENT_FIT_TO_RESIZE_MODE[placeholderContentFit] || "cover",
            style: {
              position: "absolute",
              left: 0,
              top: 0,
              right: 0,
              bottom: 0,
            },
          })
        : null,
    rnSource
      ? React.createElement(Image, {
          ...imageRest,
          key: "img",
          source: rnSource,
          onError,
          onLoad,
          onLoadStart,
          onProgress,
          resizeMode: rect ? "stretch" : resizeMode,
          style: tintStyle ? [innerStyle, tintStyle] : innerStyle,
        })
      : null,
    children !== undefined ? children : null,
  );
}

// --- static API -------------------------------------------------

// Resolve a source to a URI RN Image can fetch/probe, or reject
// loud. Returns {uri, headers}.
function loadableUri(source) {
  const info = sourceInfo(source, 0);
  if (!info || (!info.uri && typeof info.rnSource !== "number"))
    return Promise.reject(unsupportedError("expo-image loading a source with no uri"));
  if (typeof info.rnSource === "number") {
    const resolved =
      typeof Image.resolveAssetSource === "function"
        ? Image.resolveAssetSource(info.rnSource)
        : null;
    if (!resolved || !resolved.uri || resolved.uri.startsWith("asset:"))
      return Promise.reject(
        unsupportedError(
          "expo-image loading numeric Metro asset " +
            info.rnSource +
            " (not in AssetRegistry)",
        ),
      );
    return Promise.resolve({ uri: resolved.uri, headers: resolved.headers });
  }
  if (info.uri.startsWith("sevyn-app://"))
    return resolveAppUri(info.uri).then((dataUri) => ({
      uri: dataUri,
      headers: info.headers,
      originalUri: info.uri,
    }));
  return Promise.resolve({ uri: info.uri, headers: info.headers });
}

function getSizeAsync(uri, headers) {
  return new Promise((resolve, reject) => {
    const done = (width, height) => resolve({ width, height });
    const fail = (e) =>
      reject(e instanceof Error ? e : new Error(String(e || "image load failed")));
    if (typeof Image.getSizeWithHeaders === "function")
      Image.getSizeWithHeaders(uri, headers, done, fail);
    else if (typeof Image.getSize === "function") Image.getSize(uri, done, fail);
    else reject(unsupportedError("expo-image load (RN Image.getSize unavailable)"));
  });
}

ExpoImage.prefetch = (sources, options) => {
  const cachePolicy =
    typeof options === "string" ? options : options && options.cachePolicy;
  if (cachePolicy === "none")
    return Promise.reject(
      unsupportedError(
        'expo-image prefetch with cachePolicy "none" (host prefetch always caches)',
      ),
    );
  if (cachePolicy !== undefined) cacheFor(cachePolicy); // warns on memory/disk split
  const list = Array.isArray(sources) ? sources : [sources];
  if (!list.length) return Promise.resolve(true);
  return Promise.all(
    list.map((source) =>
      loadableUri(source)
        .then(({ uri, headers }) => {
          if (typeof Image.prefetch === "function")
            return Promise.resolve(Image.prefetch(uri, headers)).then(
              (result) => result !== false,
            );
          // No prefetch verb: a real size probe still fetches,
          // decodes and caches through SevynImage.resolveImage.
          return getSizeAsync(uri, headers).then(() => true);
        })
        .then(
          (ok) => ok === true,
          (e) => {
            if (e && e.code === "ERR_SEVYNOS_UNSUPPORTED") throw e;
            return false; // expo prefetch reports failure as false
          },
        ),
    ),
  ).then((results) => results.every(Boolean));
};

ExpoImage.loadAsync = (source, _options) =>
  loadableUri(source).then(({ uri, headers, originalUri }) =>
    getSizeAsync(uri, headers).then(({ width, height }) => ({
      uri: originalUri || uri,
      width,
      height,
      mediaType: mediaTypeOf(originalUri || uri),
      scale: 1,
      __sevynImageRef: true,
    })),
  );

// No host cache-clear verb exists and SevynImage's memory cache
// is unreachable from this module: resolve false (expo's boolean
// contract) and warn, never fake a clear that did not happen.
ExpoImage.clearMemoryCache = () => {
  warnUnsupported("expo-image clearMemoryCache (no host cache-clear verb)");
  return Promise.resolve(false);
};
ExpoImage.clearDiskCache = () => {
  warnUnsupported("expo-image clearDiskCache (no host cache-clear verb)");
  return Promise.resolve(false);
};

function ImageBackground(props) {
  const p = props || {};
  const { children, style, imageStyle, ...rest } = p;
  return React.createElement(
    View,
    { style },
    React.createElement(ExpoImage, {
      ...rest,
      style: [{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }, imageStyle],
    }),
    children,
  );
}

function useImage(source, options, _deps) {
  const [ref, setRef] = React.useState(null);
  const key =
    typeof source === "string"
      ? source
      : source && typeof source === "object"
        ? source.uri || ""
        : String(source);
  React.useEffect(() => {
    let cancelled = false;
    ExpoImage.loadAsync(source, options).then(
      (loaded) => {
        if (!cancelled) setRef(loaded);
      },
      (e) => {
        if (cancelled) return;
        setRef(null);
        if (options && typeof options.onError === "function") options.onError(e);
        else warnOnce("useImage load failed: " + String((e && e.message) || e));
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return ref;
}

const generateBlurhashAsync = () =>
  Promise.reject(
    unsupportedError("expo-image generateBlurhashAsync (no blurhash encoder)"),
  );
const generateThumbhashAsync = () =>
  Promise.reject(
    unsupportedError("expo-image generateThumbhashAsync (no thumbhash encoder)"),
  );

ExpoImage.__test = { positionOf, fitRect, blurhashDcColor, cacheFor, sourceInfo };

module.exports = {
  Image: ExpoImage,
  ImageBackground,
  useImage,
  generateBlurhashAsync,
  generateThumbhashAsync,
  default: ExpoImage,
};

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
