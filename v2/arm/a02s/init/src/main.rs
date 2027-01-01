//! SevynOS A02s first-boot init (PID 1 in initramfs), milestone 2.
//! Stock downstream 4.9 kernel + stock DTB, SevynOS userspace only.
//! No external binaries exist in the initramfs, so mount/mmap/ioctl/
//! reboot are raw syscalls (aarch64). Proves: kernel boots, proc/sys/
//! dev, framebuffer display test (MDSS fb0, no VT/FB-console in stock
//! config), USB gadget serial shell on /dev/ttyGS0, heartbeat.
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::io::AsRawFd;

#[cfg(target_arch = "aarch64")]
mod sys {
    use std::ffi::CString;
    const SYS_MOUNT: i64 = 40;
    const SYS_IOCTL: i64 = 29;
    const SYS_MMAP: i64 = 222;
    const SYS_REBOOT: i64 = 142;
    unsafe fn syscall6(n: i64, a: i64, b: i64, c: i64, d: i64, e: i64, f: i64) -> i64 {
        let ret: i64;
        std::arch::asm!("svc 0", inlateout("x8") n => ret,
            in("x0") a, in("x1") b, in("x2") c, in("x3") d, in("x4") e, in("x5") f,
            options(nostack));
        ret
    }
    pub fn mount(src: &str, dst: &str, fstype: &str) -> bool {
        let (s, d, t) = (CString::new(src).unwrap(), CString::new(dst).unwrap(),
                         CString::new(fstype).unwrap());
        unsafe { syscall6(SYS_MOUNT, s.as_ptr() as i64, d.as_ptr() as i64,
                          t.as_ptr() as i64, 0, 0, 0) == 0 }
    }
    pub fn ioctl(fd: i32, req: u64, arg: i64) -> i64 {
        unsafe { syscall6(SYS_IOCTL, fd as i64, req as i64, arg, 0, 0, 0) }
    }
    pub fn mmap(len: usize, fd: i32) -> *mut u8 {
        let r = unsafe { syscall6(SYS_MMAP, 0, len as i64, 3, 1, fd as i64, 0) };
        if r < 0 && r > -4096 { std::ptr::null_mut() } else { r as *mut u8 }
    }
    pub fn reboot(poweroff: bool) -> ! {
        let cmd: i64 = if poweroff { 0x4321_fedc } else { 0x0123_4567 };
        unsafe { syscall6(SYS_REBOOT, 0xfee1_dead_u32 as i32 as i64,
                          672274793, cmd, 0, 0, 0) };
        loop { std::thread::sleep(std::time::Duration::from_secs(60)); }
    }
    /// LINUX_REBOOT_CMD_RESTART2 (0xa1b2c3d4) with reason string:
    /// Samsung bootloader reads "download" and enters Download Mode.
    pub fn reboot_download() -> ! {
        let reason = CString::new("download").unwrap();
        unsafe { syscall6(SYS_REBOOT, 0xfee1_dead_u32 as i32 as i64,
                          672274793, 0xa1b2_c3d4_u32 as i32 as i64,
                          reason.as_ptr() as i64, 0, 0) };
        loop { std::thread::sleep(std::time::Duration::from_secs(60)); }
    }
}
#[cfg(not(target_arch = "aarch64"))]
mod sys {
    pub fn mount(_: &str, _: &str, _: &str) -> bool { false }
    pub fn ioctl(_: i32, _: u64, _: i64) -> i64 { -1 }
    pub fn mmap(_: usize, _: i32) -> *mut u8 { std::ptr::null_mut() }
    pub fn reboot(_: bool) -> ! { loop { std::thread::sleep(std::time::Duration::from_secs(60)); } }
    pub fn reboot_download() -> ! { loop { std::thread::sleep(std::time::Duration::from_secs(60)); } }
}

