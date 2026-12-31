//! Linux usbfs bulk transport — direct ioctls, no libusb dependency.
//! Works on SevynOS and any Linux: /dev/bus/usb/BBB/DDD, claim interface,
//! USBDEVFS_BULK transfers. This is what makes the tool native to SevynOS
//! instead of a port of a Linux tool: same kernel usbfs every SevynOS
//! install already has.
use std::fs::{File, OpenOptions};
use std::io;
use std::os::unix::io::AsRawFd;
use crate::loke::Transport;

const USBDEVFS_CLAIMINTERFACE: u64 = 0x8004_550f; // _IOR('U',15, unsigned int)
const USBDEVFS_BULK: u64 = 0xc018_5502;
const USBDEVFS_RELEASEINTERFACE: u64 = 0x8004_5510;
const USBDEVFS_DISCONNECT: u64 = 0x0000_5516; // _IO('U',22)
#[allow(dead_code)]
const USBDEVFS_DISCONNECT_CLAIM: u64 = 0x8108_551b; // _IOR('U',27, disconnect_claim[264])
const USBDEVFS_SETINTERFACE: u64 = 0x8008_5504; // _IOR('U',4, setinterface[8])
const USBDEVFS_RESET: u64 = 0x0000_5514; // _IO('U',20)
const USBDEVFS_CLEAR_HALT: u64 = 0x8004_5515; // _IOR('U',21, unsigned int)

#[repr(C)]
struct BulkTransfer { ep: u32, len: u32, timeout: u32, data: *mut u8 }
#[repr(C)]
#[allow(dead_code)]
struct CtrlTransfer {
    b_request_type: u8, b_request: u8, w_value: u16, w_index: u16,
    w_length: u16, timeout: u32, data: *mut u8,
}
#[repr(C)]
#[allow(dead_code)]
struct DisconnectClaim { interface: u32, flags: u32, driver: [u8; 256] }
#[repr(C)]
struct SetInterface { interface: u32, altsetting: u32 }

fn libc_ebusy() -> i32 { 16 } // EBUSY on Linux

extern "C" { fn ioctl(fd: i32, request: u64, ...) -> i32; }

