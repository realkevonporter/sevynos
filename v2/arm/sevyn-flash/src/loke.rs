//! Samsung Download Mode (Loke/Odin) protocol — clean implementation
//! from the publicly documented wire format. No Heimdall code.
//!
//! Wire summary: USB bulk, VID 0x04E8, PID 0x685D/0x6601/0x68C3.
//! Handshake: host sends "ODIN", device replies "LOKE".
//! Then 1024-byte control packets: u32 type + u32 subcommand + payload.
//! Types: 0x64 session, 0x65 PIT, 0x66 flash, 0x67 close, 0x68 param.
//! Responses: 8 bytes (type + value). File data moves in sequences of
//! parts (default 1 MiB), each part acked, sequence end acked with index.
use std::io;

pub const SAMSUNG_VID: u16 = 0x04E8;
pub const DOWNLOAD_PIDS: [u16; 3] = [0x685D, 0x6601, 0x68C3];
pub const CTRL_LEN: usize = 1024;
pub const PART_LEN: usize = 1024 * 1024;
pub const PARTS_PER_SEQUENCE: usize = 30;

pub mod cmd {
    pub const SESSION: u32 = 0x64;
    pub const PIT: u32 = 0x65;
    pub const FLASH: u32 = 0x66;
    pub const CLOSE: u32 = 0x67;
    pub const PARAM: u32 = 0x68;
}
pub mod session {
    pub const BEGIN: u32 = 0x00;
    pub const DEVICE_TYPE: u32 = 0x01;
    pub const TOTAL_BYTES: u32 = 0x02;
}
pub mod pit_cmd {
    pub const DOWNLOAD: u32 = 0x01; // device -> host
    pub const UPLOAD: u32 = 0x02;   // host -> device (repartition; gated off by default)
    pub const PART: u32 = 0x03;
    pub const END: u32 = 0x04;
}
pub mod flash_cmd {
    pub const BEGIN: u32 = 0x00;
    pub const PART: u32 = 0x01;
    pub const END: u32 = 0x02;
    pub const END_SEQUENCE: u32 = 0x03;
}

pub trait Transport {
    fn write_bulk(&mut self, data: &[u8]) -> io::Result<()>;
    fn read_bulk(&mut self, buf: &mut [u8]) -> io::Result<usize>;
}

pub fn ctrl_packet(cmd: u32, sub: u32, extra: &[u32]) -> [u8; CTRL_LEN] {
    let mut p = [0u8; CTRL_LEN];
    p[0..4].copy_from_slice(&cmd.to_le_bytes());
    p[4..8].copy_from_slice(&sub.to_le_bytes());
    for (i, v) in extra.iter().enumerate() {
        let o = 8 + i * 4;
        if o + 4 <= CTRL_LEN { p[o..o+4].copy_from_slice(&v.to_le_bytes()); }
    }
    p
}

pub struct Loke<T: Transport> { pub t: T }
impl<T: Transport> Loke<T> {
    pub fn handshake(&mut self) -> io::Result<()> {
        self.t.write_bulk(b"ODIN")?;
        let mut buf = [0u8; 64];
        let n = self.t.read_bulk(&mut buf)?;
        if &buf[..n.min(4)] != b"LOKE" {
            return Err(io::Error::new(io::ErrorKind::InvalidData,
                format!("expected LOKE, got {:?}", &buf[..n])));
        }
        Ok(())
    }
    fn request(&mut self, cmd: u32, sub: u32, extra: &[u32]) -> io::Result<u32> {
        self.t.write_bulk(&ctrl_packet(cmd, sub, extra))?;
        let mut buf = [0u8; 64];
        let n = self.t.read_bulk(&mut buf)?;
        if n < 8 { return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "short response")); }
        let rcmd = u32::from_le_bytes(buf[0..4].try_into().unwrap());
        let val = u32::from_le_bytes(buf[4..8].try_into().unwrap());
        if rcmd != cmd {
            return Err(io::Error::new(io::ErrorKind::InvalidData,
                format!("response type {rcmd:#x} != request {cmd:#x}")));
        }
        Ok(val)
    }
    pub fn begin_session(&mut self) -> io::Result<u32> {
        self.request(cmd::SESSION, session::BEGIN, &[])
    }
    pub fn set_total_bytes(&mut self, total: u64) -> io::Result<()> {
        self.request(cmd::SESSION, session::TOTAL_BYTES,
            &[total as u32, (total >> 32) as u32])?;
        Ok(())
    }
    /// Download PIT from device.
    pub fn download_pit(&mut self) -> io::Result<Vec<u8>> {
        let size = self.request(cmd::PIT, pit_cmd::DOWNLOAD, &[])? as usize;
        let mut data = Vec::with_capacity(size);
        let mut index = 0u32;
        while data.len() < size {
            self.t.write_bulk(&ctrl_packet(cmd::PIT, pit_cmd::PART, &[index]))?;
            let mut buf = vec![0u8; 4096];
            let n = self.t.read_bulk(&mut buf)?;
            if n == 0 { return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "PIT part empty")); }
            data.extend_from_slice(&buf[..n]);
            index += 1;
        }
        data.truncate(size);
        self.request(cmd::PIT, pit_cmd::END, &[])?;
        Ok(data)
    }
    /// Flash one partition image. Caller enforces safety gates first.
    pub fn flash_partition(&mut self, data: &[u8], binary_type: u32,
                           device_type: u32, partition_id: u32,
                           progress: &mut dyn FnMut(u64, u64)) -> io::Result<()> {
        let sequences: Vec<&[u8]> = data.chunks(PART_LEN * PARTS_PER_SEQUENCE).collect();
        for (seq_i, seq) in sequences.iter().enumerate() {
            // begin sequence: size of this sequence
            self.request(cmd::FLASH, flash_cmd::BEGIN, &[seq.len() as u32])?;
            for part in seq.chunks(PART_LEN) {
                self.t.write_bulk(part)?;
                let mut buf = [0u8; 64];
                let n = self.t.read_bulk(&mut buf)?;
                if n < 8 || u32::from_le_bytes(buf[0..4].try_into().unwrap()) != cmd::FLASH {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "bad part ack"));
                }
                progress((seq_i * PART_LEN * PARTS_PER_SEQUENCE) as u64, data.len() as u64);
            }
            let last = seq_i + 1 == sequences.len();
            // end sequence: binary_type, device_type, partition_id, eof flag
            self.request(cmd::FLASH, flash_cmd::END_SEQUENCE,
                &[binary_type, device_type, partition_id, if last { 1 } else { 0 }])?;
        }
        Ok(())
    }
    pub fn end_session_reboot(&mut self) -> io::Result<()> {
        // close: 0 = end session, then param reboot handled by caller choice
        let _ = self.request(cmd::CLOSE, 0, &[]);
        Ok(())
    }
}

