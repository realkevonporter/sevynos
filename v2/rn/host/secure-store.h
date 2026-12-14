// SevynOS v2 — per-app secure store + per-app document files.
//
// The host side of expo-secure-store / expo-file-system for apps
// running in sevyn-rn-host. Before this, both were JS stubs backed
// by an in-memory Map (v2/tokrah/shim/stub-expo-*.js): Tokrah's
// session tokens and saved profile died with the JS runtime, so
// every relaunch demanded a fresh login.
//
// Layout (root = SEVYN_APP_DATA_ROOT, else /data/sevyn/app-data —
// the persistent data disk, the same volume the #473 bind-mount
// persists installed apps on; NOT /tmp, NOT the initramfs):
//
//   <root>/.device-key            32 random bytes, 0600, created once
//   <root>/<appId>/               0700
//   <root>/<appId>/secure-store   sealed blob, 0600
//   <root>/<appId>/files/...      the app's document files, 0600
//
// Sealing: the whole key/value map is serialized and encrypted with
// AES-256-GCM under a per-app key derived from the device key via
// HKDF-SHA256 (info = "sevyn-secure-store-v1:" + appId), with the
// appId as GCM AAD. A store blob copied to another app (or another
// device) does not decrypt. Writes are atomic (tmp + fsync +
// rename + dir fsync) and serialized with flock, so a crash or a
// second host process for the same app cannot tear the blob.
//
// Honest limits: the device key lives on the same disk as the
// store, so this is not keychain-grade against a full disk read —
// it protects tokens at rest from other apps, from casual file
// access, and from a leaked store file, and it keeps plaintext
// tokens out of the filesystem entirely. Wrapping the device key
// with the lock-screen credential is the follow-up that makes it
// keychain-grade; the format is versioned for that.
//
// Isolation: the appId comes from the host's own --app argument,
// never from JS. JS can only ever name keys inside its own app's
// store and relative paths inside its own files/ directory.
//
// Header-only (like text-clipboard.h) so every image script that
// compiles sevyn-rn-host.cc picks it up without a new TU; OpenSSL
// (-lcrypto) is already on every host link line. Unit test:
// test-secure-store.cc. Keys and values are NEVER logged.
#pragma once

#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <limits.h>
#include <string>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#include <utility>
#include <vector>

#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>

