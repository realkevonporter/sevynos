// SevynOS v2 B1d — SevynOS ImageManager (see sevyn-image-manager.cc).
//
// The platform ImageManager for RN 0.88 (facebook::react::ImageManager):
// registered in the Fabric ContextContainer under ImageManagerKey by
// sevyn-fabric.cc, so ImageComponentDescriptor::adopt wires it into
// every ImageShadowNode (getManagerByName falls back to the vendored
// cxx stub when the key is absent — that stub never loads anything,
// so without this registration every <Image> stays blank).
#pragma once

#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>

#include <react/renderer/imagemanager/ImageManager.h>
#include <react/renderer/imagemanager/primitives.h>

#include "../image-decode.h"

namespace sevyn::fabric {

// Metadata carried on a completed ImageResponse (the image itself is
// the shared DecodedImage). A future observer recovers both with
// static_pointer_cast from ImageResponse::getImage()/getMetadata().
struct SevynImageMetadata {
  int width = 0;
  int height = 0;
  std::string path; // resolved local file the pixels came from
};

// The platform ImageManager for RN 0.88. requestImage resolves the
// source and decodes it synchronously on the JS thread (local files
// only — the host has no image fetcher yet), completes the request's
// observer coordinator with the decoded RGBA (so a later observer
// gets didReceiveImage immediately, per the coordinator's contract),
// and caches by URI. Live sources (camera:live / video:*) are NOT
// decoded — the mount paints them from the live SHM frames, so the
// request is left uncompleted and the mount never consults it for
// them. Remote (http/https) sources fail: B1d has no fetcher, and a
// request that can never complete would hang the ImageState on
// Loading forever. Load events (onLoad/onError) are B2: no observer
// is attached in B1d, so the coordinator completion is contract
// fidelity for future observers, not a visible event yet.
class SevynImageManager final : public facebook::react::ImageManager {
 public:
  explicit SevynImageManager(
      const std::shared_ptr<const facebook::react::ContextContainer>& contextContainer);

  facebook::react::ImageRequest requestImage(
      const facebook::react::ImageSource& imageSource,
      facebook::react::SurfaceId surfaceId,
      const facebook::react::ImageRequestParams& imageRequestParams = {},
      facebook::react::Tag tag = {}) const override;

  // Resolve an ImageSource to a local filesystem path ("" when the
  // source is not a local file: remote URIs, live sources, invalid
  // sources, relative paths). Rules, in order:
  //   * file:// URIs — strip the scheme (a leading localhost segment
  //     is dropped too); the rest must be an absolute path;
  //   * absolute paths — as-is;
  //   * anything with a scheme left (http://, asset:, ...) — not a
  //     local file, B1d has no fetcher for it;
  //   * relative paths — no base to resolve against (the bundle dir
  //     is not plumbed into the runtime yet; B2).
  // Shared by requestImage and the mount (sevyn-mount.cc), so the
  // two never disagree about which source is a file.
  static std::string resolveLocalPath(
      const facebook::react::ImageSource& source);

  // A live source (camera:live / video:remote / video:live:N) is
  // painted by the mount from the live SHM frames, never decoded.
  static bool isLiveSource(const std::string& uri);

  // The SHM name a live source paints from ("" when not a live
  // source): camera:live -> /sevyn-camera-frame, video:remote ->
  // /sevyn-remote-video, video:live:N -> /sevyn-video-N. The painter
  // opens only the legal segment names, so an id outside 1..4 paints
  // nothing — the same allow-list the reconciler relies on.
  static std::string liveSourceAsset(const std::string& uri);

  // Decoded-image cache lookup by source URI (nullptr on a miss).
  // The mount does not use it — the painter decodes by path; the
  // cache serves repeat requestImage calls + future observers.
  std::shared_ptr<const sevyn::DecodedImage> cachedImage(
      const std::string& uri) const;

 private:
  mutable std::mutex mutex_;
  mutable std::unordered_map<std::string,
                             std::shared_ptr<const sevyn::DecodedImage>>
      cache_;
};

} // namespace sevyn::fabric
