// SevynOS v2 — session-lock client state (lock blackout fix).
//
// The lock client engages ext-session-lock-v1 in the Wayland
// constructor, before Hermes is created or the lock bundle is
// evaluated. Before this state machine, any fatal exit after the
// compositor sent `locked` (bundle missing/throwing, Hermes
// failure) destroyed the lock object without
// unlock_and_destroy, so the session stayed locked with no lock
// surface painting — black screen, cursor only, reboot to
// recover. The protocol's fail-closed property is for a client
// that DIES (crash, SIGKILL, the --die-after-ms test hook); a
// client that is still alive and knows it cannot paint the lock
// UI must release the lock itself (fail open) instead of
// stranding the user.
//
// Which release request is legal depends on how far the lock
// got, and getting it wrong is a protocol error:
//   - `locked` received: only unlock_and_destroy may release
//     (destroy is invalid_destroy);
//   - `locked` not received (still waiting, `finished` refused
//     the lock, or the confirmation timed out): only destroy
//     may release (unlock_and_destroy before `locked` is a
//     protocol error, and this lock never owned the session —
//     a refused second lock attempt must not unlock the real
//     lock client's session).
// `finished` can also arrive AFTER `locked` (compositor
// policy); the release is still unlock_and_destroy.
//
// No Wayland, no Hermes: a plain value type, unit-tested by
// test-lock-client-state.cc. The Wayland wiring (which events
// record, which fatal paths release) is proven by the
// host-compile job and the genesis lock check.
#pragma once

namespace sevyn {

enum class LockReleaseAction {
  // Nothing to release: no lock was requested, or it was
  // already released.
  None,
  // Destroy the lock object: `locked` was never received, so
  // this lock never owned the session.
  Destroy,
  // unlock_and_destroy: `locked` was received, so this lock
  // owns the session and releasing it restores the desktop.
  UnlockAndDestroy,
};

class LockClientState {
 public:
  // The lock request went out (ext_session_lock_manager_v1_lock).
  void recordRequested() {
    if (!released_)
      requested_ = true;
  }
  // get_lock_surface succeeded. The surface is created right
  // after the request, NOT after `locked`: serializing surface
  // creation on the confirmation deadlocks against a compositor
  // that confirms only once a lock frame has presented (the
  // GF65 blackout shape — confirmation waited on a present the
  // client could not make without a surface).
  void recordSurfaceCreated() {
    if (!released_)
      surfaceCreated_ = true;
  }
  // The lock surface's first configure arrived (acked by the
  // caller; presents are gated on it).
  void recordConfigured() {
    if (!released_)
      configured_ = true;
  }
  // The compositor confirmed the lock. From here this client
  // owns the session: a fatal exit must unlock_and_destroy.
  void recordLocked() {
    if (!released_)
      locked_ = true;
  }
  // The compositor refused (before `locked`) or is done with
  // the lock (after `locked`). Either way the object must be
  // released by the caller; which request is legal still
  // depends on whether `locked` was received.
  void recordFinished() {
    if (!released_)
      finished_ = true;
  }
  // The release request went out; the lock object is gone.
  void recordReleased() { released_ = true; }

  bool requested() const { return requested_; }
  bool surfaceCreated() const { return surfaceCreated_; }
  bool configured() const { return configured_; }
  bool locked() const { return locked_; }
  bool finished() const { return finished_; }
  bool released() const { return released_; }
  // True once the confirmation wait can end: the compositor
  // answered one way or the other.
  bool answered() const { return locked_ || finished_; }

  // The legal release for a fatal path (or an orderly exit
  // that never unlocked): unlock only a lock this client
  // actually owns, destroy a lock that never engaged, and do
  // nothing twice.
  LockReleaseAction releaseAction() const {
    if (released_ || !requested_)
      return LockReleaseAction::None;
    if (locked_)
      return LockReleaseAction::UnlockAndDestroy;
    return LockReleaseAction::Destroy;
  }

  // Furthest stage reached, for the LOCK STAGE log markers —
  // a blackout recurrence names where the client stopped
  // instead of just "black".
  const char* stageName() const {
    if (released_)
      return "released";
    if (finished_ && locked_)
      return "finished-after-locked";
    if (finished_)
      return "finished";
    if (locked_)
      return "locked";
    if (configured_)
      return "configured";
    if (surfaceCreated_)
      return "surface-created";
    if (requested_)
      return "requested";
    return "idle";
  }

 private:
  bool requested_ = false;
  bool surfaceCreated_ = false;
  bool configured_ = false;
  bool locked_ = false;
  bool finished_ = false;
  bool released_ = false;
};

} // namespace sevyn
