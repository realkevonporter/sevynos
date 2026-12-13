//! The device lock gate (lock-screen program, P5): ask the
//! compositor whether the session is locked, over the bridge
//! socket (`lock-status` op, Genesis P1).
//!
//! The bridge protocol (Genesis `runtime_bridge.rs` +
//! `session_lock.rs`): one JSON line out,
//! `{"v":1,"op":"lock-status"}`, and the reply
//! `{"v":1,"ok":true,"op":"lock-status","locked":<bool>}` —
//! answered immediately (a state read, not deferred like
//! capture, but the client still reads until a reply with
//! `"op":"lock-status"` arrives, skipping any other lines).
//!
//! `is_locked` returns `Ok(true)` only on a positive reply.
//! `Err` means the state could not be determined (no compositor
//! socket, a timeout, a malformed reply) — and `Err` is NOT
//! locked: there is no session lock without a live compositor,
//! so callers treat it as "not locked" and the AI keeps working
//! when the compositor is absent (host tests, headless runs). A
//! lock is only ever asserted on a positive reply.

use serde::Deserialize;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How long to wait for the lock-status reply. The reply is a
/// state read and prompt while the compositor is alive; a longer
/// wait would wedge the sealed loop (which is single-threaded,
/// like a SESSION) on a dead compositor.
pub const LOCK_STATUS_TIMEOUT: Duration = Duration::from_secs(2);

/// The bridge socket as the agent sees it in the image: init
/// exports `XDG_RUNTIME_DIR=/run`, and the compositor binds
/// `$XDG_RUNTIME_DIR/sevyn-compositor.sock` (Genesis
/// `backend.rs`). The env var is honoured when set (the agent
/// inherits the shell's environment in the guest); `/run` is the
/// fallback for a caller without it. Shared with `capture`:
/// the capture socket IS this bridge socket.
pub fn default_bridge_sock() -> PathBuf {
    match std::env::var("XDG_RUNTIME_DIR") {
        Ok(dir) if !dir.is_empty() => PathBuf::from(dir).join("sevyn-compositor.sock"),
        _ => PathBuf::from("/run/sevyn-compositor.sock"),
    }
}

#[derive(Debug, Deserialize)]
struct BridgeReply {
    #[allow(dead_code)]
    v: Option<u32>,
    ok: bool,
    op: Option<String>,
    locked: Option<bool>,
}

