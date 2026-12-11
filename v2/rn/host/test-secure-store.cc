// SevynOS v2 — secure-store unit test (login persistence).
//
// Proves the acceptance shape without a compositor or Hermes:
// sign-in writes (tokens + session index + saved profile) survive
// a fresh store instance (app relaunch) and a fresh root read
// (reboot — same data disk, nothing in memory), another app cannot
// read them, the blob on disk contains no plaintext token, a
// tampered blob fails closed, and document paths cannot escape
// the app's files/ directory. Mock tokens only.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <sys/stat.h>
#include <unistd.h>

#include "secure-store.h"

namespace {

int failures = 0;

void check(bool cond, const char* what) {
  std::printf("%s %s\n", cond ? "ok  " : "FAIL", what);
  if (!cond)
    ++failures;
}

using sevyn::AppFiles;
using sevyn::AppSecureStore;
using sevyn::SecureStoreStatus;

bool readFile(const std::string& path, std::string* out) {
  FILE* f = std::fopen(path.c_str(), "rb");
  if (!f)
    return false;
  char buf[4096];
  size_t n;
  while ((n = std::fread(buf, 1, sizeof(buf), f)) > 0)
    out->append(buf, n);
  std::fclose(f);
  return true;
}

mode_t modeOf(const std::string& path) {
  struct stat st {};
  if (::stat(path.c_str(), &st) != 0)
    return 0;
  return st.st_mode & 0777;
}

}  // namespace

