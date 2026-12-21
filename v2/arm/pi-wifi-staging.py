#!/usr/bin/env python3
"""SevynOS ARM A3 — Pi Wi-Fi staging.

Pi 4/5 Wi-Fi is Broadcom FullMAC (brcmfmac): redistributable
firmware from linux-firmware + wpa_supplicant, same stack as the
x86 image (init starts wpa_supplicant when wlan exists, config at
/data/wifi/wpa_supplicant.conf 0600). This stages the firmware file
list + a credential-free wpa template into a rootfs dir and reports
honestly which firmware files are missing — it never invents
firmware bytes and never writes credentials.
"""
import argparse, hashlib, json, os, shutil, sys

# brcmfmac firmware for Pi 4 (43455) / Pi 5 (43455/43456 family).
FIRMWARE_FILES = [
    "brcm/brcmfmac43455-sdio.bin",
    "brcm/brcmfmac43455-sdio.clm_blob",
    "brcm/brcmfmac43455-sdio.txt",
    "brcm/brcmfmac43456-sdio.bin",
    "brcm/brcmfmac43456-sdio.clm_blob",
    "brcm/brcmfmac43456-sdio.txt",
]
WPA_TEMPLATE = "ctrl_interface=/run/wpa_supplicant\nupdate_config=1\ncountry=US\n"
INIT_SNIPPET = """# SevynOS Pi Wi-Fi (A3): same contract as x86 init.
mkdir -p /data/wifi /run/wpa_supplicant
if [ ! -f /data/wifi/wpa_supplicant.conf ]; then
  printf 'ctrl_interface=/run/wpa_supplicant\\nupdate_config=1\\ncountry=US\\n' > /data/wifi/wpa_supplicant.conf
  chmod 0600 /data/wifi/wpa_supplicant.conf
fi
if [ -e /sys/class/net/wlan0 ]; then
  wpa_supplicant -B -i wlan0 -c /data/wifi/wpa_supplicant.conf
fi
"""

def stage(rootfs, firmware_dir=None):
    staged, missing = {}, []
    for rel in FIRMWARE_FILES:
        src = os.path.join(firmware_dir, rel) if firmware_dir else None
        if src and os.path.isfile(src) and os.path.getsize(src) > 0:
            dst = os.path.join(rootfs, "lib/firmware", rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
            staged[rel] = hashlib.sha256(open(dst, "rb").read()).hexdigest()
        else:
            missing.append(rel)
    wifi_dir = os.path.join(rootfs, "usr/share/sevyn/wifi")
    os.makedirs(wifi_dir, exist_ok=True)
    with open(os.path.join(wifi_dir, "wpa_supplicant.conf.template"), "w") as f:
        f.write(WPA_TEMPLATE)
    with open(os.path.join(wifi_dir, "init-wifi.sh"), "w") as f:
        f.write(INIT_SNIPPET)
    os.chmod(os.path.join(wifi_dir, "init-wifi.sh"), 0o755)
    return {"staged": staged, "missing": missing,
            "wifi_ready": not missing,
            "note": "missing firmware = Wi-Fi honestly unavailable until "
                    "linux-firmware files are staged" if missing else "ok"}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rootfs", required=True)
    ap.add_argument("--firmware-dir", help="linux-firmware checkout root")
    args = ap.parse_args()
    result = stage(args.rootfs, args.firmware_dir)
    print(json.dumps(result, indent=2))
    return 0

if __name__ == "__main__":
    sys.exit(main())
