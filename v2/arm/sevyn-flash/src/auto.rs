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
    image_label: "SevynOS A02s milestone 2p (USB session-state probe, no display work, state bits timing-encoded, reboots to Download Mode)",
    boot_file: "boot-sevyn-a02s-m2p.img",
    boot_sha256: "1eb743f1c9c33d76cd28dd1b49275c21bf7f797cd9a3a71b61092fcbbbeb8d96",
    boot_url: "https://store.sevynos.org/flash/boot-sevyn-a02s-m2p.img.gz",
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
    // Always create the dir we return. The env/temp fallbacks used
    // to return a path that did not exist, so the download helper
    // (wget/curl, unlike `sevyn net download`) failed creating the
    // .part file and the raw ENOENT was all the GUI showed
    // (GF65 2026-12-31). A cache dir that cannot be created is
    // skipped, never returned.
    let mut bases: Vec<PathBuf> = Vec::new();
    if let Ok(d) = std::env::var("SEVYN_FLASH_DIR") {
        if !d.is_empty() { bases.push(PathBuf::from(d)); }
    }
    bases.push(PathBuf::from("/data/flash"));
    bases.push(PathBuf::from("/var/lib/sevyn/flash"));
    bases.push(std::env::temp_dir().join("sevyn-flash"));
    for p in &bases {
        if std::fs::create_dir_all(p).is_ok() && p.is_dir() {
            return p.clone();
        }
    }
    bases.into_iter().next().unwrap()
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
    use std::io::Write;
    println!("progress: downloading {}", dest.file_name().unwrap().to_string_lossy());
    let _ = std::io::stdout().flush();
    // The dest parent must exist before any helper runs: wget/curl
    // do not create it (only `sevyn net download` does), and a
    // missing parent surfaces as a bare ENOENT with no path named.
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e|
            format!("cannot create download dir {}: {e}", parent.display()))?;
    }
    let tmp = dest.with_extension("part");
    // Absolute helper paths first: the GUI host's PATH is not
    // guaranteed to carry /usr/local/bin or /bin, and a bare-name
    // spawn failure is ENOENT -- indistinguishable in the old
    // error line from a missing image file. Child stdout/stderr
    // are captured, not inherited: helper "error:" lines used to
    // reach the GUI ahead of our final verdict and be shown as it.
    let tmp_s = tmp.to_string_lossy().to_string();
    let attempts: Vec<Vec<String>> = vec![
        vec!["/usr/local/bin/sevyn".into(), "net".into(), "download".into(),
             "--out".into(), tmp_s.clone(), url.into()],
        vec!["sevyn".into(), "net".into(), "download".into(),
             "--out".into(), tmp_s.clone(), url.into()],
        vec!["/usr/bin/curl".into(), "-fsSL".into(), "-o".into(),
             tmp_s.clone(), url.into()],
        vec!["curl".into(), "-fsSL".into(), "-o".into(),
             tmp_s.clone(), url.into()],
        vec!["/bin/wget".into(), "-q".into(), "-O".into(),
             tmp_s.clone(), url.into()],
        vec!["/bin/busybox".into(), "wget".into(), "-q".into(), "-O".into(),
             tmp_s.clone(), url.into()],
        vec!["wget".into(), "-q".into(), "-O".into(),
             tmp_s.clone(), url.into()],
    ];
    let mut attempt_errors: Vec<String> = Vec::new();
    for cmd in attempts {
        // A stale .part from an earlier run must never satisfy
        // this attempt's success check.
        let _ = std::fs::remove_file(&tmp);
        let output = std::process::Command::new(&cmd[0])
            .args(&cmd[1..])
            .output();
        let ok = match &output {
            Ok(o) if o.status.success() => true,
            Ok(o) => {
                let tail = String::from_utf8_lossy(&o.stderr);
                let tail = tail.trim().lines().last().unwrap_or("").trim();
                attempt_errors.push(format!("{} exited {}{}", cmd[0], o.status,
                    if tail.is_empty() { String::new() } else { format!(": {tail}") }));
                false
            }
            Err(e) => {
                attempt_errors.push(format!("{}: {e}", cmd[0]));
                false
            }
        };
        if ok && tmp.is_file() && tmp.metadata().map(|m| m.len()).unwrap_or(0) > 0 {
            if url.ends_with(".gz") {
                // SevynOS image ships busybox (gzip applet); the
                // /bin/gzip symlink landed in #924, but try the
                // applet and absolute paths before bare names.
                let mut last_err = String::new();
                for (prog, pre) in [("/bin/busybox", &["gzip"][..]),
                                    ("/bin/gzip", &[][..]),
                                    ("gzip", &[][..]),
                                    ("/usr/bin/gzip", &[][..])] {
                    let out = std::fs::File::create(dest).map_err(|e|
                        format!("cannot create {}: {e}", dest.display()))?;
                    match std::process::Command::new(prog)
                        .args(pre).args(["-dc"]).arg(&tmp)
                        .stdout(out).stderr(std::process::Stdio::null()).status() {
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
                return Err(format!("gzip decompress of {} failed ({last_err})",
                    tmp.display()));
            }
            std::fs::rename(&tmp, dest).map_err(|e|
                format!("cannot move {} to {}: {e}", tmp.display(), dest.display()))?;
            return Ok(());
        }
    }
    let _ = std::fs::remove_file(&tmp);
    Err(format!("download failed: {url} -> {} ({})",
        dest.display(), attempt_errors.join("; ")))
}

/// Ensure one catalog file is present + verified, downloading if needed.
pub fn ensure(file: &str, sha256: &str, url: &str) -> Result<PathBuf, String> {
    if let Some(p) = find_verified(file, sha256) {
        return Ok(p);
    }
    let dest = cache_dir().join(file);
    download(url, &dest).map_err(|e| format!("{file}: {e}"))?;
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
    let stock_boot = ensure(entry.stock_boot_file, entry.stock_boot_sha256, entry.stock_boot_url)
        .map_err(|e| format!("stock restore boot image: {e}"))?;
    let stock_vbmeta = ensure(entry.stock_vbmeta_file, entry.stock_vbmeta_sha256, entry.stock_vbmeta_url)
        .map_err(|e| format!("stock restore vbmeta image: {e}"))?;
    let boot = ensure(entry.boot_file, entry.boot_sha256, entry.boot_url)
        .map_err(|e| format!("SevynOS boot image: {e}"))?;
    let vbmeta = ensure(entry.vbmeta_file, entry.vbmeta_sha256, entry.vbmeta_url)
        .map_err(|e| format!("SevynOS vbmeta image: {e}"))?;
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
    fn cache_dir_creates_env_dir() {
        let dir = std::env::temp_dir().join("sevyn-flash-cache-test/nested");
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
        std::env::set_var("SEVYN_FLASH_DIR", dir.to_string_lossy().to_string());
        assert_eq!(cache_dir(), dir);
        assert!(dir.is_dir());
        std::env::remove_var("SEVYN_FLASH_DIR");
    }
    #[test]
    fn find_verified_rejects_wrong_hash() {
        let dir = std::env::temp_dir().join("sevyn-flash-test");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("boot-sevyn-a02s-m2p.img"), b"nope").unwrap();
        std::env::set_var("SEVYN_FLASH_SEARCH", dir.to_string_lossy().to_string());
        assert!(find_verified("boot-sevyn-a02s-m2p.img.gz", CATALOG[0].boot_sha256).is_none());
    }
}
