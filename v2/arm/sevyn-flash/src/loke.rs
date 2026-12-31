//! Samsung Download Mode (Loke/Odin) protocol — clean implementation
//! from the publicly documented wire format. No Heimdall code.
//!
//! Wire summary: USB bulk, VID 0x04E8, PID 0x685D/0x6601/0x68C3.
//! Handshake: host sends "ODIN", device replies "LOKE".
//! Then 1024-byte control packets: u32 type + u32 subcommand + payload.
//! Types: 0x64 session, 0x65 PIT, 0x66 flash, 0x67 close, 0x68 param.
//! Responses: 8 bytes (type + value). File data moves in sequences of
//! parts (default 1 MiB), each part acked with a type-0 streaming
//! ack echoing the part index, sequence end acked with index.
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
    pub const PACKET_SIZE: u32 = 0x05;
}
pub mod pit_cmd {
    // Dump sequence (verified against documented wire format):
    // 0x01 -> ack value = PIT size; 0x02 + block index -> raw
    // 500/512-byte block (NOT an ack); 0x03 + 0 ends the dump.
    // The old PART=0x03/END=0x04 numbering would have hung the
    // first PIT read after a successful handshake.
    pub const DOWNLOAD: u32 = 0x01;
    pub const PART: u32 = 0x02;
    pub const END: u32 = 0x03;
}
pub mod flash_cmd {
    // 0x00 request file flash; 0x02 begin sequence (+padded
    // sequence length); raw parts, each acked with its index;
    // 0x03 end sequence (+phone flag, sequence length, binary
    // type, device type, partition id, last-sequence flag).
    pub const REQUEST: u32 = 0x00;
    // Streaming part ack: response type 0x00, value = part index
    // within the sequence (NOT the 0x66 flash command type).
    // Expecting 0x66 here was the GF65 2026-12-31 first-attempt
    // "bad part ack": handshake/session/PIT/flash-request all
    // passed, the first BOOT part was accepted, and we rejected
    // its valid type-0 ack, wedging the bootloader session.
    pub const PART_ACK: u32 = 0x00;
    pub const BEGIN_SEQUENCE: u32 = 0x02;
    pub const END_SEQUENCE: u32 = 0x03;
}