namespace sevyn {

enum class SecureStoreStatus {
  kOk,
  kNotFound,    // key (or file) absent
  kInvalid,     // bad appId / key / path / oversize value
  kUnavailable, // data disk not writable, I/O error
  kCorrupt,     // blob present but does not authenticate/parse
};

inline const char* secureStoreStatusName(SecureStoreStatus s) {
  switch (s) {
    case SecureStoreStatus::kOk: return "ok";
    case SecureStoreStatus::kNotFound: return "not-found";
    case SecureStoreStatus::kInvalid: return "invalid";
    case SecureStoreStatus::kUnavailable: return "unavailable";
    case SecureStoreStatus::kCorrupt: return "corrupt";
  }
  return "unknown";
}

// Caps: expo-secure-store values are tokens/small JSON (iOS itself
// caps near 2 KiB); 256 KiB leaves room for a session index while
// keeping a hostile bundle from filling the data disk through the
// store. Document files get a larger cap (saved profiles, small
// attachments) but still bounded.
inline constexpr size_t kSecureStoreMaxKeyBytes = 255;
inline constexpr size_t kSecureStoreMaxValueBytes = 256 * 1024;
inline constexpr size_t kAppFileMaxBytes = 16 * 1024 * 1024;

inline std::string appDataRoot() {
  const char* env = std::getenv("SEVYN_APP_DATA_ROOT");
  if (env && *env)
    return env;
  return "/data/sevyn/app-data";
}

namespace detail {

// appIds are manifest ids ("tokrah", "com.example.app"): a single
// path component, no separators, no dot-segments.
inline bool validAppId(const std::string& id) {
  if (id.empty() || id.size() > 128 || id == "." || id == "..")
    return false;
  for (char c : id) {
    const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                    (c >= '0' && c <= '9') || c == '.' || c == '-' ||
                    c == '_';
    if (!ok)
      return false;
  }
  return id.front() != '.';
}

// expo-secure-store keys: [A-Za-z0-9._-] (Tokrah's are like
// "tokrah.account.<id>.access"). Enforcing the documented charset
// also keeps keys safe to embed in any future per-key layout.
inline bool validSecureStoreKey(const std::string& key) {
  if (key.empty() || key.size() > kSecureStoreMaxKeyBytes)
    return false;
  for (char c : key) {
    const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                    (c >= '0' && c <= '9') || c == '.' || c == '-' ||
                    c == '_';
    if (!ok)
      return false;
  }
  return true;
}

// Relative document path: '/'-separated segments, none empty, "."
// or "..", no NUL/backslash. The shim strips the document-uri
// prefix before calling, so anything absolute is invalid here.
inline bool validRelativePath(const std::string& path) {
  if (path.empty() || path.size() > 1024 || path.front() == '/')
    return false;
  size_t start = 0;
  while (start <= path.size()) {
    const size_t slash = path.find('/', start);
    const std::string seg = path.substr(
        start, slash == std::string::npos ? std::string::npos
                                          : slash - start);
    if (seg.empty() || seg == "." || seg == "..")
      return false;
    for (char c : seg)
      if (c == '\0' || c == '\\')
        return false;
    if (slash == std::string::npos)
      break;
    start = slash + 1;
  }
  return true;
}

inline bool mkdirIfMissing(const std::string& path, mode_t mode) {
  if (::mkdir(path.c_str(), mode) == 0)
    return true;
  if (errno != EEXIST)
    return false;
  struct stat st {};
  return ::stat(path.c_str(), &st) == 0 && S_ISDIR(st.st_mode);
}

// mkdir -p for the parents of root (0755: /data, /data/sevyn are
// shared OS dirs), then root itself and below at the given mode.
inline bool ensureDirTree(const std::string& path, mode_t leafMode) {
  size_t pos = 0;
  while (true) {
    const size_t slash = path.find('/', pos + 1);
    const bool leaf = slash == std::string::npos;
    const std::string part = leaf ? path : path.substr(0, slash);
    if (!part.empty() && part != "/") {
      if (!mkdirIfMissing(part, leaf ? leafMode : 0755))
        return false;
    }
    if (leaf)
      return true;
    pos = slash;
  }
}

inline bool writeAll(int fd, const void* data, size_t size) {
  const char* p = static_cast<const char*>(data);
  while (size > 0) {
    const ssize_t n = ::write(fd, p, size);
    if (n < 0) {
      if (errno == EINTR)
        continue;
      return false;
    }
    if (n == 0)
      return false;
    p += n;
    size -= static_cast<size_t>(n);
  }
  return true;
}

inline bool readWholeFile(const std::string& path, std::string* out,
                          size_t cap) {
  const int fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC);
  if (fd < 0)
    return false;
  std::string data;
  char buf[16384];
  while (true) {
    const ssize_t n = ::read(fd, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EINTR)
        continue;
      ::close(fd);
      return false;
    }
    if (n == 0)
      break;
    data.append(buf, static_cast<size_t>(n));
    if (data.size() > cap) {
      ::close(fd);
      return false;
    }
  }
  ::close(fd);
  *out = std::move(data);
  return true;
}

