// SevynOS v2 B1d — SevynOS ImageManager (see sevyn-image-manager.h).
//
// requestImage is synchronous: the host has no image-fetch thread and
// no async loader yet, and Fabric calls it on the JS thread at layout
// time. A local-file decode is one file read + one decode (the sample
// photo is ~700 KB); the URI-keyed cache makes repeat requests free.
// The painter decodes the same file again at first paint (its own
// path-keyed cache) — one extra decode per unique image per mount.
// Unifying the two caches (the mount handing the manager's pixels to
// the presenter) is a B2 follow-up: DrawOp carries a path, not
// pixels, so B1d cannot do it without changing the op shape.
#include "sevyn-image-manager.h"

#include <react/renderer/imagemanager/ImageRequest.h>
#include <react/renderer/imagemanager/ImageResponse.h>
#include <react/renderer/imagemanager/ImageResponseObserverCoordinator.h>

#include "../../camera/camera-frame.h"
#include "../../video/video-frame.h"
#include "common.h"

namespace sevyn::fabric {

namespace {

// The calls remote-video segment name. The painter holds the same
// literal (its kRemoteVideoShmName); there is no canonical constant
// for it — video-frame.h only defines the /sevyn-video- prefix.
constexpr const char* kRemoteVideoShmName = "/sevyn-remote-video";
constexpr const char* kVideoLivePrefix = "video:live:";

} // namespace

SevynImageManager::SevynImageManager(
    const std::shared_ptr<const facebook::react::ContextContainer>& contextContainer)
    : ImageManager(contextContainer) {}

bool SevynImageManager::isLiveSource(const std::string& uri) {
  return uri == "camera:live" || uri == "video:remote" ||
      uri.rfind(kVideoLivePrefix, 0) == 0;
}

std::string SevynImageManager::liveSourceAsset(const std::string& uri) {
  if (uri == "camera:live")
    return CAM_FRAME_SHM_NAME;
  if (uri == "video:remote")
    return kRemoteVideoShmName;
  if (uri.rfind(kVideoLivePrefix, 0) == 0)
    return std::string(VIDEO_SHM_PREFIX) +
        uri.substr(std::string(kVideoLivePrefix).size());
  return {};
}

std::string SevynImageManager::resolveLocalPath(
    const facebook::react::ImageSource& source) {
  if (source.type == facebook::react::ImageSource::Type::Invalid)
    return {};
  std::string uri = source.uri;
  if (uri.empty() || isLiveSource(uri))
    return {};
  // file:// URIs (Metro / resolveAssetSource for file-based bundles):
  // strip the scheme; a leading localhost segment is dropped too.
  if (uri.rfind("file://", 0) == 0) {
    uri = uri.substr(7);
    if (uri.rfind("localhost/", 0) == 0)
      uri = uri.substr(std::string("localhost/").size());
  }
  // Anything with a scheme left (http://, asset:, ...) is not a local
  // file — B1d has no fetcher and no bundle-relative resolution.
  if (uri.find("://") != std::string::npos)
    return {};
  if (uri.empty() || uri[0] != '/')
    return {}; // relative paths have no base to resolve against (B2)
  return uri;
}

std::shared_ptr<const sevyn::DecodedImage> SevynImageManager::cachedImage(
    const std::string& uri) const {
  std::lock_guard<std::mutex> lock(mutex_);
  auto it = cache_.find(uri);
  return it == cache_.end() ? nullptr : it->second;
}

facebook::react::ImageRequest SevynImageManager::requestImage(
    const facebook::react::ImageSource& imageSource,
    facebook::react::SurfaceId /*surfaceId*/,
    const facebook::react::ImageRequestParams& /*imageRequestParams*/,
    facebook::react::Tag /*tag*/) const {
  facebook::react::ImageRequest request(imageSource, nullptr);
  auto coordinator = request.getSharedObserverCoordinator();
  const std::string& uri = imageSource.uri;

  // One failure path for every way a request can fail: complete the
  // coordinator as Failed (so a later observer gets didReceiveFailure
  // instead of hanging on Loading) and log the reason.
  auto fail = [&](const std::string& reason) {
    coordinator->nativeImageResponseFailed(
        facebook::react::ImageLoadError{std::make_shared<std::string>(
            reason + ": " + uri)});
    logLine("SEVYN_IMAGE request failed uri=%s (%s)", uri.c_str(),
            reason.c_str());
  };

  // Live sources are painted by the mount from the live SHM frames —
  // there is no file to decode, so the request is left uncompleted;
  // the mount routes them before file resolution and never consults
  // the request for them. (Load events for live sources are B2.)
  if (isLiveSource(uri))
    return request;

  std::string path = resolveLocalPath(imageSource);
  if (path.empty()) {
    fail(imageSource.type ==
                facebook::react::ImageSource::Type::Remote
            ? "remote image fetch is not implemented (B1d serves local files only)"
            : "no local file for image source");
    return request;
  }

  // Cache: honour the source's cache strategy. Reload re-decodes and
  // overwrites; OnlyIfCached never decodes (a miss fails); Default /
  // ForceCache serve the cached decode when present.
  using CacheStrategy = facebook::react::ImageSource::CacheStategy;
  bool reload = imageSource.cache == CacheStrategy::Reload;
  bool onlyIfCached = imageSource.cache == CacheStrategy::OnlyIfCached;
  std::shared_ptr<const sevyn::DecodedImage> decoded;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = cache_.find(uri);
    if (it != cache_.end())
      decoded = it->second;
  }
  if (!decoded && onlyIfCached) {
    fail("image not in cache (only-if-cached)");
    return request;
  }
  if (!decoded || reload) {
    sevyn::DecodedImage fresh;
    if (!sevyn::decodeImageFile(path, fresh)) {
      fail("decode failed");
      return request;
    }
    decoded = std::make_shared<const sevyn::DecodedImage>(std::move(fresh));
    std::lock_guard<std::mutex> lock(mutex_);
    cache_[uri] = decoded;
  }

  auto metadata = std::make_shared<SevynImageMetadata>();
  metadata->width = decoded->w;
  metadata->height = decoded->h;
  metadata->path = path;
  // ImageResponse takes shared_ptr<void>; decoded is shared_ptr<const
  // DecodedImage> and const T* does not convert to void*, so the const
  // is cast off at this boundary — the image is never mutated through
  // the void pointer (a future observer recovers it with
  // static_pointer_cast<const DecodedImage>, per the header).
  coordinator->nativeImageResponseComplete(
      facebook::react::ImageResponse{
          std::shared_ptr<void>(
              std::const_pointer_cast<sevyn::DecodedImage>(decoded)),
          std::shared_ptr<void>(metadata)});
  logLine("SEVYN_IMAGE request uri=%s %dx%d", uri.c_str(), decoded->w,
          decoded->h);
  return request;
}

} // namespace sevyn::fabric
