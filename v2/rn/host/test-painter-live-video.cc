// SevynOS v2 — test driver for the painter's live-frame surfaces.
//
// Self-contained: creates real SHM segments with the cam_frame_header
// layout (a fake camd/videod in-process — same 64-byte header +
// RGBA, seqlock publish) and drives Painter::liveCameraSeq /
// liveCameraPixels / liveVideoSeq / liveVideoPixels / paint against
// them. No daemon, no Hermes, no Wayland.
//
// Run: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng)
//        -o /tmp/test-painter-live-video
//        v2/rn/host/painter.cc v2/rn/host/common.cc
//        v2/rn/host/test-painter-live-video.cc
//        $(pkg-config --libs freetype2 libpng) -lpthread
//      /tmp/test-painter-live-video   (exit 0 on pass)
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#include "../../camera/camera-frame.h"
#include "common.h"
#include "painter.h"

using namespace sevyn;

namespace {

int g_passed = 0;
int g_failed = 0;

void check(bool cond, const char* name) {
  if (cond) {
    g_passed++;
    printf("ok - %s\n", name);
  } else {
    g_failed++;
    printf("FAIL - %s\n", name);
  }
}

// Must match v2/video/video-frame.h (videod piece): the video frame
// magic SEVYNVID. The painter's video surfaces use this magic; the
// camera keeps CAM_FRAME_MAGIC (SEVYNCAMF).
constexpr uint64_t kVideoMagic = 0x534556594e564944ULL; // "SEVYNVID"
constexpr size_t kVideoShmSize = (size_t)64 + (size_t)1920 * 1080 * 4;
constexpr uint64_t kGameMagic = 0x534556594e47414dULL; // "SEVYNGAM"

// One fake daemon segment: a cam_frame_header + RGBA pixels in SHM.
struct FakeSegment {
  std::string name;
  int fd = -1;
  void* map = nullptr;
  size_t size = 0;
  int w = 0, h = 0;

  cam_frame_header* header() {
    return static_cast<cam_frame_header*>(map);
  }

  bool create(const std::string& n, uint64_t magic, int width, int height,
              size_t shmSize) {
    name = n;
    w = width;
    h = height;
    size = shmSize;
    shm_unlink(name.c_str());
    fd = shm_open(name.c_str(), O_CREAT | O_RDWR, 0600);
    if (fd < 0)
      return false;
    if (ftruncate(fd, (off_t)size) != 0)
      return false;
    map = mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (map == MAP_FAILED)
      return false;
    memset(map, 0, size);
    header()->magic = magic;
    header()->width = (uint32_t)width;
    header()->height = (uint32_t)height;
    return true;
  }

  // Publish a complete frame with sequence `seq` (even). When
  // `inverted` the red channel runs 255 - x*4 instead of x*4, so
  // two frames are distinguishable pixel by pixel.
  void publish(uint32_t seq, bool inverted) {
    cam_frame_begin_write(header(), seq);
    uint8_t* px = const_cast<uint8_t*>(cam_frame_pixels(header()));
    for (int y = 0; y < h; y++) {
      for (int x = 0; x < w; x++) {
        uint8_t* p = px + ((size_t)y * w + x) * 4;
        p[0] = inverted ? (uint8_t)(255 - x * 4) : (uint8_t)(x * 4);
        p[1] = 0;
        p[2] = 0;
        p[3] = 255;
      }
    }
    cam_frame_end_write(header(), seq);
  }

  // Start a frame write without finishing it: the sequence stays
  // odd (writer mid-frame) and the pixels are torn.
  void publishTorn(uint32_t seq, bool inverted) {
    cam_frame_begin_write(header(), seq);
    uint8_t* px = const_cast<uint8_t*>(cam_frame_pixels(header()));
    for (int y = 0; y < h; y++) {
      for (int x = 0; x < w; x++) {
        uint8_t* p = px + ((size_t)y * w + x) * 4;
        p[0] = inverted ? (uint8_t)(255 - x * 4) : (uint8_t)(x * 4);
        p[1] = 0;
        p[2] = 0;
        p[3] = 255;
      }
    }
    // No end_write: the seqlock stays odd.
  }

