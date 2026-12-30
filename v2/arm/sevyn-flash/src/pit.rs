//! Samsung PIT (Partition Information Table) parser.
//! Format (publicly documented): 28-byte header, magic 0x12349876,
//! entry count, then 132-byte entries. Clean implementation.
use std::fmt;

pub const PIT_MAGIC: u32 = 0x1234_9876;
pub const PIT_HEADER: usize = 28;
pub const PIT_ENTRY: usize = 132;

#[derive(Clone, Debug, PartialEq)]
pub struct PitEntry {
    pub binary_type: u32,
    pub device_type: u32,
    pub identifier: u32,
    pub attributes: u32,
    pub update_attributes: u32,
    pub block_size: u32,
    pub block_count: u32,
    pub file_offset: u32,
    pub file_size: u32,
    pub partition_name: String,
    pub flash_filename: String,
    pub fota_filename: String,
}
impl PitEntry {
    pub fn size_bytes(&self) -> u64 { self.block_size as u64 * self.block_count as u64 }
}
#[derive(Clone, Debug)]
pub struct Pit { pub entries: Vec<PitEntry> }
impl Pit {
    pub fn find(&self, name: &str) -> Option<&PitEntry> {
        self.entries.iter().find(|e| e.partition_name.eq_ignore_ascii_case(name))
    }
}
#[derive(Debug)]
pub enum PitError { TooShort, BadMagic(u32), Truncated { want: usize, got: usize } }
impl fmt::Display for PitError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            PitError::TooShort => write!(f, "PIT too short for header"),
            PitError::BadMagic(m) => write!(f, "bad PIT magic {m:#010x} (want {PIT_MAGIC:#010x})"),
            PitError::Truncated { want, got } => write!(f, "PIT truncated: want {want} bytes, got {got}"),
        }
    }
}
impl std::error::Error for PitError {}

fn u32le(b: &[u8], o: usize) -> u32 { u32::from_le_bytes(b[o..o+4].try_into().unwrap()) }
fn cstr(b: &[u8]) -> String {
    let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..end]).into_owned()
}
pub fn parse_pit(data: &[u8]) -> Result<Pit, PitError> {
    if data.len() < PIT_HEADER { return Err(PitError::TooShort); }
    let magic = u32le(data, 0);
    if magic != PIT_MAGIC { return Err(PitError::BadMagic(magic)); }
    let count = u32le(data, 4) as usize;
    let want = PIT_HEADER + count * PIT_ENTRY;
    if data.len() < want { return Err(PitError::Truncated { want, got: data.len() }); }
    let mut entries = Vec::with_capacity(count);
    for i in 0..count {
        let o = PIT_HEADER + i * PIT_ENTRY;
        let e = &data[o..o + PIT_ENTRY];
        entries.push(PitEntry {
            binary_type: u32le(e, 0), device_type: u32le(e, 4),
            identifier: u32le(e, 8), attributes: u32le(e, 12),
            update_attributes: u32le(e, 16), block_size: u32le(e, 20),
            block_count: u32le(e, 24), file_offset: u32le(e, 28),
            file_size: u32le(e, 32),
            partition_name: cstr(&e[36..68]),
            flash_filename: cstr(&e[68..100]),
            fota_filename: cstr(&e[100..132]),
        });
    }
    Ok(Pit { entries })
}
pub fn build_pit(entries: &[PitEntry]) -> Vec<u8> {
    let mut out = Vec::with_capacity(PIT_HEADER + entries.len() * PIT_ENTRY);
    out.extend_from_slice(&PIT_MAGIC.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u32).to_le_bytes());
    out.extend_from_slice(&[0u8; 20]);
    for e in entries {
        for v in [e.binary_type, e.device_type, e.identifier, e.attributes,
                  e.update_attributes, e.block_size, e.block_count,
                  e.file_offset, e.file_size] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for s in [&e.partition_name, &e.flash_filename, &e.fota_filename] {
            let mut buf = [0u8; 32];
            let n = s.len().min(31);
            buf[..n].copy_from_slice(&s.as_bytes()[..n]);
            out.extend_from_slice(&buf);
        }
    }
    out
}
#[cfg(test)]
mod tests {
    use super::*;
    fn entry(name: &str, id: u32) -> PitEntry {
        PitEntry { binary_type: 0, device_type: 2, identifier: id, attributes: 2,
            update_attributes: 0, block_size: 512, block_count: 131072,
            file_offset: 0, file_size: 0, partition_name: name.into(),
            flash_filename: format!("{}.img", name.to_lowercase()), fota_filename: String::new() }
    }
    #[test]
    fn roundtrip() {
        let pit = build_pit(&[entry("BOOT", 10), entry("RECOVERY", 11), entry("VBMETA", 12)]);
        let p = parse_pit(&pit).unwrap();
        assert_eq!(p.entries.len(), 3);
        assert_eq!(p.find("boot").unwrap().identifier, 10);
        assert_eq!(p.find("VBMETA").unwrap().size_bytes(), 512 * 131072);
    }
    #[test]
    fn rejects_bad_magic_and_truncation() {
        assert!(parse_pit(&[0u8; 28]).is_err());
        let mut pit = build_pit(&[entry("BOOT", 1)]);
        pit.truncate(40);
        assert!(parse_pit(&pit).is_err());
    }
}