pub trait Transport {
    fn write_bulk(&mut self, data: &[u8]) -> io::Result<()>;
    fn read_bulk(&mut self, buf: &mut [u8]) -> io::Result<usize>;
    fn read_bulk_timeout(&mut self, buf: &mut [u8], _timeout_ms: u32)
        -> io::Result<usize> { self.read_bulk(buf) }
    fn write_bulk_timeout(&mut self, data: &[u8], _timeout_ms: u32)
        -> io::Result<()> { self.write_bulk(data) }
    /// Reset the device + clear endpoint halts + re-claim, so a
    /// second ODIN attempt starts from a clean endpoint state.
    /// Default no-op (mock); usbfs implements the real ioctls.
    fn reset_for_retry(&mut self) -> io::Result<()> { Ok(()) }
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

pub struct Loke<T: Transport> { pub t: T, pub part_len: usize }
impl<T: Transport> Loke<T> {
    pub fn new(t: T) -> Self { Self { t, part_len: PART_LEN } }
}
impl<T: Transport> Loke<T> {
    pub fn handshake(&mut self) -> io::Result<()> {
        // 2 s per attempt, one ODIN retry: a stale session (prior
        // attempt died mid-transaction, GF65 2026-12-31) must fail
        // fast with the fresh-entry instruction, not hang 30 s.
        // Read a full bulk packet: newer bootloaders can reply
        // longer than 4 bytes; a short buffer overflows.
        let mut last_err = None;
        for attempt in 1..=2 {
            // Progress BEFORE the write, flushed: attempt 5 stuck
            // at "claimed" with no line, so write-hang vs
            // read-timeout was indistinguishable in the GUI.
            println!("progress: sending ODIN handshake (attempt {attempt}/2)");
            { use std::io::Write; let _ = std::io::stdout().flush(); }
            // Short write timeout too: a NAKing OUT endpoint must
            // fail in 2s named, not hang 30s silent. GF65
            // 2026-12-31: the ODIN write itself timed out
            // (ep 0x01 len 4, os error 110) on every attempt after
            // the first session died mid-flash -- the OUT endpoint
            // stays wedged. A Heimdall fork resets the device
            // before handshake for exactly this libusb -7 bulk
            // timeout. So attempt-1 write timeout / no-LOKE is
            // NOT fatal: USB reset + clear-halt both endpoints +
            // re-claim, then attempt 2. Only attempt 2 failing
            // is the named fresh-entry error.
            if let Err(e) = self.t.write_bulk_timeout(b"ODIN", 2_000) {
                if attempt == 1 && e.kind() == io::ErrorKind::TimedOut {
                    println!("progress: ODIN write timed out (attempt 1/2); resetting USB device + clearing endpoint halts before retry");
                    { use std::io::Write; let _ = std::io::stdout().flush(); }
                    self.t.reset_for_retry()?;
                    last_err = Some(e);
                    continue;
                }
                return Err(io::Error::new(e.kind(), format!(
                    "ODIN write failed: {e}; exit Download Mode, re-enter it fresh, replug USB, retry")));
            }
            let mut buf = [0u8; 512];
            match self.t.read_bulk_timeout(&mut buf, 2_000) {
                Ok(n) if &buf[..n.min(4)] == b"LOKE" => return Ok(()),
                Ok(n) => return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("expected LOKE, got {:?}", &buf[..n]))),
                Err(e) if e.kind() == io::ErrorKind::TimedOut => {
                    println!("progress: no LOKE reply (attempt {attempt}/2)");
                    if attempt == 1 {
                        println!("progress: resetting USB device + clearing endpoint halts before retry");
                        { use std::io::Write; let _ = std::io::stdout().flush(); }
                        self.t.reset_for_retry()?;
                    }
                    last_err = Some(e);
                }
                Err(e) => return Err(e),
            }
        }
        let e = last_err.unwrap();
        Err(io::Error::new(e.kind(), format!(
            "{e}; no LOKE reply after 2 ODIN attempts -- exit Download Mode, re-enter it fresh, replug USB, retry (the bootloader answers ODIN once per entry; a prior session that died mid-transaction leaves it silent)")))
    }
    fn request(&mut self, cmd: u32, sub: u32, extra: &[u32]) -> io::Result<u32> {
        self.request_timeout(cmd, sub, extra, 30_000)
    }
    fn request_timeout(&mut self, cmd: u32, sub: u32, extra: &[u32],
                       timeout_ms: u32) -> io::Result<u32> {
        self.t.write_bulk(&ctrl_packet(cmd, sub, extra))?;
        // Empty packet terminates the 1024-byte control packet
        // (exact multiple of the 512-byte bulk packet size).
        self.t.write_bulk(&[])?;
        // Skip zero-length IN packets (empty-transfer terminators
        // some bootloaders emit before the real ack).
        let mut buf = [0u8; 512];
        let mut n = 0;
        for _ in 0..4 {
            n = self.t.read_bulk_timeout(&mut buf, timeout_ms)
                .map_err(|e| if e.kind() == io::ErrorKind::TimedOut {
                    io::Error::new(e.kind(), format!(
                        "no ack for command {cmd:#x}/{sub:#x} within {}s: {e}",
                        timeout_ms / 1000))
                } else { e })?;
            if n > 0 { break; }
        }
        if n < 8 { return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "short response")); }
        let rcmd = u32::from_le_bytes(buf[0..4].try_into().unwrap());
        let val = u32::from_le_bytes(buf[4..8].try_into().unwrap());
        if rcmd == 0xffff_ffff || rcmd == 0xff {
            return Err(io::Error::new(io::ErrorKind::InvalidData,
                format!("device rejected command {cmd:#x}/{sub:#x} (status {val:#x})")));
        }
        if rcmd != cmd {
            return Err(io::Error::new(io::ErrorKind::InvalidData,
                format!("response type {rcmd:#x} != request {cmd:#x}")));
        }
        Ok(val)
    }
    pub fn begin_session(&mut self) -> io::Result<u32> {
        // Heimdall-exact for this bootloader generation:
        // 0x64/0x00 with intData all zero. (Newer Thor-style
        // 0x7fffffff version catch-all is for newer units; the
        // A02s MSM8953 Loke is Heimdall-era.) Ack nonzero means
        // packet-size negotiation is supported -> 1 MiB parts;
        // ack 0 keeps the 128 KiB default part size.
        let ack = self.request(cmd::SESSION, session::BEGIN, &[])?;
        if ack != 0 {
            self.request(cmd::SESSION, session::PACKET_SIZE,
                         &[PART_LEN as u32])?;
            self.part_len = PART_LEN;
        } else {
            self.part_len = 128 * 1024;
        }
        Ok(ack)
    }
    pub fn set_total_bytes(&mut self, total: u64) -> io::Result<()> {
        self.request(cmd::SESSION, session::TOTAL_BYTES,
            &[total as u32, (total >> 32) as u32])?;
        Ok(())
    }
    /// Download PIT from device.
    pub fn download_pit(&mut self) -> io::Result<Vec<u8>> {
        let size = self.request(cmd::PIT, pit_cmd::DOWNLOAD, &[])? as usize;
        if size == 0 || size > 1024 * 1024 {
            return Err(io::Error::new(io::ErrorKind::InvalidData,
                format!("implausible PIT size {size}")));
        }
        let mut data = Vec::with_capacity(size);
        let mut index = 0u32;
        while data.len() < size {
            self.t.write_bulk(&ctrl_packet(cmd::PIT, pit_cmd::PART, &[index]))?;
            self.t.write_bulk(&[])?;
            // Raw block reply (500 or 512 bytes), not an ack.
            let mut buf = [0u8; 512];
            let n = self.t.read_bulk(&mut buf)?;
            if n == 0 { return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "PIT part empty")); }
            data.extend_from_slice(&buf[..n]);
            index += 1;
        }
        data.truncate(size);
        self.request(cmd::PIT, pit_cmd::END, &[0])?;
        Ok(data)
    }
    /// Flash one partition image. Caller enforces safety gates first.
    pub fn flash_partition(&mut self, data: &[u8], binary_type: u32,
                           device_type: u32, partition_id: u32,
                           progress: &mut dyn FnMut(u64, u64)) -> io::Result<()> {
        self.request(cmd::FLASH, flash_cmd::REQUEST, &[])?;
        let part_len = self.part_len;
        let seq_len = part_len * PARTS_PER_SEQUENCE;
        let sequences: Vec<&[u8]> = data.chunks(seq_len).collect();
        let mut sent = 0u64;
        for (seq_i, seq) in sequences.iter().enumerate() {
            // Parts are sent padded to the negotiated part size;
            // announce the padded sequence length.
            let padded = seq.len().div_ceil(part_len) * part_len;
            self.request(cmd::FLASH, flash_cmd::BEGIN_SEQUENCE,
                         &[padded as u32])?;
            for (part_i, part) in seq.chunks(part_len).enumerate() {
                // Heimdall ZLP placement: an empty packet before
                // every part after the first (part 0 gets none).
                // Missing it left the A02s sequence-end ack
                // hanging at 92-100% on GF65 2026-12-31.
                if part_i > 0 { self.t.write_bulk(&[])?; }
                if part.len() == part_len {
                    self.t.write_bulk(part)?;
                } else {
                    let mut buf = vec![0u8; part_len];
                    buf[..part.len()].copy_from_slice(part);
                    self.t.write_bulk(&buf)?;
                }
                // Skip zero-length IN packets before the real ack
                // (same terminators request() skips): GF65 first
                // attempt 2026-12-31 likely died here with a false
                // "bad part ack" after the part was accepted.
                let mut buf = [0u8; 512];
                let mut n = 0;
                for _ in 0..4 {
                    n = self.t.read_bulk(&mut buf)?;
                    if n > 0 { break; }
                }
                let ack_type = if n >= 8 {
                    u32::from_le_bytes(buf[0..4].try_into().unwrap()) } else { 0xffff_ffff };
                let ack_val = if n >= 8 {
                    u32::from_le_bytes(buf[4..8].try_into().unwrap()) } else { 0 };
                // Real ack: type 0, value = part index. Accept a
                // 0x66-typed ack too (some bootloaders echo the
                // command type); anything else is a bad ack.
                let ack_ok = n >= 8 && ((ack_type == flash_cmd::PART_ACK
                    && ack_val == part_i as u32) || ack_type == cmd::FLASH);
                if !ack_ok {
                    let hex: String = buf[..n.min(16)].iter()
                        .map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(" ");
                    return Err(io::Error::new(io::ErrorKind::InvalidData,
                        format!("bad part ack (sequence {seq_i} part {part_i}): {n} bytes [{hex}]")));
                }
                sent += part.len() as u64;
                progress(sent, data.len() as u64);
            }
            let last = seq_i + 1 == sequences.len();
            // Heimdall: ZLP before the END packet too, and the
            // END ack gets 120 s (the bootloader writes the
            // sequence to NAND before acking; 30 s timed out
            // mid-commit on GF65 2026-12-31, leaving the old
            // image in place with no white stage bars).
            self.t.write_bulk(&[])?;
            println!("progress: sequence {} sent; waiting for device to commit (up to 120s)", seq_i + 1);
            { use std::io::Write; let _ = std::io::stdout().flush(); }
            // phone/AP flag, sequence length, binary type,
            // device type, partition id, last-sequence flag.
            self.request_timeout(cmd::FLASH, flash_cmd::END_SEQUENCE,
                &[0, padded as u32, binary_type, device_type,
                  partition_id, if last { 1 } else { 0 }], 120_000)?;
        }
        Ok(())
    }
    pub fn end_session_reboot(&mut self) -> io::Result<()> {
        // 0x67/0 end session, 0x67/1 reboot. Best-effort: the
        // device may drop off USB as it reboots.
        let _ = self.request(cmd::CLOSE, 0, &[]);
        let _ = self.request(cmd::CLOSE, 1, &[]);
        Ok(())
    }
}

