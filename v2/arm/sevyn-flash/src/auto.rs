//! One-click auto mode for the Flash GUI: plug in a phone in
//! Download Mode, the tool finds the right SevynOS image itself.
//! Catalog is embedded; images are searched locally first, then
//! downloaded to the cache dir and SHA-256 verified before use.
//! Stock boot+vbmeta (the restore pair) must verify before any
//! SevynOS flash is allowed.
use crate::pit::Pit;
use crate::sha256::sha256_file_hex;
use std::path::{Path, PathBuf};

pub struct CatalogEntry {
    pub model: &'static str,
    pub name: &'static str,
    pub image_label: &'static str,
    pub boot_file: &'static str,
    pub boot_sha256: &'static str,
    pub boot_url: &'static str,
    pub vbmeta_file: &'static str,
    pub vbmeta_sha256: &'static str,
    pub vbmeta_url: &'static str,
    pub stock_boot_file: &'static str,
    pub stock_boot_sha256: &'static str,
    pub stock_boot_url: &'static str,
    pub stock_vbmeta_file: &'static str,
    pub stock_vbmeta_sha256: &'static str,
    pub stock_vbmeta_url: &'static str,
    pub stock_firmware: &'static str,
}

const REL: &str =
    "https://github.com/realkevonporter/sevynos/releases/download/flash-images-v1";

pub const CATALOG: &[CatalogEntry] = &[CatalogEntry {
    model: "SM-A025U",
    name: "Samsung Galaxy A02s",
    image_label: "SevynOS A02s milestone 2 (first boot)",
    boot_file: "boot-sevyn-a02s-m2.img",
    boot_sha256: "daeb051e9af8736d42b1ff6505db47c9f45a53352791be583495b0199a7c84d0",
    boot_url: "https://store.sevynos.org/flash/boot-sevyn-a02s-m2.img.gz",
    vbmeta_file: "vbmeta-disabled-a02s.img",
    vbmeta_sha256: "3e679bb0b8b2e6fb5d94d8316846b7459eead2209cee8f038cbbdda8c6483750",
    vbmeta_url: "https://store.sevynos.org/flash/vbmeta-disabled-a02s.img.gz",
    stock_boot_file: "stock-boot-a02s-A025USQS6CXK1.img",
    stock_boot_sha256: "dfe036a5beebcba4fddca5cc3d4ef0d766d370f6f91feddcf8a4def0055ca042",
    stock_boot_url: "https://store.sevynos.org/flash/stock-boot-a02s-A025USQS6CXK1.img.gz",
    stock_vbmeta_file: "stock-vbmeta-a02s-A025USQS6CXK1.img",
    stock_vbmeta_sha256: "813b9ed110678ed1d21d696fab330baf81f6916256f65b7630811c9d8cdc104d",
    stock_vbmeta_url: "https://store.sevynos.org/flash/stock-vbmeta-a02s-A025USQS6CXK1.img.gz",
    stock_firmware: "A025USQS6CXK1 (TMK)",
}];
const _: &str = REL;

pub fn cache_dir() -> PathBuf {
    if let Ok(d) = std::env::var("SEVYN_FLASH_DIR") {
        return PathBuf::from(d);
    }
    for base in ["/data/flash", "/var/lib/sevyn/flash"] {
        let p = PathBuf::from(base);
        if std::fs::create_dir_all(&p).is_ok() {
            return p;
        }
    }
    std::env::temp_dir().join("sevyn-flash")
}

fn search_dirs() -> Vec<PathBuf> {
    let mut v = vec![cache_dir()];
    if let Ok(d) = std::env::var("SEVYN_FLASH_SEARCH") {
        v.extend(d.split(':').filter(|s| !s.is_empty()).map(PathBuf::from));
    }
    for d in [
        "/usr/share/sevyn/flash-images",
        "/data/Downloads",
        "/data/downloads",
        "/media",
    ] {
        v.push(PathBuf::from(d));
    }
    if let Ok(home) = std::env::var("HOME") {
        v.push(PathBuf::from(home).join("Downloads"));
    }
    v
}

/// Find a file by name in search dirs (one level of subdirs too)
/// and verify its SHA-256. Returns path only when hash matches.
pub fn find_verified(file: &str, sha256: &str) -> Option<PathBuf> {
    for dir in search_dirs() {
        let mut candidates = vec![dir.join(file)];
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                if e.path().is_dir() {
                    candidates.push(e.path().join(file));
                }
            }
        }
        for c in candidates {
            if c.is_file() && sha256_file_hex(&c).as_deref() == Some(sha256) {
                return Some(c);
            }
        }
    }
    None
}

