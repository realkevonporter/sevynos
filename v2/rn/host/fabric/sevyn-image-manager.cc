// SevynOS v2 B1d/B2 — SevynOS ImageManager (see sevyn-image-manager.h).
//
// requestImage is synchronous for local files: the host has no image
// decode thread and Fabric calls it on the JS thread at layout time.
// A local-file decode is one file read + one decode (the sample photo
// is ~700 KB); the URI-keyed cache makes repeat requests free. The
// painter decodes the same file again at first paint (its own
// path-keyed cache) — one extra decode per unique image per mount.
// Unifying the two caches (the mount handing the manager's pixels to
// the presenter) is a later follow-up: DrawOp carries a path, not
// pixels, so B1d could not do it without changing the op shape.
//
// Remote (http/https) sources fetch on a detached background thread:
// network I/O never blocks JS, and the request returns Loading
// immediately. The thread decodes, caches (memory + a disk cache file
// the mount paints from), and completes the coordinator. See the
// header for the threading contract (completion happens on the fetch
// thread — safe while no observer is attached).
#include "sevyn-image-manager.h"

#include <react/renderer/imagemanager/ImageRequest.h>
#include <react/renderer/imagemanager/ImageResponse.h>
#include <react/renderer/imagemanager/ImageResponseObserverCoordinator.h>

#include <openssl/evp.h>

#include <atomic>
#include <cstdlib>
#include <filesystem>
#include <thread>

#include "../../camera/camera-frame.h"
#include "../../video/video-frame.h"
#include "common.h"
#include "sevyn-http-fetch.h"

