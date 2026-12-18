# Trusted Store keys

Public keys (32 raw Ed25519 bytes, `<keyId>.pub` where keyId is the
first 16 hex chars of sha256(key)) staged into the image at
`/usr/share/sevyn/trusted-keys/` by `build-genesis-image.sh`, in
addition to the fresh per-image key that signs the in-image stock
bundles.

- `42c6381447098793.pub` — persistent official SevynOS Store signing
  key (fingerprint
  `42c6381447098793dbfb53afe2dca05525b454485e07dc095d8ba16eae5de531`).
  Store-published official bundles (Settings, Store, Tokrah, …) are
  signed with this key; without it in the image the loader refuses
  them as replacements for system apps. The private key lives only
  on the Store publish backend (KVM, 0600) — never in this repo.
