// SevynOS — Sevyn Browser presenter/painter test (WebFrame).
//
// Renders WebFrame DrawOps through BOTH paint paths (CPU painter +
// GPU presenter on llvmpipe, the path the GF65 uses) against fake
// web SHM segments (cam_frame_header layout, magic SEVYNWEB,
// seqlock publish — a stand-in SevynWebView session in-process)
// and checks real pixels:
//   A. WebFrame radius 20 — frame visible, corners masked. The
//      frame is 201x161: web frames may be odd-sized (a browser
//      viewport), unlike the codec-shaped live surfaces.
//   B. WebFrame radius 0 — square corners, second view's frame.
//   C. WebFrame /sevyn-web-9 (id out of range) — paints nothing.
//   D. WebFrame /sevyn-web-3 with the wrong magic — paints nothing.
//   E. WebFrame /sevyn-web-4, legal name, no segment — nothing.
//   F. Frame advance (page damage) — repaint shows the new frame
//      on both paths; liveWebSeqs() reports the advance (the
//      maybeRepaintLiveImage watch input).
//   G. Static stall: a still page keeps its seq and pixels past
//      the 1 s video-stall window (no blank/repaint churn), and a
//      replaced segment (WebView remount) is adopted in place.
//
// Build (same host flags as test-presenter-map-frame.cc):
//   g++ -O2 -std=c++17 -Wall -Wextra -DSEVYN_HAVE_EGL=1 -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng egl glesv2 wayland-egl
//          wayland-client)
//        -o /tmp/test-presenter-web-frame
//        v2/rn/host/test-presenter-web-frame.cc
//        v2/rn/host/genesis-presenter.cc v2/rn/host/painter.cc
//        v2/rn/host/font-registry.cc v2/rn/host/common.cc
//        $(pkg-config --libs freetype2 libpng egl glesv2 wayland-egl
//          wayland-client) -ldl -lpthread
// Run: LIBGL_ALWAYS_SOFTWARE=1 /tmp/test-presenter-web-frame [outdir]
#include <csignal>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <set>
#include <string>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

#include <dlfcn.h>

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES2/gl2.h>
#include <wayland-client.h>
#include <wayland-egl.h>

#include "../../camera/camera-frame.h"
#include "../../browser-webd/web-frame.h"
#include "common.h"
#include "genesis-presenter.h"
#include "painter.h"

using namespace sevyn;

// ---- EGL/Wayland interposition (same shape as
// test-presenter-radius.cc: Mesa surfaceless pbuffer) ----
namespace {
int g_pbW = 640;
int g_pbH = 400;
} // namespace

extern "C" EGLDisplay eglGetDisplay(EGLNativeDisplayType display) {
  (void)display;
  return eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA,
                               EGL_DEFAULT_DISPLAY, nullptr);
}

extern "C" EGLBoolean eglChooseConfig(EGLDisplay dpy,
                                      const EGLint* attrib_list,
                                      EGLConfig* configs,
                                      EGLint config_size,
                                      EGLint* num_config) {
  using RealFn = EGLBoolean (*)(EGLDisplay, const EGLint*, EGLConfig*,
                                EGLint, EGLint*);
  static RealFn realFn = nullptr;
  if (!realFn)
    realFn = (RealFn)dlsym(RTLD_NEXT, "eglChooseConfig");
  EGLint attribs[64];
  int n = 0;
  if (attrib_list) {
    for (int i = 0; attrib_list[i] != EGL_NONE && n < 62; i += 2) {
      attribs[n++] = attrib_list[i];
      attribs[n++] = attrib_list[i + 1];
      if (attribs[n - 2] == EGL_SURFACE_TYPE)
        attribs[n - 1] = EGL_PBUFFER_BIT;
    }
  }
  attribs[n] = EGL_NONE;
  return realFn(dpy, attribs, configs, config_size, num_config);
}

extern "C" EGLSurface eglCreateWindowSurface(EGLDisplay dpy,
                                             EGLConfig config,
                                             EGLNativeWindowType win,
                                             const EGLint* attrib_list) {
  (void)win;
  (void)attrib_list;
  const EGLint pb[] = {EGL_WIDTH, g_pbW, EGL_HEIGHT, g_pbH, EGL_NONE};
  return eglCreatePbufferSurface(dpy, config, pb);
}