// Atomic replace: tmp in the same directory (0600), fsync, rename,
// fsync the directory. A crash leaves either the old file or the
// new one, never a torn one.
inline bool atomicWriteFile(const std::string& path,
                            const std::string& data) {
  const size_t slash = path.rfind('/');
  const std::string dir =
      slash == std::string::npos ? "." : path.substr(0, slash);
  std::string tmp = path + ".tmp.XXXXXX";
  const int fd = ::mkstemp(tmp.data());
  if (fd < 0)
    return false;
  bool ok = ::fchmod(fd, 0600) == 0 && writeAll(fd, data.data(), data.size()) &&
            ::fsync(fd) == 0;
  if (::close(fd) != 0)
    ok = false;
  if (ok && ::rename(tmp.c_str(), path.c_str()) != 0)
    ok = false;
  if (!ok) {
    ::unlink(tmp.c_str());
    return false;
  }
  const int dfd = ::open(dir.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (dfd >= 0) {
    ::fsync(dfd);
    ::close(dfd);
  }
  return true;
}

inline void appendU32(std::string* out, uint32_t v) {
  char b[4] = {static_cast<char>(v & 0xff),
               static_cast<char>((v >> 8) & 0xff),
               static_cast<char>((v >> 16) & 0xff),
               static_cast<char>((v >> 24) & 0xff)};
  out->append(b, 4);
}

inline bool readU32(const std::string& in, size_t* pos, uint32_t* v) {
  if (*pos + 4 > in.size())
    return false;
  const auto* p = reinterpret_cast<const unsigned char*>(in.data() + *pos);
  *v = static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
       (static_cast<uint32_t>(p[2]) << 16) |
       (static_cast<uint32_t>(p[3]) << 24);
  *pos += 4;
  return true;
}

// HKDF-SHA256 (RFC 5869) for a 32-byte per-app key.
inline bool deriveAppKey(const std::string& deviceKey,
                         const std::string& appId, std::string* out) {
  unsigned char prk[EVP_MAX_MD_SIZE];
  unsigned int prkLen = 0;
  const unsigned char zeros[32] = {0};
  if (!HMAC(EVP_sha256(), zeros, sizeof(zeros),
            reinterpret_cast<const unsigned char*>(deviceKey.data()),
            deviceKey.size(), prk, &prkLen))
    return false;
  const std::string info = "sevyn-secure-store-v1:" + appId;
  std::string t;
  std::string okm;
  unsigned char counter = 1;
  while (okm.size() < 32) {
    std::string msg = t + info;
    msg.push_back(static_cast<char>(counter++));
    unsigned char block[EVP_MAX_MD_SIZE];
    unsigned int blockLen = 0;
    if (!HMAC(EVP_sha256(), prk, static_cast<int>(prkLen),
              reinterpret_cast<const unsigned char*>(msg.data()), msg.size(),
              block, &blockLen))
      return false;
    t.assign(reinterpret_cast<char*>(block), blockLen);
    okm += t;
  }
  out->assign(okm.data(), 32);
  return true;
}

// Blob: magic(8) || nonce(12) || ciphertext || tag(16).
inline constexpr char kStoreMagic[8] = {'S', 'E', 'V', 'Y',
                                        'N', 'S', 'S', '1'};

inline bool sealBlob(const std::string& key, const std::string& appId,
                     const std::string& plaintext, std::string* out) {
  unsigned char nonce[12];
  if (RAND_bytes(nonce, sizeof(nonce)) != 1)
    return false;
  EVP_CIPHER_CTX* ctx = EVP_CIPHER_CTX_new();
  if (!ctx)
    return false;
  std::string cipher(plaintext.size(), '\0');
  unsigned char tag[16];
  int len = 0;
  bool ok = EVP_EncryptInit_ex(ctx, EVP_aes_256_gcm(), nullptr, nullptr,
                               nullptr) == 1 &&
            EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, sizeof(nonce),
                                nullptr) == 1 &&
            EVP_EncryptInit_ex(
                ctx, nullptr, nullptr,
                reinterpret_cast<const unsigned char*>(key.data()), nonce) ==
                1 &&
            EVP_EncryptUpdate(
                ctx, nullptr, &len,
                reinterpret_cast<const unsigned char*>(appId.data()),
                static_cast<int>(appId.size())) == 1 &&
            EVP_EncryptUpdate(
                ctx, reinterpret_cast<unsigned char*>(cipher.data()), &len,
                reinterpret_cast<const unsigned char*>(plaintext.data()),
                static_cast<int>(plaintext.size())) == 1 &&
            EVP_EncryptFinal_ex(
                ctx,
                reinterpret_cast<unsigned char*>(cipher.data()) + len,
                &len) == 1 &&
            EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, sizeof(tag),
                                tag) == 1;
  EVP_CIPHER_CTX_free(ctx);
  if (!ok)
    return false;
  out->assign(kStoreMagic, sizeof(kStoreMagic));
  out->append(reinterpret_cast<char*>(nonce), sizeof(nonce));
  out->append(cipher);
  out->append(reinterpret_cast<char*>(tag), sizeof(tag));
  return true;
}

