// SevynOS v2 — per-app media ownership for host exit cleanup.
//
// Playback lives in daemons (videod / audiod), not in the app
// process: closing a window exits the host WITHOUT unmounting
// React, so an app's useEffect cleanup (Video's SevynVideo.stop)
// never runs and the daemon kept decoding/playing behind the
// closed window (GF65, 2026-12-16). The host therefore records
// what THIS app instance started — video ids it opened, and
// whether it owns the audiod track — and stops exactly that on
// every exit path (window X, Sevyn.closeApp(), appd CLOSE /
// SIGTERM, Wayland loss). No background playback survives an app
// exit unless an explicit background surface remains:
//
//   - Music closing while the MiniPlayer window is open keeps
//     playing (the MiniPlayer is the explicit background surface;
//     it adopts ownership through its status poll, so closing it
//     later — with Music also closed — stops the track).
//   - MiniPlayer closing while Music is open keeps playing
//     (Music adopts through its status poll the same way).
//
// Adoption is restricted to the two Music surfaces: a status poll
// from Settings/Control Center must never claim (and then kill)
// someone else's track. Play/resume from any app claims ownership
// (Radio, Solitaire sounds, Tokrah voice notes all stop when
// their app closes). The Terminal CLI (`sevyn music play`) does
// not go through the host and is untouched — it stays the
// deliberate background path.
//
// Pure logic, no I/O: the host feeds it daemon reply lines and
// asks what to stop. Thread-safe (async worker threads record,
// the main loop cleans up).
#pragma once

#include <mutex>
#include <set>
#include <string>

namespace sevyn {

class MediaOwnership {
 public:
  // Daemon replies are one JSON line: {"ok":true,...} on success.
  static bool replyOk(const std::string& reply) {
    return reply.find("\"ok\":true") != std::string::npos;
  }

  // The "id" field of a videod reply, or -1 when absent/invalid.
  static int replyId(const std::string& reply) {
    size_t at = reply.find("\"id\":");
    if (at == std::string::npos)
      return -1;
    at += 5;
    while (at < reply.size() && reply[at] == ' ')
      at++;
    if (at >= reply.size() || reply[at] < '0' || reply[at] > '9')
      return -1;
    long id = 0;
    while (at < reply.size() && reply[at] >= '0' && reply[at] <= '9') {
      id = id * 10 + (reply[at] - '0');
      if (id > 1000000)
        return -1;
      at++;
    }
    return id >= 1 ? (int)id : -1;
  }

  void noteVideoOpen(const std::string& reply) {
    if (!replyOk(reply))
      return;
    int id = replyId(reply);
    if (id < 1)
      return;
    std::lock_guard<std::mutex> lk(mu_);
    videoIds_.insert(id);
  }

  void noteVideoStop(int id, const std::string& reply) {
    if (!replyOk(reply))
      return;
    std::lock_guard<std::mutex> lk(mu_);
    videoIds_.erase(id);
  }

  // audioPlay / audioResume success: this app owns the track.
  void noteAudioStarted(const std::string& reply) {
    if (!replyOk(reply))
      return;
    std::lock_guard<std::mutex> lk(mu_);
    audioOwned_ = true;
  }

  void noteAudioStopped(const std::string& reply) {
    if (!replyOk(reply))
      return;
    std::lock_guard<std::mutex> lk(mu_);
    audioOwned_ = false;
  }

  // Status-poll adoption, Music surfaces only (see header): a
  // loaded track (playing or paused) becomes this surface's to
  // stop on exit; an idle daemon clears stale ownership.
  void noteAudioStatus(const std::string& appId, const std::string& reply) {
    if (appId != "music" && appId != "music-mini-player")
      return;
    if (!replyOk(reply))
      return;
    bool loaded = reply.find("\"playing\":true") != std::string::npos ||
                  reply.find("\"paused\":true") != std::string::npos;
    std::lock_guard<std::mutex> lk(mu_);
    audioOwned_ = loaded;
  }

  // Exit cleanup plan. Takes the video ids (clears them, so a
  // second cleanup is a no-op) and decides the audiod stop:
  // stop unless the sibling Music surface is still open.
  struct ExitPlan {
    std::set<int> videoIds;
    bool stopAudio = false;
  };

  ExitPlan takeExitPlan(const std::string& appId, bool miniPlayerOpen,
                        bool musicOpen) {
    std::lock_guard<std::mutex> lk(mu_);
    ExitPlan plan;
    plan.videoIds = videoIds_;
    videoIds_.clear();
    bool siblingOpen = (appId == "music" && miniPlayerOpen) ||
                       (appId == "music-mini-player" && musicOpen);
    plan.stopAudio = audioOwned_ && !siblingOpen;
    audioOwned_ = false;
    return plan;
  }

 private:
  std::mutex mu_;
  std::set<int> videoIds_;
  bool audioOwned_ = false;
};

}  // namespace sevyn