/// Ask the compositor whether the session is locked.
/// `Ok(true)` = locked, `Ok(false)` = unlocked, `Err(_)` =
/// unknown — the caller treats unknown as unlocked (see the
/// module docs).
pub fn is_locked(sock_path: &Path) -> Result<bool, String> {
    let mut stream = UnixStream::connect(sock_path).map_err(|e| {
        format!(
            "lock-status unavailable: cannot connect to compositor socket {}: {e}",
            sock_path.display()
        )
    })?;
    stream
        .set_read_timeout(Some(LOCK_STATUS_TIMEOUT))
        .map_err(|e| format!("lock-status unavailable: cannot set read timeout: {e}"))?;
    stream
        .write_all(b"{\"v\":1,\"op\":\"lock-status\"}\n")
        .map_err(|e| format!("lock-status unavailable: cannot send request: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("lock-status unavailable: cannot send request: {e}"))?;

    // Read reply lines until the lock-status reply arrives (other
    // lines on this connection, if any, are not lock-status
    // replies and are skipped — the same shape as capture.rs).
    let mut reader = BufReader::new(stream);
    let reply = loop {
        let mut line = String::new();
        reader.read_line(&mut line).map_err(|e| {
            if e.kind() == std::io::ErrorKind::WouldBlock
                || e.kind() == std::io::ErrorKind::TimedOut
            {
                "lock-status unavailable: timed out waiting for the compositor".to_string()
            } else {
                format!("lock-status unavailable: cannot read reply: {e}")
            }
        })?;
        if line.is_empty() {
            return Err("lock-status unavailable: compositor closed the connection".to_string());
        }
        let parsed: Result<BridgeReply, _> = serde_json::from_str(line.trim());
        let parsed = match parsed {
            Ok(p) => p,
            Err(_) => continue, // not a bridge reply; keep reading
        };
        if parsed.op.as_deref() == Some("lock-status") {
            break parsed;
        }
    };
    if !reply.ok {
        return Err("lock-status unavailable: compositor refused the lock-status op".to_string());
    }
    match reply.locked {
        Some(locked) => Ok(locked),
        None => Err("lock-status unavailable: reply has no locked bit".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    fn tmp(tag: &str) -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "sevyn-lock-test-{}-{}-{tag}",
            std::process::id(),
            n
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A fake bridge socket: reads one request line per
    /// connection, replies with `reply` (called with the request
    /// line, so the test can assert the op), then closes.
    fn fake_bridge<F>(dir: &Path, reply: F) -> PathBuf
    where
        F: Fn(&str) -> String + Send + Sync + 'static,
    {
        let sock = dir.join("sevyn-compositor.sock");
        let listener = UnixListener::bind(&sock).unwrap();
        let reply = std::sync::Arc::new(reply);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = match stream {
                    Ok(s) => s,
                    Err(_) => return,
                };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    continue;
                }
                let out = reply(&line);
                let _ = stream.write_all(out.as_bytes());
                let _ = stream.flush();
            }
        });
        sock
    }

    #[test]
    fn locked_true_and_false_round_trip() {
        let dir = tmp("roundtrip");
        let sock = fake_bridge(&dir, |req| {
            assert!(req.contains("\"op\":\"lock-status\""), "request: {req}");
            "{\"v\":1,\"ok\":true,\"op\":\"lock-status\",\"locked\":true}\n".to_string()
        });
        assert_eq!(is_locked(&sock).unwrap(), true);
        let dir2 = tmp("roundtrip2");
        let sock2 = fake_bridge(&dir2, |_| {
            "{\"v\":1,\"ok\":true,\"op\":\"lock-status\",\"locked\":false}\n".to_string()
        });
        assert_eq!(is_locked(&sock2).unwrap(), false);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[test]
    fn other_lines_are_skipped_until_the_lock_reply() {
        let dir = tmp("skip");
        let sock = fake_bridge(&dir, |_| {
            // A junk line, then the real reply: the client must
            // skip the junk, not fail on it.
            "{\"v\":1,\"ok\":true,\"op\":\"ping\"}\n{\"v\":1,\"ok\":true,\"op\":\"lock-status\",\"locked\":true}\n"
                .to_string()
        });
        assert_eq!(is_locked(&sock).unwrap(), true);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_socket_refused_op_and_missing_bit_are_unknown() {
        let dir = tmp("nosock");
        let err = is_locked(&dir.join("no-such.sock")).unwrap_err();
        assert!(err.contains("lock-status unavailable"), "err: {err}");
        let sock = fake_bridge(&dir, |_| {
            "{\"v\":1,\"ok\":false,\"op\":\"lock-status\",\"error\":\"boom\"}\n".to_string()
        });
        let err = is_locked(&sock).unwrap_err();
        assert!(err.contains("refused"), "err: {err}");
        let dir2 = tmp("nobit");
        let sock2 = fake_bridge(&dir2, |_| {
            "{\"v\":1,\"ok\":true,\"op\":\"lock-status\"}\n".to_string()
        });
        let err = is_locked(&sock2).unwrap_err();
        assert!(err.contains("no locked bit"), "err: {err}");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    // The default socket path is derived from the environment
    // (XDG_RUNTIME_DIR) and is exercised by the integration
    // tests, which spawn the real binary: no unit test mutates
    // the process environment here — Rust runs tests in parallel
    // threads sharing one environment, so a set_var/remove_var
    // round-trip would race any concurrent default_bridge_sock
    // call.
}