extern "C" EGLBoolean eglSwapBuffers(EGLDisplay dpy, EGLSurface surface) {
  (void)dpy;
  (void)surface;
  return EGL_TRUE;
}

extern "C" struct wl_egl_window* wl_egl_window_create(
    struct wl_surface* surface, int width, int height) {
  (void)surface;
  (void)width;
  (void)height;
  return (struct wl_egl_window*)0x1234;
}
extern "C" void wl_egl_window_resize(struct wl_egl_window* window,
                                     int width, int height, int dx,
                                     int dy) {
  (void)window;
  (void)width;
  (void)height;
  (void)dx;
  (void)dy;
}
extern "C" void wl_egl_window_destroy(struct wl_egl_window* window) {
  (void)window;
}

// ---- checks ----------------------------------------------------------
namespace {

int g_passed = 0;
int g_failed = 0;

void check(bool cond, const char* name) {
  printf("%s - %s\n", cond ? "ok" : "FAIL", name);
  if (cond) {
    g_passed++;
  } else {
    g_failed++;
  }
}

bool near(int v, int want, int tol) { return abs(v - want) <= tol; }

// One fake backend segment: cam_frame_header + RGBA in SHM.
struct FakeSegment {
  std::string name;
  int fd = -1;
  void* map = nullptr;
  int w = 0, h = 0;

  cam_frame_header* header() {
    return static_cast<cam_frame_header*>(map);
  }

  bool create(const std::string& n, uint64_t magic, int width,
              int height) {
    name = n;
    w = width;
    h = height;
    shm_unlink(name.c_str());
    fd = shm_open(name.c_str(), O_CREAT | O_RDWR, 0600);
    if (fd < 0)
      return false;
    if (ftruncate(fd, (off_t)WEB_SHM_SIZE) != 0)
      return false;
    map = mmap(nullptr, WEB_SHM_SIZE, PROT_READ | PROT_WRITE,
               MAP_SHARED, fd, 0);
    if (map == MAP_FAILED)
      return false;
    memset(map, 0, WEB_SHM_SIZE);
    header()->magic = magic;
    header()->width = (uint32_t)width;
    header()->height = (uint32_t)height;
    return true;
  }

  // Publish a varied "web page" pattern: red ramps with x, green
  // with y, blue with x+y — thousands of distinct colours, every
  // pixel position-identifiable. `inverted` flips red (page damage
  // repainting a different view).
  void publish(uint32_t seq, bool inverted) {
    cam_frame_begin_write(header(), seq);
    uint8_t* px = const_cast<uint8_t*>(cam_frame_pixels(header()));
    for (int y = 0; y < h; y++) {
      for (int x = 0; x < w; x++) {
        uint8_t* p = px + ((size_t)y * w + x) * 4;
        int r = w > 1 ? x * 255 / (w - 1) : 0;
        p[0] = (uint8_t)(inverted ? 255 - r : r);
        p[1] = (uint8_t)(h > 1 ? y * 255 / (h - 1) : 0);
        p[2] = (uint8_t)((x + y) % 256);
        p[3] = 255;
      }
    }
    cam_frame_end_write(header(), seq);
  }

