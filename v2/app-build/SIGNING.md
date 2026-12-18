# Signing .sevyn bundles (signature v2)

Every `.sevyn` bundle may carry an Ed25519 signature. Since signature
v2 the signature covers **the whole manifest and every file in the
bundle**, so nothing about a signed app — its permissions, its
system/native/shell-component claims, its name, its assets — can be
edited after signing without invalidating the signature.

(Signature v1 covered only `id`, `version` and `bundleHash`, which
left permissions and assets editable on a trusted-signed bundle. v1
is **rejected** by the loader: re-sign. Stock bundles are re-signed
by the image build, so this only affects bundles signed outside it.)

There is no separate `signature.json`: the signature lives in
`manifest.json`, in the `signature` field described below. Any
verifier written against an assumed `signature.json` sidecar must be
adapted to this format.

## For developers: keygen, sign, verify

```sh
sevyn app keygen                 # once: creates your developer key
sevyn app build ./my-app         # produces my-app.sevyn
sevyn app sign my-app.sevyn      # signs it in place
sevyn app verify my-app.sevyn    # loader-side check (signature=…)
```

- `sevyn app keygen [--key <path>]` creates an Ed25519 keypair. The
  key file defaults to `$SEVYN_DEV_KEY` or
  `~/.sevyn/developer-key.json`, is written mode `0600`, and keygen
  **refuses to overwrite** an existing key. It prints the `keyId`
  and `publicKey`.
- **Back the key file up, and never share it.** Your published app
  is bound to this key (see key continuity below): updates must be
  signed with the same key. Lose it and you cannot update your app
  under the same id — you'd have to publish under a new id.
- `sevyn app sign <bundle> [--key <path>] [--out <path>]` signs a
  bundle (in place unless `--out` is given). Signing an
  already-signed bundle replaces the signature — that's also how a
  v1 bundle is upgraded. The manifest is rewritten in canonical form
  (sorted keys); every other entry is preserved.
- `sevyn app verify <bundle>` is the loader's check; it prints
  `signature=none|self-signed|trusted` among its `key=value` lines.

Under the hood these run `sign-bundle.mjs` (this directory) under
the staged Node. Off-device you can run it directly:
`node sign-bundle.mjs keygen|sign|verify …` — it has no
dependencies.

The key file is JSON:

```json
{
  "version": 1,
  "algorithm": "ed25519",
  "keyId": "0123456789abcdef",
  "publicKey": "<base64, 32 raw bytes>",
  "privateKey": "<base64, PKCS#8 DER>"
}
```

## The format (byte-exact)

`manifest.json` carries:

```json
"signature": {
  "algorithm": "ed25519",
  "version": 2,
  "keyId": "0123456789abcdef",
  "publicKey": "<base64, 32 raw bytes>",
  "value": "<base64, 64-byte Ed25519 signature>",
  "files": {
    "app.hbc": "<sha256 hex>",
    "assets/icon.txt": "<sha256 hex>"
  }
}
```

- `keyId` is the first 16 hex characters of `sha256(publicKey)`
  (lowercase hex). A verifier must check it matches.
- `publicKey` and `value` are standard base64 (with padding).
- `files` maps **every regular file in the bundle except
  `manifest.json`** to the lowercase hex sha256 of its contents.
  Paths are relative, `/`-separated, with no empty, `.` or `..`
  components, no backslash, and no control characters (including
  newline); at most 512 bytes. Directory entries carry no bytes and
  are not listed. The extracted bundle's file set and hashes must
  **exactly equal** `files` — an added, removed, or modified file
  refuses the bundle. A signed bundle may not contain symlinks or
  special files (fifo/device/socket): their contents aren't covered
  by the hashes.
- The signed bytes are exactly:

  ```
  "sevyn-bundle-v2\n"
  + canonicalJSON(manifest without the "signature" field)
  + "\n"
  + for each file, sorted by path: "<path>\n<sha256hex>\n"
  ```

  Path sorting is by UTF-8 bytes (equivalently, by code point).
  `manifest.json` itself is excluded from `files` because it carries
  the signature; the canonical manifest covers every other field,
  including fields this version of the loader doesn't know about,
  so future manifest fields are signed too. Tampering with `files`
  changes the signed bytes, so the map itself is authenticated by
  the signature.

### Canonical JSON

`canonicalJSON` of a JSON value is:

- objects: keys sorted recursively by UTF-8 byte order, emitted as
  `{"key":value,...}` with no whitespace. Duplicate keys in the
  input are an error.
