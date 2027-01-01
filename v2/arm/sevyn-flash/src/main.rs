//! sevyn flash — native SevynOS Samsung Download Mode tool.
//! Clean Rust implementation; no Heimdall/Odin dependency.
//! Verbs: detect | pit | flash (dry-run default) | verify-stock
mod auto;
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
    let dev = match arg(args, "--device") {
        Some(p) => usbfs::DownloadDevice {
            path: p, pid: 0, interface: 1, control_interface: Some(0),
            ep_in: 0x81, ep_out: 0x01 },
        None => {
            let devs = usbfs::find_download_devices();
            match devs.len() {
                1 => devs[0].clone(),
                0 => return Err("no Samsung Download Mode device found (04e8:685d). \
                    Put phone in Download Mode and plug USB.".into()),
                _ => return Err(format!("multiple devices {devs:?}; pass --device")),
            }
        }
    };
    println!("progress: phone {} data interface {} control {:?} bulk in 0x{:02x} out 0x{:02x}",
             dev.path, dev.interface, dev.control_interface, dev.ep_in, dev.ep_out);
    usbfs::UsbDevice::open(&dev.path, dev.interface, dev.control_interface,
                           dev.ep_in, dev.ep_out)
        .map_err(|e| format!("{e} (permission? run as root / udev rule)"))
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
            for d in devs { println!("{}  04e8:{:04x} interface {} ep_in 0x{:02x} ep_out 0x{:02x}",
                d.path, d.pid, d.interface, d.ep_in, d.ep_out); }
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
                let mut loke = loke::Loke::new(dev);
                let run = (|| -> Result<pit::Pit, String> {
                    loke.handshake().map_err(|e| format!("Download Mode handshake (ODIN/LOKE): {e}"))?;
                    loke.begin_session().map_err(|e| format!("begin Download Mode session: {e}"))?;
                    let raw = loke.download_pit().map_err(|e| format!("download PIT from phone: {e}"))?;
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
            let Some(model) = arg(&args, "--model") else { return usage() };
            // --image PART=path (repeatable); legacy --partition/--image too.
            let mut images: Vec<(String, String)> = args.windows(2)
                .filter(|w| w[0] == "--image")
                .filter_map(|w| w[1].split_once('=')
                    .map(|(p, f)| (p.to_ascii_uppercase(), f.to_string())))
                .collect();
            if images.is_empty() {
                if let (Some(part), Some(image)) =
                    (arg(&args, "--partition"), arg(&args, "--image")) {
                    images.push((part.to_ascii_uppercase(), image));
                }
            }
            if images.is_empty() { return usage(); }
            let mut loaded: Vec<(String, Vec<u8>)> = Vec::new();
            for (part, path) in &images {
                match std::fs::read(path) {
                    Ok(d) => {
                        println!("{part} <- {path}: {} bytes sha256 {}",
                                 d.len(), sha256::sha256_hex(&d));
                        loaded.push((part.clone(), d));
                    }
                    Err(e) => { eprintln!("read {path}: {e}"); return ExitCode::FAILURE; }
                }
            }
            let stock_ok = arg(&args, "--stock-restore")
                .map(|d| safety::verify_stock_restore(std::path::Path::new(&d)))
                .unwrap_or(false);
            println!("model {model}; stock restore verified: {stock_ok}");
            if !args.iter().any(|a| a == "--yes") {
                // Offline dry-run: validate allowlist/blocklist only.
                // PIT size check happens in the real session.
                for (part, _) in &loaded {
                    if safety::NEVER_FLASH.contains(&part.as_str())
                        || !safety::ALLOWED.contains(&part.as_str()) {
                        eprintln!("refused: partition {part} is blocked");
                        return ExitCode::FAILURE;
                    }
                }
                if !safety::SUPPORTED_MODELS.contains(&model.as_str()) {
                    eprintln!("refused: model {model} not supported");
                    return ExitCode::FAILURE;
                }
                println!("DRY-RUN plan ok: {} partition(s) in one session, \
                          reboot once. Re-run with --yes in Download Mode to flash.",
                         loaded.len());
                return ExitCode::SUCCESS;
            }
            if !stock_ok {
                eprintln!("refused: stock restore not verified");
                return ExitCode::FAILURE;
            }
            let dev = match open_device(&args) { Ok(d) => d, Err(e) => { eprintln!("{e}"); return ExitCode::FAILURE; } };
            let mut loke = loke::Loke::new(dev);
            let run = (|| -> Result<(), String> {
                loke.handshake().map_err(|e| format!("Download Mode handshake (ODIN/LOKE): {e}"))?;
                loke.begin_session().map_err(|e| format!("begin Download Mode session: {e}"))?;
                let raw = loke.download_pit().map_err(|e| format!("download PIT from phone: {e}"))?;
                let p = pit::parse_pit(&raw).map_err(|e| e.to_string())?;
                print_pit(&p);
                // Gate EVERY partition before writing ANY.
                for (part, data) in &loaded {
                    safety::check_flash(&model, part, data.len() as u64, &p, true, true)
                        .map_err(|e| e.to_string())?;
                }
                let total: u64 = loaded.iter().map(|(_, d)| d.len() as u64).sum();
                loke.set_total_bytes(total).map_err(|e| e.to_string())?;
                for (part, data) in &loaded {
                    let entry = p.find(part).unwrap().clone();
                    println!("flashing {} (id {}) {} bytes...",
                             entry.partition_name, entry.identifier, data.len());
                    loke.flash_partition(data, entry.binary_type, entry.device_type,
                        entry.identifier, &mut |done, t| println!("progress: {done}/{t}"))
                        .map_err(|e| e.to_string())?;
                    eprintln!("\n{part} done");
                }
                println!("all partitions flashed, ending session + reboot");
                loke.end_session_reboot().map_err(|e| e.to_string())?;
                Ok(())
            })();
            match run {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => { eprintln!("refused/failed: {e}"); ExitCode::FAILURE }
            }
        }

        Some("auto-log") => {
            // Read the A02s init USB ACM log dump (m2l+): phone
            // booted SevynOS init, gadget 04e8:6860, ttyACM*.
            use std::io::Read;
            use std::os::unix::fs::OpenOptionsExt;
            let mut tty: Option<String> = arg(&args, "--device");
            // m2l: wait/poll up to 180s for enumeration instead of
            // erroring instantly (human timing missed m2k's window).
            let wait_deadline = std::time::Instant::now()
                + std::time::Duration::from_secs(180);
            while tty.is_none() {
              if let Ok(rd) = std::fs::read_dir("/sys/class/tty") {
                    for e in rd.flatten() {
                        let name = e.file_name().to_string_lossy().into_owned();
                        if !name.starts_with("ttyACM") { continue; }
                        // Walk up from tty device to USB device idVendor.
                        let mut p = e.path().join("device");
                        for _ in 0..5 {
                            if let Ok(v) = std::fs::read_to_string(p.join("idVendor")) {
                                if v.trim() == "04e8" { tty = Some(format!("/dev/{name}")); }
                                break;
                            }
                            p = p.join("..");
                        }
                        if tty.is_some() { break; }
                    }
              }
              if tty.is_none() {
                if std::time::Instant::now() >= wait_deadline { break; }
                println!("waiting for phone log device (04e8 ttyACM)...");
                std::thread::sleep(std::time::Duration::from_secs(5));
              }
            }
            let Some(path) = tty else {
                eprintln!("error: no SevynOS phone log device (04e8 ttyACM) found; \
                           boot the phone into SevynOS and plug USB");
                return ExitCode::FAILURE;
            };
            println!("log-device: {path}");
            match std::fs::OpenOptions::new().read(true).custom_flags(0o4000).open(&path) {
                Ok(mut f) => {
                    let deadline = std::time::Instant::now()
                        + std::time::Duration::from_secs(25);
                    let mut buf = [0u8; 4096];
                    let mut got = 0usize;
                    while std::time::Instant::now() < deadline {
                        match f.read(&mut buf) {
                            Ok(0) => std::thread::sleep(std::time::Duration::from_millis(200)),
                            Ok(n) => { got += n; print!("{}", String::from_utf8_lossy(&buf[..n])); }
                            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock =>
                                std::thread::sleep(std::time::Duration::from_millis(200)),
                            Err(e) => { eprintln!("error: read {path}: {e}"); break; }
                        }
                    }
                    println!("\nlog-bytes: {got}");
                    if got > 0 { ExitCode::SUCCESS } else { ExitCode::FAILURE }
                }
                Err(e) => { eprintln!("error: open {path}: {e}"); ExitCode::FAILURE }
            }
        }
        Some("auto-status") => {
            // Machine-readable, GUI polls this. No USB session opened.
            let devs = usbfs::find_download_devices();
            println!("device: {}", if devs.is_empty() { "none" } else { "download-mode" });
            for e in auto::CATALOG {
                let local = auto::prepared_local(e);
                println!("model: {}", e.model);
                println!("name: {}", e.name);
                println!("image: {}", e.image_label);
                println!("stock-firmware: {}", e.stock_firmware);
                println!("prepared: {}", if local.is_some() { "yes" } else { "no" });
                println!("ready: {}", if !devs.is_empty() { "yes" } else { "no" });
            }
            ExitCode::SUCCESS
        }
        Some("auto-flash") | Some("auto-restore") => {
            let restore = args[0] == "auto-restore";
            let entry = &auto::CATALOG[0];
            if !args.iter().any(|a| a == "--yes") {
                println!("plan: {} {} -> BOOT+VBMETA on {} ({})",
                    if restore { "restore stock" } else { "flash" },
                    entry.image_label, entry.name, entry.model);
                println!("stock restore pair verified before any write; dry-run, pass --yes");
                return ExitCode::SUCCESS;
            }
            let prep = match auto::prepare(entry) {
                Ok(p) => p,
                Err(e) => { eprintln!("error: {e}"); return ExitCode::FAILURE; }
            };
            println!("progress: stock restore verified ({})", entry.stock_firmware);
            let (boot_path, vbmeta_path) = if restore {
                (prep.stock_boot.clone(), prep.stock_vbmeta.clone())
            } else { (prep.boot.clone(), prep.vbmeta.clone()) };
            let loaded: Vec<(String, Vec<u8>)> = ["BOOT", "VBMETA"].iter()
                .zip([&boot_path, &vbmeta_path])
                .map(|(part, path)| (part.to_string(),
                    std::fs::read(path).expect("verified image readable")))
                .collect();
            let dev = match open_device(&args) { Ok(d) => d, Err(e) => { eprintln!("error: {e}"); return ExitCode::FAILURE; } };
            let mut loke = loke::Loke::new(dev);
            let run = (|| -> Result<(), String> {
                loke.handshake().map_err(|e| format!("Download Mode handshake (ODIN/LOKE): {e}"))?;
                loke.begin_session().map_err(|e| format!("begin Download Mode session: {e}"))?;
                let raw = loke.download_pit().map_err(|e| format!("download PIT from phone: {e}"))?;
                let pit = pit::parse_pit(&raw).map_err(|e| e.to_string())?;
                auto::pit_compatible(entry, &pit, loaded[0].1.len() as u64)?;
                for (part, data) in &loaded {
                    safety::check_flash(entry.model, part, data.len() as u64, &pit, true, true)
                        .map_err(|e| e.to_string())?;
                }
                let total: u64 = loaded.iter().map(|(_, d)| d.len() as u64).sum();
                loke.set_total_bytes(total).map_err(|e| e.to_string())?;
                let mut sent = 0u64;
                for (part, data) in &loaded {
                    let e = pit.find(part).unwrap().clone();
                    println!("progress: flashing {part}");
                    let base = sent;
                    loke.flash_partition(data, e.binary_type, e.device_type,
                        e.identifier, &mut |done, _t| {
                            println!("progress: {}/{}", base + done as u64, total);
                        }).map_err(|e| e.to_string())?;
                    sent += data.len() as u64;
                }
                loke.end_session_reboot().map_err(|e| e.to_string())?;
                Ok(())
            })();
            match run {
                Ok(()) => { println!("done: {}", if restore { "stock restored, phone rebooting" }
                    else { "SevynOS flashed, phone rebooting" }); ExitCode::SUCCESS }
                Err(e) => { eprintln!("error: {e}"); ExitCode::FAILURE }
            }
        }
        _ => usage(),
    }
}
