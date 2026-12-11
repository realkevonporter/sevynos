// Sevyn Maps S2 — platform backend + SHM frame (see header).
#include "sevyn-map-backend.h"

#include <fcntl.h>
#include <sys/mman.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <utility>

#include <mln/gfx/backend_scope.hpp>
#include <mln/gfx/headless_frontend.hpp>
#include <mln/map/camera.hpp>
#include <mln/map/map.hpp>
#include <mln/map/map_observer.hpp>
#include <mln/map/map_options.hpp>
#include <mln/storage/resource_options.hpp>
#include <mln/style/style.hpp>
#include <mln/util/image.hpp>
#include <mln/util/run_loop.hpp>

#include "../../../map/map-frame.h"

namespace sevyn::fabric {
namespace {

// Records a style/tile load failure so renderFrame() can report it
// instead of timing out. Everything else is the null observer.
class BackendObserver final : public mln::MapObserver {
 public:
  void onDidFailLoadingMap(mln::MapLoadError, const std::string& message) override {
    failure = message;
  }
  std::string failure;
};

uint64_t nowMs() {
  return static_cast<uint64_t>(
      std::chrono::duration_cast<std::chrono::milliseconds>(
          std::chrono::system_clock::now().time_since_epoch())
          .count());
}

bool fail(std::string* error, std::string message) {
  if (error) *error = std::move(message);
  return false;
}

// Surfaceless EGL, selected explicitly (S0: the default EGL display
// fails headless with eglInitialize() failed). Mesa reads
// EGL_PLATFORM when the display is created, and MapLibre creates its
// EGL display lazily — not necessarily inside the frontend
// constructor, but on first render — so the variable must be set
// around both start() and every renderFrame() pump. It is restored
// after each, so a presenter in the same process (S3/S4) keeps its
// own platform selection. If the caller already set EGL_PLATFORM,
// it is respected as-is.
struct SurfacelessPlatformEnv {
  SurfacelessPlatformEnv() {
    const char* previous = std::getenv("EGL_PLATFORM");
    hadPrevious_ = previous != nullptr;
    if (!hadPrevious_) setenv("EGL_PLATFORM", "surfaceless", 1);
  }
  ~SurfacelessPlatformEnv() {
    if (!hadPrevious_) unsetenv("EGL_PLATFORM");
  }
  bool hadPrevious_ = false;
};

} // namespace

struct SevynMapBackend::Impl {
  explicit Impl(SevynMapBackendOptions opts) : options(std::move(opts)) {
    shmName = std::string(MAP_SHM_PREFIX) + std::to_string(options.id);
  }
  ~Impl() {
    map.reset();
    frontend.reset();
    observer.reset();
    loop.reset();
    if (shmBase) {
      munmap(shmBase, MAP_SHM_SIZE);
      shmBase = nullptr;
    }
    if (shmCreated) shm_unlink(shmName.c_str());
  }

  SevynMapBackendOptions options;
  std::string shmName;
  bool started = false;
  uint64_t frameNo = 0;
  uint32_t seq = 0;

  void* shmBase = nullptr;
  bool shmCreated = false;