pub struct UsbDevice {
    file: File,
    // Held open for the session: opening the CDC tty makes the
    // kernel cdc_acm driver assert DTR/RTS toward the bootloader.
    _tty: Option<File>,
    pub ep_in: u8,
    pub ep_out: u8,
    interface: u32,
    control_interface: Option<u32>,
}
impl UsbDevice {
    pub fn open(path: &str, interface: u32, control_interface: Option<u32>,
                ep_in: u8, ep_out: u8, tty: Option<&str>) -> io::Result<Self> {
        let file = OpenOptions::new().read(true).write(true).open(path)
            .map_err(|e| io::Error::new(e.kind(),
                format!("open USB device {path}: {e}")))?;
        let fd = file.as_raw_fd();
        // "No LOKE reply" lever (GF65 2026-12-31): ODIN write is
        // accepted but the bootloader stays silent. The one
        // handshake that passed may have had DTR asserted by a
        // tty open (ModemManager probe). Open the CDC tty and
        // assert DTR|RTS via the kernel driver BEFORE claiming
        // the data interface (claim detaches cdc_acm from data;
        // the control interface keeps the tty). Manual CDC class
        // transfers stall EPIPE on this bootloader, so let the
        // driver do it. Non-fatal: log and continue either way.
        let tty_file = tty.and_then(|t| {
            use std::os::unix::fs::OpenOptionsExt;
            match OpenOptions::new().read(true).write(true)
                .custom_flags(0o4000 /* O_NONBLOCK */).open(t) {
                Ok(f) => {
                    const TIOCMBIS: u64 = 0x5416;
                    let bits: i32 = 0x002 | 0x004; // TIOCM_DTR | TIOCM_RTS
                    let rc = unsafe { ioctl(f.as_raw_fd(), TIOCMBIS,
                                            &bits as *const i32) };
                    println!("progress: opened {t}, DTR/RTS {}",
                        if rc < 0 { format!("failed ({})", io::Error::last_os_error()) }
                        else { "asserted".to_string() });
                    Some(f)
                }
                Err(e) => { println!("progress: tty {t} open failed ({e}); continuing"); None }
            }
        });
        { use std::io::Write; let _ = std::io::stdout().flush(); }
        // Heimdall-exact sequence (GF65/A02s 2026-12-31): older
        // MSM8953 Loke stalls CDC-ACM class requests (EPIPE on
        // SET_LINE_CODING/SET_CONTROL_LINE_STATE) and pre-ODIN
        // detach/claim-control/clear-halt/drain can wedge the
        // one-shot handshake. Claim DATA interface only; detach
        // kernel driver only if claim fails EBUSY; alt-setting 0;
        // no CDC transfers, no clear-halt, no drain. Then ODIN.
        // Attempt 4 (2026-12-31) handshake timed out after attempt 3
        // died mid-session: stale bootloader state is most likely,
        // but SETINTERFACE alt-0 is a known lockup trigger on older
        // devices and separate DISCONNECT+CLAIM lets cdc_acm/
        // ModemManager re-probe between ioctls. Skip SETINTERFACE;
        // claim atomically with DISCONNECT_CLAIM (detach+claim in
        // one ioctl), falling back to CLAIMINTERFACE/EBUSY-detach.
        let _ = control_interface; // discovered for reporting only
        // Attempt 5 (2026-12-31, disconnect-claim + NO alt-setting)
        // stuck at "claimed" 19s+: with 2s read retries that means
        // the ODIN bulk OUT write itself hung. The only sequence
        // that ever passed handshake on this A02s was claim data
        // (detach on EBUSY) + SETINTERFACE alt 0 (Heimdall/libusb
        // does exactly this). Restore that proven sequence;
        // SETINTERFACE failure is logged, not fatal (some old
        // bootloaders timeout on it).
        let claim = |iface: u32| -> i32 {
            unsafe { ioctl(fd, USBDEVFS_CLAIMINTERFACE, &iface as *const u32) }
        };
        let mut claim_path = "claim-interface";
        if claim(interface) < 0 {
            let e2 = io::Error::last_os_error();
            if e2.raw_os_error() == Some(libc_ebusy()) {
                claim_path = "detach+claim";
                unsafe { ioctl(fd, USBDEVFS_DISCONNECT, &interface as *const u32) };
                if claim(interface) < 0 {
                    let e3 = io::Error::last_os_error();
                    return Err(io::Error::new(e3.kind(), format!(
                        "claim USB interface {interface} on {path} after detach: {e3}")));
                }
            } else {
                return Err(io::Error::new(e2.kind(), format!(
                    "claim USB interface {interface} on {path}: {e2}")));
            }
        }
        let mut si = SetInterface { interface, altsetting: 0 };
        let alt = if unsafe { ioctl(fd, USBDEVFS_SETINTERFACE,
                          &mut si as *mut SetInterface) } < 0 {
            format!("alt-setting 0 failed ({})", io::Error::last_os_error())
        } else { "alt-setting 0 set".to_string() };
        let dev = Self { file, _tty: tty_file, ep_in, ep_out, interface,
                             control_interface: None };
        println!("progress: claimed data interface {interface} on {path} via {claim_path}, {alt}, no CDC setup");
        { use std::io::Write; let _ = std::io::stdout().flush(); }
        Ok(dev)
    }
    fn bulk(&mut self, ep: u8, data: *mut u8, len: usize) -> io::Result<usize> {
        self.bulk_timeout(ep, data, len, 30_000)
    }
    fn bulk_timeout(&mut self, ep: u8, data: *mut u8, len: usize,
                    timeout_ms: u32) -> io::Result<usize> {
        let mut t = BulkTransfer { ep: ep as u32, len: len as u32,
                                   timeout: timeout_ms, data };
        let rc = unsafe { ioctl(self.file.as_raw_fd(), USBDEVFS_BULK, &mut t as *mut BulkTransfer) };
        if rc < 0 {
            let e = io::Error::last_os_error();
            // A bare ENOENT here (GF65 2026-12-31) is how the
            // kernel reports a bulk transfer to an endpoint that
            // does not exist -- name ep/interface/len so the GUI
            // error line alone identifies the stage.
            return Err(io::Error::new(e.kind(), format!(
                "USB bulk transfer ep 0x{ep:02x} interface {} len {len}: {e}",
                self.interface)));
        }
        Ok(rc as usize)
    }
}
impl Drop for UsbDevice {
    fn drop(&mut self) {
        unsafe {
            ioctl(self.file.as_raw_fd(), USBDEVFS_RELEASEINTERFACE, &self.interface as *const u32);
            if let Some(c) = self.control_interface {
                ioctl(self.file.as_raw_fd(), USBDEVFS_RELEASEINTERFACE, &c as *const u32);
            }
        }
    }
}
impl Transport for UsbDevice {
    fn write_bulk_timeout(&mut self, data: &[u8], timeout_ms: u32)
        -> io::Result<()> {
        let n = self.bulk_timeout(self.ep_out,
            data.as_ptr() as *mut u8, data.len(), timeout_ms)?;
        if n != data.len() {
            return Err(io::Error::new(io::ErrorKind::WriteZero,
                format!("usb bulk write {n}/{}", data.len())));
        }
        Ok(())
    }
    fn write_bulk(&mut self, data: &[u8]) -> io::Result<()> {
        if data.is_empty() {
            // Zero-length packet after each 1024-byte control
            // packet. Heimdall-exact: 100 ms timeout, failure is
            // a warning, never fatal -- many bootloaders (A02s
            // MSM8953, GF65 2026-12-31) NAK the empty transfer
            // while already processing the control packet, and
            // the session ack still arrives. Our old 30 s fatal
            // ZLP timed out begin-session (ep 0x01 len 0) after
            // a successful ODIN/LOKE handshake.
            let mut dummy = 0u8;
            if let Err(e) = self.bulk_timeout(self.ep_out, &mut dummy, 0, 100) {
                println!("progress: empty bulk transfer failed ({e}); continuing");
            }
            return Ok(());
        }
        let mut off = 0;
        while off < data.len() {
            let n = self.bulk(self.ep_out, data[off..].as_ptr() as *mut u8, data.len() - off)?;
            if n == 0 { return Err(io::Error::new(io::ErrorKind::WriteZero, "usb bulk write 0")); }
            off += n;
        }
        Ok(())
    }
    fn read_bulk(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.bulk(self.ep_in, buf.as_mut_ptr(), buf.len())
    }
    fn read_bulk_timeout(&mut self, buf: &mut [u8], timeout_ms: u32)
        -> io::Result<usize> {
        self.bulk_timeout(self.ep_in, buf.as_mut_ptr(), buf.len(), timeout_ms)
    }
    fn reset_for_retry(&mut self) -> io::Result<()> {
        // GF65/A02s 2026-12-31: ODIN bulk OUT write times out
        // (ep 0x01 len 4, os error 110) after a prior session
        // died mid-flash; the endpoint stays wedged across
        // attempts. Heimdall forks reset the device before
        // handshake for this exact bulk timeout. Reset, clear
        // halt on both bulk endpoints, re-claim data interface
        // (reset drops claims), alt-setting 0. Every step
        // logged; only a failed re-claim is fatal here -- the
        // retry ODIN is the real verdict.
        let fd = self.file.as_raw_fd();
        let mut log = Vec::new();
        let rc = unsafe { ioctl(fd, USBDEVFS_RESET, 0u32) };
        log.push(if rc < 0 { format!("reset failed ({})", io::Error::last_os_error()) }
                 else { "reset ok".to_string() });
        // Give the bootloader a moment to re-enumerate/settle.
        std::thread::sleep(std::time::Duration::from_millis(500));
        for ep in [self.ep_out, self.ep_in] {
            let e = ep as u32;
            let rc = unsafe { ioctl(fd, USBDEVFS_CLEAR_HALT, &e as *const u32) };
            log.push(if rc < 0 {
                format!("clear-halt 0x{ep:02x} failed ({})", io::Error::last_os_error())
            } else { format!("clear-halt 0x{ep:02x} ok") });
        }
        let iface = self.interface;
        let claim = |fd: i32| unsafe {
            ioctl(fd, USBDEVFS_CLAIMINTERFACE, &iface as *const u32) };
        if claim(fd) < 0 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() == Some(libc_ebusy()) {
                unsafe { ioctl(fd, USBDEVFS_DISCONNECT, &iface as *const u32) };
                if claim(fd) < 0 {
                    let e2 = io::Error::last_os_error();
                    println!("progress: USB {} ; re-claim failed ({e2})", log.join(", "));
                    return Err(io::Error::new(e2.kind(), format!(
                        "re-claim USB interface {iface} after reset: {e2}")));
                }
                log.push("re-claimed via detach+claim".to_string());
            } else {
                log.push(format!("re-claim note ({e}; claim may have survived reset)"));
            }
        } else {
            log.push("re-claimed".to_string());
        }
        let mut si = SetInterface { interface: iface, altsetting: 0 };
        let rc = unsafe { ioctl(fd, USBDEVFS_SETINTERFACE,
                                &mut si as *mut SetInterface) };
        log.push(if rc < 0 {
            format!("alt-setting 0 failed ({})", io::Error::last_os_error())
        } else { "alt-setting 0 set".to_string() });
        println!("progress: USB {}", log.join(", "));
        { use std::io::Write; let _ = std::io::stdout().flush(); }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct DownloadDevice {
    pub path: String,
    pub pid: u16,
    pub interface: u32,
    pub control_interface: Option<u32>,
    pub ep_in: u8,
    pub ep_out: u8,
    pub tty: Option<String>,
}

/// Find the CDC tty node (ttyACMx) under a sysfs USB device dir:
/// interface dirs carry either tty/ttyACMx or ttyACMx directly.
pub fn discover_tty(sysfs_device: &std::path::Path) -> Option<String> {
    let rd = std::fs::read_dir(sysfs_device).ok()?;
    for e in rd.flatten() {
        for cand in [e.path().join("tty"), e.path()] {
            if let Ok(sub) = std::fs::read_dir(&cand) {
                for s in sub.flatten() {
                    let name = s.file_name().to_string_lossy().to_string();
                    if name.starts_with("ttyACM") {
                        return Some(format!("/dev/{name}"));
                    }
                }
            }
        }
    }
    None
}

/// Discover the bulk interface/endpoints from sysfs instead of
/// assuming interface 0 / ep 0x81 in / 0x02 out. A bulk transfer
/// to a nonexistent endpoint fails with a bare ENOENT from the
/// kernel, which is exactly the unnamed error the Flash GUI
/// showed on GF65 (2026-12-31) after images were prepared.
/// Falls back to the historical 0 / 0x81 / 0x02 when sysfs has
/// no endpoint data (unit fixtures, exotic kernels).
/// Returns (data interface, ep_in, ep_out, CDC control interface).
pub fn discover_endpoints(sysfs_device: &std::path::Path)
    -> (u32, u8, u8, Option<u32>) {
    let read = |p: &std::path::Path| std::fs::read_to_string(p)
        .unwrap_or_default().trim().to_string();
    let Ok(rd) = std::fs::read_dir(sysfs_device) else { return (0, 0x81, 0x02, None) };
    let mut ifaces: Vec<std::path::PathBuf> = rd.flatten().map(|e| e.path())
        .filter(|p| p.join("bInterfaceNumber").is_file()).collect();
    ifaces.sort();
    let mut control: Option<u32> = None;
    let mut fallback: Option<(u32, u8, u8)> = None;
    for iface in ifaces {
        let num: u32 = read(&iface.join("bInterfaceNumber"))
            .parse().unwrap_or(0);
        let class = u8::from_str_radix(
            read(&iface.join("bInterfaceClass")).trim_start_matches("0x"), 16)
            .unwrap_or(0);
        if class == 0x02 { control = Some(num); } // CDC-Communication
        let (mut ep_in, mut ep_out) = (0u8, 0u8);
        if let Ok(eps) = std::fs::read_dir(&iface) {
            let mut ep_dirs: Vec<std::path::PathBuf> =
                eps.flatten().map(|e| e.path())
                    .filter(|p| p.join("bEndpointAddress").is_file()).collect();
            ep_dirs.sort();
            for ep in ep_dirs {
                let addr = u8::from_str_radix(
                    read(&ep.join("bEndpointAddress")).trim_start_matches("0x"), 16)
                    .unwrap_or(0);
                let attrs = u8::from_str_radix(
                    read(&ep.join("bmAttributes")).trim_start_matches("0x"), 16)
                    .unwrap_or(0);
                if attrs & 0x03 != 2 { continue; } // bulk only
                if addr & 0x80 != 0 { ep_in = addr; } else { ep_out = addr; }
            }
        }
        if ep_in != 0 && ep_out != 0 {
            if class == 0x0a { // CDC-Data: the Loke interface
                return (num, ep_in, ep_out,
                        control.or_else(|| num.checked_sub(1)));
            }
            fallback.get_or_insert((num, ep_in, ep_out));
        }
    }
    match fallback {
        Some((num, ep_in, ep_out)) =>
            (num, ep_in, ep_out, control.or_else(|| num.checked_sub(1))),
        None => (0, 0x81, 0x02, None),
    }
}

/// Scan /sys/bus/usb/devices for Samsung Download Mode (04e8:685d etc).
/// Read-only, safe.
pub fn find_download_devices() -> Vec<DownloadDevice> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir("/sys/bus/usb/devices") else { return out };
    for e in rd.flatten() {
        let p = e.path();
        let read = |n: &str| std::fs::read_to_string(p.join(n)).unwrap_or_default().trim().to_string();
        if read("idVendor") != "04e8" { continue; }
        let pid = u16::from_str_radix(&read("idProduct"), 16).unwrap_or(0);
        if !crate::loke::DOWNLOAD_PIDS.contains(&pid) { continue; }
        let bus: u32 = read("busnum").parse().unwrap_or(0);
        let dev: u32 = read("devnum").parse().unwrap_or(0);
        let (interface, ep_in, ep_out, control_interface) = discover_endpoints(&p);
        out.push(DownloadDevice {
            path: format!("/dev/bus/usb/{bus:03}/{dev:03}"),
            pid, interface, control_interface, ep_in, ep_out,
            tty: discover_tty(&p),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ioctl_struct_layouts() {
        // Kernel usbdevfs struct sizes the ioctl numbers encode.
        assert_eq!(std::mem::size_of::<CtrlTransfer>(), 24);
        assert_eq!(std::mem::size_of::<BulkTransfer>(), 24);
        assert_eq!(std::mem::size_of::<DisconnectClaim>(), 264);
    }
    #[test]
    fn discover_endpoints_reads_sysfs() {
        let root = std::env::temp_dir().join("sevyn-flash-sysfs-test");
        let _ = std::fs::remove_dir_all(&root);
        // Interface 0: interrupt only. Interface 1: bulk 0x83/0x04.
        for (iface, eps) in [("1-1:1.0", [("ep_81", "81", "03")]),
                             ("1-1:1.1", [("ep_83", "83", "02")])] {
            let d = root.join(iface);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("bInterfaceNumber"),
                if iface.ends_with(".0") { "0" } else { "1" }).unwrap();
            std::fs::write(d.join("bInterfaceClass"),
                if iface.ends_with(".0") { "02" } else { "0a" }).unwrap();
            for (ep, addr, attrs) in eps {
                let e = d.join(ep);
                std::fs::create_dir_all(&e).unwrap();
                std::fs::write(e.join("bEndpointAddress"), addr).unwrap();
                std::fs::write(e.join("bmAttributes"), attrs).unwrap();
            }
        }
        let d = root.join("1-1:1.1/ep_04");
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("bEndpointAddress"), "04").unwrap();
        std::fs::write(d.join("bmAttributes"), "02").unwrap();
        assert_eq!(discover_endpoints(&root), (1, 0x83, 0x04, Some(0)));
        assert_eq!(discover_endpoints(std::path::Path::new("/nonexistent")),
                   (0, 0x81, 0x02, None));
        assert_eq!(discover_tty(&root), None);
        let t = root.join("1-1:1.0/tty/ttyACM0");
        std::fs::create_dir_all(&t).unwrap();
        assert_eq!(discover_tty(&root).as_deref(), Some("/dev/ttyACM0"));
    }
}
