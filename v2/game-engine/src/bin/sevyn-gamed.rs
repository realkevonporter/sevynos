//! sevyn-gamed — the SevynOS game surface host (slice 2).
//!
//! Owns the wgpu device so apps never touch GPU APIs directly:
//! an app with the "game" permission sends its draw-list through
//! the RN host (Sevyn.gameRender) to this daemon, which renders
//! it with the wgpu backend (instanced quads, Vulkan or GL) and
//! publishes the frame into /sevyn-game-<id> SHM
//! (v2/game/game-frame.h), where the Fabric SevynGameView
//! composites it — the MapFrame/WebFrame pattern. No WebView,
//! no canvas: the pixels are wgpu's.
//!
//! Protocol (Unix socket /run/sevyn-game.sock, one verb per
//! line, one JSON reply line per request):
//!   PING   -> {"ok":true,"type":"pong"}
//!   STATUS -> {"ok":true,"backend":"Vulkan"|"Gl","device":name,
//!              "deviceType":...,"software":bool,"frames":N}
//!              or {"ok":false,"error":...} when no adapter —
//!              the app then falls back to RN Views, labeled.
//!   RENDER <id 1..4> <json>
//!          json = {"w":W,"h":H,"quads":[[x,y,w,h,"#rrggbb",
//!                  radius,z],...]} (painter order)
//!          -> {"ok":true,"frame":N,"backend":...,...}
//! Env: SEVYN_GAME_SOCK overrides the socket path (tests).
//! `sevyn-gamed --selftest` renders the Runner draw-list once
//! and prints adapter + frame stats (exit 0 iff a frame painted).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::time::{SystemTime, UNIX_EPOCH};

use sevyn_game_engine::render::Quad;
use sevyn_game_engine::wgpu_backend::WgpuRenderer;

// v2/game/game-frame.h constants (mirrored; keep in lockstep).
const GAME_FRAME_MAGIC: u64 = 0x5345_5659_4e47_414d; // "SEVYNGAM"
const HEADER_SIZE: usize = 64;
const MAX_W: u32 = 1920;
const MAX_H: u32 = 1080;
const SHM_SIZE: usize = HEADER_SIZE + (MAX_W * MAX_H * 4) as usize;

fn json_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

/// One published SHM segment (cam_frame_header layout).
struct Segment {
    ptr: *mut u8,
    seq: u32,
    frame_no: u64,
}

// The daemon is single-threaded per connection handling below
// (one client at a time); segments are only touched there.
unsafe impl Send for Segment {}

impl Segment {
    fn open(id: u32) -> Result<Self, String> {
        let name = format!("/sevyn-game-{id}");
        let cname = std::ffi::CString::new(name.clone()).unwrap();
        unsafe {
            let fd = libc::shm_open(
                cname.as_ptr(),
                libc::O_CREAT | libc::O_RDWR,
                0o644,
            );
            if fd < 0 {
                return Err(format!("shm_open {name} failed"));
            }
            if libc::ftruncate(fd, SHM_SIZE as libc::off_t) != 0 {
                libc::close(fd);
                return Err(format!("ftruncate {name} failed"));
            }
            let ptr = libc::mmap(
                std::ptr::null_mut(),
                SHM_SIZE,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_SHARED,
                fd,
                0,
            );
            libc::close(fd);
            if ptr == libc::MAP_FAILED {
                return Err(format!("mmap {name} failed"));
            }
            Ok(Segment {
                ptr: ptr as *mut u8,
                seq: 0,
                frame_no: 0,
            })
        }
    }

    fn publish(&mut self, rgba: &[u8], width: u32, height: u32) {
        self.seq = self.seq.wrapping_add(2);
        self.frame_no += 1;
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        unsafe {
            let h = self.ptr;
            // Seqlock: odd while writing, even when complete.
            std::ptr::write_volatile(h.add(8) as *mut u32, self.seq | 1);
            std::sync::atomic::fence(std::sync::atomic::Ordering::Release);
            std::ptr::write_unaligned(h as *mut u64, GAME_FRAME_MAGIC);
            std::ptr::write_unaligned(h.add(12) as *mut u32, width);
            std::ptr::write_unaligned(h.add(16) as *mut u32, height);
            std::ptr::write_unaligned(h.add(20) as *mut u32, 0);
            std::ptr::write_unaligned(h.add(24) as *mut u64, now_ms);
            std::ptr::write_unaligned(h.add(32) as *mut u64, self.frame_no);
            std::ptr::copy_nonoverlapping(
                rgba.as_ptr(),
                h.add(HEADER_SIZE),
                rgba.len(),
            );
            std::sync::atomic::fence(std::sync::atomic::Ordering::Release);
            std::ptr::write_volatile(h.add(8) as *mut u32, self.seq & !1);
        }
    }
}

