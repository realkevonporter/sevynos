// Sevyn Maps S1 — MapLibre core proof (no rendering).
//
// Constructs a MapLibre Map object against the vendored core archive and
// round-trips camera + map options. No style is loaded and no frame is
// rendered, so this test needs no network and no tiles — it proves the
// core links and the Map object constructs.
//
// API shape: upstream bin/render.cpp at the pinned SDK version,
// verified against the pin's own headers (include/mln/...).
// Namespace is `mln`, not `mbgl` — the mbgl -> mln rename landed
// 2026-08-14 (PR #4487) and the S1 pin c7a04219 is Dec 2026,
// post-rename; include paths moved with it (<mln/map/map.hpp>, not
// <mbgl/map/map.hpp>). The S0 spike's GO (rn-rebuild/S0-RESULT.md,
// 2026-12-10 ~23:28 EST) confirms the pin; render.cpp at the pin
// uses the 2-arg HeadlessFrontend form below, and CameraOptions
// fields are public members (center/zoom), not accessors.
// HeadlessFrontend creates a GL backend at construction, so this test
// runs under xvfb-run in CI (upstream docs: mbgl-render needs an X
// display headless, "Failed to open X display"). The S0 spike also
// proved surfaceless EGL works (EGL_PLATFORM=surfaceless); xvfb-run
// is the belt-and-braces path here.

#include <mln/gfx/headless_frontend.hpp>
#include <mln/map/camera.hpp>
#include <mln/map/map.hpp>
#include <mln/map/map_observer.hpp>
#include <mln/map/map_options.hpp>
#include <mln/storage/resource_options.hpp>
#include <mln/util/run_loop.hpp>

#include <cmath>
#include <cstdio>

namespace {

int failures = 0;

void check(bool ok, const char* what) {
  std::printf("%s: %s\n", ok ? "ok" : "FAIL", what);
  if (!ok) ++failures;
}

bool near(double a, double b, double eps = 1e-9) {
  return std::fabs(a - b) < eps;
}

} // namespace

int main() {
  // A RunLoop must exist on this thread before a Map is constructed
  // (upstream bin/render.cpp does the same).
  mln::util::RunLoop loop;

  // Headless frontend: 512x512 at 1x. Construction creates the GL
  // backend (see the header note above about xvfb-run).
  mln::HeadlessFrontend frontend({512, 512}, 1.0f);

  mln::Map map(frontend,
               mln::MapObserver::nullObserver(),
               mln::MapOptions()
                   .withMapMode(mln::MapMode::Static)
                   .withSize(frontend.getSize())
                   .withPixelRatio(1.0f),
               mln::ResourceOptions()
                   .withCachePath("/tmp/test-maplibre-core-cache.sqlite")
                   .withAssetPath("."));

  // Map-options round-trip: the options we set are the options we get.
  const mln::MapOptions opts = map.getMapOptions();
  check(opts.mapMode() == mln::MapMode::Static, "map mode is Static");
  check(opts.size().width == 512 && opts.size().height == 512,
        "map size is 512x512");
  check(near(opts.pixelRatio(), 1.0), "pixel ratio is 1");

  // Camera round-trip: jump to a camera, read it back.
  const double lat = 37.7749, lon = -122.4194, zoom = 12.0;
  map.jumpTo(
      mln::CameraOptions().withCenter(mln::LatLng{lat, lon}).withZoom(zoom));
  const mln::CameraOptions cam = map.getCameraOptions();
  check(cam.center && near(cam.center->latitude(), lat) &&
            near(cam.center->longitude(), lon),
        "camera center round-trips");
  check(cam.zoom && near(*cam.zoom, zoom), "camera zoom round-trips");

  if (failures != 0) {
    std::fprintf(stderr, "test-maplibre-core: %d failure(s)\n", failures);
    return 1;
  }
  std::printf("test-maplibre-core: PASS\n");
  return 0;
}
