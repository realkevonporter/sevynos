//! SevynOS A02s first-boot init (PID 1 in initramfs).
//! Milestone 1: prove kernel boots, mount proc/sys/dev, log to console
//! + kmsg, bring up USB gadget serial (ttyGS0) shell if configfs exists,
//! heartbeat so a human can see it alive. No Android userspace.
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::process::Command;

fn log(msg: &str) {
    println!("[sevyn-init] {msg}");
    if let Ok(mut f) = OpenOptions::new().write(true).open("/dev/kmsg") {
        let _ = writeln!(f, "sevyn-init: {msg}");
    }
}
fn mount(src: &str, dst: &str, fstype: &str) {
    let _ = fs::create_dir_all(dst);
    match Command::new("/bin/mount").args(["-t", fstype, src, dst]).status() {
        Ok(s) if s.success() => log(&format!("mounted {fstype} on {dst}")),
        _ => log(&format!("mount {fstype} on {dst} failed (continuing)")),
    }
}
fn main() {
    log("SevynOS A02s init starting — milestone 1: kernel + initramfs");
    mount("proc", "/proc", "proc");
    mount("sysfs", "/sys", "sysfs");
    mount("devtmpfs", "/dev", "devtmpfs");
    mount("configfs", "/sys/kernel/config", "configfs");
    if let Ok(cmdline) = fs::read_to_string("/proc/cmdline") {
        log(&format!("cmdline: {}", cmdline.trim()));
    }
    if let Ok(v) = fs::read_to_string("/proc/version") {
        log(&format!("kernel: {}", v.trim()));
    }
    // USB gadget serial shell via configfs (downstream 4.9 + mainline both
    // expose configfs gadget when CONFIG_USB_CONFIGFS_SERIAL is on).
    let gadget = "/sys/kernel/config/usb_gadget/sevyn";
    if fs::create_dir_all(format!("{gadget}/functions/acm.usb0")).is_ok() {
        let w = |p: &str, v: &str| { let _ = fs::write(p, v); };
        w(&format!("{gadget}/idVendor"), "0x04e8");
        w(&format!("{gadget}/idProduct"), "0x6860");
        let _ = fs::create_dir_all(format!("{gadget}/configs/c.1"));
        #[cfg(unix)]
        let _ = std::os::unix::fs::symlink(
            format!("{gadget}/functions/acm.usb0"),
            format!("{gadget}/configs/c.1/acm.usb0"));
        if let Ok(udc) = fs::read_dir("/sys/class/udc").and_then(|mut d| {
            d.next().ok_or(std::io::Error::new(std::io::ErrorKind::NotFound, "no udc"))
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        }) {
            w(&format!("{gadget}/UDC"), &udc);
            log(&format!("USB gadget serial bound to {udc} — shell on /dev/ttyGS0"));
        }
    } else {
        log("configfs gadget unavailable — console only");
    }
    // Shell loop on ttyGS0 if present, else heartbeat on console.
    loop {
        if let Ok(mut tty) = OpenOptions::new().read(true).write(true).open("/dev/ttyGS0") {
            let _ = writeln!(tty, "SevynOS A02s shell. Commands: help, uname, ls <dir>, cat <file>, reboot");
            let mut buf = [0u8; 256];
            loop {
                let _ = write!(tty, "sevyn# ");
                let _ = tty.flush();
                match tty.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let line = String::from_utf8_lossy(&buf[..n]).trim().to_string();
                        let mut parts = line.split_whitespace();
                        match parts.next() {
                            Some("help") => { let _ = writeln!(tty, "help uname ls cat reboot"); }
                            Some("uname") => {
                                let v = fs::read_to_string("/proc/version").unwrap_or_default();
                                let _ = writeln!(tty, "{}", v.trim());
                            }
                            Some("ls") => {
                                let dir = parts.next().unwrap_or("/");
                                match fs::read_dir(dir) {
                                    Ok(rd) => for e in rd.flatten() {
                                        let _ = writeln!(tty, "{}", e.file_name().to_string_lossy());
                                    },
                                    Err(e) => { let _ = writeln!(tty, "ls: {e}"); }
                                }
                            }
                            Some("cat") => {
                                if let Some(f) = parts.next() {
                                    match fs::read_to_string(f) {
                                        Ok(c) => { let _ = write!(tty, "{c}"); }
                                        Err(e) => { let _ = writeln!(tty, "cat: {e}"); }
                                    }
                                }
                            }
                            Some("reboot") => {
                                let _ = Command::new("/bin/reboot").arg("-f").status();
                            }
                            Some("") => {}
                            Some(other) => { let _ = writeln!(tty, "unknown: {other} (try help)"); }
                            None => {}
                        }
                    }
                }
            }
        }
        log("alive (heartbeat)");
        std::thread::sleep(std::time::Duration::from_secs(10));
    }
}
