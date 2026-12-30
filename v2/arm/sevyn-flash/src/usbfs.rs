//! Linux usbfs bulk transport — direct ioctls, no libusb dependency.
//! Works on SevynOS and any Linux: /dev/bus/usb/BBB/DDD, claim interface,
//! USBDEVFS_BULK transfers. This is what makes the tool native to SevynOS
//! instead of a port of a Linux tool: same kernel usbfs every SevynOS
//! install already has.
use std::fs::{File, OpenOptions};
use std::io;
use std::os::unix::io::AsRawFd;
use crate::loke::Transport;

const USBDEVFS_CLAIMINTERFACE: u64 = 0x8004_550f; // _IOR('U',15, unsigned int) approx via ioctl encoding below
const USBDEVFS_BULK: u64 = 0xc018_5502;
const USBDEVFS_RELEASEINTERFACE: u64 = 0x8004_5510;

#[repr(C)]
struct BulkTransfer { ep: u32, len: u32, timeout: u32, data: *mut u8 }

extern "C" { fn ioctl(fd: i32, request: u64, ...) -> i32; }

pub struct UsbDevice {
    file: File,
    pub ep_in: u8,
    pub ep_out: u8,
    interface: u32,
}
impl UsbDevice {
    pub fn open(path: &str, interface: u32, ep_in: u8, ep_out: u8) -> io::Result<Self> {
        let file = OpenOptions::new().read(true).write(true).open(path)?;
        let rc = unsafe { ioctl(file.as_raw_fd(), USBDEVFS_CLAIMINTERFACE, &interface as *const u32) };
        if rc < 0 { return Err(io::Error::last_os_error()); }
        Ok(Self { file, ep_in, ep_out, interface })
    }
    fn bulk(&mut self, ep: u8, data: *mut u8, len: usize) -> io::Result<usize> {
        let mut t = BulkTransfer { ep: ep as u32, len: len as u32, timeout: 10_000, data };
        let rc = unsafe { ioctl(self.file.as_raw_fd(), USBDEVFS_BULK, &mut t as *mut BulkTransfer) };
        if rc < 0 { return Err(io::Error::last_os_error()); }
        Ok(rc as usize)
    }
}
impl Drop for UsbDevice {
    fn drop(&mut self) {
        unsafe { ioctl(self.file.as_raw_fd(), USBDEVFS_RELEASEINTERFACE, &self.interface as *const u32); }
    }
}
impl Transport for UsbDevice {
    fn write_bulk(&mut self, data: &[u8]) -> io::Result<()> {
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

/// Scan /sys/bus/usb/devices for Samsung Download Mode (04e8:685d etc).
/// Returns (usbfs path, product id) candidates. Read-only, safe.
pub fn find_download_devices() -> Vec<(String, u16)> {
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
        out.push((format!("/dev/bus/usb/{bus:03}/{dev:03}"), pid));
    }
    out
}
