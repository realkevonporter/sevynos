const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { View } = require("react-native");
// SevynOS M6 — react-native-google-mobile-ads stub. Ads never load.
function BannerAd(props) {
  return React.createElement(View, { style: props && props.style });
}
// Native ads never fill on SevynOS (no AdMob SDK): the request
// REJECTS with a no-fill error so Tokrah's .catch paths run (feed
// slot collapses, reel slot warns) instead of NativeAd being
// undefined and createForAdRequest throwing synchronously into the
// tab ErrorBoundary (GF65 Reels crash 2026-12-17). Never fabricate
// an ad creative.
function noFill() {
  const error = new Error("Ad failed to load: no-fill (SevynOS has no AdMob SDK)");
  error.code = "googleMobileAds/no-fill";
  return Promise.reject(error);
}
function NativeAdView(props) {
  return React.createElement(
    View,
    { style: props && props.style },
    props && props.children,
  );
}
function NativeAsset(props) {
  return React.createElement(React.Fragment, null, props && props.children);
}
function NativeMediaView(props) {
  return React.createElement(View, { style: props && props.style });
}
const makeAd = () => ({
  load: () => {},
  show: () => Promise.resolve(),
  addAdEventListener: () => ({ remove: () => {} }),
});
// The package's default export is a function returning the MobileAds
// singleton (ads.init calls MobileAds().setRequestConfiguration).
const MobileAds = () => ({
  setRequestConfiguration: () => Promise.resolve(),
  initialize: () => Promise.resolve(),
});
module.exports = {
  BannerAd,
  MobileAds,
  default: MobileAds,
  MaxAdContentRating: { G: "G", PG: "PG", T: "T", MA: "MA" },
  InterstitialAd: { createForAdRequest: () => makeAd() },
  RewardedAd: { createForAdRequest: () => makeAd() },
  RewardedInterstitialAd: { createForAdRequest: () => makeAd() },
  AppOpenAd: { createForAdRequest: () => makeAd() },
  NativeAd: { createForAdRequest: () => noFill() },
  NativeAdView,
  NativeAsset,
  NativeMediaView,
  NativeAdEventType: {
    IMPRESSION: "impression",
    CLICKED: "clicked",
    VIDEO_MUTED: "video_muted",
    VIDEO_UNMUTED: "video_unmuted",
    VIDEO_PAUSED: "video_paused",
    VIDEO_ENDED: "video_ended",
    VIDEO_PLAYED: "video_played",
  },
  NativeAssetType: {
    ICON: "icon",
    HEADLINE: "headline",
    BODY: "body",
    ADVERTISER: "advertiser",
    CALL_TO_ACTION: "callToAction",
    PRICE: "price",
    STAR_RATING: "starRating",
    STORE: "store",
    MEDIA: "media",
  },
  NativeMediaAspectRatio: {
    UNKNOWN: "unknown",
    ANY: "any",
    LANDSCAPE: "landscape",
    PORTRAIT: "portrait",
    SQUARE: "square",
  },
  NativeAdChoicesPlacement: {
    TOP_LEFT: "topLeft",
    TOP_RIGHT: "topRight",
    BOTTOM_LEFT: "bottomLeft",
    BOTTOM_RIGHT: "bottomRight",
  },
  RewardedAdEventType: {
    LOADED: "rewarded_loaded",
    EARNED_REWARD: "rewarded_earned_reward",
  },
  TestIds: {
    BANNER: "ca-app-pub-test/banner",
    INTERSTITIAL: "ca-app-pub-test/interstitial",
    REWARDED: "ca-app-pub-test/rewarded",
    NATIVE: "ca-app-pub-test/native",
    ADAPTIVE_BANNER: "ca-app-pub-test/adaptive-banner",
    REWARDED_INTERSTITIAL: "ca-app-pub-test/rewarded-interstitial",
    APP_OPEN: "ca-app-pub-test/app-open",
  },
  AdEventType: {
    LOADED: "loaded",
    ERROR: "error",
    OPENED: "opened",
    CLICKED: "clicked",
    CLOSED: "closed",
  },
  BannerAdSize: {
    BANNER: "BANNER",
    LARGE_BANNER: "LARGE_BANNER",
    MEDIUM_RECTANGLE: "MEDIUM_RECTANGLE",
    FULL_BANNER: "FULL_BANNER",
    LEADERBOARD: "LEADERBOARD",
    ANCHORED_ADAPTIVE_BANNER: "ANCHORED_ADAPTIVE_BANNER",
  },
};

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
