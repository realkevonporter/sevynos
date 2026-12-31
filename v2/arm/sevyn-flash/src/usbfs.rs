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
const USBDEVFS_CONTROL: u64 = 0xc018_5500; // _IOWR('U',0, ctrltransfer)
const USBDEVFS_CLEAR_HALT: u64 = 0x8004_5515; // _IOR('U',21, unsigned int)
const USBDEVFS_SETINTERFACE: u64 = 0x8008_5504; // _IOR('U',4, setinterface)

#[repr(C)]
struct BulkTransfer { ep: u32, len: u32, timeout: u32, data: *mut u8 }
#[repr(C)]
struct CtrlTransfer {
    b_request_type: u8, b_request: u8, w_value: u16, w_index: u16,
    w_length: u16, timeout: u32, data: *mut u8,
}
#[repr(C)]
struct SetInterface { interface: u32, altsetting: u32 }

extern "C" { fn ioctl(fd: i32, request: u64, ...) -> i32; }

pub struct UsbDevice {
    file: File,
    pub ep_in: u8,
    pub ep_out: u8,
    interface: u32,
    control_interface: Option<u32>,
}
impl UsbDevice {
    pub fn open(path: &str, interface: u32, control_interface: Option<u32>,
                ep_in: u8, ep_out: u8) -> io::Result<Self> {
        let file = OpenOptions::new().read(true).write(true).open(path)
            .map_err(|e| io::Error::new(e.kind(),
                format!("open USB device {path}: {e}")))?;
        let fd = file.as_raw_fd();
        // Download Mode is a CDC-ACM pair: interface 0 is the
        // CDC-Communication (control) interface, interface 1 is
        // CDC-Data (bulk in 0x81 / out 0x01) and carries Loke.
        // The bootloader stays silent on the bulk endpoints until
        // the CDC line coding + DTR/RTS control transfers land on
        // the control interface (GF65/A02s 2026-12-31: ODIN write
        // succeeded, LOKE read timed out os error 110). A kernel
        // cdc_acm driver would send those when its tty is opened;
        // nobody opens it, and we detach it below -- so we must
        // claim BOTH interfaces and send them ourselves.
        let claim = |iface: u32| -> io::Result<()> {
            // Detach any bound kernel driver (cdc_acm) first.
            // Best-effort: ENODATA/EINVAL = nothing was bound.
            unsafe { ioctl(fd, USBDEVFS_DISCONNECT, &iface as *const u32) };
            let rc = unsafe { ioctl(fd, USBDEVFS_CLAIMINTERFACE, &iface as *const u32) };
            if rc < 0 {
                let e = io::Error::last_os_error();
                return Err(io::Error::new(e.kind(),
                    format!("claim USB interface {iface} on {path}: {e}")));
            }
            Ok(())
        };
        claim(interface)?;
        let control = control_interface.filter(|c| *c != interface);
        if let Some(c) = control {
            // Best-effort: if the control interface cannot be
            // claimed the control transfers below may still land
            // (or fail named); the bulk path is the hard gate.
            if let Err(e) = claim(c) {
                println!("progress: CDC control interface {c} claim: {e}");
            }
        }
        let mut dev = Self { file, ep_in, ep_out, interface,
                             control_interface: control };
        // Alt-setting 0 resets endpoint toggles/halts (the
        // "setting up interface" step); then clear any halt.
        let si = SetInterface { interface, altsetting: 0 };
        unsafe { ioctl(fd, USBDEVFS_SETINTERFACE, &si as *const SetInterface) };
        for ep in [ep_in, ep_out] {
            let e = ep as u32;
            unsafe { ioctl(fd, USBDEVFS_CLEAR_HALT, &e as *const u32) };
        }
        if let Some(c) = control {
            dev.cdc_setup(c);
        }
        dev.drain_stale();
        Ok(dev)
    }
    /// CDC-ACM line coding (115200 8N1) + DTR/RTS assert on the
    /// control interface. Without this the A02s bootloader never
    /// answers ODIN. Best-effort per transfer, reported on the
    /// progress line so a stall is visible in the GUI.
    fn cdc_setup(&mut self, control: u32) {
        // SET_LINE_CODING: 115200 baud LE, 1 stop bit, no parity, 8 data bits.
        let mut coding: [u8; 7] = [0x00, 0xc2, 0x01, 0x00, 0x00, 0x00, 0x08];
        let r1 = self.control(0x21, 0x20, 0, control as u16, &mut coding);
        // SET_CONTROL_LINE_STATE: wValue bit0 DTR, bit1 RTS.
        let r2 = self.control(0x21, 0x22, 0x0003, control as u16, &mut []);
        match (r1, r2) {
            (Ok(()), Ok(())) =>
                println!("progress: CDC line coding + DTR/RTS set on interface {control}"),
            (a, b) => println!(
                "progress: CDC setup on interface {control}: line-coding {a:?}, DTR/RTS {b:?}"),
        }
    }
    fn control(&mut self, request_type: u8, request: u8, value: u16,
               index: u16, data: &mut [u8]) -> io::Result<()> {
        let mut t = CtrlTransfer {
            b_request_type: request_type, b_request: request,
            w_value: value, w_index: index,
            w_length: data.len() as u16, timeout: 5_000,
            data: if data.is_empty() { std::ptr::null_mut() } else { data.as_mut_ptr() },
        };
        let rc = unsafe { ioctl(self.file.as_raw_fd(), USBDEVFS_CONTROL,
                                &mut t as *mut CtrlTransfer) };
        if rc < 0 {
            let e = io::Error::last_os_error();
            return Err(io::Error::new(e.kind(), format!(
                "USB control transfer req 0x{request:02x} interface {index}: {e}")));
        }
        Ok(())
    }
    /// Discard stale bulk-IN bytes (e.g. a LOKE queued by an
    /// earlier ODIN before DTR was asserted) so the handshake
    /// reads a fresh reply, not a leftover.
    fn drain_stale(&mut self) {
        let mut buf = [0u8; 512];
        for _ in 0..8 {
            match self.bulk_timeout(self.ep_in, buf.as_mut_ptr(), buf.len(), 250) {
                Ok(0) | Err(_) => break,
                Ok(_) => continue,
            }
        }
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
    fn write_bulk(&mut self, data: &[u8]) -> io::Result<()> {
        if data.is_empty() {
            // Zero-length packet: Loke expects an empty packet
            // after each 1024-byte control packet (a multiple of
            // the 512-byte bulk packet size) to end the transfer.
            let mut dummy = 0u8;
            self.bulk(self.ep_out, &mut dummy, 0)?;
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
}

#[derive(Debug, Clone)]
pub struct DownloadDevice {
    pub path: String,
    pub pid: u16,
    pub interface: u32,
    pub control_interface: Option<u32>,
    pub ep_in: u8,
    pub ep_out: u8,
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
        assert_eq!(std::mem::size_of::<SetInterface>(), 8);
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
    }
}
