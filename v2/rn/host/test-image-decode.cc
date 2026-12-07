// SevynOS v2 B1d — unit test for the shared still-image decoder
// (v2/rn/host/image-decode.h): PNG via libpng, JPEG via the vendored
// stb_image. No Wayland, no Hermes, no fonts — just the decoder.
// Usage: test-image-decode <jpeg-file> <png-file>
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
  if (argc != 3) {
    std::fprintf(stderr, "usage: %s <jpeg-file> <png-file>\n", argv[0]);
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

  // Negative cases: missing file, empty input, non-image bytes.
  sevyn::DecodedImage none;
  check(!sevyn::decodeImageFile("/definitely/not/a/real/file.jpg", none),
        "missing file fails");
  check(!sevyn::decodeImageBytes(nullptr, 0, none), "empty input fails");
  const uint8_t text[] = {'h', 'e', 'l', 'l', 'o', ' ',
                          'w', 'o', 'r', 'l', 'd'};
  check(!sevyn::decodeImageBytes(text, sizeof(text), none),
        "text bytes fail");

  if (failures != 0) {
    std::fprintf(stderr, "%d check(s) failed\n", failures);
    return 1;
  }
  std::printf("PASS: image decode (PNG + JPEG)\n");
  return 0;
}
