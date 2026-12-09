# v2/rn/host/third_party — vendored single-file decoders

These are third-party, single-file libraries vendored into the host so
the still-image decoder (`image-decode.h`) needs no system library
beyond libpng. Do NOT edit them: fixes go upstream, or a SevynOS-side
workaround in `image-decode.h`. (Vendoring a new single-header decoder
is adding a third-party file, not editing vendored code — the RN
vendor tree is untouched.)

## stb_image.h — JPEG (B1d / M1)

- Upstream: https://github.com/nothings/stb (`stb_image.h`, v2.34).
- License: public domain / MIT (see the header itself).
- Used with `STBI_ONLY_JPEG` (JPEG only; PNG goes through libpng).
- SHA-256: `dfc2aadda6295f67f677587773f25e5bf8c8ad427ed0db7c518525c91e72e020`.

## webpdec.h — WebP (M2)

- Upstream: libwebp 1.6.0, amalgamated by
  https://gitea.nicecrew.digital/tyler/webpdec.h — its `amalgamate.py`
  pins upstream libwebp commit
  `b43b2caa710c0c997c066cb32c7fea1391fad70a`
  (https://chromium.googlesource.com/webm/libwebp).
- License: BSD — see `webpdec-LICENSE` and `webpdec-PATENTS` in this
  directory.
- API: the standard libwebp decode + demux API (`WebPDecodeRGBA`,
  `WebPGetFeatures`, `WebPAnimDecoder*`). Still WebP decodes via the
  simple API; animated WebP falls back to the demux/anim API for the
  first frame only (v1 rule, same as GIF in M3).
- SHA-256: `5d959237443f95e2422151d9fb7dd1fc3b06c835bb91bd95d1f7f0d0585b15e5`
  (812,655 bytes, 21,487 lines).
- Regeneration: run `amalgamate.py` (it clones libwebp at the pinned
  commit) and byte-compare its output against the vendored file.

## webpdec-impl.cc — the one implementation TU (M2)

`webpdec.h` is declarations-only unless `WEBPDEC_IMPLEMENTATION` is
defined, in which case it also emits the definitions. Exactly one TU
in the build defines it — this file. It is compiled into libfabric.a
by the Fabric CMake target only (`v2/rn/host/fabric/CMakeLists.txt`);
the host binary resolves its WebP calls from the archive, and the
unit test compiles this file directly (see `quality.yml`). The 11
inline image builds compile neither this file nor define
`SEVYN_HAVE_WEBP`, so they build without WebP (see `image-decode.h`).

Do NOT force `WEBP_EXTERN` to `static`: webpdec.h declares the
CPU-dispatch function pointer `VP8GetCPUInfo` as `extern` and defines
it via `WEBP_EXTERN`, so a static `WEBP_EXTERN` breaks the link.
The default (extern) linkage is correct — this TU is the one
definition, and `image-decode.h` only declares.
