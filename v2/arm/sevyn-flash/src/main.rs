//! sevyn flash — native SevynOS Samsung Download Mode tool.
//! Clean Rust implementation; no Heimdall/Odin dependency.
//! Verbs: detect | pit | flash (dry-run default) | verify-stock
mod loke;
mod pit;
mod safety;
mod sha256;
mod usbfs;

use std::process::ExitCode;

fn usage() -> ExitCode {
    eprintln!("sevyn flash — Samsung Download Mode (native SevynOS tool)
  sevyn-flash detect
  sevyn-flash pit [--device /dev/bus/usb/001/002] [--out pit.bin]
  sevyn-flash pit --file pit.bin            (parse offline)
  sevyn-flash verify-stock <dir>
  sevyn-flash flash --model SM-A025U --partition BOOT --image boot.img \\
      --stock-restore <dir> [--yes] [--device <path>]
Flashing is dry-run unless --yes, and refused without a verified
stock restore package. Bootloader/EFS/modem partitions are blocked.");
    ExitCode::from(2)
}
fn arg(args: &[String], name: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == name).map(|w| w[1].clone())
}
fn open_device(args: &[String]) -> Result<usbfs::UsbDevice, String> {
    let path = match arg(args, "--device") {
        Some(p) => p,
        None => {
            let devs = usbfs::find_download_devices();
            match devs.len() {
                1 => devs[0].0.clone(),
                0 => return Err("no Samsung Download Mode device found (04e8:685d). \
                    Put phone in Download Mode and plug USB.".into()),
                _ => return Err(format!("multiple devices {devs:?}; pass --device")),
            }
        }
    };
    // Samsung download interface: typically interface 0, bulk in 0x81, out 0x02.
    usbfs::UsbDevice::open(&path, 0, 0x81, 0x02)
        .map_err(|e| format!("open {path}: {e} (permission? run as root / udev rule)"))
}
fn print_pit(p: &pit::Pit) {
    println!("{:<16} {:>4} {:>12}  {}", "PARTITION", "ID", "SIZE", "FILE");
    for e in &p.entries {
        println!("{:<16} {:>4} {:>12}  {}", e.partition_name, e.identifier,
                 e.size_bytes(), e.flash_filename);
    }
}
fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(|s| s.as_str()) {
        Some("detect") => {
            let devs = usbfs::find_download_devices();
            if devs.is_empty() { println!("no Samsung Download Mode device"); }
            for (p, pid) in devs { println!("{p}  04e8:{pid:04x}"); }
            ExitCode::SUCCESS
        }
        Some("verify-stock") => {
            let Some(dir) = args.get(1) else { return usage() };
            if safety::verify_stock_restore(std::path::Path::new(dir)) {
                println!("stock restore verified: {dir}");
                ExitCode::SUCCESS
            } else {
                eprintln!("stock restore NOT verified: need BL/AP/CP/CSC + sha256sums all matching");
                ExitCode::FAILURE
            }
        }
        Some("pit") => {
            if let Some(f) = arg(&args, "--file") {
                match std::fs::read(&f).map_err(|e| e.to_string())
                    .and_then(|d| pit::parse_pit(&d).map_err(|e| e.to_string())) {
                    Ok(p) => { print_pit(&p); ExitCode::SUCCESS }
                    Err(e) => { eprintln!("{e}"); ExitCode::FAILURE }
                }
            } else {
                let dev = match open_device(&args) { Ok(d) => d, Err(e) => { eprintln!("{e}"); return ExitCode::FAILURE; } };
                let mut loke = loke::Loke { t: dev };
                let run = (|| -> Result<pit::Pit, String> {
                    loke.handshake().map_err(|e| e.to_string())?;
                    loke.begin_session().map_err(|e| e.to_string())?;
                    let raw = loke.download_pit().map_err(|e| e.to_string())?;
                    if let Some(out) = arg(&args, "--out") {
                        std::fs::write(&out, &raw).map_err(|e| e.to_string())?;
                        println!("PIT saved to {out} ({} bytes, sha256 {})",
                                 raw.len(), sha256::sha256_hex(&raw));
                    }
                    pit::parse_pit(&raw).map_err(|e| e.to_string())
                })();
                match run {
                    Ok(p) => { print_pit(&p); ExitCode::SUCCESS }
                    Err(e) => { eprintln!("pit failed: {e}"); ExitCode::FAILURE }
                }
            }
        }
        Some("flash") => {
            let (Some(model), Some(part), Some(image)) =
                (arg(&args, "--model"), arg(&args, "--partition"), arg(&args, "--image"))
            else { return usage() };
            let data = match std::fs::read(&image) {
                Ok(d) => d, Err(e) => { eprintln!("read {image}: {e}"); return ExitCode::FAILURE; }
            };
            println!("image {image}: {} bytes sha256 {}", data.len(), sha256::sha256_hex(&data));
            let stock_ok = arg(&args, "--stock-restore")
                .map(|d| safety::verify_stock_restore(std::path::Path::new(&d)))
                .unwrap_or(false);
            let confirmed = args.iter().any(|a| a == "--yes");
            // Need device PIT before gates can pass.
            let dev = match open_device(&args) { Ok(d) => d, Err(e) => { eprintln!("{e}"); return ExitCode::FAILURE; } };
            let mut loke = loke::Loke { t: dev };
            let run = (|| -> Result<(), String> {
                loke.handshake().map_err(|e| e.to_string())?;
                loke.begin_session().map_err(|e| e.to_string())?;
                let raw = loke.download_pit().map_err(|e| e.to_string())?;
                let p = pit::parse_pit(&raw).map_err(|e| e.to_string())?;
                safety::check_flash(&model, &part, data.len() as u64, &p, stock_ok, confirmed)
                    .map_err(|e| e.to_string())?;
                let entry = p.find(&part).unwrap().clone();
                println!("flashing {} (id {}) {} bytes...", entry.partition_name,
                         entry.identifier, data.len());
                loke.set_total_bytes(data.len() as u64).map_err(|e| e.to_string())?;
                loke.flash_partition(&data, entry.binary_type, entry.device_type,
                    entry.identifier, &mut |done, total| {
                        eprint!("\r{done}/{total}");
                    }).map_err(|e| e.to_string())?;
                eprintln!("\nflash complete, ending session");
                loke.end_session_reboot().map_err(|e| e.to_string())?;
                Ok(())
            })();
            match run {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => { eprintln!("refused/failed: {e}"); ExitCode::FAILURE }
            }
        }
        _ => usage(),
    }
}
