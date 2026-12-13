// SevynOS v2 — lock-screen triggers (lock screen P4, D-L1/D-L2).
//
// The shell-side triggers for the session lock, framework-free (no
// React) so the node test drives them directly against a fake host —
// the same shape as sevyn-id-flow.ts. The shell wires the real host
// deps once at mount (Shell.tsx) and owns nothing else here.
//
// The three triggers (SCOPE.md §4, P4):
//   - power-menu "Lock" — already in Shell.tsx (dispatchSystemAction
//     runs `sevyn lock`); nothing here.
//   - lock at boot (D-L1): when a passcode exists and lockAtBoot is
//     on, engage before the desktop mounts. Only when setup was
//     already complete at shell mount — an in-session onboarding
//     completion must never lock (the user just typed the passcode
//     in setup), so the caller passes the mount-time value, not the
//     live state.
//   - idle auto-lock (D-L2): the lockTimeout setting (default 7
//     min, 0 = never), polled every 30 s against the compositor's
//     idle clock (Sevyn.getIdleSecs — the last-activity clock, so
//     typing in an app counts as activity). Independent of the
//     fixed 5-min DPMS display-off: the display can go dark at 5
//     min while the session stays open until the lock timeout fires.
//
// Engage is fire-and-forget (`sevyn lock` outlives the exec
// bridge's 10 s window by design — the direct child is killed at
// the deadline and the lock client carries on as the orphaned
// grandchild, P3 — so it goes through execAsync, never the
// synchronous exec, and the 124 exit is the expected success).
// A fast failure (exit 1 within 5 s: the client could not bind
// yet) retries once after 5 s — the compositor may still be coming
// up at boot. A lock that is already live is never re-engaged
// (isLocked guard); an unreachable compositor is "unknown" (null),
// never idle or unlocked, so no trigger fires on a guess. The boot
// trigger retries a bounded number of times while the state is
// unknown (the bridge may still be coming up), then fails OPEN
// with a log line: a desktop that never locks at boot is a
// recoverable annoyance, a lock engaged blind with no surface
// painted is a black screen. The idle trigger needs no retry
// loop — its next 30 s tick re-asks.

export const LOCK_IDLE_POLL_MS = 30000;
export const LOCK_BOOT_RETRY_MS = 5000;
// Boot-lock unknown-state retry: re-ask isLocked() every second,
// at most this many times, then fail open (see header).
export const LOCK_BOOT_UNKNOWN_RETRY_MS = 1000;
export const LOCK_BOOT_UNKNOWN_MAX_RETRIES = 10;

export interface LockTriggerDeps {
  /** Raw Sevyn.exec answer: "<exit-code>\n<output>" (or an "ERR ..." string). */
  exec: (cmdline: string) => string;
  /** Off-thread exec, same string shape as exec, as a Promise. */
  execAsync: (cmdline: string) => Promise<string>;
  /** Longest idle time across outputs, in seconds; -1 when unknown. */
  getIdleSecs: () => number;
  /** Live session-locked state; null when unknown (bridge unreachable). */
  isLocked: () => boolean | null;
  /** Timer injection (defaults are the globals — the shell has setTimeout, no setInterval; the poll self-reschedules). */
  setTimeoutFn: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn: (timer: unknown) => void;
  /** Host log (Sevyn.log). */
  log: (msg: string) => void;
  /** Clock injection (Date.now by default). */
  nowMs: () => number;
}

/** Parse one field out of a `sevyn settings get` / `sevyn lock status` answer (the leading exit-code line is skipped). The two verbs spell fields differently — `key=value` from settings, `key: value` from lock status — so either separator matches. */
export function parseLockField(out: string, key: string): string | null {
  const nl = out.indexOf("\n");
  const body = nl < 0 ? out : out.slice(nl + 1);
  const m = body.match(new RegExp(key + "\\s*[:=]\\s*([^\\s]+)"));
  return m ? m[1] : null;
}

/** True when a passcode record exists (`sevyn lock status` says passcode: yes). */
export function hasPasscode(deps: LockTriggerDeps): boolean {
  try {
    return parseLockField(deps.exec("sevyn lock status"), "passcode") === "yes";
  } catch {
    return false;
  }
}

/** The idle auto-lock delay in minutes (lockTimeout, default 7; unparseable reads as the default). */
export function lockTimeoutMinutes(deps: LockTriggerDeps): number {
  const raw = parseLockField(deps.exec("sevyn settings get lockTimeout"), "lockTimeout");
  const n = raw === null ? NaN : parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 7;
}