/// Minimal scanner for the RENDER payload: numbers and "#hex"
/// strings in order. Shape is ours (host forwards app JSON
/// verbatim); anything malformed is an error reply, never a
/// panic. Returns (w, h, quads) with leaked colour strings
/// (bounded: one frame's colours, daemon-lifetime leak per
/// distinct string is avoided by interning in a small cache).
fn parse_render(
    json: &str,
    intern: &mut HashMap<String, &'static str>,
) -> Result<(u32, u32, Vec<Quad>), String> {
    // Tokenize: numbers (with -/.) and quoted strings.
    let bytes = json.as_bytes();
    let mut i = 0;
    let mut nums: Vec<f64> = Vec::new();
    let mut quads: Vec<Quad> = Vec::new();
    let mut width = 0u32;
    let mut height = 0u32;
    // First two numbers are w,h (host sends {"w":..,"h":..,...}).
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                let start = i + 1;
                let mut end = start;
                while end < bytes.len() && bytes[end] != b'"' {
                    end += 1;
                }
                let s = &json[start..end];
                if s.starts_with('#') {
                    // Colour: previous 4 nums are x,y,w,h; the
                    // next 2 (radius,z) are read after.
                    if nums.len() < 4 {
                        return Err("quad colour before rect".into());
                    }
                    let n = nums.len();
                    let (x, y, w, h) = (
                        nums[n - 4] as f32,
                        nums[n - 3] as f32,
                        nums[n - 2] as f32,
                        nums[n - 1] as f32,
                    );
                    let color: &'static str = match intern.get(s) {
                        Some(c) => c,
                        None => {
                            let leaked: &'static str =
                                Box::leak(s.to_string().into_boxed_str());
                            intern.insert(s.to_string(), leaked);
                            leaked
                        }
                    };
                    quads.push(Quad {
                        x,
                        y,
                        w,
                        h,
                        color,
                        radius: 0.0,
                        z: 0.0,
                    });
                    // Mark rect consumed so radius/z land in a
                    // fresh window; keep a sentinel count.
                    nums.clear();
                    nums.push(f64::NAN); // awaiting radius
                }
                i = end + 1;
            }
            b'-' | b'0'..=b'9' => {
                let start = i;
                while i < bytes.len()
                    && (bytes[i].is_ascii_digit()
                        || matches!(bytes[i], b'-' | b'.' | b'e' | b'E' | b'+'))
                {
                    i += 1;
                }
                let v: f64 = json[start..i]
                    .parse()
                    .map_err(|_| "bad number in render payload".to_string())?;
                if width == 0 {
                    width = v as u32;
                } else if height == 0 {
                    height = v as u32;
                } else if nums.len() == 1 && nums[0].is_nan() {
                    // radius for the quad just pushed
                    if let Some(q) = quads.last_mut() {
                        q.radius = v as f32;
                    }
                    nums[0] = f64::INFINITY; // awaiting z
                } else if nums.len() == 1 && nums[0].is_infinite() {
                    if let Some(q) = quads.last_mut() {
                        q.z = v as f32;
                    }
                    nums.clear();
                } else {
                    nums.push(v);
                }
            }
            _ => i += 1,
        }
    }
    if width == 0 || height == 0 || width > MAX_W || height > MAX_H {
        return Err(format!("bad frame size {width}x{height}"));
    }
    if quads.len() > 4096 {
        return Err("too many quads".into());
    }
    Ok((width, height, quads))
}

struct Daemon {
    renderer: Result<WgpuRenderer, String>,
    segments: HashMap<u32, Segment>,
    intern: HashMap<String, &'static str>,
    frames: u64,
}

impl Daemon {
    fn status_json(&self) -> String {
        match &self.renderer {
            Ok(r) => format!(
                "{{\"ok\":true,\"backend\":\"{}\",\"device\":\"{}\",\"deviceType\":\"{}\",\"software\":{},\"frames\":{}}}",
                json_escape(&r.info.backend),
                json_escape(&r.info.name),
                json_escape(&r.info.device_type),
                r.info.software,
                self.frames
            ),
            Err(e) => format!(
                "{{\"ok\":false,\"error\":\"{}\"}}",
                json_escape(e)
            ),
        }
    }

