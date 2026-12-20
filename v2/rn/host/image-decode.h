// SevynOS v2 B1d — shared still-image decoding.
//
// One decode path for the two consumers that need pixels from a file:
//   * the painter (v2/rn/host/painter.cc) — decodes by path at paint
//     time, through its path-keyed cache;
//   * the RN ImageManager (v2/rn/host/fabric/sevyn-image-manager.cc)
//     — decodes by resolved source URI at Fabric layout time, through
//     its URI-keyed cache.
// PNG stays on libpng (the painter's existing decoder, behaviour
// unchanged — same transforms, same RGBA output); JPEG is decoded by
// the vendored stb_image (v2/rn/host/third_party/stb_image.h, v2.34,
// public domain — the repo already vendors stb code in
// v2/audio/third_party/). libjpeg-turbo is the future swap: it is
// already in the image for camd, but wiring it into the host would
// touch all 11 inline host builds in v2/image/build-m*-image.sh plus
// their workflow apt lists — a follow-up for Kevon's call, not B1d.
// WebP is decoded by the vendored webpdec.h (M2: libwebp 1.6.0's
// decode + demux path, amalgamated into one header — see
// v2/rn/host/third_party/README.md). It is vendored as one header for
// the same reason as stb_image: a system libwebp would need -lwebp in
// the host link of all 11 inline builds plus their workflow apt lists,
// and libavcodec is not an option (ffmpeg is built from source only
// in the m13 image build, so CI's host-compile has no libavcodec to
// link). Still WebP decodes via the simple API; an animated WebP is
// refused by the simple API, so it falls back to the demux/anim API
// for the first frame only (same v1 rule as GIF in M3 — no animation
// playback).
// The WebP branch is active only when SEVYN_HAVE_WEBP is defined
// (build-host.sh, the Fabric CMake target, and the unit-test compile
// define it; the 11 inline image builds do not — they build without
// WebP). webpdec.h is written for exactly one implementation TU (its
// public API has external linkage, including the VP8GetCPUInfo dispatch
// variable, so it cannot live in this header, which is included by
// several TUs): the one implementation TU is
// v2/rn/host/third_party/webpdec-impl.cc, compiled into libfabric.a,
// and the host binary resolves its WebP calls from the archive.
// The backend lives behind decodeImageFile/decodeImageBytes, so the
// swap touches this file only. stb_image covers JPEG baseline +
// progressive, 8-bit (12-bit/arithmetic JPEGs are not supported —
// same as stock IJG lib per stb's own note).
//
// Header-only (all functions inline; stb_image is compiled static
// per TU via STB_IMAGE_STATIC), so both the C++17 host target
// (build-host.sh) and the C++20 Fabric target (fabric/CMakeLists.txt)
// can include it without a shared object or duplicate symbols. The
// stb include is wrapped in a diagnostic push/pop: stb_image.h is
// not -Wall/-Wextra-clean and the Fabric target builds with -Werror.
#pragma once

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include <dlfcn.h>

#include <png.h>

// stb_image: static per TU (STB_IMAGE_STATIC) so every includer gets
// its own copy — no duplicate symbols when both the host and the
// Fabric target include this header. JPEG only (STBI_ONLY_JPEG):
// PNG stays on libpng (see the header comment).
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wall"
#pragma GCC diagnostic ignored "-Wextra"
// stb_image.h declares/defines static helpers the JPEG-only build
// never uses (GIF loader, zlib helpers, 16-bit probes) — -Wall's
// -Wunused-function fires on them under -Werror, and the -Wall group
// pragma above does not silence it, so ignore it by name.
#pragma GCC diagnostic ignored "-Wunused-function"
#define STB_IMAGE_STATIC
#define STB_IMAGE_IMPLEMENTATION
#define STBI_ONLY_JPEG
#include "third_party/stb_image.h"
#pragma GCC diagnostic pop

