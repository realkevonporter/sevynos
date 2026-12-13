# W7 Wave E — expo stub audit (2026-12-12)

Every `v2/tokrah/shim/stub-expo-*.js` (34 files) vs Fabric/host capability.

## Already real (pre-Wave E)

audio (audiod), video (videod), file-system (per-app dirs), secure-store
(sealed AES-GCM), clipboard (host TurboModule), linear-gradient (host
painter), font (host registry), image/image-fabric (RN Image + AVIF→WebP
rewrite), crypto randomUUID/randomBytes.

## Made real in Wave E

- **linking** — openURL http(s) opens Sevyn Browser (`sevyn browser open`),
  canOpenURL truthful, unknown schemes reject honestly.
- **web-browser** — openBrowserAsync really opens; auth session dismiss
  (no in-app auth surface).
- **sharing** — copies to host clipboard; isAvailable reflects host.
- **notifications** — local scheduled notifications fire listeners/handler
  while app runs, badge tracked, permissions granted. Push: no service,
  tokens empty (honest). Does not survive exit (no notify daemon verb).
- **media-library** — getAssetsAsync lists /data/photos + /data/camera via
  `sevyn files list`, paginated; permissions granted. Albums/write/delete
  still no-op.
- **crypto** — digestStringAsync real via crypto.subtle (hex/base64).
- **symbols** — common SF names render glyphs, not the name text.

## Honest stubs — no host service exists

background-task, task-manager (no background scheduler), blur/glass-effect
(Genesis backdrop-blur exists; no RN prop surface yet), constants/device
(static identity, correct), document-picker/image-picker (no picker UI —
always cancel; media-library listing is the data path), haptics (no
hardware), iap (no store payments — excluded), keep-awake (no idle-inhibit
verb), location (no GPS; denied + null-island guard), screen-capture
(prevent unsupported), splash-screen/status-bar (desktop: correct no-ops),
tracking-transparency (no ATT; denied), ui (SwiftUI → plain views),
widgets (no widget extension).

## Remaining unlocks (future host work)

Picker UI (document/image), notify daemon verb (persistent notifications),
idle-inhibit, backdrop-blur RN prop, GPS/location service, share sheet.