    fn handle(&mut self, line: &str) -> String {
        let line = line.trim();
        if line == "PING" {
            return "{\"ok\":true,\"type\":\"pong\"}".into();
        }
        if line == "STATUS" {
            return self.status_json();
        }
        if let Some(rest) = line.strip_prefix("RENDER ") {
            let Some((id_s, json)) = rest.split_once(' ') else {
                return "{\"ok\":false,\"error\":\"usage: RENDER <id> <json>\"}".into();
            };
            let Ok(id) = id_s.parse::<u32>() else {
                return "{\"ok\":false,\"error\":\"bad surface id\"}".into();
            };
            if !(1..=4).contains(&id) {
                return "{\"ok\":false,\"error\":\"surface id must be 1..4\"}".into();
            }
            let renderer = match &self.renderer {
                Ok(r) => r,
                Err(e) => {
                    return format!(
                        "{{\"ok\":false,\"error\":\"{}\"}}",
                        json_escape(e)
                    )
                }
            };
            let (w, h, quads) = match parse_render(json, &mut self.intern) {
                Ok(v) => v,
                Err(e) => {
                    return format!(
                        "{{\"ok\":false,\"error\":\"{}\"}}",
                        json_escape(&e)
                    )
                }
            };
            let rgba = match renderer.render(&quads, w, h) {
                Ok(r) => r,
                Err(e) => {
                    return format!(
                        "{{\"ok\":false,\"error\":\"{}\"}}",
                        json_escape(&e)
                    )
                }
            };
            if !self.segments.contains_key(&id) {
                match Segment::open(id) {
                    Ok(seg) => {
                        self.segments.insert(id, seg);
                    }
                    Err(e) => {
                        return format!(
                            "{{\"ok\":false,\"error\":\"{}\"}}",
                            json_escape(&e)
                        )
                    }
                }
            }
            let seg = self.segments.get_mut(&id).unwrap();
            seg.publish(&rgba, w, h);
            self.frames += 1;
            let frame = seg.frame_no;
            return format!(
                "{{\"ok\":true,\"frame\":{},\"backend\":\"{}\",\"device\":\"{}\",\"deviceType\":\"{}\",\"software\":{}}}",
                frame,
                json_escape(&renderer.info.backend),
                json_escape(&renderer.info.name),
                json_escape(&renderer.info.device_type),
                renderer.info.software
            );
        }
        "{\"ok\":false,\"error\":\"unknown verb\"}".into()
    }
}

fn serve_client(stream: UnixStream, daemon: &mut Daemon) {
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut writer = stream;
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {
                if line.len() > 1024 * 1024 {
                    return; // broken client; drop it
                }
                let reply = daemon.handle(&line);
                if writeln!(writer, "{reply}").is_err() {
                    return;
                }
                let _ = writer.flush();
            }
        }
    }
}

fn selftest() -> i32 {
    use sevyn_game_engine::render::draw_list;
    use sevyn_game_engine::runner::{Input, Runner, FIXED_DT};
    let renderer = match WgpuRenderer::new() {
        Ok(r) => r,
        Err(e) => {
            println!("GAMED selftest: no adapter: {e}");
            return 1;
        }
    };
    println!(
        "GAMED selftest: backend={} device={} type={} software={}",
        renderer.info.backend, renderer.info.name, renderer.info.device_type,
        renderer.info.software
    );
    let mut r = Runner::new(7, 0);
    r.advance(0.0, Input { start: true, ..Default::default() });
    for _ in 0..60 {
        r.advance(FIXED_DT, Input::default());
    }
    let quads = draw_list(&r, 320.0, 240.0);
    match renderer.render(&quads, 320, 240) {
        Ok(rgba) => {
            let checksum: u64 = rgba.iter().map(|b| *b as u64).sum();
            println!(
                "GAMED selftest: frame 320x240 quads={} checksum={}",
                quads.len(),
                checksum
            );
            0
        }
        Err(e) => {
            println!("GAMED selftest: render failed: {e}");
            1
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--selftest") {
        std::process::exit(selftest());
    }
    let sock = std::env::var("SEVYN_GAME_SOCK")
        .unwrap_or_else(|_| "/run/sevyn-game.sock".to_string());
    let _ = std::fs::remove_file(&sock);
    let listener = match UnixListener::bind(&sock) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("GAMED cannot bind {sock}: {e}");
            std::process::exit(1);
        }
    };
    // World-accessible like gamepadd's socket: rendering quads is
    // the worst a local client can do; the RN host gates apps on
    // the "game" manifest permission before forwarding.
    unsafe {
        let c = std::ffi::CString::new(sock.clone()).unwrap();
        libc::chmod(c.as_ptr(), 0o666);
    }
    let renderer = WgpuRenderer::new();
    match &renderer {
        Ok(r) => eprintln!(
            "GAMED up: backend={} device={} type={} software={} sock={}",
            r.info.backend, r.info.name, r.info.device_type, r.info.software, sock
        ),
        Err(e) => eprintln!("GAMED up without adapter ({e}); STATUS/RENDER report it"),
    }
    let mut daemon = Daemon {
        renderer,
        segments: HashMap::new(),
        intern: HashMap::new(),
        frames: 0,
    };
    for stream in listener.incoming() {
        match stream {
            Ok(s) => serve_client(s, &mut daemon),
            Err(_) => continue,
        }
    }
}