namespace sevyn::fabric {

namespace {

// The calls remote-video segment name. The painter holds the same
// literal (its kRemoteVideoShmName); there is no canonical constant
// for it — video-frame.h only defines the /sevyn-video- prefix.
constexpr const char* kRemoteVideoShmName = "/sevyn-remote-video";
constexpr const char* kVideoLivePrefix = "video:live:";

// Cap on concurrent remote fetches: a page of remote images must not
// spawn an unbounded thread per node. Over the cap the request fails
// cleanly (the node stays failed; a re-layout retries it).
constexpr int kMaxInFlightFetches = 8;
std::atomic<int> g_inFlightFetches{0};

struct InFlightGuard {
  ~InFlightGuard() { g_inFlightFetches.fetch_sub(1); }
};

// One failure path for every way a request can fail: complete the
// coordinator as Failed (so a later observer gets didReceiveFailure
// instead of hanging on Loading) and log the reason.
void completeFailed(
    const std::shared_ptr<
        const facebook::react::ImageResponseObserverCoordinator>&
        coordinator,
    const std::string& uri, const std::string& reason) {
  coordinator->nativeImageResponseFailed(
      facebook::react::ImageLoadError{std::make_shared<std::string>(
          reason + ": " + uri)});
  logLine("SEVYN_IMAGE request failed uri=%s (%s)", uri.c_str(),
          reason.c_str());
}

// Complete the coordinator with a decoded image (+ metadata) and log
// the decode line (the probe's observable).
void completeWithImage(
    const std::shared_ptr<
        const facebook::react::ImageResponseObserverCoordinator>&
        coordinator,
    const std::string& uri,
    const std::shared_ptr<const sevyn::DecodedImage>& decoded,
    const std::string& path) {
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
}

std::string sha256Hex(const std::string& input) {
  unsigned char digest[EVP_MAX_MD_SIZE];
  unsigned int len = 0;
  if (EVP_Digest(input.data(), input.size(), digest, &len, EVP_sha256(),
                 nullptr) != 1)
    return {};
  static const char* kHex = "0123456789abcdef";
  std::string out;
  out.reserve(static_cast<size_t>(len) * 2);
  for (unsigned int i = 0; i < len; i++) {
    out.push_back(kHex[digest[i] >> 4]);
    out.push_back(kHex[digest[i] & 0xf]);
  }
  return out;
}

std::string cacheKey(
    const std::string& uri,
    const std::vector<std::pair<std::string, std::string>>& headers) {
  if (headers.empty())
    return uri;
  std::string key = uri;
  for (const auto& h : headers)
    key += "\n" + h.first + ": " + h.second;
  return key;
}

// Write bytes to a file atomically (temp + rename) so the painter
// never reads a half-written image. False when the directory cannot
// be created or the write/rename fails — the caller logs and
// continues (the in-memory decode still completes the coordinator).
bool writeCacheFile(const std::string& path,
                    const std::vector<uint8_t>& bytes) {
  std::error_code ec;
  std::filesystem::path p(path);
  std::filesystem::create_directories(p.parent_path(), ec);
  if (ec)
    return false;
  static std::atomic<unsigned long> counter{0};
  std::string tmp = path + ".tmp." +
      std::to_string(counter.fetch_add(1));
  FILE* fp = std::fopen(tmp.c_str(), "wb");
  if (!fp)
    return false;
  size_t written = std::fwrite(bytes.data(), 1, bytes.size(), fp);
  int closeRc = std::fclose(fp);
  if (written != bytes.size() || closeRc != 0) {
    std::remove(tmp.c_str());
    return false;
  }
  std::filesystem::rename(tmp, p, ec);
  if (ec) {
    std::remove(tmp.c_str());
    return false;
  }
  return true;
}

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

bool SevynImageManager::isRemoteSource(const std::string& uri) {
  return uri.rfind("http://", 0) == 0 || uri.rfind("https://", 0) == 0;
}

std::string SevynImageManager::cacheDir() {
  const char* env = std::getenv("SEVYN_IMAGE_CACHE_DIR");
  if (env != nullptr && env[0] != '\0')
    return env;
  return "/data/.sevyn-image-cache";
}

std::string SevynImageManager::remoteCachePath(const std::string& uri) {
  return remoteCachePath(uri, {});
}

std::string SevynImageManager::remoteCachePath(
    const std::string& uri,
    const std::vector<std::pair<std::string, std::string>>& headers) {
  std::string hash = sha256Hex(cacheKey(uri, headers));
  if (hash.empty())
    return {};
  return cacheDir() + "/" + hash + ".img";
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
  // file — B2 fetches http(s) instead; bundle-relative resolution is
  // still open.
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

void SevynImageManager::fetchRemote(
    const std::string& uri,
    const std::vector<std::pair<std::string, std::string>>& headers,
    const std::shared_ptr<
        const facebook::react::ImageResponseObserverCoordinator>&
        coordinator) const {
  // The in-flight count is released on every exit (success or
  // failure) — the guard is the first statement so no early return
  // can leak it.
  InFlightGuard guard;
  std::vector<uint8_t> bytes;
  long status = 0;
  std::string error;
  if (!fetchUrl(uri, bytes, status, error, headers)) {
    completeFailed(coordinator, uri, "remote fetch failed (" + error + ")");
    return;
  }
  sevyn::DecodedImage fresh;
  if (!sevyn::decodeImageBytes(bytes.data(), bytes.size(), fresh)) {
    completeFailed(coordinator, uri,
                   "remote image is not a PNG/JPEG");
    return;
  }
  auto decoded =
      std::make_shared<const sevyn::DecodedImage>(std::move(fresh));
  {
    std::lock_guard<std::mutex> lock(mutex_);
    cache_[cacheKey(uri, headers)] = decoded;
  }
  std::string cachePath = remoteCachePath(uri, headers);
  if (!cachePath.empty() && !writeCacheFile(cachePath, bytes)) {
    // Best-effort: the in-memory decode still completes the
    // coordinator, so the request succeeds — but the mount cannot
    // paint the image until a later fetch lands the file. Log it;
    // a missing / unwritable cache dir is the usual cause.
    logLine("SEVYN_IMAGE remote cache write failed uri=%s path=%s",
            uri.c_str(), cachePath.c_str());
  }
  completeWithImage(coordinator, uri, decoded, cachePath);
}

facebook::react::ImageRequest SevynImageManager::requestImage(
    const facebook::react::ImageSource& imageSource,
    facebook::react::SurfaceId /*surfaceId*/,
    const facebook::react::ImageRequestParams& /*imageRequestParams*/,
    facebook::react::Tag /*tag*/) const {
  facebook::react::ImageRequest request(imageSource, nullptr);
  auto coordinator = request.getSharedObserverCoordinator();
  const std::string& uri = imageSource.uri;

  // Live sources are painted by the mount from the live SHM frames —
  // there is no file to decode, so the request is left uncompleted;
  // the mount routes them before file resolution and never consults
  // the request for them. (Load events for live sources are B2.)
  if (isLiveSource(uri))
    return request;

  // Remote sources (B2): fetch on a background thread — network I/O
  // never blocks JS. The cache strategy is honoured across two
  // levels (memory, then the disk cache file): Reload always
  // fetches; OnlyIfCached serves a cached decode or fails; Default /
  // ForceCache serve a cached decode or fetch. A disk file counts as
  // cached for OnlyIfCached — it is a cache layer keyed by the same
  // URI, and the mount paints it either way.
  if (isRemoteSource(uri)) {
    using CacheStrategy = facebook::react::ImageSource::CacheStategy;
    bool reload = imageSource.cache == CacheStrategy::Reload;
    bool onlyIfCached = imageSource.cache == CacheStrategy::OnlyIfCached;
    std::string cachePath = remoteCachePath(uri, imageSource.headers);
    if (!reload) {
      if (auto decoded = cachedImage(cacheKey(uri, imageSource.headers))) {
        completeWithImage(coordinator, uri, decoded, cachePath);
        return request;
      }
      if (!cachePath.empty()) {
        sevyn::DecodedImage fromDisk;
        if (sevyn::decodeImageFile(cachePath, fromDisk)) {
          auto decoded = std::make_shared<const sevyn::DecodedImage>(
              std::move(fromDisk));
          {
            std::lock_guard<std::mutex> lock(mutex_);
            cache_[cacheKey(uri, imageSource.headers)] = decoded;
          }
          completeWithImage(coordinator, uri, decoded, cachePath);
          return request;
        }
      }
      if (onlyIfCached) {
        completeFailed(coordinator, uri,
                       "remote image not in cache (only-if-cached)");
        return request;
      }
    }
    // Fetch on a detached worker thread (cap the in-flight count;
    // over the cap the request fails cleanly instead of spawning).
    if (g_inFlightFetches.fetch_add(1) >= kMaxInFlightFetches) {
      g_inFlightFetches.fetch_sub(1);
      completeFailed(coordinator, uri,
                     "too many concurrent image fetches");
      return request;
    }
    // Keep the manager alive until the fetch completes (the fetch
    // thread outlives the layout call). A manager not owned by a
    // shared_ptr — only possible in a test — cannot be kept alive
    // this way, so fail the request cleanly instead of throwing.
    std::shared_ptr<const SevynImageManager> self;
    try {
      self = shared_from_this();
    } catch (const std::bad_weak_ptr&) {
      g_inFlightFetches.fetch_sub(1);
      completeFailed(coordinator, uri,
                     "image manager is not shared (remote fetch "
                     "unavailable)");
      return request;
    }
    auto headers = imageSource.headers;
    std::thread([self, uri, headers, coordinator] {
      self->fetchRemote(uri, headers, coordinator);
    }).detach();
    return request;
  }

  if (uri.rfind("data:", 0) == 0) {
    // data:[<mime>][;base64],<payload> — decode inline, cache by URI.
    std::string key = cacheKey(uri, imageSource.headers);
    if (auto decoded = cachedImage(key)) {
      completeWithImage(coordinator, uri, decoded, "");
      return request;
    }
    size_t comma = uri.find(',');
    if (comma == std::string::npos) {
      completeFailed(coordinator, uri, "malformed data URI");
      return request;
    }
    std::string meta = uri.substr(5, comma - 5);
    std::string payload = uri.substr(comma + 1);
    std::vector<uint8_t> bytes;
    if (meta.find(";base64") != std::string::npos) {
      static const std::string kB64 =
          "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      int val = 0, bits = -8;
      for (char c : payload) {
        if (c == '=')
          break;
        size_t at = kB64.find(c);
        if (at == std::string::npos)
          continue;
        val = (val << 6) | (int)at;
        bits += 6;
        if (bits >= 0) {
          bytes.push_back((uint8_t)((val >> bits) & 0xff));
          bits -= 8;
        }
      }
    } else {
      for (size_t i = 0; i < payload.size(); i++) {
        if (payload[i] == '%' && i + 2 < payload.size()) {
          auto hex = [](char c) {
            if (c >= '0' && c <= '9') return c - '0';
            if (c >= 'a' && c <= 'f') return c - 'a' + 10;
            if (c >= 'A' && c <= 'F') return c - 'A' + 10;
            return -1;
          };
          int hi = hex(payload[i + 1]), lo = hex(payload[i + 2]);
          if (hi >= 0 && lo >= 0) {
            bytes.push_back((uint8_t)(hi * 16 + lo));
            i += 2;
            continue;
          }
        }
        bytes.push_back((uint8_t)payload[i]);
      }
    }
    sevyn::DecodedImage fresh;
    if (!sevyn::decodeImageBytes(bytes.data(), bytes.size(), fresh)) {
      completeFailed(coordinator, uri, "data URI is not a PNG/JPEG/WebP");
      return request;
    }
    auto decoded =
        std::make_shared<const sevyn::DecodedImage>(std::move(fresh));
    {
      std::lock_guard<std::mutex> lock(mutex_);
      cache_[key] = decoded;
    }
    // Paint path: write the bytes to the disk cache like a remote
    // fetch, so the mount's image op can paint them.
    std::string cachePath = remoteCachePath(uri, imageSource.headers);
    if (!cachePath.empty())
      writeCacheFile(cachePath, bytes);
    completeWithImage(coordinator, uri, decoded, cachePath);
    return request;
  }

  std::string path = resolveLocalPath(imageSource);
  if (path.empty()) {
    completeFailed(coordinator, uri, "no local file for image source");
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
    completeFailed(coordinator, uri, "image not in cache (only-if-cached)");
    return request;
  }
  if (!decoded || reload) {
    sevyn::DecodedImage fresh;
    if (!sevyn::decodeImageFile(path, fresh)) {
      completeFailed(coordinator, uri, "decode failed");
      return request;
    }
    decoded = std::make_shared<const sevyn::DecodedImage>(std::move(fresh));
    std::lock_guard<std::mutex> lock(mutex_);
    cache_[uri] = decoded;
  }

  completeWithImage(coordinator, uri, decoded, path);
  return request;
}

} // namespace sevyn::fabric