inline bool openBlob(const std::string& key, const std::string& appId,
                     const std::string& blob, std::string* out) {
  const size_t header = sizeof(kStoreMagic) + 12;
  if (blob.size() < header + 16 ||
      std::memcmp(blob.data(), kStoreMagic, sizeof(kStoreMagic)) != 0)
    return false;
  const auto* nonce =
      reinterpret_cast<const unsigned char*>(blob.data() + sizeof(kStoreMagic));
  const size_t cipherLen = blob.size() - header - 16;
  const auto* cipher =
      reinterpret_cast<const unsigned char*>(blob.data() + header);
  const auto* tag = reinterpret_cast<const unsigned char*>(
      blob.data() + header + cipherLen);
  EVP_CIPHER_CTX* ctx = EVP_CIPHER_CTX_new();
  if (!ctx)
    return false;
  std::string plain(cipherLen, '\0');
  int len = 0;
  bool ok = EVP_DecryptInit_ex(ctx, EVP_aes_256_gcm(), nullptr, nullptr,
                               nullptr) == 1 &&
            EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, 12, nullptr) ==
                1 &&
            EVP_DecryptInit_ex(
                ctx, nullptr, nullptr,
                reinterpret_cast<const unsigned char*>(key.data()), nonce) ==
                1 &&
            EVP_DecryptUpdate(
                ctx, nullptr, &len,
                reinterpret_cast<const unsigned char*>(appId.data()),
                static_cast<int>(appId.size())) == 1 &&
            EVP_DecryptUpdate(
                ctx, reinterpret_cast<unsigned char*>(plain.data()), &len,
                cipher, static_cast<int>(cipherLen)) == 1 &&
            EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, 16,
                                const_cast<unsigned char*>(tag)) == 1 &&
            EVP_DecryptFinal_ex(
                ctx,
                reinterpret_cast<unsigned char*>(plain.data()) + len,
                &len) == 1;
  EVP_CIPHER_CTX_free(ctx);
  if (!ok)
    return false;
  *out = std::move(plain);
  return true;
}

using KeyValues = std::vector<std::pair<std::string, std::string>>;

inline std::string serializeMap(const KeyValues& map) {
  std::string out;
  appendU32(&out, static_cast<uint32_t>(map.size()));
  for (const auto& kv : map) {
    appendU32(&out, static_cast<uint32_t>(kv.first.size()));
    out += kv.first;
    appendU32(&out, static_cast<uint32_t>(kv.second.size()));
    out += kv.second;
  }
  return out;
}

inline bool parseMap(const std::string& in, KeyValues* out) {
  size_t pos = 0;
  uint32_t count = 0;
  if (!readU32(in, &pos, &count) || count > 100000)
    return false;
  KeyValues map;
  for (uint32_t i = 0; i < count; ++i) {
    uint32_t klen = 0, vlen = 0;
    if (!readU32(in, &pos, &klen) || pos + klen > in.size())
      return false;
    std::string key = in.substr(pos, klen);
    pos += klen;
    if (!readU32(in, &pos, &vlen) || pos + vlen > in.size())
      return false;
    std::string value = in.substr(pos, vlen);
    pos += vlen;
    map.emplace_back(std::move(key), std::move(value));
  }
  if (pos != in.size())
    return false;
  *out = std::move(map);
  return true;
}

// flock guard for one app's store directory.
struct DirLock {
  int fd = -1;
  explicit DirLock(const std::string& dir) {
    fd = ::open((dir + "/.lock").c_str(), O_CREAT | O_RDWR | O_CLOEXEC, 0600);
    if (fd >= 0 && ::flock(fd, LOCK_EX) != 0) {
      ::close(fd);
      fd = -1;
    }
  }
  ~DirLock() {
    if (fd >= 0)
      ::close(fd);
  }
  DirLock(const DirLock&) = delete;
  DirLock& operator=(const DirLock&) = delete;
  bool ok() const { return fd >= 0; }
};

}  // namespace detail

// One app's sealed key/value store. Construct per operation or keep
// one per host process; every operation re-reads the blob under the
// lock, so concurrent processes stay consistent.
class AppSecureStore {
 public:
  AppSecureStore(std::string root, std::string appId)
      : root_(std::move(root)), appId_(std::move(appId)) {}