/// In-memory mock device for tests: speaks enough Loke to verify the client.
pub struct MockDevice {
    pub pit: Vec<u8>,
    pub flashed: Vec<u8>,
    pending: Vec<u8>,
    pit_part: usize,
}
impl MockDevice {
    pub fn new(pit: Vec<u8>) -> Self { Self { pit, flashed: Vec::new(), pending: Vec::new(), pit_part: 0 } }
    fn respond(&mut self, cmd: u32, val: u32) {
        let mut r = Vec::new();
        r.extend_from_slice(&cmd.to_le_bytes());
        r.extend_from_slice(&val.to_le_bytes());
        self.pending = r;
    }
}
impl Transport for MockDevice {
    fn write_bulk(&mut self, data: &[u8]) -> io::Result<()> {
        if data == b"ODIN" { self.pending = b"LOKE".to_vec(); return Ok(()); }
        if data.len() == CTRL_LEN {
            let cmd = u32::from_le_bytes(data[0..4].try_into().unwrap());
            let sub = u32::from_le_bytes(data[4..8].try_into().unwrap());
            match (cmd, sub) {
                (cmd::SESSION, _) => self.respond(cmd, 0),
                (cmd::PIT, pit_cmd::DOWNLOAD) => { self.pit_part = 0; self.respond(cmd, self.pit.len() as u32); }
                (cmd::PIT, pit_cmd::PART) => {
                    let start = self.pit_part * 4096;
                    let end = (start + 4096).min(self.pit.len());
                    self.pending = self.pit[start..end].to_vec();
                    self.pit_part += 1;
                }
                (cmd::PIT, _) => self.respond(cmd, 0),
                (cmd::FLASH, _) => self.respond(cmd, 0),
                (cmd::CLOSE, _) => self.respond(cmd, 0),
                _ => self.respond(cmd, 0),
            }
            return Ok(());
        }
        // file part
        self.flashed.extend_from_slice(data);
        self.respond(cmd::FLASH, 0);
        Ok(())
    }
    fn read_bulk(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.pending.len().min(buf.len());
        buf[..n].copy_from_slice(&self.pending[..n]);
        self.pending.drain(..n);
        Ok(n)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::pit::{build_pit, parse_pit, PitEntry};
    #[test]
    fn handshake_pit_flash_roundtrip() {
        let entry = PitEntry { binary_type: 0, device_type: 2, identifier: 10,
            attributes: 2, update_attributes: 0, block_size: 512,
            block_count: 131072, file_offset: 0, file_size: 0,
            partition_name: "BOOT".into(), flash_filename: "boot.img".into(),
            fota_filename: String::new() };
        let pit_bytes = build_pit(&[entry]);
        let mut dev = Loke { t: MockDevice::new(pit_bytes) };
        dev.handshake().unwrap();
        dev.begin_session().unwrap();
        let pit = parse_pit(&dev.download_pit().unwrap()).unwrap();
        assert_eq!(pit.find("BOOT").unwrap().identifier, 10);
        let img = vec![0xABu8; 2 * 1024 * 1024 + 123];
        dev.flash_partition(&img, 0, 2, 10, &mut |_, _| {}).unwrap();
        assert_eq!(dev.t.flashed, img);
    }
}
