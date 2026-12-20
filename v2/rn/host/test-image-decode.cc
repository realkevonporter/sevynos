// SevynOS v2 B1d + M2 — unit test for the shared still-image decoder
// (v2/rn/host/image-decode.h): PNG via libpng, JPEG via the vendored
// stb_image, WebP via the vendored webpdec.h (libwebp 1.6.0). No
// Wayland, no Hermes, no fonts — just the decoder.
// Usage: test-image-decode <jpeg-file> <png-file> <webp-file> <anim-webp-file>
// Exits non-zero (with a message) on the first failed assertion —
// each check prints ok/FAIL so a failure names the broken case.
#include <cstdio>
#include <cstdint>
#include <string>
#include <vector>

#include "image-decode.h"

namespace {

int failures = 0;

void check(bool ok, const char* what) {
  if (ok) {
    std::printf("ok: %s\n", what);
  } else {
    std::printf("FAIL: %s\n", what);
    failures++;
  }
}

bool readFile(const std::string& path, std::vector<uint8_t>& out) {
  FILE* fp = std::fopen(path.c_str(), "rb");
  if (!fp)
    return false;
  uint8_t chunk[65536];
  size_t n = 0;
  while ((n = std::fread(chunk, 1, sizeof(chunk), fp)) > 0)
    out.insert(out.end(), chunk, chunk + n);
  std::fclose(fp);
  return true;
}

} // namespace

int main(int argc, char** argv) {
  if (argc != 5) {
    std::fprintf(stderr,
                 "usage: %s <jpeg-file> <png-file> <webp-file> "
                 "<anim-webp-file>\n",
                 argv[0]);
    return 2;
  }

  sevyn::DecodedImage jpeg;
  check(sevyn::decodeImageFile(argv[1], jpeg), "JPEG file decodes");
  check(jpeg.w > 0 && jpeg.h > 0, "JPEG has positive dimensions");
  check(jpeg.rgba.size() == (size_t)jpeg.w * jpeg.h * 4,
        "JPEG RGBA is w*h*4");
  if (jpeg.w > 0 && jpeg.h > 0)
    std::printf("jpeg: %dx%d\n", jpeg.w, jpeg.h);

  sevyn::DecodedImage png;
  check(sevyn::decodeImageFile(argv[2], png), "PNG file decodes");
  check(png.w > 0 && png.h > 0, "PNG has positive dimensions");
  check(png.rgba.size() == (size_t)png.w * png.h * 4, "PNG RGBA is w*h*4");
  if (png.w > 0 && png.h > 0)
    std::printf("png: %dx%d\n", png.w, png.h);

  sevyn::DecodedImage webp;
  check(sevyn::decodeImageFile(argv[3], webp), "WebP file decodes");
  check(webp.w > 0 && webp.h > 0, "WebP has positive dimensions");
  check(webp.rgba.size() == (size_t)webp.w * webp.h * 4,
        "WebP RGBA is w*h*4");
  if (webp.w > 0 && webp.h > 0)
    std::printf("webp: %dx%d\n", webp.w, webp.h);

  // The format is sniffed from the magic bytes, not the name: the
  // same JPEG bytes decode through the bytes path too, and a file
  // whose bytes are not an image fails through both paths.
  std::vector<uint8_t> jpegBytes;
  check(readFile(argv[1], jpegBytes), "JPEG file reads back for bytes test");
  sevyn::DecodedImage jpegFromBytes;
  check(sevyn::decodeImageBytes(jpegBytes.data(), jpegBytes.size(),
                                jpegFromBytes),
        "JPEG bytes decode (magic sniff, not extension)");
  check(jpegFromBytes.w == jpeg.w && jpegFromBytes.h == jpeg.h,
        "JPEG bytes decode matches file decode");

  // Same for WebP: the bytes path sniffs the RIFF/WEBP magic, and the
  // dims and pixels match the file path.
  std::vector<uint8_t> webpBytes;
  check(readFile(argv[3], webpBytes), "WebP file reads back for bytes test");
  sevyn::DecodedImage webpFromBytes;
  check(sevyn::decodeImageBytes(webpBytes.data(), webpBytes.size(),
                                webpFromBytes),
        "WebP bytes decode (magic sniff, not extension)");
  check(webpFromBytes.w == webp.w && webpFromBytes.h == webp.h,
        "WebP bytes decode matches file decode");
  check(webpFromBytes.rgba == webp.rgba,
        "WebP bytes decode pixels match file decode");

  // Animated WebP: the simple API refuses it, so the decoder falls
  // back to the demux/anim API for the first frame only (v1 rule, same
  // as GIF in M3). The animated fixture is two frames of the same
  // photo; frame 0 must decode at the canvas size.
  sevyn::DecodedImage anim;
  check(sevyn::decodeImageFile(argv[4], anim),
        "animated WebP decodes (first frame)");
  check(anim.w == 160 && anim.h == 90,
        "animated WebP first frame is 160x90");
  check(anim.rgba.size() == (size_t)anim.w * anim.h * 4,
        "animated WebP first frame RGBA is w*h*4");

  // Negative cases: missing file, empty input, non-image bytes.
  sevyn::DecodedImage none;
  check(!sevyn::decodeImageFile("/definitely/not/a/real/file.jpg", none),
        "missing file fails");
  check(!sevyn::decodeImageBytes(nullptr, 0, none), "empty input fails");
  const uint8_t text[] = {'h', 'e', 'l', 'l', 'o', ' ',
                          'w', 'o', 'r', 'l', 'd'};
  check(!sevyn::decodeImageBytes(text, sizeof(text), none),
        "text bytes fail");
  // A RIFF container that is not WebP (wrong chunk tag at offset 8)
  // must fail, not fall through to another decoder.
  const uint8_t riffNotWebp[] = {'R', 'I', 'F', 'F', 0x64, 0x00, 0x00, 0x00,
                                 'X', 'X', 'X', 'X', 0x00, 0x00, 0x00, 0x00};
  check(!sevyn::decodeImageBytes(riffNotWebp, sizeof(riffNotWebp), none),
        "RIFF-but-not-WEBP bytes fail");

  // AVIF (S3): the host decoder is the system libavif 1.x,
  // dlopen'd. A truncated ftyp/avif header must fail gracefully
  // whether or not the library is present (never crash, never
  // fake pixels); availability is reported for the log. A real
  // AVIF fixture decode is GF65/CI-image proof (no AVIF encoder
  // in the unit-test environment to mint one here).
  const uint8_t avifHeader[] = {0x00, 0x00, 0x00, 0x1c, 'f', 't', 'y',
                                'p',  'a',  'v',  'i',  'f', 0x00, 0x00,
                                0x00, 0x00, 'a',  'v',  'i',  'f', 'm',
                                'i',  'f',  '1',  'm',  'i',  'a',  'f'};
  check(!sevyn::decodeImageBytes(avifHeader, sizeof(avifHeader), none),
        "truncated AVIF fails gracefully");
  std::printf("avif decoder available: %s\n",
              sevyn::avifDecoderAvailable() ? "yes" : "no");

  if (failures != 0) {
    std::fprintf(stderr, "%d check(s) failed\n", failures);
    return 1;
  }
  std::printf("PASS: image decode (PNG + JPEG + WebP + AVIF sniff)\n");
  return 0;
}