  SecureStoreStatus get(const std::string& key, std::string* out) {
    if (!detail::validSecureStoreKey(key))
      return SecureStoreStatus::kInvalid;
    detail::KeyValues map;
    const SecureStoreStatus s = load(&map);
    if (s != SecureStoreStatus::kOk)
      return s;
    for (const auto& kv : map) {
      if (kv.first == key) {
        *out = kv.second;
        return SecureStoreStatus::kOk;
      }
    }
    return SecureStoreStatus::kNotFound;
  }

  SecureStoreStatus set(const std::string& key, const std::string& value) {
    if (!detail::validSecureStoreKey(key) ||
        value.size() > kSecureStoreMaxValueBytes)
      return SecureStoreStatus::kInvalid;
    return mutate([&](detail::KeyValues* map) {
      for (auto& kv : *map) {
        if (kv.first == key) {
          kv.second = value;
          return;
        }
      }
      map->emplace_back(key, value);
    });
  }

  SecureStoreStatus erase(const std::string& key) {
    if (!detail::validSecureStoreKey(key))
      return SecureStoreStatus::kInvalid;
    return mutate([&](detail::KeyValues* map) {
      for (auto it = map->begin(); it != map->end(); ++it) {
        if (it->first == key) {
          map->erase(it);
          return;
        }
      }
    });
  }

 private:
  std::string appDir() const { return root_ + "/" + appId_; }
  std::string storePath() const { return appDir() + "/secure-store"; }

  // Ensure root + app dir exist and return the derived per-app key.
  SecureStoreStatus prepare(std::string* appKey) {
    if (!detail::validAppId(appId_))
      return SecureStoreStatus::kInvalid;
    if (!detail::ensureDirTree(root_, 0700) ||
        !detail::mkdirIfMissing(appDir(), 0700))
      return SecureStoreStatus::kUnavailable;
    std::string deviceKey;
    const std::string keyPath = root_ + "/.device-key";
    if (!detail::readWholeFile(keyPath, &deviceKey, 4096)) {
      // First app on this device creates the device key. O_EXCL so
      // two racing first-launches cannot mint different keys: the
      // loser re-reads the winner's.
      unsigned char raw[32];
      if (RAND_bytes(raw, sizeof(raw)) != 1)
        return SecureStoreStatus::kUnavailable;
      const int fd =
          ::open(keyPath.c_str(), O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC,
                 0600);
      if (fd >= 0) {
        const bool ok = detail::writeAll(fd, raw, sizeof(raw)) &&
                        ::fsync(fd) == 0;
        if (::close(fd) != 0 || !ok) {
          ::unlink(keyPath.c_str());
          return SecureStoreStatus::kUnavailable;
        }
        deviceKey.assign(reinterpret_cast<char*>(raw), sizeof(raw));
      } else if (errno == EEXIST) {
        if (!detail::readWholeFile(keyPath, &deviceKey, 4096))
          return SecureStoreStatus::kUnavailable;
      } else {
        return SecureStoreStatus::kUnavailable;
      }
    }
    if (deviceKey.size() != 32)
      return SecureStoreStatus::kCorrupt;
    if (!detail::deriveAppKey(deviceKey, appId_, appKey))
      return SecureStoreStatus::kUnavailable;
    return SecureStoreStatus::kOk;
  }

  SecureStoreStatus loadLocked(const std::string& appKey,
                               detail::KeyValues* map) {
    std::string blob;
    if (!detail::readWholeFile(storePath(), &blob,
                               kSecureStoreMaxValueBytes * 64)) {
      struct stat st {};
      if (::stat(storePath().c_str(), &st) != 0 && errno == ENOENT) {
        map->clear();
        return SecureStoreStatus::kNotFound;
      }
      return SecureStoreStatus::kUnavailable;
    }
    std::string plain;
    if (!detail::openBlob(appKey, appId_, blob, &plain) ||
        !detail::parseMap(plain, map))
      return SecureStoreStatus::kCorrupt;
    return SecureStoreStatus::kOk;
  }

