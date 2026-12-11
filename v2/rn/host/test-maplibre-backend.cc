// Sevyn Maps S2 — platform backend + SHM frame proof.
//
// Drives SevynMapBackend directly (no Fabric component yet — that is
// S3): renders downtown Kingston, Jamaica in the OpenFreeMap Liberty
// style through the backend's own surfaceless EGL context, then
// reads the published frame back out of the /sevyn-map-1 SHM segment
// exactly the way the S4 painter will (64-byte header, seqlock,
// straight-alpha RGBA) and verifies real map pixels: correct magic
// and dimensions, even sequence, opaque alpha, many distinct colors
// (a blank or single-color frame fails). A second frame after a
// camera move must differ from the first. The frame is also dumped
// to /tmp/test-maplibre-backend.ppm for visual inspection.
//
// No xvfb: the backend selects the surfaceless EGL platform itself
// (the S0 spike proved this shape). Style URL is config:
// SEVYN_MAP_STYLE_URL overrides the Liberty default.
#include <fcntl.h>
#include <sys/mman.h>
#include <unistd.h>

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <unordered_set>

#include "fabric/sevyn-map-backend.h"
#include "../../map/map-frame.h"

namespace {

int failures = 0;

void check(bool ok, const char* what) {
  std::printf("%s: %s\n", ok ? "ok" : "FAIL", what);
  if (!ok) ++failures;
}

struct FrameStats {
  uint32_t seq = 0;
  uint64_t frameNo = 0;
  size_t distinctColors = 0;
  uint64_t hash = 0;
  bool opaque = false;
};

// Read the segment the way a painter will: open, map, check the
// header, copy pixels under the seqlock, summarize them.
bool readFrame(const std::string& name, int expectW, int expectH,
               FrameStats* stats, bool dumpPpm) {
  int fd = shm_open(name.c_str(), O_RDONLY, 0);
  if (fd < 0) {
    std::fprintf(stderr, "shm_open %s failed\n", name.c_str());
    return false;
  }
  void* base = mmap(nullptr, MAP_SHM_SIZE, PROT_READ, MAP_SHARED, fd, 0);
  close(fd);
  if (base == MAP_FAILED) {
    std::fprintf(stderr, "mmap %s failed\n", name.c_str());
    return false;
  }
  const auto* header = static_cast<const cam_frame_header*>(base);
  bool ok = true;
  ok &= header->magic == MAP_FRAME_MAGIC;
  check(header->magic == MAP_FRAME_MAGIC, "SHM magic is SEVYNMAP");
  check(header->width == static_cast<uint32_t>(expectW) &&
            header->height == static_cast<uint32_t>(expectH),
        "SHM dimensions match the backend size");
  const uint32_t seq1 = cam_frame_read_seq(header);
  check(seq1 != 0 && (seq1 & 1u) == 0, "SHM sequence is even (complete frame)");
  const uint8_t* pixels = cam_frame_pixels(header);
  const size_t bytes = static_cast<size_t>(expectW) * expectH * 4;
  std::unordered_set<uint32_t> colors;
  uint64_t hash = 1469598103934665603ULL;
  bool opaque = true;
  for (size_t i = 0; i < bytes; i += 4) {
    uint32_t px;
    std::memcpy(&px, pixels + i, 4);
    if (colors.size() < 65536) colors.insert(px);
    hash ^= px;
    hash *= 1099511628211ULL;
    if (pixels[i + 3] != 255) opaque = false;
  }
  const uint32_t seq2 = cam_frame_read_seq(header);
  check(seq1 == seq2, "SHM sequence stable across the pixel copy");
  stats->seq = seq1;
  stats->frameNo = header->frame_no;
  stats->distinctColors = colors.size();
  stats->hash = hash;
  stats->opaque = opaque;
  if (dumpPpm) {
    FILE* out = std::fopen("/tmp/test-maplibre-backend.ppm", "wb");
    if (out) {
      std::fprintf(out, "P6\n%d %d\n255\n", expectW, expectH);
      for (size_t i = 0; i < bytes; i += 4)
        std::fwrite(pixels + i, 1, 3, out);
      std::fclose(out);
    }
  }
  munmap(base, MAP_SHM_SIZE);
  return ok;
}

} // namespace

int main() {
  const char* styleEnv = std::getenv("SEVYN_MAP_STYLE_URL");
  sevyn::fabric::SevynMapBackendOptions options;
  options.id = 1;
  options.width = 800;
  options.height = 600;
  options.styleUrl = styleEnv ? styleEnv
                               : "https://tiles.openfreemap.org/styles/liberty";
  options.cachePath = "/tmp/test-maplibre-backend-cache.sqlite";
  // Downtown Kingston, Jamaica (the S0 spike's z14 frame).
  options.latitude = 17.997;
  options.longitude = -76.797;
  options.zoom = 14.0;

  sevyn::fabric::SevynMapBackend backend(options);
  std::string error;
  if (!backend.start(&error)) {
    std::fprintf(stderr, "backend start failed: %s\n", error.c_str());
    return 1;
  }
  check(backend.shmName() == "/sevyn-map-1", "SHM name is /sevyn-map-1");

  if (!backend.renderFrame(180000, &error)) {
    std::fprintf(stderr, "renderFrame failed: %s\n", error.c_str());
    return 1;
  }
  check(backend.frameNo() == 1, "first frame published");

  FrameStats first;
  if (!readFrame(backend.shmName(), 800, 600, &first, true)) return 1;
  std::printf("frame 1: seq=%u frame_no=%llu distinct_colors=%zu hash=%llx\n",
              first.seq, (unsigned long long)first.frameNo,
              first.distinctColors, (unsigned long long)first.hash);
  check(first.frameNo == 1, "SHM frame_no is 1");
  check(first.opaque, "frame alpha is opaque");
  // A real Liberty map frame has thousands of distinct colors
  // (roads, water, parks, labels, buildings); a blank/failed render
  // is one flat color. 256 is a conservative floor.
  check(first.distinctColors > 256, "frame has real map detail (>256 colors)");

  // Camera move: zoom out to the S0 z12 view; pixels must change.
  backend.setCamera(17.98, -76.79, 12.0, 0.0, 0.0);
  if (!backend.renderFrame(180000, &error)) {
    std::fprintf(stderr, "second renderFrame failed: %s\n", error.c_str());
    return 1;
  }
  FrameStats second;
  if (!readFrame(backend.shmName(), 800, 600, &second, false)) return 1;
  std::printf("frame 2: seq=%u frame_no=%llu distinct_colors=%zu hash=%llx\n",
              second.seq, (unsigned long long)second.frameNo,
              second.distinctColors, (unsigned long long)second.hash);
  check(second.frameNo == 2, "SHM frame_no advanced to 2");
  check(second.seq > first.seq, "SHM sequence advanced");
  check(second.hash != first.hash, "camera move changed the pixels");
  check(second.distinctColors > 256, "second frame has real map detail");

  if (failures != 0) {
    std::fprintf(stderr, "test-maplibre-backend: %d failure(s)\n", failures);
    return 1;
  }
  std::printf("test-maplibre-backend: PASS\n");
  return 0;
}
