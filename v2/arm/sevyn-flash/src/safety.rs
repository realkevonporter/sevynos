//! Safety gates. Flashing is refused unless every gate passes.
//! Default is dry-run; --yes plus stock-restore verification required.
use crate::pit::Pit;

/// Partitions never written by this tool without a separate explicit
/// expert override that does not exist yet. Bootloader/EFS/modem
/// identity partitions can hard-brick or destroy IMEI/calibration.
pub const NEVER_FLASH: &[&str] = &[
    "BOOTLOADER", "SBOOT", "TZSW", "TZ", "EFS", "SEC_EFS", "PARAM",
    "PIT", "RADIO", "MODEM", "CP", "KEYSTORAGE", "STEADY", "UH",
];
/// Partitions this tool will flash for SevynOS bring-up.
pub const ALLOWED: &[&str] = &[
    "BOOT", "RECOVERY", "VBMETA", "DTBO", "SUPER", "USERDATA",
    "CACHE", "VENDOR_BOOT", "INIT_BOOT",
];
pub const SUPPORTED_MODELS: &[&str] = &["SM-A025U"];

#[derive(Debug, PartialEq)]
pub enum GateError {
    ModelNotSupported(String),
    PartitionBlocked(String),
    PartitionNotInPit(String),
    ImageTooLarge { partition: String, image: u64, capacity: u64 },
    StockRestoreMissing,
    NotConfirmed,
}
impl std::fmt::Display for GateError {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            GateError::ModelNotSupported(m) => write!(f, "model {m} not in supported list {SUPPORTED_MODELS:?}"),
            GateError::PartitionBlocked(p) => write!(f, "partition {p} is blocked (brick/identity risk)"),
            GateError::PartitionNotInPit(p) => write!(f, "partition {p} not present in device PIT"),
            GateError::ImageTooLarge { partition, image, capacity } =>
                write!(f, "image {image} bytes exceeds {partition} capacity {capacity} bytes"),
            GateError::StockRestoreMissing =>
                write!(f, "stock firmware restore package not verified (--stock-restore <dir> with BL/AP/CP/CSC + sha256sums)"),
            GateError::NotConfirmed => write!(f, "dry-run only: pass --yes to flash"),
        }
    }
}
impl std::error::Error for GateError {}

pub fn check_flash(model: &str, partition: &str, image_len: u64, pit: &Pit,
                   stock_restore_verified: bool, confirmed: bool) -> Result<(), GateError> {
    if !SUPPORTED_MODELS.contains(&model) {
        return Err(GateError::ModelNotSupported(model.into()));
    }
    let up = partition.to_ascii_uppercase();
    if NEVER_FLASH.contains(&up.as_str()) || !ALLOWED.contains(&up.as_str()) {
        return Err(GateError::PartitionBlocked(up));
    }
    let entry = pit.find(&up).ok_or_else(|| GateError::PartitionNotInPit(up.clone()))?;
    let cap = entry.size_bytes();
    if cap > 0 && image_len > cap {
        return Err(GateError::ImageTooLarge { partition: up, image: image_len, capacity: cap });
    }
    if !stock_restore_verified { return Err(GateError::StockRestoreMissing); }
    if !confirmed { return Err(GateError::NotConfirmed); }
    Ok(())
}

/// Verify a stock restore directory: contains BL/AP/CP/CSC tar.md5 (or
/// .tar) files and a sha256sums file whose entries all verify.
pub fn verify_stock_restore(dir: &std::path::Path) -> bool {
    let sums = std::fs::read_to_string(dir.join("sha256sums"))
        .or_else(|_| std::fs::read_to_string(dir.join("SHA256SUMS.txt")));
    let Ok(sums) = sums else { return false };
    let mut seen = std::collections::HashSet::new();
    for line in sums.lines() {
        let mut it = line.split_whitespace();
        let (Some(want), Some(name)) = (it.next(), it.next()) else { return false };
        let name = name.trim_start_matches('*');
        let Some(got) = crate::sha256::sha256_file_hex(&dir.join(name)) else { return false };
        if got != want.to_ascii_lowercase() { return false; }
        seen.insert(name.to_ascii_uppercase());
    }
    ["BL", "AP", "CP", "CSC"].iter().all(|p| seen.iter().any(|n| n.starts_with(p)))
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::pit::{build_pit, parse_pit, PitEntry};
    fn pit() -> Pit {
        parse_pit(&build_pit(&[PitEntry { binary_type: 0, device_type: 2,
            identifier: 10, attributes: 2, update_attributes: 0,
            block_size: 512, block_count: 131072, file_offset: 0, file_size: 0,
            partition_name: "BOOT".into(), flash_filename: "boot.img".into(),
            fota_filename: String::new() }])).unwrap()
    }
    #[test]
    fn gates() {
        let p = pit();
        assert!(check_flash("SM-A025U", "BOOT", 1000, &p, true, true).is_ok());
        assert!(matches!(check_flash("SM-A025U", "EFS", 1, &p, true, true),
            Err(GateError::PartitionBlocked(_))));
        assert!(matches!(check_flash("SM-A025U", "BOOT", 1, &p, false, true),
            Err(GateError::StockRestoreMissing)));
        assert!(matches!(check_flash("SM-A025U", "BOOT", 1, &p, true, false),
            Err(GateError::NotConfirmed)));
        assert!(matches!(check_flash("SM-G991U", "BOOT", 1, &p, true, true),
            Err(GateError::ModelNotSupported(_))));
        assert!(matches!(check_flash("SM-A025U", "BOOT", u64::MAX, &p, true, true),
            Err(GateError::ImageTooLarge { .. })));
    }
}