  void finish(uint32_t seq) { cam_frame_end_write(header(), seq); }

  void destroy() {
    if (map && map != MAP_FAILED)
      munmap(map, size);
    if (fd >= 0)
      close(fd);
    shm_unlink(name.c_str());
    map = nullptr;
    fd = -1;
  }
};

// Red channel of the pixel at (x, y) of a returned frame, or -1.
int redAt(const Painter::ImagePixels* img, int x, int y) {
  if (!img || !img->rgba || x < 0 || y < 0 || x >= img->w || y >= img->h)
    return -1;
  return img->rgba[((size_t)y * img->w + x) * 4];
}

// Red channel of the painter's own buffer at (x, y).
int paintedRed(Painter& p, int x, int y) {
  if (!p.pixels())
    return -1;
  uint32_t px = *reinterpret_cast<uint32_t*>(p.pixels() +
                                              (size_t)y * p.stride() +
                                              (size_t)x * 4);
  return (int)((px >> 16) & 0xff);
}

} // namespace

int main() {
  signal(SIGPIPE, SIG_IGN);

  Painter painter(64, 64);

  // --- camera path, unchanged by the generalization ---
  FakeSegment cam;
  check(cam.create("/sevyn-camera-frame", CAM_FRAME_MAGIC, 64, 32,
                   CAM_FRAME_SHM_SIZE),
        "camera: segment created");
  cam.publish(2, false);
  check(painter.liveCameraSeq() == 2, "camera: seq advances to 2");
  {
    const Painter::ImagePixels* img = painter.liveCameraPixels();
    check(img && img->w == 64 && img->h == 32,
          "camera: pixels 64x32");
    check(redAt(img, 1, 0) == 4, "camera: pixel red = x*4");
  }

  // --- video surface, basic open/read ---
  FakeSegment vid1;
  check(vid1.create("/sevyn-video-1", kVideoMagic, 64, 32, kVideoShmSize),
        "video: segment created");
  vid1.publish(2, false);
  check(painter.liveVideoSeq("/sevyn-video-1") == 2,
        "video: seq advances to 2");
  {
    const Painter::ImagePixels* img = painter.liveVideoPixels("/sevyn-video-1");
    check(img && img->w == 64 && img->h == 32, "video: pixels 64x32");
    check(redAt(img, 1, 0) == 4, "video: pixel red = x*4");
  }
  vid1.publish(4, true);
  check(painter.liveVideoSeq("/sevyn-video-1") == 4,
        "video: seq advances to 4");
  check(redAt(painter.liveVideoPixels("/sevyn-video-1"), 1, 0) == 251,
        "video: new frame pixels replace the old");

  // --- unknown asset: nothing opens, nothing paints ---
  check(painter.liveVideoSeq("/sevyn-video-9") == 0,
        "unknown: id 9 is out of range (seq 0)");
  check(painter.liveVideoSeq("/sevyn-video-0") == 0,
        "unknown: id 0 is out of range (seq 0)");
  check(painter.liveVideoSeq("/sevyn-video-12") == 0,
        "unknown: id 12 is out of range (seq 0)");
  check(painter.liveVideoSeq("/sevyn-video-") == 0,
        "unknown: empty id (seq 0)");
  check(painter.liveVideoSeq("/sevyn-video-abc") == 0,
        "unknown: non-numeric id (seq 0)");
  check(painter.liveVideoSeq("/tmp/evil") == 0,
        "unknown: foreign path (seq 0)");
  check(painter.liveVideoPixels("/sevyn-video-9") == nullptr,
        "unknown: pixels null for id 9");
  check(painter.liveVideoPixels("/tmp/evil") == nullptr,
        "unknown: pixels null for foreign path");

  // --- remote-video surface (calls): same magic, same discipline ---
  FakeSegment remote;
  check(remote.create("/sevyn-remote-video", kVideoMagic, 64, 32,
                      kVideoShmSize),
        "remote: segment created");
  remote.publish(2, false);
  check(painter.liveVideoSeq("/sevyn-remote-video") == 2,
        "remote: seq advances to 2");
  check(redAt(painter.liveVideoPixels("/sevyn-remote-video"), 1, 0) == 4,
        "remote: pixels readable");

  // --- wrong magic: the segment is not a video frame ---
  FakeSegment vid2;
  check(vid2.create("/sevyn-video-2", CAM_FRAME_MAGIC, 64, 32, kVideoShmSize),
        "wrong magic: segment created");
  vid2.publish(2, false);
  check(painter.liveVideoSeq("/sevyn-video-2") == 0,
        "wrong magic: seq stays 0");
  check(painter.liveVideoPixels("/sevyn-video-2") == nullptr,
        "wrong magic: pixels null");

  // --- torn read: an odd sequence keeps the last good frame ---
  {
    const Painter::ImagePixels* before =
        painter.liveVideoPixels("/sevyn-video-1");
    check(redAt(before, 1, 0) == 251, "torn: good frame cached (red 251)");
    vid1.publishTorn(6, false); // writer mid-frame, pixels now x*4
    const Painter::ImagePixels* torn =
        painter.liveVideoPixels("/sevyn-video-1");
    check(redAt(torn, 1, 0) == 251,
          "torn: odd seq keeps the last good frame");
    vid1.finish(6);
    const Painter::ImagePixels* after =
        painter.liveVideoPixels("/sevyn-video-1");
    check(redAt(after, 1, 0) == 4, "torn: finished frame replaces it");
  }

  // --- camera and video share one scratch: interleaved reads stay
  // correct (each call re-fills the scratch from its own surface) ---
  {
    cam.publish(4, false); // camera frame red = x*4
    vid1.publish(8, true); // video frame red = 255 - x*4
    check(painter.liveCameraSeq() == 4, "interleave: camera seq 4");
    check(painter.liveVideoSeq("/sevyn-video-1") == 8,
          "interleave: video seq 8");
    int camRed = redAt(painter.liveCameraPixels(), 1, 0);
    int vidRed = redAt(painter.liveVideoPixels("/sevyn-video-1"), 1, 0);
    int camRedAgain = redAt(painter.liveCameraPixels(), 1, 0);
    check(camRed == 4 && vidRed == 251 && camRedAgain == 4,
          "interleave: camera 4, video 251, camera still 4");
  }

  // --- stall re-open: 1 s without an advance drops the mapping and
  // the next call re-opens the (replaced) segment ---
  {
    check(painter.liveVideoSeq("/sevyn-video-1") == 8,
          "stall: seq 8 before the stall");
    usleep(1100 * 1000);
    // Replace the segment under the same name (daemon restart).
    vid1.destroy();
    check(vid1.create("/sevyn-video-1", kVideoMagic, 64, 32, kVideoShmSize),
          "stall: replacement segment created");
    vid1.publish(6, false);
    check(painter.liveVideoSeq("/sevyn-video-1") == 0,
          "stall: stale mapping dropped, seq 0");
    check(painter.liveVideoSeq("/sevyn-video-1") == 6,
          "stall: re-opened segment reads seq 6");
  }

  // --- paint level: unknown asset paints nothing, no frame paints
  // nothing, a live frame paints, cover-fit reuses blitRgba ---
  {
    painter.beginFrame(0x000000ff); // black background
    DrawOp op;
    op.kind = DrawOp::Kind::LiveVideoImage;
    op.x = 16;
    op.y = 16;
    op.w = 32;
    op.h = 32;
    op.asset = "/sevyn-video-9"; // unknown id
    op.cover = true;
    painter.paint({op});
    check(paintedRed(painter, 20, 20) == 0,
          "paint: unknown asset paints nothing");
    op.asset = "/sevyn-video-3"; // legal name, no segment yet
    painter.paint({op});
    check(paintedRed(painter, 20, 20) == 0,
          "paint: no frame yet paints nothing");
    // Wide source (64x32) into a square box: cover crops the sides
    // (source x starts at 16, red 64 at the left edge); stretch
    // maps source x 0 to the left edge (red ~2 at the left edge).
    op.asset = "/sevyn-video-1";
    op.cover = true;
    painter.paint({op});
    check(paintedRed(painter, 16, 16) == 64,
          "paint: cover-fit crops to the center (left edge red 64)");
    painter.beginFrame(0x000000ff);
    op.cover = false;
    painter.paint({op});
    check(paintedRed(painter, 16, 16) == 2,
          "paint: stretch keeps the legacy mapping (left edge red 2)");
  }

  // --- max 4 video surfaces: the 5th distinct name never opens ---
  {
    Painter p2(64, 64);
    FakeSegment v1, v2, v3, v4, vremote;
    check(v1.create("/sevyn-video-1", kVideoMagic, 64, 32, kVideoShmSize) &&
              v2.create("/sevyn-video-2", kVideoMagic, 64, 32,
                        kVideoShmSize) &&
              v3.create("/sevyn-video-3", kVideoMagic, 64, 32,
                        kVideoShmSize) &&
              v4.create("/sevyn-video-4", kVideoMagic, 64, 32,
                        kVideoShmSize) &&
              vremote.create("/sevyn-remote-video", kVideoMagic, 64, 32,
                             kVideoShmSize),
          "max4: five segments created");
    v1.publish(2, false);
    v2.publish(2, false);
    v3.publish(2, false);
    v4.publish(2, false);
    vremote.publish(2, false);
    bool fourOpen = p2.liveVideoSeq("/sevyn-video-1") == 2 &&
                    p2.liveVideoSeq("/sevyn-video-2") == 2 &&
                    p2.liveVideoSeq("/sevyn-video-3") == 2 &&
                    p2.liveVideoSeq("/sevyn-video-4") == 2;
    check(fourOpen, "max4: four video surfaces open");
    check(p2.liveVideoSeq("/sevyn-remote-video") == 0,
          "max4: 5th surface (remote) never opens");
    check(p2.liveVideoPixels("/sevyn-remote-video") == nullptr,
          "max4: 5th surface pixels null");
    check(p2.liveVideoSeq("/sevyn-video-1") == 2,
          "max4: the first four still work");
    // liveVideoSeqs() reports the four open surfaces for the
    // Wayland re-present watch.
    auto seqs = p2.liveVideoSeqs();
    check(seqs.size() == 4 && seqs["/sevyn-video-1"] == 2 &&
              seqs["/sevyn-video-4"] == 2,
          "max4: liveVideoSeqs reports the four surfaces");
    v1.destroy();
    v2.destroy();
    v3.destroy();
    v4.destroy();
    vremote.destroy();
  }

  // --- game: stale previous frame never paints on mount ---
  {
    Painter p3(64, 64);
    FakeSegment game;
    check(game.create("/sevyn-game-1", kGameMagic, 64, 32, kVideoShmSize),
          "game: segment created");
    game.publish(2, false);  // previous game's frame, pre-mount
    check(p3.liveGamePixels("/sevyn-game-1") == nullptr,
          "game: pre-mount frame is baseline, not painted");
    game.publish(4, false);
    const Painter::ImagePixels* px = p3.liveGamePixels("/sevyn-game-1");
    check(px != nullptr && px->seq == 4,
          "game: frame paints once seq advances past baseline");
    game.destroy();
  }

  cam.destroy();
  vid1.destroy();
  vid2.destroy();
  remote.destroy();

  printf("\n%d painter live-video checks passed, %d failed\n", g_passed,
         g_failed);
  return g_failed == 0 ? 0 : 1;
}