/// In-memory mock device for tests: speaks enough Loke to verify the client.
pub struct MockDevice {
    pub pit: Vec<u8>,
    pub flashed: Vec<u8>,
    pub requests: Vec<(u32, u32, Vec<u32>)>,
    pending: std::collections::VecDeque<Vec<u8>>,
    pit_part: usize,
    pub zlp_before_part_ack: bool,
    pub fail_first_odin_write: bool,
    pub silent_first_odin: bool,
    pub reset_count: u32,
    pub zlp_count: u32,
    pub read_timeouts: Vec<u32>,
    odin_seen: u32,
    part_index: u32,
}
impl MockDevice {
    pub fn new(pit: Vec<u8>) -> Self { Self { pit, flashed: Vec::new(), requests: Vec::new(),
               pending: Default::default(), pit_part: 0,
               zlp_before_part_ack: false, fail_first_odin_write: false,
               silent_first_odin: false, reset_count: 0, zlp_count: 0, read_timeouts: Vec::new(), odin_seen: 0, part_index: 0 } }
    fn respond(&mut self, cmd: u32, val: u32) {
        let mut r = Vec::new();
        r.extend_from_slice(&cmd.to_le_bytes());
        r.extend_from_slice(&val.to_le_bytes());
        self.pending.push_back(r);
    }
}
impl Transport for MockDevice {
    fn write_bulk(&mut self, data: &[u8]) -> io::Result<()> {
        if data.is_empty() { self.zlp_count += 1; return Ok(()); } // ZLP terminator
        if data == b"ODIN" {
            self.odin_seen += 1;
            if self.odin_seen == 1 && self.fail_first_odin_write {
                return Err(io::Error::new(io::ErrorKind::TimedOut,
                    "USB bulk transfer ep 0x01 interface 1 len 4: Connection timed out (os error 110)"));
            }
            if self.odin_seen == 1 && self.silent_first_odin {
                return Ok(()); // write accepted, no LOKE queued
            }
            self.pending.push_back(b"LOKE".to_vec()); return Ok(());
        }
        if data.len() == CTRL_LEN {
            let cmd = u32::from_le_bytes(data[0..4].try_into().unwrap());
            let sub = u32::from_le_bytes(data[4..8].try_into().unwrap());
            let extra: Vec<u32> = (0..6).map(|i| {
                let o = 8 + i * 4;
                u32::from_le_bytes(data[o..o+4].try_into().unwrap())
            }).collect();
            self.requests.push((cmd, sub, extra));
            match (cmd, sub) {
                (cmd::SESSION, session::BEGIN) => self.respond(cmd, 0x0003_8000),
                (cmd::SESSION, _) => self.respond(cmd, 0),
                (cmd::PIT, pit_cmd::DOWNLOAD) => { self.pit_part = 0; self.respond(cmd, self.pit.len() as u32); }
                (cmd::PIT, pit_cmd::PART) => {
                    let start = self.pit_part * 512;
                    let end = (start + 512).min(self.pit.len());
                    self.pending.push_back(self.pit[start..end].to_vec());
                    self.pit_part += 1;
                }
                (cmd::PIT, _) => self.respond(cmd, 0),
                (cmd::FLASH, flash_cmd::BEGIN_SEQUENCE) => {
                    self.part_index = 0; self.respond(cmd, 0); }
                (cmd::FLASH, _) => self.respond(cmd, 0),
                (cmd::CLOSE, _) => self.respond(cmd, 0),
                _ => self.respond(cmd, 0),
            }
            return Ok(());
        }
        // file part
        self.flashed.extend_from_slice(data);
        if self.zlp_before_part_ack { self.pending.push_back(Vec::new()); }
        // Real bootloader: type-0 streaming ack, value = part index.
        self.respond(flash_cmd::PART_ACK, self.part_index);
        self.part_index += 1;
        Ok(())
    }
    fn read_bulk(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let pkt = self.pending.pop_front().unwrap_or_default();
        let n = pkt.len().min(buf.len());
        buf[..n].copy_from_slice(&pkt[..n]);
        Ok(n)
    }
    fn read_bulk_timeout(&mut self, buf: &mut [u8], t: u32)
        -> io::Result<usize> {
        self.read_timeouts.push(t);
        if self.pending.is_empty() {
            return Err(io::Error::new(io::ErrorKind::TimedOut,
                "Connection timed out (os error 110)"));
        }
        self.read_bulk(buf)
    }
    fn reset_for_retry(&mut self) -> io::Result<()> {
        self.reset_count += 1;
        Ok(())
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
        let mut mock = MockDevice::new(pit_bytes);
        mock.zlp_before_part_ack = true; // regression: false bad part ack
        let mut dev = Loke::new(mock);
        dev.handshake().unwrap();
        dev.begin_session().unwrap();
        let pit = parse_pit(&dev.download_pit().unwrap()).unwrap();
        assert_eq!(pit.find("BOOT").unwrap().identifier, 10);
        let img = vec![0xABu8; 2 * 1024 * 1024 + 123];
        dev.flash_partition(&img, 0, 2, 10, &mut |_, _| {}).unwrap();
        // Last part is zero-padded to the negotiated part size.
        assert_eq!(&dev.t.flashed[..img.len()], &img[..]);
        assert_eq!(dev.t.flashed.len(),
                   img.len().div_ceil(PART_LEN) * PART_LEN);
        // Wire sequence: session begin+packet-size, PIT dump
        // 1/2/3, flash request/begin/end 0/2/3 with phone flag.
        let seq: Vec<(u32, u32)> = dev.t.requests.iter()
            .map(|(c, s, _)| (*c, *s)).collect();
        assert_eq!(seq[0], (cmd::SESSION, session::BEGIN));
        // Heimdall-exact begin: intData all zero.
        assert_eq!(dev.t.requests[0].2[0], 0);
        assert_eq!(seq[1], (cmd::SESSION, session::PACKET_SIZE));
        assert!(seq.contains(&(cmd::PIT, pit_cmd::DOWNLOAD)));
        assert!(seq.contains(&(cmd::PIT, pit_cmd::PART)));
        assert!(seq.contains(&(cmd::PIT, pit_cmd::END)));
        let end = dev.t.requests.iter()
            .find(|(c, s, _)| *c == cmd::FLASH && *s == flash_cmd::END_SEQUENCE)
            .unwrap();
        assert_eq!(end.2[0], 0); // phone/AP
        assert_eq!(end.2[3], 2); // device type
        assert_eq!(end.2[4], 10); // partition id
        assert_eq!(end.2[5], 1); // last sequence
        // Sequence-end regression (GF65 2026-12-31): ZLPs
        // before later parts + before END, END ack 120 s.
        assert!(dev.t.read_timeouts.contains(&120_000));
        assert!(dev.t.zlp_count >= 3);
    }
    #[test]
    fn handshake_resets_and_retries_after_odin_write_timeout() {
        // GF65 2026-12-31 regression: ODIN write ep 0x01 len 4
        // timed out and the old code returned immediately.
        let mut mock = MockDevice::new(Vec::new());
        mock.fail_first_odin_write = true;
        let mut dev = Loke::new(mock);
        dev.handshake().unwrap();
        assert_eq!(dev.t.reset_count, 1);
    }
    #[test]
    fn handshake_resets_and_retries_after_no_loke() {
        let mut mock = MockDevice::new(Vec::new());
        mock.silent_first_odin = true;
        let mut dev = Loke::new(mock);
        dev.handshake().unwrap();
        assert_eq!(dev.t.reset_count, 1);
    }
}