int main() {
  char tmpl[] = "/tmp/sevyn-secure-store-test.XXXXXX";
  const char* dir = ::mkdtemp(tmpl);
  if (!dir) {
    std::printf("FAIL mkdtemp\n");
    return 1;
  }
  const std::string root = std::string(dir) + "/app-data";

  // Phase A — "sign in": the exact key shapes Tokrah writes.
  {
    AppSecureStore store(root, "tokrah");
    check(store.set("accessToken", "mock-access-token") ==
              SecureStoreStatus::kOk,
          "set accessToken");
    check(store.set("refreshToken", "mock-refresh-token") ==
              SecureStoreStatus::kOk,
          "set refreshToken");
    check(store.set("tokrah.account.42.access", "mock-access-token") ==
              SecureStoreStatus::kOk,
          "set per-account access");
    check(store.set("tokrah.account-sessions.v1",
                    "{\"activeId\":42,\"ids\":[42]}") ==
              SecureStoreStatus::kOk,
          "set session index");
    AppFiles files(root, "tokrah");
    check(files.write("tokrah-account-user-42.json",
                      "{\"id\":42,\"username\":\"mock\"}") ==
              SecureStoreStatus::kOk,
          "write saved profile");
  }

  // Phase B — relaunch: brand-new instances, nothing carried in
  // memory. This is the feed-not-login acceptance at store level.
  {
    AppSecureStore store(root, "tokrah");
    std::string v;
    check(store.get("accessToken", &v) == SecureStoreStatus::kOk &&
              v == "mock-access-token",
          "relaunch: accessToken survives");
    check(store.get("tokrah.account-sessions.v1", &v) ==
                  SecureStoreStatus::kOk &&
              v.find("\"activeId\":42") != std::string::npos,
          "relaunch: session index survives");
    check(store.get("missing", &v) == SecureStoreStatus::kNotFound,
          "missing key is not-found, not an error");
    AppFiles files(root, "tokrah");
    check(files.read("tokrah-account-user-42.json", &v) ==
                  SecureStoreStatus::kOk &&
              v.find("\"username\":\"mock\"") != std::string::npos,
          "relaunch: saved profile survives");
    bool exists = false;
    uint64_t size = 0;
    int64_t mtime = 0;
    check(files.info("tokrah-account-user-42.json", &exists, &size,
                     &mtime) == SecureStoreStatus::kOk &&
              exists && size > 0,
          "profile info reports exists+size");
  }

  // No plaintext at rest, tight permissions.
  {
    std::string blob;
    check(readFile(root + "/tokrah/secure-store", &blob), "blob exists");
    check(blob.find("mock-access-token") == std::string::npos &&
              blob.find("accessToken") == std::string::npos,
          "blob contains no plaintext token or key");
    check(modeOf(root + "/tokrah/secure-store") == 0600, "blob is 0600");
    check(modeOf(root + "/tokrah") == 0700, "app dir is 0700");
    check(modeOf(root + "/.device-key") == 0600, "device key is 0600");
    check(modeOf(root + "/tokrah/files/tokrah-account-user-42.json") == 0600,
          "profile file is 0600");
  }

  // Per-app isolation: another app sees an empty store and cannot
  // decrypt Tokrah's blob even if it is copied into its directory.
  {
    AppSecureStore other(root, "messages");
    std::string v;
    check(other.get("accessToken", &v) == SecureStoreStatus::kNotFound,
          "other app: empty store");
    std::string blob;
    readFile(root + "/tokrah/secure-store", &blob);
    check(other.set("seed", "x") == SecureStoreStatus::kOk,
          "other app: own store writable");
    FILE* f = std::fopen((root + "/messages/secure-store").c_str(), "wb");
    std::fwrite(blob.data(), 1, blob.size(), f);
    std::fclose(f);
    check(other.get("accessToken", &v) == SecureStoreStatus::kCorrupt,
          "copied blob does not decrypt under another app");
  }

  // Tamper fails closed (kCorrupt), never returns garbage.
  {
    std::string blob;
    readFile(root + "/tokrah/secure-store", &blob);
    blob[blob.size() / 2] ^= 0x01;
    FILE* f = std::fopen((root + "/tokrah/secure-store").c_str(), "wb");
    std::fwrite(blob.data(), 1, blob.size(), f);
    std::fclose(f);
    AppSecureStore store(root, "tokrah");
    std::string v;
    check(store.get("accessToken", &v) == SecureStoreStatus::kCorrupt,
          "tampered blob is corrupt, not decrypted");
  }

  // Validation: bad keys, oversize values, path escape.
  {
    AppSecureStore store(root, "tokrah2");
    check(store.set("bad key!", "x") == SecureStoreStatus::kInvalid,
          "key charset enforced");
    check(store.set("ok", std::string(sevyn::kSecureStoreMaxValueBytes + 1,
                                      'x')) == SecureStoreStatus::kInvalid,
          "oversize value rejected");
    AppFiles files(root, "tokrah2");
    std::string v;
    check(files.write("../escape.json", "x") == SecureStoreStatus::kInvalid,
          "path escape rejected (write)");
    check(files.read("../../.device-key", &v) == SecureStoreStatus::kInvalid,
          "path escape rejected (read)");
    check(files.write("/absolute.json", "x") == SecureStoreStatus::kInvalid,
          "absolute path rejected");
    check(files.write("nested/dir/profile.json", "{}") ==
              SecureStoreStatus::kOk,
          "nested document path works");
    check(files.erase("nested/dir/profile.json") == SecureStoreStatus::kOk,
          "erase document file");
    check(files.read("nested/dir/profile.json", &v) ==
              SecureStoreStatus::kNotFound,
          "erased file is not-found");
  }

  // Update + delete round-trip (token refresh, sign-out).
  {
    AppSecureStore store(root, "tokrah3");
    std::string v;
    store.set("accessToken", "mock-old");
    store.set("accessToken", "mock-new");
    check(store.get("accessToken", &v) == SecureStoreStatus::kOk &&
              v == "mock-new",
          "overwrite wins (token refresh)");
    store.erase("accessToken");
    check(store.get("accessToken", &v) == SecureStoreStatus::kNotFound,
          "erase removes (sign-out)");
  }

  std::printf(failures ? "SECURE-STORE TEST FAILED (%d)\n"
                       : "SECURE-STORE TEST PASSED\n",
              failures);
  return failures ? 1 : 0;
}
