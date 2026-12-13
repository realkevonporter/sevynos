// SevynOS v2 — lock-client-state test (lock blackout fix).
//
// Drives LockClientState (lock-client-state.h) with no Wayland,
// no compositor and no Hermes. The decision under test is which
// release request a fatal path may legally send:
//   1. no lock requested / already released -> None (never
//      release twice, never release what was never asked for);
//   2. requested / surface created / configured, but `locked`
//      never arrived (confirmation timeout, surface failure)
//      -> Destroy (unlock_and_destroy before `locked` is a
//      protocol error);
//   3. `finished` before `locked` (refused — a second lock
//      attempt while another client holds the session)
//      -> Destroy, never unlock: the refused client must not
//      unlock the real lock client's session;
//   4. `locked` received (bundle/Hermes fatal after engage)
//      -> UnlockAndDestroy (destroy while locked is
//      invalid_destroy; exiting without either strands a
//      black locked session);
//   5. `finished` after `locked` -> still UnlockAndDestroy;
//   6. stage names track the furthest stage for the LOCK
//      STAGE log markers, and events after release are ignored.
//
// The Wayland wiring (early surface creation, fail-open on the
// fatal paths) is proven by the host-compile job and the
// genesis lock check, not here — the same split as
// test-resize-coalescer.cc.
//
// Build: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        -o /tmp/test-lock-client-state
//        v2/rn/host/test-lock-client-state.cc
//        && /tmp/test-lock-client-state
#include <cstdio>
#include <string>

#include "lock-client-state.h"

using namespace sevyn;

namespace {

int failures = 0;

void check(bool ok, const std::string& name,
           const std::string& detail = "") {
  if (ok) {
    printf("ok - %s%s\n", name.c_str(),
           detail.empty() ? "" : (" (" + detail + ")").c_str());
  } else {
    printf("FAIL - %s%s\n", name.c_str(),
           detail.empty() ? "" : (" (" + detail + ")").c_str());
    failures++;
  }
}

} // namespace

int main() {
  // 1. Nothing requested, nothing to release.
  {
    LockClientState s;
    check(s.releaseAction() == LockReleaseAction::None,
          "idle: no release");
    check(!s.answered(), "idle: not answered");
    check(std::string(s.stageName()) == "idle", "idle: stage name");
  }

  // 2. Requested but never confirmed (the confirmation-timeout
  // blackout shape): destroy, never unlock_and_destroy.
  {
    LockClientState s;
    s.recordRequested();
    check(s.releaseAction() == LockReleaseAction::Destroy,
          "requested: destroy on fatal");
    check(!s.answered(), "requested: not answered");
    s.recordSurfaceCreated();
    check(s.releaseAction() == LockReleaseAction::Destroy,
          "surface-created: destroy on fatal");
    check(std::string(s.stageName()) == "surface-created",
          "surface-created: stage name");
    s.recordConfigured();
    check(s.releaseAction() == LockReleaseAction::Destroy,
          "configured: destroy on fatal");
    check(std::string(s.stageName()) == "configured",
          "configured: stage name");
  }

  // 3. Refused before locked: destroy only — a refused second
  // lock attempt must not unlock the session it never owned.
  {
    LockClientState s;
    s.recordRequested();
    s.recordSurfaceCreated();
    s.recordFinished();
    check(s.answered(), "refused: answered");
    check(s.releaseAction() == LockReleaseAction::Destroy,
          "refused: destroy, never unlock");
    check(std::string(s.stageName()) == "finished",
          "refused: stage name");
  }

  // 4. Locked, then a fatal path (bundle/Hermes failure after
  // engage): unlock_and_destroy is the only legal release.
  {
    LockClientState s;
    s.recordRequested();
    s.recordSurfaceCreated();
    s.recordConfigured();
    s.recordLocked();
    check(s.answered(), "locked: answered");
    check(s.releaseAction() == LockReleaseAction::UnlockAndDestroy,
          "locked: unlock_and_destroy on fatal");
    check(std::string(s.stageName()) == "locked",
          "locked: stage name");
  }

  // 5. Finished after locked: still unlock_and_destroy.
  {
    LockClientState s;
    s.recordRequested();
    s.recordLocked();
    s.recordFinished();
    check(s.releaseAction() == LockReleaseAction::UnlockAndDestroy,
          "finished-after-locked: unlock_and_destroy");
    check(std::string(s.stageName()) == "finished-after-locked",
          "finished-after-locked: stage name");
  }

  // 6. Released is terminal: no second release, late events
  // (a queued configure/locked racing the exit) change nothing.
  {
    LockClientState s;
    s.recordRequested();
    s.recordLocked();
    s.recordReleased();
    check(s.releaseAction() == LockReleaseAction::None,
          "released: no second release");
    s.recordFinished();
    check(!s.finished(), "released: late finished ignored");
    check(std::string(s.stageName()) == "released",
          "released: stage name");
  }

  if (failures > 0) {
    printf("%d check(s) failed\n", failures);
    return 1;
  }
  printf("all lock-client-state checks passed\n");
  return 0;
}