  void destroy() {
    if (map && map != MAP_FAILED)
      munmap(map, WEB_SHM_SIZE);
    if (fd >= 0)
      close(fd);
    shm_unlink(name.c_str());
    map = nullptr;
    fd = -1;
  }
};

DrawOp webOp(float x, float y, float w, float h, float radius,
             const std::string& asset) {
  DrawOp op;
  op.kind = DrawOp::Kind::WebFrame;
  op.x = x;
  op.y = y;
  op.w = w;
  op.h = h;
  op.radius = radius;
  op.asset = asset;
  return op;
}

constexpr uint32_t kWhite = 0xffffffff;
const int W = 640;
const int H = 400;

// Painted-output readers, unified over the two buffers: CPU pixels
// are uint32 0x00RRGGBB, GPU readback is RGBA bytes (flipped y-down
// by the caller).
struct Frame {
  const uint8_t* px;
  int stride;
  bool gpu;
  void at(int x, int y, int& r, int& g, int& b) const {
    if (gpu) {
      size_t i = (size_t)y * stride + (size_t)x * 4;
      r = px[i];
      g = px[i + 1];
      b = px[i + 2];
    } else {
      uint32_t v = *reinterpret_cast<const uint32_t*>(
          px + (size_t)y * stride + (size_t)x * 4);
      r = (int)((v >> 16) & 0xff);
      g = (int)((v >> 8) & 0xff);
      b = (int)(v & 0xff);
    }
  }
  bool isWhite(int x, int y) const {
    int r, g, b;
    at(x, y, r, g, b);
    return r == 255 && g == 255 && b == 255;
  }
  int distinctColours(int x0, int y0, int w, int h) const {
    std::set<uint32_t> seen;
    for (int y = y0; y < y0 + h; y += 2)
      for (int x = x0; x < x0 + w; x += 2) {
        int r, g, b;
        at(x, y, r, g, b);
        seen.insert(((uint32_t)r << 16) | ((uint32_t)g << 8) |
                    (uint32_t)b);
      }
    return (int)seen.size();
  }
};

void checkFrame(const Frame& f, const char* tag, bool invertedA) {
  char name[128];
  int r, g, b;
  // A centre (120,100): source ~(100,80) of 200x160.
  f.at(120, 100, r, g, b);
  printf("  [%s] A centre (120,100): rgb %d %d %d\n", tag, r, g, b);
  snprintf(name, sizeof(name), "[%s] A web frame visible at centre",
           tag);
  check(near(r, invertedA ? 127 : 128, 6) && near(g, 128, 6), name);
  snprintf(name, sizeof(name), "[%s] A radius corner masked", tag);
  check(f.isWhite(22, 22), name);
  snprintf(name, sizeof(name), "[%s] A varied colours painted", tag);
  int distinct = f.distinctColours(30, 30, 180, 140);
  printf("  [%s] A distinct colours: %d\n", tag, distinct);
  check(distinct > 1000, name);
  // B centre (360,100): inverted pattern source ~(100,80).
  f.at(360, 100, r, g, b);
  snprintf(name, sizeof(name), "[%s] B second web view own frame", tag);
  check(near(r, 127, 6) && near(g, 128, 6), name);
  snprintf(name, sizeof(name), "[%s] B radius 0 square corner", tag);
  check(!f.isWhite(262, 22), name);
  snprintf(name, sizeof(name), "[%s] C unknown id paints nothing",
           tag);
  check(f.isWhite(70, 260), name);
  snprintf(name, sizeof(name), "[%s] D wrong magic paints nothing",
           tag);
  check(f.isWhite(210, 260), name);
  snprintf(name, sizeof(name), "[%s] E no segment paints nothing",
           tag);
  check(f.isWhite(350, 260), name);
}

} // namespace