/** True unless lockAtBoot is explicitly "0" (default on, D-L1). */
export function lockAtBootOn(deps: LockTriggerDeps): boolean {
  return parseLockField(deps.exec("sevyn settings get lockAtBoot"), "lockAtBoot") !== "0";
}

/** The exit code of a "<code>\n<output>" exec answer, or -1 when unparseable. */
function execCode(out: string): number {
  const n = parseInt(out.slice(0, out.indexOf("\n")), 10);
  return Number.isFinite(n) ? n : -1;
}

export interface LockTriggers {
  /** The boot check (D-L1). True when it engaged. */
  checkBootLock: (onboardingDoneAtMount: boolean) => boolean;
  /** Arm the idle poll; returns the stop function. */
  startIdlePoll: (isDesktop: () => boolean) => () => void;
}

export function createLockTriggers(deps: LockTriggerDeps): LockTriggers {
  const unref = (t: unknown): void => {
    if (typeof t === "object" && t !== null && "unref" in t) {
      (t as { unref: () => void }).unref();
    }
  };

  // One engage, with one retry on a fast failure. `code` 124 is
  // the expected success (the exec bridge killed the direct child
  // at its 10 s deadline; the lock client carries on); 0 is an
  // unlock inside the window (nothing to retry); any other nonzero
  // code inside 5 s is a bind failure worth one retry.
  function engage(reason: string, allowRetry: boolean): void {
    const started = deps.nowMs();
    deps.log("LOCK engage (" + reason + ")");
    void deps
      .execAsync("sevyn lock")
      .then((out) => {
        const code = execCode(out);
        if (code !== 0 && code !== 124 && allowRetry) {
          if (deps.nowMs() - started < 5000) {
            const timer = deps.setTimeoutFn(
              () => engage(reason, false),
              LOCK_BOOT_RETRY_MS,
            );
            unref(timer);
          }
        }
      })
      .catch(() => undefined);
  }

  // One idle tick: engage when the compositor has been idle longer
  // than the timeout. Every guard fails quiet: no passcode, no
  // timeout (0 = never), already locked, unknown idle, or no
  // desktop (onboarding showing) all mean "do nothing".
  function idleTick(isDesktop: () => boolean): boolean {
    if (!isDesktop()) return false;
    const timeout = lockTimeoutMinutes(deps);
    if (timeout === 0) return false;
    if (!hasPasscode(deps)) return false;
    // Only a known-unlocked session may engage: locked (true) is
    // already handled, unknown (null) must not fire on a guess.
    if (deps.isLocked() !== false) return false;
    const idle = deps.getIdleSecs();
    if (idle < 0) return false;
    if (idle < timeout * 60) return false;
    engage("idle " + idle + "s >= " + timeout + "m", true);
    return true;
  }

  // The boot check, with the unknown-state retry. `retriesLeft`
  // counts down only on unknown answers; a known answer (locked
  // or unlocked) settles it immediately, and exhausting the
  // retries fails open. Settings/passcode are re-read on every
  // attempt, so a change during the retry window is honoured.
  function bootAttempt(retriesLeft: number): boolean {
    if (!lockAtBootOn(deps)) return false;
    if (!hasPasscode(deps)) return false;
    const locked = deps.isLocked();
    if (locked === true) return false;
    if (locked === null) {
      if (retriesLeft <= 0) {
        deps.log(
          "LOCK boot-lock skipped: lock state still unknown after " +
            LOCK_BOOT_UNKNOWN_MAX_RETRIES +
            " retries; failing open",
        );
        return false;
      }
      if (retriesLeft === LOCK_BOOT_UNKNOWN_MAX_RETRIES) {
        deps.log("LOCK boot-lock: lock state unknown, retrying");
      }
      const timer = deps.setTimeoutFn(
        () => bootAttempt(retriesLeft - 1),
        LOCK_BOOT_UNKNOWN_RETRY_MS,
      );
      unref(timer);
      return false;
    }
    engage("boot", true);
    return true;
  }

  return {
    checkBootLock(onboardingDoneAtMount: boolean): boolean {
      if (!onboardingDoneAtMount) return false;
      return bootAttempt(LOCK_BOOT_UNKNOWN_MAX_RETRIES);
    },
    startIdlePoll(isDesktop: () => boolean): () => void {
      let stopped = false;
      let timer: unknown;
      const tick = () => {
        if (stopped) return;
        idleTick(isDesktop);
        timer = deps.setTimeoutFn(tick, LOCK_IDLE_POLL_MS);
        unref(timer);
      };
      timer = deps.setTimeoutFn(tick, LOCK_IDLE_POLL_MS);
      unref(timer);
      return () => {
        stopped = true;
        if (timer !== undefined) deps.clearTimeoutFn(timer);
      };
    },
  };
}