fn download(url: &str, dest: &Path) -> Result<(), String> {
    println!("progress: downloading {}", dest.file_name().unwrap().to_string_lossy());
    let tmp = dest.with_extension("part");
    let attempts: Vec<Vec<String>> = vec![
        vec!["sevyn".into(), "net".into(), "download".into(),
             "--out".into(), tmp.to_string_lossy().into(), url.into()],
        vec!["curl".into(), "-fsSL".into(), "-o".into(),
             tmp.to_string_lossy().into(), url.into()],
        vec!["wget".into(), "-q".into(), "-O".into(),
             tmp.to_string_lossy().into(), url.into()],
    ];
    for cmd in attempts {
        let ok = std::process::Command::new(&cmd[0])
            .args(&cmd[1..])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if ok && tmp.is_file() && tmp.metadata().map(|m| m.len()).unwrap_or(0) > 0 {
            if url.ends_with(".gz") {
                // SevynOS image ships busybox (gzip applet) but no
                // standalone gzip binary/symlink — spawning bare
                // "gzip" failed on GF65 and was misreported as a
                // decompress failure. Try busybox first.
                let mut last_err = String::new();
                for (prog, pre) in [("/bin/busybox", &["gzip"][..]),
                                    ("gzip", &[][..]),
                                    ("/usr/bin/gzip", &[][..])] {
                    let out = std::fs::File::create(dest).map_err(|e| e.to_string())?;
                    match std::process::Command::new(prog)
                        .args(pre).args(["-dc"]).arg(&tmp).stdout(out).status() {
                        Ok(s) if s.success() => {
                            let _ = std::fs::remove_file(&tmp);
                            return Ok(());
                        }
                        Ok(s) => last_err = format!("{prog} exited {s}"),
                        Err(e) => last_err = format!("{prog}: {e}"),
                    }
                }
                let _ = std::fs::remove_file(&tmp);
                let _ = std::fs::remove_file(dest);
                return Err(format!("gzip decompress failed ({last_err})"));
            }
            std::fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
            return Ok(());
        }
    }
    Err(format!("download failed: {url} (check Wi-Fi)"))
}

/// Ensure one catalog file is present + verified, downloading if needed.
pub fn ensure(file: &str, sha256: &str, url: &str) -> Result<PathBuf, String> {
    if let Some(p) = find_verified(file, sha256) {
        return Ok(p);
    }
    let dest = cache_dir().join(file);
    download(url, &dest)?;
    if sha256_file_hex(&dest).as_deref() == Some(sha256) {
        println!("progress: verified {file}");
        Ok(dest)
    } else {
        let _ = std::fs::remove_file(&dest);
        Err(format!("{file} failed SHA-256 verification; deleted"))
    }
}

pub struct Prepared {
    pub entry: &'static CatalogEntry,
    pub boot: PathBuf,
    pub vbmeta: PathBuf,
    pub stock_boot: PathBuf,
    pub stock_vbmeta: PathBuf,
}

/// Download/verify everything for an entry. Stock pair first:
/// no restore, no flash.
pub fn prepare(entry: &'static CatalogEntry) -> Result<Prepared, String> {
    let stock_boot = ensure(entry.stock_boot_file, entry.stock_boot_sha256, entry.stock_boot_url)?;
    let stock_vbmeta = ensure(entry.stock_vbmeta_file, entry.stock_vbmeta_sha256, entry.stock_vbmeta_url)?;
    let boot = ensure(entry.boot_file, entry.boot_sha256, entry.boot_url)?;
    let vbmeta = ensure(entry.vbmeta_file, entry.vbmeta_sha256, entry.vbmeta_url)?;
    Ok(Prepared { entry, boot, vbmeta, stock_boot, stock_vbmeta })
}

pub fn prepared_local(entry: &'static CatalogEntry) -> Option<Prepared> {
    Some(Prepared {
        entry,
        boot: find_verified(entry.boot_file, entry.boot_sha256)?,
        vbmeta: find_verified(entry.vbmeta_file, entry.vbmeta_sha256)?,
        stock_boot: find_verified(entry.stock_boot_file, entry.stock_boot_sha256)?,
        stock_vbmeta: find_verified(entry.stock_vbmeta_file, entry.stock_vbmeta_sha256)?,
    })
}

/// Layout compatibility: the PIT must have the partitions this
/// image writes, with room. This is the on-device identity check
/// before any write (Download Mode does not report model strings).
pub fn pit_compatible(entry: &CatalogEntry, pit: &Pit, boot_len: u64) -> Result<(), String> {
    for part in ["BOOT", "VBMETA", "SUPER", "DTBO"] {
        if pit.find(part).is_none() {
            return Err(format!(
                "phone layout missing {part}; not a {} layout, refusing",
                entry.model
            ));
        }
    }
    let cap = pit.find("BOOT").unwrap().size_bytes();
    if cap > 0 && boot_len > cap {
        return Err(format!("BOOT partition {cap} bytes too small for image {boot_len}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn catalog_hashes_wellformed() {
        for e in CATALOG {
            for h in [e.boot_sha256, e.vbmeta_sha256, e.stock_boot_sha256, e.stock_vbmeta_sha256] {
                assert_eq!(h.len(), 64);
                assert!(h.chars().all(|c| c.is_ascii_hexdigit()));
            }
            assert!(crate::safety::SUPPORTED_MODELS.contains(&e.model));
        }
    }
    #[test]
    fn find_verified_rejects_wrong_hash() {
        let dir = std::env::temp_dir().join("sevyn-flash-test");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("boot-sevyn-a02s-m2.img"), b"nope").unwrap();
        std::env::set_var("SEVYN_FLASH_SEARCH", dir.to_string_lossy().to_string());
        assert!(find_verified("boot-sevyn-a02s-m2.img.gz", CATALOG[0].boot_sha256).is_none());
    }
}
