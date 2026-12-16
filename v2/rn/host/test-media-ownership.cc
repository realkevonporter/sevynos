// SevynOS v2 — media-ownership test (close-app-stops-playback).
//
// Drives the real MediaOwnership state machine (media-ownership.h)
// with daemon-shaped reply lines, proving, with no daemons and no
// Hermes:
//   1. A video this app opened is stopped on exit; a stopped or
//      failed-open video is not; cleanup is idempotent.
//   2. Audio this app started (play/resume) stops on exit; a
//      failed play claims nothing; an explicit stop clears it.
//   3. Music <-> MiniPlayer handoff: closing one surface while
//      the sibling is open keeps playing; the sibling adopts via
//      its status poll and stops the track when it later closes
//      alone. A status poll from any other app never adopts.
//   4. Reply parsing fails closed (garbage / ok:false / bad id).
//
// The host wiring (RnHost records on the async audio/video verbs
// and runs the plan on window-X / closeApp / SIGTERM / Wayland
// loss) is proven by host-compile + GF65 device proof in the PR.
//
// Build: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        -o /tmp/test-media-ownership
//        v2/rn/host/test-media-ownership.cc
//        && /tmp/test-media-ownership
#include <cstdio>
#include <string>

#include "media-ownership.h"

using namespace sevyn;

namespace {

int failures = 0;

void check(bool ok, const std::string& name) {
  if (ok) {
    printf("ok - %s\n", name.c_str());
  } else {
    printf("FAIL - %s\n", name.c_str());
    failures++;
  }
}

const char* kOpen1 = "{\"ok\":true,\"id\":1,\"state\":\"opened\"}";
const char* kOpen2 = "{\"ok\":true,\"id\":2,\"state\":\"opened\"}";
const char* kErr = "{\"ok\":false,\"code\":\"open-failed\",\"error\":\"x\"}";
const char* kPlaying = "{\"ok\":true,\"playing\":true,\"paused\":false}";
const char* kPaused = "{\"ok\":true,\"playing\":false,\"paused\":true}";
const char* kIdle = "{\"ok\":true,\"playing\":false,\"paused\":false}";

}  // namespace

int main() {
  // 1. Video ownership.
  {
    MediaOwnership m;
    m.noteVideoOpen(kOpen1);
    m.noteVideoOpen(kOpen2);
    m.noteVideoStop(1, "{\"ok\":true,\"id\":1}");
    auto plan = m.takeExitPlan("video", false, false);
    check(plan.videoIds == std::set<int>{2},
          "video: exit stops the still-open video only");
    check(!plan.stopAudio, "video: no audio claimed, none stopped");
    auto again = m.takeExitPlan("video", false, false);
    check(again.videoIds.empty(), "video: cleanup is idempotent");
  }
  {
    MediaOwnership m;
    m.noteVideoOpen(kErr);
    m.noteVideoOpen("garbage");
    m.noteVideoOpen("{\"ok\":true,\"state\":\"opened\"}");
    check(m.takeExitPlan("video", false, false).videoIds.empty(),
          "video: failed/id-less opens claim nothing");
  }

  // 2. Audio ownership.
  {
    MediaOwnership m;
    m.noteAudioStarted(kPlaying);
    check(m.takeExitPlan("radio", false, false).stopAudio,
          "audio: exit stops a track this app started");
  }
  {
    MediaOwnership m;
    m.noteAudioStarted(kErr);
    check(!m.takeExitPlan("music", false, false).stopAudio,
          "audio: failed play claims nothing");
  }
  {
    MediaOwnership m;
    m.noteAudioStarted(kPlaying);
    m.noteAudioStopped("{\"ok\":true}");
    check(!m.takeExitPlan("music", false, false).stopAudio,
          "audio: explicit stop clears ownership");
  }

  // 3. Music <-> MiniPlayer handoff.
  {
    MediaOwnership music;
    music.noteAudioStarted(kPlaying);
    check(!music.takeExitPlan("music", true, false).stopAudio,
          "handoff: Music closes, MiniPlayer open -> keeps playing");
    MediaOwnership mini;
    mini.noteAudioStatus("music-mini-player", kPlaying);
    check(mini.takeExitPlan("music-mini-player", false, false).stopAudio,
          "handoff: MiniPlayer adopted, closes alone -> stops");
  }
  {
    MediaOwnership mini;
    mini.noteAudioStarted(kPaused);
    check(!mini.takeExitPlan("music-mini-player", false, true).stopAudio,
          "handoff: MiniPlayer closes, Music open -> keeps playing");
    MediaOwnership music;
    music.noteAudioStatus("music", kPaused);
    check(music.takeExitPlan("music", false, false).stopAudio,
          "handoff: Music adopted paused track, closes alone -> stops");
  }
  {
    MediaOwnership settings;
    settings.noteAudioStatus("settings", kPlaying);
    check(!settings.takeExitPlan("settings", false, false).stopAudio,
          "adoption: non-Music status poll never claims the track");
    MediaOwnership music;
    music.noteAudioStarted(kPlaying);
    music.noteAudioStatus("music", kIdle);
    check(!music.takeExitPlan("music", false, false).stopAudio,
          "adoption: idle status clears stale ownership");
  }

  // 4. Parsing fails closed.
  check(MediaOwnership::replyId("{\"ok\":true,\"id\":4}") == 4,
        "parse: id read");
  check(MediaOwnership::replyId("{\"ok\":true,\"id\":0}") == -1,
        "parse: id 0 rejected");
  check(MediaOwnership::replyId("{\"ok\":true,\"id\":\"1\"}") == -1,
        "parse: string id rejected");
  check(!MediaOwnership::replyOk(kErr), "parse: ok:false is not ok");

  if (failures > 0) {
    printf("%d failure(s)\n", failures);
    return 1;
  }
  printf("all media-ownership checks passed\n");
  return 0;
}