  SecureStoreStatus load(detail::KeyValues* map) {
    std::string appKey;
    const SecureStoreStatus s = prepare(&appKey);
    if (s != SecureStoreStatus::kOk)
      return s;
    detail::DirLock lock(appDir());
    if (!lock.ok())
      return SecureStoreStatus::kUnavailable;
    return loadLocked(appKey, map);
  }

  template <typename Fn>
  SecureStoreStatus mutate(Fn fn) {
    std::string appKey;
    const SecureStoreStatus s = prepare(&appKey);
    if (s != SecureStoreStatus::kOk)
      return s;
    detail::DirLock lock(appDir());
    if (!lock.ok())
      return SecureStoreStatus::kUnavailable;
    detail::KeyValues map;
    const SecureStoreStatus ls = loadLocked(appKey, &map);
    if (ls != SecureStoreStatus::kOk && ls != SecureStoreStatus::kNotFound)
      return ls;
    fn(&map);
    std::string blob;
    if (!detail::sealBlob(appKey, appId_, detail::serializeMap(map), &blob))
      return SecureStoreStatus::kUnavailable;
    if (!detail::atomicWriteFile(storePath(), blob))
      return SecureStoreStatus::kUnavailable;
    return SecureStoreStatus::kOk;
  }

  std::string root_;
  std::string appId_;
};

// One app's document directory (expo-file-system Paths.document).
// Plain files (the saved-user profile is not a secret), but still
// per-app isolated, 0600, atomic, and path-traversal-proof.
class AppFiles {
 public:
  AppFiles(std::string root, std::string appId)
      : root_(std::move(root)), appId_(std::move(appId)) {}

  SecureStoreStatus read(const std::string& relPath, std::string* out) {
    std::string full;
    const SecureStoreStatus s = resolve(relPath, &full, false);
    if (s != SecureStoreStatus::kOk)
      return s;
    if (!detail::readWholeFile(full, out, kAppFileMaxBytes)) {
      struct stat st {};
      if (::stat(full.c_str(), &st) != 0 && errno == ENOENT)
        return SecureStoreStatus::kNotFound;
      return SecureStoreStatus::kUnavailable;
    }
    return SecureStoreStatus::kOk;
  }

  SecureStoreStatus write(const std::string& relPath,
                          const std::string& data) {
    if (data.size() > kAppFileMaxBytes)
      return SecureStoreStatus::kInvalid;
    std::string full;
    const SecureStoreStatus s = resolve(relPath, &full, true);
    if (s != SecureStoreStatus::kOk)
      return s;
    if (!detail::atomicWriteFile(full, data))
      return SecureStoreStatus::kUnavailable;
    return SecureStoreStatus::kOk;
  }

  SecureStoreStatus erase(const std::string& relPath) {
    std::string full;
    const SecureStoreStatus s = resolve(relPath, &full, false);
    if (s != SecureStoreStatus::kOk)
      return s;
    if (::unlink(full.c_str()) != 0)
      return errno == ENOENT ? SecureStoreStatus::kNotFound
                             : SecureStoreStatus::kUnavailable;
    return SecureStoreStatus::kOk;
  }

  // Byte-exact copy of a device media file into the app's files
  // dir (Sevyn.appFileCopyFrom; the Tokrah media-picker finish
  // path). The text read/write API caps at kAppFileMaxBytes and
  // is not byte-exact for binary media, so this streams in
  // chunks with no size cap. The source must canonicalize
  // (realpath — symlinks and ".." resolved) under an allowlisted
  // media root; /data itself is top-level only, mirroring the
  // shim scan roots. Destination stays inside files/ via
  // resolve(). Writes via tmp + fsync + rename like the rest.
  struct MediaRoot {
    const char* path;
    bool recursive;
  };
  static const std::vector<MediaRoot>& defaultMediaRoots() {
    static const std::vector<MediaRoot> roots = {
        {"/data/photos", true},    {"/data/Pictures", true},
        {"/data/camera", true},    {"/data/videos", true},
        {"/data/Downloads", true}, {"/data/Music", true},
        {"/data", false},
    };
    return roots;
  }

