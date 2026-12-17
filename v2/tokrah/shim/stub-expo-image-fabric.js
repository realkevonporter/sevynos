// SevynOS W6 — expo-image stub, Fabric mode only.
//
// In Fabric mode the real RN Image renders remote URIs (B2 #413 —
// remote image fetch through the host), so expo-image delegates to it
// instead of rendering the M6 tinted placeholder. The real expo-image
// package cannot be used: it needs a native ExpoImage module that does
// not exist on SevynOS.
//
// Adapter: expo-image's `contentFit` maps onto RN Image's `resizeMode`
// (cover -> cover, contain -> contain, fill -> stretch, none -> center,
// scale-down -> contain — the closest RN mode; there is no scale-down
// in RN). `contentPosition` has no RN equivalent and is dropped.
// `transition`, `cachePolicy`, `priority`, `placeholder`, `recyclingKey`
// and the blurhash props are accepted and ignored — the host has no
// transition or cache-policy surface. All other props (source, style,
// onLoad, onError, onLoadStart, onLoadEnd, accessibilityLabel, …) pass
// through to the real Image unchanged, so Tokrah's feed avatars and
// post images render through the same path as a plain RN Image.
//
// Static methods: prefetch delegates to Image.prefetch (the host
// fetch + decode path); the cache-clearing methods are no-ops (the
// host's two-level image cache has no app-visible clear verb yet).
const React = require("react");
const { Image } = require("react-native");
const { candidatesFor, normalizeSource } = require("./image-source");

const CONTENT_FIT_TO_RESIZE_MODE = {
  cover: "cover",
  contain: "contain",
  fill: "stretch",
  none: "center",
  "scale-down": "contain",
};

function ExpoImage(props) {
  const { contentFit, contentPosition, ...rest } = props || {};
  // Bare-string sources and AVIF originals (host has no AVIF
  // decoder) normalize to a renderable RN source; on error, walk
  // the candidate list (WebP thumbnail -> variant -> original)
  // before surfacing the failure to the caller.
  const candidates = candidatesFor(rest.source);
  const sourceKey = candidates.join("|");
  const [attempt, setAttempt] = React.useState(0);
  const [seenKey, setSeenKey] = React.useState(sourceKey);
  if (seenKey !== sourceKey) {
    setSeenKey(sourceKey);
    setAttempt(0);
  }
  const resizeMode =
    (contentFit && CONTENT_FIT_TO_RESIZE_MODE[contentFit]) || rest.resizeMode;
  const imageProps = { ...rest, source: normalizeSource(rest.source, attempt) };
  if (resizeMode !== undefined) imageProps.resizeMode = resizeMode;
  const callerOnError = rest.onError;
  imageProps.onError = (event) => {
    if (attempt + 1 < candidates.length) {
      setAttempt(attempt + 1);
    } else if (typeof callerOnError === "function") {
      callerOnError(event);
    }
  };
  return React.createElement(Image, imageProps);
}

ExpoImage.prefetch = (source) =>
  // Wrap: vendored Image.prefetch can return undefined (native
  // method absent), and callers chain .then on the result.
  Promise.resolve(
    typeof Image.prefetch === "function"
      ? Image.prefetch(normalizeSource(source, 0))
      : true,
  ).then((result) => result !== false);
ExpoImage.clearMemoryCache = () => Promise.resolve(true);
ExpoImage.clearDiskCache = () => Promise.resolve(true);
ExpoImage.loadAsync = () => Promise.resolve();
module.exports = { Image: ExpoImage, default: ExpoImage };

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