  // Destruction order matters: map, then frontend, then observer,
  // then the run loop (the destructor resets in that order).
  std::unique_ptr<mln::util::RunLoop> loop;
  std::unique_ptr<BackendObserver> observer;
  std::unique_ptr<mln::HeadlessFrontend> frontend;
  std::unique_ptr<mln::Map> map;
};

SevynMapBackend::SevynMapBackend(SevynMapBackendOptions options)
    : impl_(std::make_unique<Impl>(std::move(options))) {}

SevynMapBackend::~SevynMapBackend() = default;

const std::string& SevynMapBackend::shmName() const { return impl_->shmName; }

uint64_t SevynMapBackend::frameNo() const { return impl_->frameNo; }

bool SevynMapBackend::start(std::string* error) {
  Impl& impl = *impl_;
  const SevynMapBackendOptions& o = impl.options;
  if (impl.started) return fail(error, "backend already started");
  if (o.id < 1 || o.id > MAP_MAX_MAPS)
    return fail(error, "map id out of range 1.." + std::to_string(MAP_MAX_MAPS));
  const int frameW = static_cast<int>(std::lround(o.width * o.pixelRatio));
  const int frameH = static_cast<int>(std::lround(o.height * o.pixelRatio));
  if (o.width <= 0 || o.height <= 0 || frameW > MAP_FRAME_MAX_W ||
      frameH > MAP_FRAME_MAX_H)
    return fail(error, "map size out of range");
  if (o.styleUrl.empty()) return fail(error, "style URL is empty");

  // SHM segment first: a reader that opens it before the first frame
  // sees a valid header with seq 0 (no frame yet), never garbage.
  shm_unlink(impl.shmName.c_str()); // stale segment from a dead host
  int fd = shm_open(impl.shmName.c_str(), O_CREAT | O_EXCL | O_RDWR, 0644);
  if (fd < 0)
    return fail(error, "shm_open " + impl.shmName + ": " + std::strerror(errno));
  impl.shmCreated = true;
  if (ftruncate(fd, MAP_SHM_SIZE) != 0) {
    std::string message = "ftruncate " + impl.shmName + ": " + std::strerror(errno);
    close(fd);
    return fail(error, message);
  }
  impl.shmBase = mmap(nullptr, MAP_SHM_SIZE, PROT_READ | PROT_WRITE,
                      MAP_SHARED, fd, 0);
  close(fd);
  if (impl.shmBase == MAP_FAILED) {
    impl.shmBase = nullptr;
    return fail(error, "mmap " + impl.shmName + ": " + std::strerror(errno));
  }
  std::memset(impl.shmBase, 0, MAP_SHM_SIZE);
  auto* header = static_cast<cam_frame_header*>(impl.shmBase);
  header->magic = MAP_FRAME_MAGIC;
  header->width = static_cast<uint32_t>(frameW);
  header->height = static_cast<uint32_t>(frameH);

  SurfacelessPlatformEnv surfacelessEnv;

  try {
    impl.loop = std::make_unique<mln::util::RunLoop>();
    impl.observer = std::make_unique<BackendObserver>();
    impl.frontend = std::make_unique<mln::HeadlessFrontend>(
        mln::Size{static_cast<uint32_t>(o.width),
                  static_cast<uint32_t>(o.height)},
        o.pixelRatio);
    impl.map = std::make_unique<mln::Map>(
        *impl.frontend, *impl.observer,
        mln::MapOptions()
            .withMapMode(mln::MapMode::Static)
            .withSize(impl.frontend->getSize())
            .withPixelRatio(o.pixelRatio),
        mln::ResourceOptions()
            .withCachePath(o.cachePath)
            .withAssetPath(o.assetPath));
  } catch (const std::exception& e) {
    return fail(error, std::string("MapLibre frontend creation failed: ") + e.what());
  }

  impl.map->getStyle().loadURL(o.styleUrl);
  setCamera(o.latitude, o.longitude, o.zoom, o.bearing, o.pitch);
  impl.started = true;
  return true;
}

void SevynMapBackend::setCamera(double latitude, double longitude, double zoom,
                                double bearing, double pitch) {
  Impl& impl = *impl_;
  impl.options.latitude = latitude;
  impl.options.longitude = longitude;
  impl.options.zoom = zoom;
  impl.options.bearing = bearing;
  impl.options.pitch = pitch;
  if (impl.map) {
    impl.map->jumpTo(mln::CameraOptions()
                         .withCenter(mln::LatLng{latitude, longitude})
                         .withZoom(zoom)
                         .withBearing(bearing)
                         .withPitch(pitch));
  }
}

bool SevynMapBackend::renderFrame(int timeoutMs, std::string* error) {
  Impl& impl = *impl_;
  if (!impl.started) return fail(error, "backend not started");
  impl.observer->failure.clear();

  // The HeadlessFrontend::render() pump, with a deadline: renderStill
  // calls back once all resources are loaded and a complete render
  // has occurred; readStillImage() is the GL readback into CPU pixels.
  SurfacelessPlatformEnv surfacelessEnv;
  mln::PremultipliedImage image;
  std::exception_ptr renderError;
  bool done = false;
  {
    mln::gfx::BackendScope guard{*impl.frontend->getBackend()};
    impl.map->renderStill([&](const std::exception_ptr& e) {
      if (e) {
        renderError = e;
      } else {
        image = impl.frontend->readStillImage();
      }
      done = true;
    });
    const auto deadline = std::chrono::steady_clock::now() +
                          std::chrono::milliseconds(timeoutMs);
    while (!done && impl.observer->failure.empty() &&
           std::chrono::steady_clock::now() < deadline) {
      mln::util::RunLoop::Get()->runOnce();
    }
  }
  if (!impl.observer->failure.empty())
    return fail(error, "map load failed: " + impl.observer->failure);
  if (renderError) {
    try {
      std::rethrow_exception(renderError);
    } catch (const std::exception& e) {
      return fail(error, std::string("map render failed: ") + e.what());
    }
  }
  if (!done || !image.valid())
    return fail(error, "map render timed out after " +
                           std::to_string(timeoutMs) + " ms");

  const int frameW = static_cast<int>(image.size.width);
  const int frameH = static_cast<int>(image.size.height);
  if (frameW > MAP_FRAME_MAX_W || frameH > MAP_FRAME_MAX_H)
    return fail(error, "rendered frame exceeds SHM capacity");

  // Publish under the seqlock: odd while writing, even when complete.
  // MapLibre pixels are premultiplied RGBA; the SHM layout is
  // straight-alpha RGBA (camera/video), so un-premultiply on copy.
  auto* header = static_cast<cam_frame_header*>(impl.shmBase);
  uint8_t* dst = const_cast<uint8_t*>(cam_frame_pixels(header));
  impl.seq += 2;
  cam_frame_begin_write(header, impl.seq);
  header->magic = MAP_FRAME_MAGIC;
  header->width = static_cast<uint32_t>(frameW);
  header->height = static_cast<uint32_t>(frameH);
  header->timestamp_ms = nowMs();
  header->frame_no = impl.frameNo + 1;
  const uint8_t* src = image.data.get();
  const size_t pixels = static_cast<size_t>(frameW) * frameH;
  for (size_t i = 0; i < pixels; ++i) {
    const uint8_t* s = src + i * 4;
    uint8_t* d = dst + i * 4;
    const uint32_t a = s[3];
    if (a == 255 || a == 0) {
      d[0] = s[0];
      d[1] = s[1];
      d[2] = s[2];
    } else {
      d[0] = static_cast<uint8_t>(std::min(255u, s[0] * 255u / a));
      d[1] = static_cast<uint8_t>(std::min(255u, s[1] * 255u / a));
      d[2] = static_cast<uint8_t>(std::min(255u, s[2] * 255u / a));
    }
    d[3] = s[3];
  }
  cam_frame_end_write(header, impl.seq);
  ++impl.frameNo;
  return true;
}

} // namespace sevyn::fabric