  SecureStoreStatus copyFrom(const std::string& srcPath,
                             const std::string& relPath, uint64_t* outSize,
                             const std::vector<MediaRoot>& roots =
                                 defaultMediaRoots()) {
    if (outSize)
      *outSize = 0;
    if (srcPath.empty() || srcPath.front() != '/')
      return SecureStoreStatus::kInvalid;
    char resolved[PATH_MAX];
    if (!::realpath(srcPath.c_str(), resolved))
      return errno == ENOENT ? SecureStoreStatus::kNotFound
                             : SecureStoreStatus::kUnavailable;
    const std::string src(resolved);
    bool allowed = false;
    for (const MediaRoot& root : roots) {
      char rootResolved[PATH_MAX];
      if (!::realpath(root.path, rootResolved))
        continue;
      const std::string base(rootResolved);
      if (src.size() <= base.size() ||
          src.compare(0, base.size(), base) != 0 ||
          src[base.size()] != '/')
        continue;
      if (!root.recursive &&
          src.find('/', base.size() + 1) != std::string::npos)
        continue;
      allowed = true;
      break;
    }
    if (!allowed)
      return SecureStoreStatus::kInvalid;
    struct stat st {};
    if (::stat(src.c_str(), &st) != 0 || !S_ISREG(st.st_mode))
      return SecureStoreStatus::kInvalid;
    std::string full;
    const SecureStoreStatus rs = resolve(relPath, &full, true);
    if (rs != SecureStoreStatus::kOk)
      return rs;
    const int in = ::open(src.c_str(), O_RDONLY | O_NOFOLLOW);
    if (in < 0)
      return SecureStoreStatus::kUnavailable;
    const std::string tmp = full + ".tmp-copy";
    const int out = ::open(tmp.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (out < 0) {
      ::close(in);
      return SecureStoreStatus::kUnavailable;
    }
    uint64_t total = 0;
    bool ok = true;
    char buf[65536];
    while (true) {
      const ssize_t n = ::read(in, buf, sizeof(buf));
      if (n < 0) {
        if (errno == EINTR)
          continue;
        ok = false;
        break;
      }
      if (n == 0)
        break;
      if (!detail::writeAll(out, buf, static_cast<size_t>(n))) {
        ok = false;
        break;
      }
      total += static_cast<uint64_t>(n);
    }
    if (ok && ::fsync(out) != 0)
      ok = false;
    if (::close(out) != 0)
      ok = false;
    ::close(in);
    if (!ok || ::rename(tmp.c_str(), full.c_str()) != 0) {
      ::unlink(tmp.c_str());
      return SecureStoreStatus::kUnavailable;
    }
    if (outSize)
      *outSize = total;
    return SecureStoreStatus::kOk;
  }

  // exists + size + mtime (seconds) for getInfoAsync / File.info().
  SecureStoreStatus info(const std::string& relPath, bool* exists,
                         uint64_t* size, int64_t* mtime) {
    *exists = false;
    *size = 0;
    *mtime = 0;
    std::string full;
    const SecureStoreStatus s = resolve(relPath, &full, false);
    if (s != SecureStoreStatus::kOk)
      return s;
    struct stat st {};
    if (::stat(full.c_str(), &st) != 0)
      return errno == ENOENT ? SecureStoreStatus::kOk
                             : SecureStoreStatus::kUnavailable;
    *exists = S_ISREG(st.st_mode);
    *size = static_cast<uint64_t>(st.st_size);
    *mtime = static_cast<int64_t>(st.st_mtime);
    return SecureStoreStatus::kOk;
  }

 private:
  SecureStoreStatus resolve(const std::string& relPath, std::string* full,
                            bool createParents) {
    if (!detail::validAppId(appId_) || !detail::validRelativePath(relPath))
      return SecureStoreStatus::kInvalid;
    const std::string base = root_ + "/" + appId_ + "/files";
    if (createParents) {
      if (!detail::ensureDirTree(base, 0700))
        return SecureStoreStatus::kUnavailable;
      const size_t slash = relPath.rfind('/');
      if (slash != std::string::npos &&
          !detail::ensureDirTree(base + "/" + relPath.substr(0, slash), 0700))
        return SecureStoreStatus::kUnavailable;
    }
    *full = base + "/" + relPath;
    return SecureStoreStatus::kOk;
  }

  std::string root_;
  std::string appId_;
};

}  // namespace sevyn
