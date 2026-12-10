// SevynOS — expo-font. The host font registry auto-loads bundled
// fonts (assets/fonts/*.ttf in the .sevyn) at app startup, so
// loadAsync has nothing to fetch: it resolves immediately and every
// bundled family reports loaded. The real @expo/vector-icons
// createIconSet awaits loadAsync in componentDidMount and gates its
// first render on isLoaded — both must report loaded, or icons
// render as empty Text. (Previously this stub reported isLoaded
// false because the host painted with DejaVu only and the fonts
// never loaded; the registry now owns loading.)
module.exports = {
  loadAsync: () => Promise.resolve(),
  isLoaded: () => true,
  isLoading: () => false,
  useFonts: () => [true, null],
  FontDisplay: { AUTO: 0, BLOCK: 1, SWAP: 2, FALLBACK: 3, OPTIONAL: 4 },
};