- arrays: `[value,...]`, order preserved, no whitespace.
- strings: escaped exactly as JavaScript's `JSON.stringify` escapes
  them (`\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, other control
  characters as `\u00xx` with lowercase hex; everything else,
  including non-ASCII, emitted raw as UTF-8). Input `\uXXXX`
  escapes are decoded first, so `"\u00e9"` and `"é"` canonicalize
  identically. A lone surrogate or `\u0000` in the input becomes
  U+FFFD.
- numbers: the **verbatim lexeme** from the input — `1.0` stays
  `1.0`, `1e2` stays `1e2`, a 30-digit integer keeps every digit.
  (This is why verifiers must not round-trip numbers through a
  float; parse preserving lexemes, as `sign-bundle.mjs` does.)
  Numbers must be valid JSON numbers.
- `true`, `false`, `null` as themselves.

The manifest must be valid UTF-8.

### Verifying (what the loader does, and the publish backend must)

1. Read the zip. Reject duplicate entry names, unsafe paths
   (absolute, `..`, backslash, control characters), and entries
   whose unix file type is a symlink or special file.
2. Parse `manifest.json` (duplicate keys are an error). If there is
   no `signature`, the bundle is unsigned. If `signature.version`
   is missing or `1`, reject: _signature version 1 no longer
   accepted, re-sign_. Only version `2` with
   `algorithm: "ed25519"` is accepted.
3. Check `keyId` is 16 lowercase hex chars and equals
   `sha256(publicKey)[0:16]`; `publicKey` decodes to 32 bytes,
   `value` to 64.
4. Validate `signature.files` (paths per the rules above, values 64
   lowercase hex chars), then require the bundle's actual file set
   (every regular file except `manifest.json`) and hashes to match
   it exactly.
5. Build the signed bytes as above and verify the Ed25519
   signature.
6. Separately, `bundleHash` must equal the sha256 of `app.hbc`
   (it is inside the signed manifest, but the loader also checks it
   against the bytecode directly).

Reference implementations: `sign-bundle.mjs` (Node, this
directory), `v2/loader/sevyn-loader.c` +
`json_canonical_excluding` in `v2/loader/json.c` (C), and
`sign_bundle` in `v2/apps/make-bundles.py` (Python, stock bundles).
`test-sign-bundle.mjs` cross-verifies Node-signed bundles with the
compiled loader.

Loader limits: at most 20,000 files, nesting depth 32, path length
512 bytes.

## Trust: badges, system apps, shell components

A valid signature says _who_ signed, not that SevynOS endorses it:

- **trusted** — the signing key is in the image's trusted-keys dir
  (`/usr/share/sevyn/trusted-keys/<keyId>.pub`, 32 raw bytes). Only
  official stock bundles are trusted; this is the only signature
  that may carry an official/verified badge.
- **self-signed** — a valid signature by any other key. The app
  installs as a normal app, with a note. This is what developer
  keys produce; the badge (if any) is "signed by key `<keyId>`",
  never "official".
- **none** — unsigned. Still installs as a normal app (openness is
  locked: signing is never required for a regular app).

Unchanged rules that build on this:

- `system: true`, replacing an installed system app, and
  `native: true` each require a **trusted** signature.
- `kind: "shell-component"` requires a valid signature
  (self-signed allowed); the lock slot is never replaceable.
- `protected: true` is honoured only for trusted system apps.

## Key continuity

Once an app is installed signed, its id is bound to that key
(the registry records `signatureKeyId`):

| installed         | replacement                   | result                                 |
| ----------------- | ----------------------------- | -------------------------------------- |
| unsigned          | unsigned / signed             | allowed (signed binds the key)         |
| signed with key K | signed with key K             | allowed                                |
| signed with key K | signed with a different key   | **refused** (`key continuity`, exit 3) |
| signed with key K | unsigned                      | **refused**                            |
| signed with key K | signed with a **trusted** key | allowed (official takeover)            |

The trusted exception exists for official takeover and for stock
apps: each image build signs stock bundles with a fresh image key,
so a newer trusted key must be able to replace an older one. It
does not help a third party — only keys in the image's trusted-keys
dir count.

Consequences to design around:

- **Key loss is permanent for that id.** There is no recovery
  signature; the Store cannot rebind an id to a new key without
  breaking the guarantee users rely on. Back up the key file.
- Rotating a developer key means a new app id (or an official
  trusted takeover). Plan for one long-lived key per publisher.
- The publish backend should record the first-seen `keyId` per app
  id and refuse uploads signed with a different key, mirroring the
  loader, so a wrong-key upload fails at publish time instead of on
  users' devices.
