// SevynOS — expo-image adapter, Fabric mode only (S3 real-not-shims).
//
// In Fabric mode the real RN Image renders remote URIs through the
// host (fetch + decode incl. AVIF since S3), so expo-image
// delegates to it. The real expo-image package cannot be used: it
// needs a native ExpoImage module that does not exist on SevynOS.
//
// Real now (was dropped/ignored before S3):
//   * contentFit cover/contain/fill/none map to RN resizeMode
//     (host painter implements cover/contain/center/stretch);
//     scale-down is computed in the wrapper (contain, never
//     upscale) once natural + box sizes are known.
//   * contentPosition ("top left", "25% 75%", {top,left,...}):
//     wrapper View (overflow hidden) + inner Image sized/offset
//     by the exact object-fit geometry once onLayout + onLoad
//     report box and natural sizes. Before that, centred cover
//     is the interim paint (one frame class, then exact).
//   * transition (ms number or {duration, effect}): cross-fade
//     opacity ramp on load; recyclingKey/source change resets.
//   * placeholder: image source / colour / blurhash (blurhash
//     paints its DC average colour — full blurhash decode is the
//     named limit) behind the image until load.
//   * cachePolicy: none -> source.cache "reload" (host bypasses
//     both cache levels), memory/disk/memory-disk -> "force-cache"
//     (host serves memory-then-disk; per-level separation is the
//     named limit). prefetch honours it too.
//   * clearMemoryCache/clearDiskCache resolve false — the host
//     has no app-visible cache-clear verb, so they report
//     honestly instead of fake-succeeding (was Promise<true>).
// Named limits: priority is accepted and ignored (host fetch has
// no priority queue); blurRadius passes through to RN Image (host
// mount does not blur image ops yet).
const React = require("react");
const { Image, View } = require("react-native");
const { candidatesFor, normalizeSource } = require("./image-source");

const CONTENT_FIT_TO_RESIZE_MODE = {
  cover: "cover",
  contain: "contain",
  fill: "stretch",
  none: "center",
  "scale-down": "contain",
};

function cacheFor(cachePolicy) {
  if (cachePolicy === "none") return "reload";
  if (cachePolicy === "memory" || cachePolicy === "disk" || cachePolicy === "memory-disk")
    return "force-cache";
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
    // "top left" order: vertical keyword first.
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
  if (typeof placeholder === "string") {
    // Colour string or blurhash (no # / rgb prefix, base83 chars).
    if (/^(#|rgb|hsl)/.test(placeholder)) return { color: placeholder };
    const dc = blurhashDcColor(placeholder);
    return dc ? { color: dc } : { source: { uri: placeholder } };
  }
  if (typeof placeholder === "object") {
    if (placeholder.blurhash) {
      const dc = blurhashDcColor(placeholder.blurhash);
      return dc ? { color: dc } : null;
    }
    if (placeholder.uri) return { source: placeholder };
  }
  return null;
}

function ExpoImage(props) {
  const {
    contentFit,
    contentPosition,
    transition,
    cachePolicy,
    placeholder,
    placeholderContentFit,
    recyclingKey,
    priority,
    ...rest
  } = props || {};
  const candidates = candidatesFor(rest.source);
  const sourceKey = candidates.join("|") + "#" + (recyclingKey || "");
  const [attempt, setAttempt] = React.useState(0);
  const [seenKey, setSeenKey] = React.useState(sourceKey);
  const [loaded, setLoaded] = React.useState(false);
  const [natural, setNatural] = React.useState(null);
  const [box, setBox] = React.useState(null);
  const [fade, setFade] = React.useState(1);
  if (seenKey !== sourceKey) {
    setSeenKey(sourceKey);
    setAttempt(0);
    setLoaded(false);
    setNatural(null);
  }
  const pos = positionOf(contentPosition);
  const needsWrapper =
    contentPosition !== undefined ||
    transition !== undefined ||
    placeholder !== undefined ||
    contentFit === "scale-down";
  const resizeMode =
    (contentFit && CONTENT_FIT_TO_RESIZE_MODE[contentFit]) || rest.resizeMode;
  const source = withCache(normalizeSource(rest.source, attempt), cachePolicy);
  const callerOnError = rest.onError;
  const callerOnLoad = rest.onLoad;
  const onError = (event) => {
    if (attempt + 1 < candidates.length) {
      setAttempt(attempt + 1);
    } else if (typeof callerOnError === "function") {
      callerOnError(event);
    }
  };
  const transitionMs =
    typeof transition === "number"
      ? transition
      : transition && typeof transition.duration === "number"
        ? transition.duration
        : 0;
  const onLoad = (event) => {
    const src = event && event.nativeEvent && event.nativeEvent.source;
    if (src && src.width && src.height)
      setNatural({ width: src.width, height: src.height });
    setLoaded(true);
    if (typeof callerOnLoad === "function") callerOnLoad(event);
  };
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

  if (!needsWrapper) {
    const imageProps = { ...rest, source, onError, onLoad };
    if (resizeMode !== undefined) imageProps.resizeMode = resizeMode;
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
  const { style, onLayout, ...imageRest } = rest;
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
      testID: rest.testID,
    },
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
      : ph && ph.source
        ? React.createElement(Image, {
            key: "ph",
            source: ph.source,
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
    React.createElement(Image, {
      ...imageRest,
      key: "img",
      source,
      onError,
      onLoad,
      // Exact geometry sizes the inner image; stretch then maps
      // 1:1 onto the fit rect (aspect already resolved).
      resizeMode: rect ? "stretch" : resizeMode,
      style: innerStyle,
    }),
  );
}

ExpoImage.prefetch = (source, options) => {
  const cachePolicy =
    typeof options === "string" ? options : options && options.cachePolicy;
  const normalized = withCache(normalizeSource(source, 0), cachePolicy);
  return Promise.resolve(
    typeof Image.prefetch === "function" ? Image.prefetch(normalized) : true,
  ).then((result) => result !== false);
};
// No host cache-clear verb exists: report false honestly rather
// than resolving true for work that did not happen.
ExpoImage.clearMemoryCache = () => Promise.resolve(false);
ExpoImage.clearDiskCache = () => Promise.resolve(false);
ExpoImage.loadAsync = (source) =>
  ExpoImage.prefetch(source).then(() => normalizeSource(source, 0));
ExpoImage.__test = { positionOf, fitRect, blurhashDcColor, cacheFor };
module.exports = { Image: ExpoImage, default: ExpoImage };

Object.defineProperty(module.exports, "__esModule", { value: true });