// webpdec.h: the vendored WebP decoder (libwebp 1.6.0, see
// v2/rn/host/third_party/README.md). Declarations only here — the
// implementation lives in third_party/webpdec-impl.cc (the one
// implementation TU; see the header comment). The diagnostic pragmas
// mirror the stb include (the declarations are -Wall-clean, but the
// Fabric target builds with -Werror and the header is large — fail
// loud here, not 40 minutes into a build, if that ever changes).
#ifdef SEVYN_HAVE_WEBP
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wall"
#pragma GCC diagnostic ignored "-Wextra"
#pragma GCC diagnostic ignored "-Wunused-function"
#include "third_party/webpdec.h"
#pragma GCC diagnostic pop
#endif

namespace sevyn {

// One decoded still image: straight-alpha RGBA, row-major, 4 bytes/px
// (the painter's Image layout and the ImageManager's ImageResponse
// payload — one struct so the two never drift apart).
struct DecodedImage {
  int w = 0;
  int h = 0;
  std::vector<uint8_t> rgba; // w*h*4 bytes
};

// Decode guard: a corrupt header can claim absurd dimensions — refuse
// before allocating (the painter's old PNG path had no guard and
// would try the allocation). 16K per side, 100M pixels total (400 MB
// RGBA) covers every real photo with headroom.
constexpr int kMaxImageDimension = 16384;
constexpr long long kMaxImagePixels = 100000000LL;

namespace detail {

// PNG magic: 8 bytes. JPEG magic: SOI marker FF D8 FF.
inline bool isPng(const uint8_t* data, size_t size) {
  static const uint8_t kPngMagic[8] = {0x89, 'P', 'N', 'G',
                                       0x0d, 0x0a, 0x1a, 0x0a};
  return size >= 8 && std::memcmp(data, kPngMagic, 8) == 0;
}
inline bool isJpeg(const uint8_t* data, size_t size) {
  return size >= 3 && data[0] == 0xff && data[1] == 0xd8 &&
      data[2] == 0xff;
}

// libpng read callback over a memory buffer (one code path for file +
// bytes: decodeImageFile slurps the file, then calls decodeImageBytes).
struct PngMemoryReader {
  const uint8_t* data = nullptr;
  size_t size = 0;
  size_t offset = 0;
};
inline void pngReadFromMemory(png_structp png, png_bytep out,
                              png_size_t count) {
  auto* reader = static_cast<PngMemoryReader*>(png_get_io_ptr(png));
  if (reader->offset + count > reader->size)
    png_error(png, "read past end of buffer");
  std::memcpy(out, reader->data + reader->offset, count);
  reader->offset += count;
}

// PNG via libpng — the painter's old transforms, verbatim (expand,
// strip-16, gray-to-RGB, add opaque alpha), so PNG pixels are
// byte-identical to before B1d.
inline bool decodePngBytes(const uint8_t* data, size_t size,
                           DecodedImage& out) {
  png_structp png = png_create_read_struct(PNG_LIBPNG_VER_STRING, nullptr,
                                           nullptr, nullptr);
  if (!png)
    return false;
  png_infop info = png_create_info_struct(png);
  if (!info) {
    png_destroy_read_struct(&png, nullptr, nullptr);
    return false;
  }
  if (setjmp(png_jmpbuf(png))) {
    png_destroy_read_struct(&png, &info, nullptr);
    return false;
  }
  PngMemoryReader reader{data, size, 0};
  png_set_read_fn(png, &reader, pngReadFromMemory);
  png_read_info(png, info);
  png_set_expand(png);
  png_set_strip_16(png);
  png_set_gray_to_rgb(png);
  png_set_add_alpha(png, 0xff, PNG_FILLER_AFTER);
  png_read_update_info(png, info);
  int w = (int)png_get_image_width(png, info);
  int h = (int)png_get_image_height(png, info);
  if (w <= 0 || h <= 0 || w > kMaxImageDimension ||
      h > kMaxImageDimension || (long long)w * h > kMaxImagePixels) {
    png_destroy_read_struct(&png, &info, nullptr);
    return false;
  }
  out.w = w;
  out.h = h;
  out.rgba.resize((size_t)w * h * 4);
  std::vector<png_bytep> rows((size_t)h);
  for (int y = 0; y < h; y++)
    rows[(size_t)y] = out.rgba.data() + (size_t)y * w * 4;
  png_read_image(png, rows.data());
  png_destroy_read_struct(&png, &info, nullptr);
  return true;
}

// JPEG via stb_image. 4 channels requested: JPEG has no alpha, so stb
// fills 255 — the same opaque-alpha RGBA the PNG path produces.
inline bool decodeJpegBytes(const uint8_t* data, size_t size,
                            DecodedImage& out) {
  int w = 0, h = 0, channels = 0;
  uint8_t* pixels = stbi_load_from_memory(data, (int)size, &w, &h,
                                          &channels, 4);
  if (!pixels)
    return false;
  bool ok = w > 0 && h > 0 && w <= kMaxImageDimension &&
      h <= kMaxImageDimension &&
      (long long)w * h <= kMaxImagePixels;
  if (ok) {
    out.w = w;
    out.h = h;
    out.rgba.assign(pixels, pixels + (size_t)w * h * 4);
  }
  stbi_image_free(pixels);
  return ok;
}

#ifdef SEVYN_HAVE_WEBP
// WebP magic: a RIFF container with "WEBP" at offset 8 (lossy VP8,
// lossless VP8L and the VP8X extended container all share it).
inline bool isWebp(const uint8_t* data, size_t size) {
  return size >= 12 && std::memcmp(data, "RIFF", 4) == 0 &&
      std::memcmp(data + 8, "WEBP", 4) == 0;
}

// WebP via vendored webpdec.h (libwebp 1.6.0). WebPGetFeatures reads
// the dims first so the size guard runs before any pixel allocation.
// Still WebP decodes with the simple API (WebPDecodeRGBA allocates
// the w*h*4 buffer, freed with WebPFree). Animated WebP is refused
// by the simple API (verified: it returns NULL on has_animation
// files, while the anim API succeeds) — so an animated file falls
// back to the demux/anim API for the first frame only (same v1 rule
// as GIF in M3; the frame buffer is owned by the decoder, so it is
// copied out before the decoder is deleted).
inline bool decodeWebpBytes(const uint8_t* data, size_t size,
                            DecodedImage& out) {
  WebPBitstreamFeatures features;
  if (WebPGetFeatures(data, size, &features) != VP8_STATUS_OK)
    return false;
  int w = features.width;
  int h = features.height;
  if (w <= 0 || h <= 0 || w > kMaxImageDimension ||
      h > kMaxImageDimension ||
      (long long)w * h > kMaxImagePixels)
    return false;
  uint8_t* pixels = WebPDecodeRGBA(data, size, &w, &h);
  if (pixels) {
    out.w = w;
    out.h = h;
    out.rgba.assign(pixels, pixels + (size_t)w * h * 4);
    WebPFree(pixels);
    return true;
  }
  if (!features.has_animation)
    return false;
  WebPData wd{data, size};
  WebPAnimDecoderOptions opts;
  WebPAnimDecoderOptionsInit(&opts);
  opts.color_mode = MODE_RGBA;
  WebPAnimDecoder* dec = WebPAnimDecoderNew(&wd, &opts);
  if (!dec)
    return false;
  WebPAnimInfo info;
  uint8_t* frame = nullptr;
  int timestamp = 0;
  bool ok = false;
  if (WebPAnimDecoderGetInfo(dec, &info) &&
      info.canvas_width == (uint32_t)w &&
      info.canvas_height == (uint32_t)h &&
      WebPAnimDecoderGetNext(dec, &frame, &timestamp) && frame) {
    out.w = w;
    out.h = h;
    out.rgba.assign(frame, frame + (size_t)w * h * 4);
    ok = true;
  }
  WebPAnimDecoderDelete(dec);
  return ok;
}
#endif

// AVIF via the system libavif, dlopen'd at first use (S3
// real-not-shims: Tokrah's media pipeline stores originals as
// AVIF; until now the JS layer rewrote them to softer WebP
// siblings). dlopen, not a link dependency: libavif16 is already
// in the Genesis image closure (WPE/WebKit pulls it; the image
// build also stages it explicitly), but the 11 inline m*-image
// host builds and the unit tests must keep linking without it —
// where the library is absent AVIF decode fails honestly and the
// JS candidate fallback (WebP sibling) still paints. The ABI
// declarations below are the public libavif 1.0.x layout
// (avifRGBImage verified against the 1.0.4 header); the version
// string is checked at load and a non-1.x library is refused
// rather than trusted. avifDecoder/avifImage stay opaque:
// avifDecoderReadMemory + avifImageCreateEmpty avoid depending
// on the decoder struct layout, and only avifImage's leading
// width/height are read. The rgb struct is allocated with tail
// padding so a 1.x field append cannot overflow it.
struct AvifRgbImage {
  uint32_t width = 0;
  uint32_t height = 0;
  uint32_t depth = 0;
  int format = 0; // avifRGBFormat: 1 = RGBA
  int chromaUpsampling = 0;
  int chromaDownsampling = 0;
  int avoidLibYUV = 0;
  int ignoreAlpha = 0;
  int alphaPremultiplied = 0;
  int isFloat = 0;
  int maxThreads = 1;
  uint8_t* pixels = nullptr;
  uint32_t rowBytes = 0;
  uint8_t tailPadding[64] = {};
};
struct AvifApi {
  void* handle = nullptr;
  const char* (*version)() = nullptr;
  void* (*decoderCreate)() = nullptr;
  void (*decoderDestroy)(void*) = nullptr;
  void* (*imageCreateEmpty)() = nullptr;
  void (*imageDestroy)(void*) = nullptr;
  int (*decoderReadMemory)(void*, void*, const uint8_t*, size_t) =
      nullptr;
  void (*rgbSetDefaults)(AvifRgbImage*, const void*) = nullptr;
  int (*imageYuvToRgb)(const void*, AvifRgbImage*) = nullptr;
  bool ready = false;
};
inline const AvifApi& avifApi() {
  static AvifApi api = [] {
    AvifApi a;
    for (const char* name : {"libavif.so.16", "libavif.so"}) {
      a.handle = dlopen(name, RTLD_NOW | RTLD_LOCAL);
      if (a.handle)
        break;
    }
    if (!a.handle)
      return a;
    auto sym = [&](const char* n) { return dlsym(a.handle, n); };
    a.version = (const char* (*)())sym("avifVersion");
    a.decoderCreate = (void* (*)())sym("avifDecoderCreate");
    a.decoderDestroy = (void (*)(void*))sym("avifDecoderDestroy");
    a.imageCreateEmpty = (void* (*)())sym("avifImageCreateEmpty");
    a.imageDestroy = (void (*)(void*))sym("avifImageDestroy");
    a.decoderReadMemory =
        (int (*)(void*, void*, const uint8_t*, size_t))sym(
            "avifDecoderReadMemory");
    a.rgbSetDefaults =
        (void (*)(AvifRgbImage*, const void*))sym(
            "avifRGBImageSetDefaults");
    a.imageYuvToRgb = (int (*)(const void*, AvifRgbImage*))sym(
        "avifImageYUVToRGB");
    const char* v = a.version ? a.version() : nullptr;
    // ABI declarations above are the 1.x layout; refuse others.
    a.ready = v && v[0] == '1' && v[1] == '.' && a.decoderCreate &&
        a.decoderDestroy && a.imageCreateEmpty && a.imageDestroy &&
        a.decoderReadMemory && a.rgbSetDefaults && a.imageYuvToRgb;
    return a;
  }();
  return api;
}
// ISOBMFF ftyp box with an AVIF brand (avif/avis still+sequence,
// mif1/mif2/msf1 generic HEIF brands libavif also reads).
inline bool isAvif(const uint8_t* data, size_t size) {
  if (size < 12 || std::memcmp(data + 4, "ftyp", 4) != 0)
    return false;
  for (size_t off = 8; off + 4 <= size && off < 64; off += 4) {
    if (off == 12)
      continue; // minor version
    const char* brand = (const char*)data + off;
    if (std::memcmp(brand, "avif", 4) == 0 ||
        std::memcmp(brand, "avis", 4) == 0 ||
        std::memcmp(brand, "mif1", 4) == 0 ||
        std::memcmp(brand, "mif2", 4) == 0 ||
        std::memcmp(brand, "msf1", 4) == 0)
      return true;
  }
  return false;
}
inline bool decodeAvifBytes(const uint8_t* data, size_t size,
                            DecodedImage& out) {
  const AvifApi& api = avifApi();
  if (!api.ready)
    return false;
  void* decoder = api.decoderCreate();
  void* image = api.imageCreateEmpty();
  bool ok = false;
  if (decoder && image &&
      api.decoderReadMemory(decoder, image, data, size) == 0) {
    // avifImage leading fields: width, height (1.x layout).
    uint32_t w = 0, h = 0;
    std::memcpy(&w, image, 4);
    std::memcpy(&h, (const uint8_t*)image + 4, 4);
    if (w > 0 && h > 0 && w <= (uint32_t)kMaxImageDimension &&
        h <= (uint32_t)kMaxImageDimension &&
        (long long)w * h <= kMaxImagePixels) {
      AvifRgbImage rgb;
      api.rgbSetDefaults(&rgb, image);
      rgb.format = 1; // AVIF_RGB_FORMAT_RGBA
      rgb.depth = 8;  // 10/12-bit sources rescale to 8
      rgb.alphaPremultiplied = 0;
      out.w = (int)w;
      out.h = (int)h;
      out.rgba.resize((size_t)w * h * 4);
      rgb.pixels = out.rgba.data();
      rgb.rowBytes = w * 4;
      ok = api.imageYuvToRgb(image, &rgb) == 0;
      if (!ok) {
        out.w = 0;
        out.h = 0;
        out.rgba.clear();
      }
    }
  }
  if (image)
    api.imageDestroy(image);
  if (decoder)
    api.decoderDestroy(decoder);
  return ok;
}

} // namespace detail

// True when the host AVIF decoder (system libavif 1.x) is present.
// Exposed for tests/diagnostics; decode itself fails honestly
// when this is false.
inline bool avifDecoderAvailable() {
  return detail::avifApi().ready;
}

// Decode from memory, sniffing the format from the magic bytes — the
// file extension never matters. False when the bytes are neither PNG,
// JPEG, WebP nor AVIF (or libavif is absent), or the image is
// corrupt / over the size guard.
inline bool decodeImageBytes(const uint8_t* data, size_t size,
                             DecodedImage& out) {
  if (data == nullptr || size == 0 || size > 0x7fffffff)
    return false;
  if (detail::isPng(data, size))
    return detail::decodePngBytes(data, size, out);
  if (detail::isJpeg(data, size))
    return detail::decodeJpegBytes(data, size, out);
  if (detail::isAvif(data, size))
    return detail::decodeAvifBytes(data, size, out);
#ifdef SEVYN_HAVE_WEBP
  if (detail::isWebp(data, size))
    return detail::decodeWebpBytes(data, size, out);
#endif
  return false;
}

// Decode from a filesystem path. The whole file is read first (a file
// over 256 MB is refused outright — no image is that big, and the
// slurp must stay bounded), then decoded from memory.
inline bool decodeImageFile(const std::string& path, DecodedImage& out) {
  FILE* fp = std::fopen(path.c_str(), "rb");
  if (!fp)
    return false;
  constexpr long kMaxFileBytes = 256 * 1024 * 1024;
  if (std::fseek(fp, 0, SEEK_END) != 0) {
    std::fclose(fp);
    return false;
  }
  long fileSize = std::ftell(fp);
  if (fileSize < 0 || fileSize > kMaxFileBytes ||
      std::fseek(fp, 0, SEEK_SET) != 0) {
    std::fclose(fp);
    return false;
  }
  std::vector<uint8_t> bytes;
  bytes.reserve((size_t)fileSize);
  uint8_t chunk[65536];
  size_t n = 0;
  while ((n = std::fread(chunk, 1, sizeof(chunk), fp)) > 0)
    bytes.insert(bytes.end(), chunk, chunk + n);
  std::fclose(fp);
  return decodeImageBytes(bytes.data(), bytes.size(), out);
}

} // namespace sevyn