int main(int argc, char** argv) {
  signal(SIGPIPE, SIG_IGN);
  (void)argc;
  (void)argv;

  FakeSegment web1, web2, web3;
  check(web1.create("/sevyn-web-1", WEB_FRAME_MAGIC, 201, 161),
        "segment web-1 created");
  check(web2.create("/sevyn-web-2", WEB_FRAME_MAGIC, 200, 160),
        "segment web-2 created");
  check(web3.create("/sevyn-web-3", CAM_FRAME_MAGIC, 200, 160),
        "segment web-3 (wrong magic) created");
  shm_unlink("/sevyn-web-4");
  web1.publish(2, false);
  web2.publish(2, true);
  web3.publish(2, false);

  const std::vector<DrawOp> ops = {
      webOp(20, 20, 200, 160, 20, "/sevyn-web-1"),   // A
      webOp(260, 20, 200, 160, 0, "/sevyn-web-2"),   // B
      webOp(20, 220, 100, 80, 0, "/sevyn-web-9"),    // C unknown
      webOp(160, 220, 100, 80, 0, "/sevyn-web-3"),   // D wrong magic
      webOp(300, 220, 100, 80, 0, "/sevyn-web-4"),   // E no segment
  };

  // ---- allow-list + seq surface (CPU painter) ----
  Painter cpu(W, H);
  check(cpu.liveWebSeq("/sevyn-web-1") == 2, "seq: web-1 at 2");
  check(cpu.liveWebSeq("/sevyn-web-9") == 0, "allow: id 9 rejected");
  check(cpu.liveWebSeq("/sevyn-web-0") == 0, "allow: id 0 rejected");
  check(cpu.liveWebSeq("/sevyn-web-12") == 0, "allow: id 12 rejected");
  check(cpu.liveWebSeq("/sevyn-web-") == 0, "allow: empty rejected");
  check(cpu.liveWebSeq("/tmp/evil") == 0, "allow: foreign rejected");
  check(cpu.liveWebPixels("/sevyn-web-9") == nullptr,
        "allow: pixels null for id 9");
  check(cpu.liveWebSeq("/sevyn-web-3") == 0,
        "allow: wrong magic seq 0");
  check(cpu.liveWebPixels("/sevyn-web-3") == nullptr,
        "allow: wrong magic pixels null");

  // ---- CPU painter ----
  cpu.beginFrame(kWhite);
  cpu.paint(ops);
  printf("--- CPU painter ---\n");
  checkFrame(Frame{cpu.pixels(), cpu.stride(), false}, "cpu", false);

  // ---- GPU presenter (the path the GF65 uses) ----
  Painter textSource(W, H);
  GenesisPresenter presenter;
  if (!presenter.init((wl_display*)0x1, (wl_surface*)0x2, W, H)) {
    printf("FAIL - presenter init (no EGL)\n");
    return 2;
  }
  printf("presenter renderer: %s\n", presenter.renderer().c_str());
  check(strstr(presenter.renderer().c_str(), "llvmpipe") != nullptr,
        "renderer is Mesa llvmpipe");
  auto presentGpu = [&]() {
    if (!presenter.present(ops, kWhite, textSource)) {
      printf("FAIL - presenter present\n");
      exit(2);
    }
    std::vector<uint8_t> buf((size_t)W * H * 4);
    glReadPixels(0, 0, W, H, GL_RGBA, GL_UNSIGNED_BYTE, buf.data());
    std::vector<uint8_t> fb((size_t)W * H * 4);
    for (int y = 0; y < H; y++)
      memcpy(fb.data() + (size_t)y * W * 4,
             buf.data() + (size_t)(H - 1 - y) * W * 4, (size_t)W * 4);
    return fb;
  };
  printf("--- GPU presenter ---\n");
  {
    std::vector<uint8_t> fb = presentGpu();
    checkFrame(Frame{fb.data(), W * 4, true}, "gpu", false);
  }

  // ---- F: frame advance repaints both paths ----
  web1.publish(4, true); // page damage: red inverts
  check(cpu.liveWebSeq("/sevyn-web-1") == 4, "advance: seq 4");
  auto seqs = cpu.liveWebSeqs();
  check(seqs["/sevyn-web-1"] == 4,
        "advance: liveWebSeqs reports 4 (repaint watch)");
  cpu.beginFrame(kWhite);
  cpu.paint(ops);
  printf("--- after advance ---\n");
  checkFrame(Frame{cpu.pixels(), cpu.stride(), false}, "cpu", true);
  {
    std::vector<uint8_t> fb = presentGpu();
    checkFrame(Frame{fb.data(), W * 4, true}, "gpu", true);
  }

  // ---- G: static stall + segment replacement adoption ----
  usleep(1100 * 1000);
  check(cpu.liveWebSeq("/sevyn-web-1") == 4,
        "static: seq held past the stall window (no churn)");
  {
    const Painter::ImagePixels* img = cpu.liveWebPixels("/sevyn-web-1");
    check(img && img->w == 201 && img->h == 161,
          "static: pixels still served");
  }
  // Remount: segment replaced under the same name, new view.
  web1.destroy();
  check(web1.create("/sevyn-web-1", WEB_FRAME_MAGIC, 201, 161),
        "remount: replacement segment created");
  web1.publish(2, false);
  usleep(1100 * 1000);
  check(cpu.liveWebSeq("/sevyn-web-1") == 2,
        "remount: replaced segment adopted (seq 2, no blip)");
  cpu.beginFrame(kWhite);
  cpu.paint(ops);
  checkFrame(Frame{cpu.pixels(), cpu.stride(), false}, "cpu", false);

  web1.destroy();
  web2.destroy();
  web3.destroy();

  printf("\n%d web-frame checks passed, %d failed\n", g_passed,
         g_failed);
  return g_failed == 0 ? 0 : 1;
}