fn log(msg: &str) {
    use std::io::Write as _;
    let _ = writeln!(std::io::stdout(), "[sevyn-init] {msg}");
    if let Ok(mut f) = OpenOptions::new().write(true).open("/dev/kmsg") {
        let _ = writeln!(f, "sevyn-init: {msg}");
    }
}
fn mount(src: &str, dst: &str, fstype: &str) {
    let _ = fs::create_dir_all(dst);
    if sys::mount(src, dst, fstype) { log(&format!("mounted {fstype} on {dst}")); }
    else { log(&format!("mount {fstype} on {dst} FAILED (continuing)")); }
}

/// Display test: MDSS framebuffer. Stock kernel has FB_MSM_MDSS but no
/// VT/FB console, so paint pixels directly: gradient + color bars +
/// white border. Visible = display pipeline alive.
static mut FB: Option<(usize, usize, usize, usize, usize, usize)> = None;
/// Paint one more thick white stage bar (bottom area) + hold 3s.
/// Last bar count on screen = last completed step before a crash.
fn stage(n: usize) {
    unsafe {
        if let Some((ptr, len, stride, w, h, bpp)) = FB {
            let px = std::slice::from_raw_parts_mut(ptr as *mut u8, len);
            let bh = (h / 24).max(24);
            let y0 = h.saturating_sub(bh * (n + 1) + 16);
            for y in y0..(y0 + bh).min(h) {
                for x in 16..w.saturating_sub(16) {
                    let o = y * stride + x * (bpp / 8);
                    if o + 3 < len { px[o]=255; px[o+1]=255; px[o+2]=255; px[o+3]=255; }
                }
            }
        }
    }
    log(&format!("stage {n}"));
    std::thread::sleep(std::time::Duration::from_secs(3));
}
fn paint_magenta() {
    unsafe {
        if let Some((ptr, len, stride, w, h, bpp)) = FB {
            let px = std::slice::from_raw_parts_mut(ptr as *mut u8, len);
            for y in 0..h { for x in 0..w {
                let o = y * stride + x * (bpp / 8);
                if o + 3 < len { px[o]=255; px[o+1]=0; px[o+2]=255; px[o+3]=255; }
            }}
        }
    }
}
fn fb_ready() -> bool { unsafe { FB.is_some() } }
/// Stock kernel has no CONFIG_DEVTMPFS, so fb0 node must be created
/// manually - with the major:minor sysfs actually reports, not an
/// assumed 29:0. MDSS/DSI probe may also register fb0 late, so this
/// is called on every poll attempt.
fn ensure_fb_nodes() {
    let Ok(dev) = fs::read_to_string("/sys/class/graphics/fb0/dev") else { return };
    let mut it = dev.trim().split(':');
    let (Some(Ok(major)), Some(Ok(minor))) =
        (it.next().map(|s| s.parse::<u32>()), it.next().map(|s| s.parse::<u32>()))
        else { return };
    use std::os::unix::fs::MetadataExt;
    let want = (((major & 0xfff) as u64) << 8) | ((minor & 0xff) as u64)
        | (((minor & !0xff) as u64) << 12) | (((major & !0xfff) as u64) << 32);
    for p in ["/dev/fb0", "/dev/graphics/fb0"] {
        match fs::metadata(p) {
            Ok(m) if m.rdev() == want => {}
            Ok(_) => { let _ = fs::remove_file(p); mknod(p, major, minor); }
            Err(_) => { mknod(p, major, minor); }
        }
    }
}
fn paint_pattern(ptr: *mut u8, len: usize, stride: usize, w: usize, h: usize, bpp: usize) {
    let px = unsafe { std::slice::from_raw_parts_mut(ptr, len) };
    for y in 0..h {
        for x in 0..w {
            let (mut r, mut g, mut b) = (10u8, (40 + 160 * y / h) as u8,
                                         (90 + 120 * (h - y) / h) as u8);
            if y < h / 8 {
                let bars = [(255,255,255),(255,255,0),(0,255,255),(0,255,0),
                            (255,0,255),(255,0,0),(0,0,255)];
                let (br, bg, bb) = bars[(x * 7 / w).min(6)];
                r = br; g = bg; b = bb;
            }
            if x < 8 || y < 8 || x + 8 >= w || y + 8 >= h { r = 255; g = 255; b = 255; }
            let o = y * stride + x * (bpp / 8);
            if o + 3 < len { px[o] = b; px[o + 1] = g; px[o + 2] = r; px[o + 3] = 255; }
        }
    }
}
fn display_try() -> Result<String, String> {
    ensure_fb_nodes();
    let mut last = "no framebuffer device".to_string();
    for path in ["/dev/graphics/fb0", "/dev/fb0"] {
        let fb = match OpenOptions::new().read(true).write(true).open(path) {
            Ok(f) => f,
            Err(e) => { last = format!("{path}: open errno {:?}", e.raw_os_error()); continue; }
        };
        let mut vinfo = [0u32; 40];
        if sys::ioctl(fb.as_raw_fd(), 0x4600, vinfo.as_mut_ptr() as i64) != 0 {
            last = format!("{path}: FBIOGET_VSCREENINFO failed"); continue;
        }
        let (w, h, bpp) = (vinfo[0] as usize, vinfo[1] as usize, vinfo[6] as usize);
        if w == 0 || h == 0 || bpp < 24 { last = format!("{path}: bad vinfo {w}x{h}@{bpp}"); continue; }
        // FBIOGET_FSCREENINFO: smem_len u32 @24, line_length u32 @48
        // (aarch64 fb_fix_screeninfo). Trust them only if sane.
        let mut finfo = [0u8; 88];
        let mut stride = vinfo[2].max(vinfo[0]) as usize * (bpp / 8);
        let mut len = stride * vinfo[3].max(vinfo[1]) as usize;
        if sys::ioctl(fb.as_raw_fd(), 0x4602, finfo.as_mut_ptr() as i64) == 0 {
            let smem_len = u32::from_le_bytes(finfo[24..28].try_into().unwrap()) as usize;
            let line_len = u32::from_le_bytes(finfo[48..52].try_into().unwrap()) as usize;
            if line_len >= w * (bpp / 8) && line_len <= w * 8 { stride = line_len; }
            if smem_len >= stride * h && smem_len <= stride * h * 4 { len = smem_len; }
            log(&format!("finfo smem_len {smem_len} line_length {line_len} -> stride {stride} len {len}"));
        } else { log("FBIOGET_FSCREENINFO failed, vinfo stride/len"); }
        let ptr = sys::mmap(len, fb.as_raw_fd());
        if ptr.is_null() { last = format!("{path}: mmap {len} failed"); continue; }
        paint_pattern(ptr, len, stride, w, h, bpp);
        std::thread::sleep(std::time::Duration::from_secs(1));
        // Commit + unblank: paint may sit in fb memory while the panel
        // stays blanked (continuous-splash handoff). No FBIOPUT.
        vinfo[4] = 0; vinfo[5] = 0; // xoffset, yoffset
        let pan = sys::ioctl(fb.as_raw_fd(), 0x4606, vinfo.as_mut_ptr() as i64);
        log(&format!("FBIOPAN_DISPLAY -> {pan}"));
        std::thread::sleep(std::time::Duration::from_secs(1));
        let blank = sys::ioctl(fb.as_raw_fd(), 0x4611, 0); // FB_BLANK_UNBLANK
        log(&format!("FBIOBLANK unblank -> {blank}"));
        paint_pattern(ptr, len, stride, w, h, bpp);
        // Keep fd+mmap alive forever: last MDSS release blanks panel.
        unsafe { FB = Some((ptr as usize, len, stride, w, h, bpp)); }
        std::mem::forget(fb);
        return Ok(format!("{path}: painted {w}x{h}@{bpp}bpp stride {stride} pan {pan} unblank {blank}"));
    }
    Err(last)
}
/// Poll for fb0 up to `secs`: MDSS probe can register it after init
/// starts; m2c tried once, early, and stage() no-oped forever.
fn display_test_poll(secs: u64) -> String {
    if fb_ready() { return "already painted".into(); }
    let mut last = String::new();
    for _ in 0..(secs * 2).max(1) {
        match display_try() {
            Ok(s) => return s,
            Err(e) => last = e,
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
    format!("no framebuffer after {secs}s poll: {last}")
}
fn display_test() -> String { display_test_poll(5) }

fn usb_gadget() {
    let gadget = "/sys/kernel/config/usb_gadget/sevyn";
    stage(2);
    if fs::create_dir_all(format!("{gadget}/functions/acm.usb0")).is_err() {
        log("configfs gadget unavailable - console/display only"); return;
    }
    stage(3);
    let w = |p: &str, v: &str| { let _ = fs::write(p, v); };
    w(&format!("{gadget}/idVendor"), "0x04e8");
    w(&format!("{gadget}/idProduct"), "0x6860");
    let _ = fs::create_dir_all(format!("{gadget}/strings/0x409"));
    w(&format!("{gadget}/strings/0x409/manufacturer"), "SevynOS");
    w(&format!("{gadget}/strings/0x409/product"), "SevynOS A02s");
    let _ = fs::create_dir_all(format!("{gadget}/configs/c.1"));
    w(&format!("{gadget}/bcdUSB"), "0x0200");
    w(&format!("{gadget}/configs/c.1/MaxPower"), "500");
    let _ = std::os::unix::fs::symlink(format!("{gadget}/functions/acm.usb0"),
                                       format!("{gadget}/configs/c.1/acm.usb0"));
    stage(4);
    // Poll for UDC up to 20s; skip bind if none (never write empty).
    let mut udc = None;
    for _ in 0..20 {
        if let Some(e) = fs::read_dir("/sys/class/udc").ok()
            .and_then(|mut d| d.next()).and_then(|e| e.ok()) {
            udc = Some(e.file_name().to_string_lossy().into_owned()); break;
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
    match udc {
        Some(udc) => {
            stage(5); // about to bind: if screen stops here, UDC bind is killer
            match fs::write(format!("{gadget}/UDC"), &udc) {
                Ok(()) => log(&format!("USB gadget serial bound to {udc} - shell on /dev/ttyGS0")),
                Err(e) => log(&format!("UDC bind {udc} failed: {e}")),
            }
            stage(6); // bind returned
        }
        None => log("no UDC found - USB shell unavailable"),
    }
}

fn shell(tty: &mut std::fs::File) {
    let _ = writeln!(tty, "SevynOS A02s shell. Commands: help uname ls cat fb mem reboot poweroff");
    let mut buf = [0u8; 256];
    loop {
        let _ = write!(tty, "sevyn# "); let _ = tty.flush();
        match tty.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let line = String::from_utf8_lossy(&buf[..n]).trim().to_string();
                let mut parts = line.split_whitespace();
                match parts.next() {
                    Some("help") => { let _ = writeln!(tty, "help uname ls cat fb mem reboot poweroff"); }
                    Some("uname") => { let _ = writeln!(tty, "{}",
                        fs::read_to_string("/proc/version").unwrap_or_default().trim()); }
                    Some("mem") => { let _ = writeln!(tty, "{}",
                        fs::read_to_string("/proc/meminfo").unwrap_or_default()
                            .lines().take(3).collect::<Vec<_>>().join("\n")); }
                    Some("fb") => { let _ = writeln!(tty, "{}", display_test()); }
                    Some("ls") => {
                        let dir = parts.next().unwrap_or("/");
                        match fs::read_dir(dir) {
                            Ok(rd) => for e in rd.flatten() {
                                let _ = writeln!(tty, "{}", e.file_name().to_string_lossy());
                            },
                            Err(e) => { let _ = writeln!(tty, "ls: {e}"); }
                        }
                    }
                    Some("cat") => if let Some(f) = parts.next() {
                        match fs::read_to_string(f) {
                            Ok(c) => { let _ = write!(tty, "{c}"); }
                            Err(e) => { let _ = writeln!(tty, "cat: {e}"); }
                        }
                    },
                    Some("reboot") => sys::reboot(false),
                    Some("poweroff") => sys::reboot(true),
                    Some("") | None => {}
                    Some(other) => { let _ = writeln!(tty, "unknown: {other} (try help)"); }
                }
            }
        }
    }
}

fn mknod(path: &str, major: u32, minor: u32) -> bool {
    // aarch64 syscall 33 is mknodat(dirfd, path, mode, dev), NOT
    // mknod(path, mode, dev) - m2b passed shifted args, kernel read
    // mode as path pointer -> EFAULT, no nodes ever created.
    #[cfg(target_arch = "aarch64")]
    unsafe {
        let c = std::ffi::CString::new(path).unwrap();
        let ret: i64;
        std::arch::asm!("svc 0", inlateout("x8") 33i64 => ret,
            in("x0") -100i64, in("x1") c.as_ptr() as i64,
            in("x2") 0o020666i64,
            in("x3") ((major << 8) | minor) as i64, options(nostack));
        ret == 0
    }
    #[cfg(not(target_arch = "aarch64"))]
    { let _ = (path, major, minor); false }
}
/// Set every plausible panel backlight to max. DTBO panels are
/// bl_ctrl_dcs (brightness = DCS 0x51 via MDSS), exposed downstream
/// as LED class lcd-backlight (no BACKLIGHT_CLASS in config).
/// Only lcd/backlight/panel names: never flash/torch LEDs.
fn set_brightness(tag: &str) {
    let mut wrote = 0;
    for base in ["/sys/class/leds", "/sys/class/backlight"] {
        if let Ok(rd) = fs::read_dir(base) {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().to_lowercase();
                if !(name.contains("lcd") || name.contains("backlight")
                     || name.contains("panel")) { continue; }
                let dir = e.path();
                let max: u32 = fs::read_to_string(dir.join("max_brightness"))
                    .ok().and_then(|v| v.trim().parse().ok()).unwrap_or(4095);
                let cur = fs::read_to_string(dir.join("brightness"))
                    .unwrap_or_else(|_| "?".into());
                match fs::write(dir.join("brightness"), max.to_string()) {
                    Ok(()) => { wrote += 1;
                        log(&format!("m2j {tag}: {base}/{name} brightness {} -> {max}",
                                     cur.trim())); }
                    Err(err) => log(&format!("m2j {tag}: {base}/{name} write {max} FAILED {err}")),
                }
            }
        }
    }
    // fb0 sysfs brightness attrs if this MDSS build has any.
    if let Ok(rd) = fs::read_dir("/sys/class/graphics/fb0") {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.contains("brightness") {
                match fs::write(e.path(), "4095") {
                    Ok(()) => { wrote += 1; log(&format!("m2j {tag}: fb0/{name} -> 4095")); }
                    Err(err) => log(&format!("m2j {tag}: fb0/{name} FAILED {err}")),
                }
            }
        }
    }
    log(&format!("m2j {tag}: brightness writes ok={wrote}"));
}
fn fill(ptr: *mut u8, len: usize, stride: usize, w: usize, h: usize, bpp: usize,
        r: u8, g: u8, b: u8) {
    let px = unsafe { std::slice::from_raw_parts_mut(ptr, len) };
    for y in 0..h { for x in 0..w {
        let o = y * stride + x * (bpp / 8);
        if o + 3 < len { px[o]=b; px[o+1]=g; px[o+2]=r; px[o+3]=255; }
    }}
}
/// MSMFB_DISPLAY_COMMIT _IOW('m',164,struct mdp_display_commit):
/// flags u32, wait_for_finish u32, fb_var_screeninfo (160B),
/// l_roi/r_roi mdp_rect (16B each), frame_rate u32 = 204B.
/// Pan alone may never kick off MDP in cont-splash/atomic mode,
/// and MDSS gates backlight (bl_ctrl_dcs) until first real commit.
fn display_commit(fd: i32, vinfo: &[u32; 40], tag: &str) {
    let mut commit = [0u8; 204];
    commit[4..8].copy_from_slice(&1u32.to_le_bytes()); // wait_for_finish
    let var = unsafe { std::slice::from_raw_parts(vinfo.as_ptr() as *const u8, 160) };
    commit[8..168].copy_from_slice(var);
    let r = sys::ioctl(fd, 0x40cc_6da4, commit.as_mut_ptr() as i64);
    log(&format!("m2j {tag}: MSMFB_DISPLAY_COMMIT -> {r}"));
}
fn dump_panel(tag: &str) {
    if let Ok(c) = fs::read_to_string("/proc/cmdline") {
        log(&format!("m2j {tag}: cmdline {}", c.trim()));
    }
    for f in ["msm_fb_type","msm_fb_panel_info","msm_fb_panel_status",
              "show_blank_event","msm_cmd_autorefresh_en","idle_time"] {
        if let Ok(v) = fs::read_to_string(format!("/sys/class/graphics/fb0/{f}")) {
            log(&format!("m2j {tag}: fb0/{f}={}", v.trim()));
        }
    }
    for base in ["/sys/class/leds","/sys/class/backlight","/sys/class/lcd"] {
        if let Ok(rd) = fs::read_dir(base) {
            for e in rd.flatten() {
                log(&format!("m2j {tag}: {base}/{}", e.file_name().to_string_lossy()));
            }
        }
    }
}
fn run() {
    // m2j BISECT: m2i brightness+put+pan still BLACK. Audit+Claude:
    // backlight gated until first MDP kickoff; FBIOPAN may never
    // commit in cont-splash mode; DISPLAY_ON deferred to first
    // frame. Color+timing identifies cause, no USB, reboot download:
    //  A RED + DISPLAY_COMMIT only (no pan/blank/brightness) hold 6
    //  B GREEN + brightness max + commit hold 6
    //  C BLUE + blank POWERDOWN->UNBLANK + commit + brightness hold 6
    //  D WHITE + autorefresh_en + commit + pan hold 6
    log("SevynOS A02s init - m2j bisect: display-commit stages, reboot download");
    mount("proc", "/proc", "proc");
    mount("sysfs", "/sys", "sysfs");
    if !sys::mount("devtmpfs", "/dev", "devtmpfs") {
        log("devtmpfs mount FAILED, tmpfs + manual nodes");
        mount("tmpfs", "/dev", "tmpfs");
    }
    let _ = fs::create_dir_all("/dev/graphics");
    for (p, a, b) in [("/dev/console",5,1),("/dev/null",1,3),("/dev/kmsg",1,11)] {
        if !std::path::Path::new(p).exists() && !mknod(p, a, b) {
            log(&format!("mknod {p} FAILED"));
        }
    }
    dump_panel("pre");
    let mut painted = false;
    for _ in 0..20 {
        ensure_fb_nodes();
        for path in ["/dev/graphics/fb0", "/dev/fb0"] {
            let fb = match OpenOptions::new().read(true).write(true).open(path) {
                Ok(f) => f,
                Err(e) => { log(&format!("m2j: {path} open errno {:?}", e.raw_os_error())); continue; }
            };
            let mut vinfo = [0u32; 40];
            if sys::ioctl(fb.as_raw_fd(), 0x4600, vinfo.as_mut_ptr() as i64) != 0 {
                log(&format!("m2j: {path} VSCREENINFO failed")); continue;
            }
            let (w, h, bpp) = (vinfo[0] as usize, vinfo[1] as usize, vinfo[6] as usize);
            if w == 0 || h == 0 || bpp < 24 { log(&format!("m2j: bad vinfo {w}x{h}@{bpp}")); continue; }
            let mut finfo = [0u8; 88];
            let mut stride = vinfo[2].max(vinfo[0]) as usize * (bpp / 8);
            let mut len = stride * vinfo[3].max(vinfo[1]) as usize;
            if sys::ioctl(fb.as_raw_fd(), 0x4602, finfo.as_mut_ptr() as i64) == 0 {
                let smem_len = u32::from_le_bytes(finfo[24..28].try_into().unwrap()) as usize;
                let line_len = u32::from_le_bytes(finfo[48..52].try_into().unwrap()) as usize;
                if line_len >= w * (bpp / 8) && line_len <= w * 8 { stride = line_len; }
                if smem_len >= stride * h && smem_len <= stride * h * 4 { len = smem_len; }
                log(&format!("m2j: finfo smem {smem_len} line {line_len} stride {stride} len {len}"));
            }
            let ptr = sys::mmap(len, fb.as_raw_fd());
            if ptr.is_null() { log(&format!("m2j: mmap {len} failed")); continue; }
            log(&format!("m2j: mmap ok {w}x{h}@{bpp} vres {}x{}", vinfo[2], vinfo[3]));
            vinfo[4] = 0; vinfo[5] = 0;
            fill(ptr, len, stride, w, h, bpp, 255, 0, 0);
            display_commit(fb.as_raw_fd(), &vinfo, "stage A red");
            log("m2j: stage A hold 6s (red, commit only)");
            std::thread::sleep(std::time::Duration::from_secs(6));
            set_brightness("stage B");
            fill(ptr, len, stride, w, h, bpp, 0, 255, 0);
            display_commit(fb.as_raw_fd(), &vinfo, "stage B green");
            log("m2j: stage B hold 6s (green, brightness+commit)");
            std::thread::sleep(std::time::Duration::from_secs(6));
            let pd = sys::ioctl(fb.as_raw_fd(), 0x4611, 4); // FB_BLANK_POWERDOWN
            log(&format!("m2j: stage C blank POWERDOWN -> {pd}"));
            std::thread::sleep(std::time::Duration::from_secs(1));
            let ub = sys::ioctl(fb.as_raw_fd(), 0x4611, 0);
            log(&format!("m2j: stage C unblank -> {ub}"));
            fill(ptr, len, stride, w, h, bpp, 0, 0, 255);
            display_commit(fb.as_raw_fd(), &vinfo, "stage C blue");
            set_brightness("stage C");
            log("m2j: stage C hold 6s (blue, blank cycle)");
            std::thread::sleep(std::time::Duration::from_secs(6));
            match fs::write("/sys/class/graphics/fb0/msm_cmd_autorefresh_en", "1") {
                Ok(()) => log("m2j: stage D autorefresh_en=1 ok"),
                Err(e) => log(&format!("m2j: stage D autorefresh_en FAILED {e}")),
            }
            fill(ptr, len, stride, w, h, bpp, 255, 255, 255);
            display_commit(fb.as_raw_fd(), &vinfo, "stage D white");
            let pan = sys::ioctl(fb.as_raw_fd(), 0x4606, vinfo.as_mut_ptr() as i64);
            log(&format!("m2j: stage D pan -> {pan}, hold 6s (white)"));
            std::thread::sleep(std::time::Duration::from_secs(6));
            dump_panel("post");
            std::mem::forget(fb);
            painted = true;
            break;
        }
        if painted { break; }
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
    log(&format!("m2j: painted={painted}, reboot download"));
    sys::reboot_download();
}
fn libc_fork() -> i64 {
    #[cfg(target_arch = "aarch64")]
    unsafe {
        let ret: i64;
        // clone(SIGCHLD,0,0,0,0) = fork
        std::arch::asm!("svc 0", inlateout("x8") 220i64 => ret,
            in("x0") 17i64, in("x1") 0i64, in("x2") 0i64, in("x3") 0i64, in("x4") 0i64,
            options(nostack));
        ret
    }
    #[cfg(not(target_arch = "aarch64"))]
    { -1 }
}
fn main() {
    // PID1 must never exit: exit = kernel panic + reboot.
    loop {
        match std::panic::catch_unwind(run) {
            Ok(()) => log("run returned (should not happen), restarting"),
            Err(_) => { paint_magenta(); log("PANIC caught, magenta, PID1 alive"); }
        }
        std::thread::sleep(std::time::Duration::from_secs(5));
    }
}
