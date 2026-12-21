#!/usr/bin/env python3
"""SevynOS ARM A3 — Store per-arch variants + .sevyn install smoke.

Pure-RN .sevyn bundles (Hermes bytecode) are arch-neutral and install
everywhere. Bundles with native code declare `arch` (or a `variants`
list) in the manifest/catalog; the catalog serves the matching
variant under one listing and refuses a mismatched arch — an x86_64
native bundle is never offered to an aarch64 device or vice versa.
"""
import argparse, json, sys, zipfile

ARCHES = ("x86_64", "aarch64")

def select_variant(entry, arch):
    """Return (variant, reason). variant None = refuse with reason."""
    if arch not in ARCHES:
        return None, f"unknown arch {arch!r}"
    variants = entry.get("variants")
    if variants:
        for v in variants:
            if v.get("arch") in (arch, "any", None):
                return v, "matched"
        return None, f"no {arch} variant for {entry.get('id')}"
    declared = entry.get("arch")
    if declared in (None, "any", arch):
        return entry, "arch-neutral" if declared in (None, "any") else "matched"
    return None, f"{entry.get('id')} is {declared}-only, device is {arch}"

def filter_catalog(catalog, arch):
    out, refused = [], []
    for entry in catalog.get("apps", []):
        variant, reason = select_variant(entry, arch)
        if variant is None:
            refused.append({"id": entry.get("id"), "reason": reason})
        else:
            merged = dict(entry); merged.update(variant); merged["arch"] = arch
            merged.pop("variants", None); out.append(merged)
    return {"arch": arch, "apps": out, "refused": refused}

def install_smoke(bundle_path, arch):
    """Validate a .sevyn bundle installs on `arch`: zip, manifest.json
    with id/version, app.hbc present, arch rule satisfied. Does not
    execute bundle code — launch smoke is the host's job in QEMU."""
    try:
        z = zipfile.ZipFile(bundle_path)
    except Exception as e:
        return {"ok": False, "reason": f"not a zip bundle: {e}"}
    names = z.namelist()
    if "manifest.json" not in names:
        return {"ok": False, "reason": "manifest.json missing"}
    if "app.hbc" not in names:
        return {"ok": False, "reason": "app.hbc missing"}
    try:
        manifest = json.loads(z.read("manifest.json"))
    except Exception as e:
        return {"ok": False, "reason": f"manifest unparsable: {e}"}
    if not manifest.get("id") or not manifest.get("version"):
        return {"ok": False, "reason": "manifest needs id + version"}
    variant, reason = select_variant(manifest, arch)
    if variant is None:
        return {"ok": False, "reason": reason}
    return {"ok": True, "id": manifest["id"], "version": manifest["version"],
            "arch": arch, "reason": reason, "files": len(names)}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--arch", required=True, choices=ARCHES)
    ap.add_argument("--catalog", help="catalog.json to filter")
    ap.add_argument("--bundle", help=".sevyn bundle to install-smoke")
    args = ap.parse_args()
    if args.bundle:
        result = install_smoke(args.bundle, args.arch)
        print(json.dumps(result, indent=2))
        return 0 if result["ok"] else 1
    if args.catalog:
        with open(args.catalog) as f:
            print(json.dumps(filter_catalog(json.load(f), args.arch), indent=2))
        return 0
    ap.error("one of --catalog / --bundle required")

if __name__ == "__main__":
    sys.exit(main())
