/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Store download flow (pure + injectable exec, the app-install.ts
 * pattern): resolve a catalog bundle/icon path against the catalog
 * origin, download it with `sevyn net download`, verify it with
 * `sevyn app verify`, and hand the verified path to the caller's
 * install dialog. No React, no Sevyn import here — the unit test
 * drives it with fake execs.
 *
 * The download verb streams to a file (a binary bundle never fits
 * the 64 KB exec bridge), writes to a temp name in the same
 * directory and renames into place only on success; stdout carries
 * only the receipt ("ok bytes=<n> sha256=<hex> path=<path>").
 * Verification stays with the loader: `sevyn app verify` runs the
 * manifest check, the bundleHash check, and the signature policy,
 * so the receipt sha256 is diagnostic only, never the trust anchor.
 *
 * Icons use the same verb: a catalog icon downloads to the icon
 * cache and the tile renders it from the local path — the host
 * painter decodes PNGs from disk, so a cached icon paints exactly
 * like a staged one. A failed icon download keeps the monogram
 * fallback; icons are decorative and never block the listing.
 */

import {
  verifyBundle,
  quoteShellArg,
  type CliExec,
  type VerifyInfo,
} from "../../rn/renderer/app-install";

/** Async exec, the runCliAsync shape (M9 wifi-scan precedent). */
export type AsyncCliExec = (cmdline: string) => Promise<{ code: number; out: string }>;

/** Where downloaded bundles land (sevyn.c creates the dir on first use). */
export const STORE_DOWNLOADS_DIR = "/data/store-downloads";

/** Where downloaded catalog icons are cached across launches. */
export const ICON_CACHE_DIR = "/data/store-icons";

/** The on-disk path a downloaded bundle is written to. */
export function downloadPath(appId: string): string {
  return STORE_DOWNLOADS_DIR + "/" + appId + ".sevyn";
}

/** The on-disk path a cached catalog icon is written to. */
export function iconCachePath(appId: string): string {
  return ICON_CACHE_DIR + "/" + appId + ".png";
}

/**
 * App ids are registry directory names (appd's rule): alnum, `-`,
 * `_`. A catalog id outside that set must never reach a command
 * line or a file path — a hostile catalog could otherwise inject
 * CLI metacharacters through the id.
 */
export function isSafeAppId(appId: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(appId);
}

/** The scheme + host of a catalog URL ("https://store.sevynOS.org"). */
export function catalogOrigin(catalogUrl: string): string {
  const schemeEnd = catalogUrl.indexOf("://");
  const hostStart = schemeEnd < 0 ? 0 : schemeEnd + 3;
  const slash = catalogUrl.indexOf("/", hostStart);
  return slash < 0 ? catalogUrl : catalogUrl.slice(0, slash);
}

/**
 * Resolve a catalog path against the catalog origin: an absolute
 * http(s) URL passes through, a "/..." path takes the origin, a
 * bare relative path is treated as origin-relative. An empty path
 * resolves to "" — the caller treats that as not downloadable.
 */
export function resolveCatalogUrl(catalogUrl: string, path: string): string {
  if (path === "") return "";
  if (path.startsWith("http://") || path.startsWith("https://")) return path;
  const origin = catalogOrigin(catalogUrl);
  if (path.startsWith("/")) return origin + path;
  return origin + "/" + path;
}

/** The download command for a URL and destination (both quoted). */
export function downloadCommand(url: string, outPath: string): string {
  return (
    "sevyn net download --method GET " +
    quoteShellArg(url) +
    " --out " +
    quoteShellArg(outPath)
  );
}

export interface DownloadReceipt {
  readonly bytes: number;
  readonly sha256: string;
  readonly path: string;
}

export type DownloadReceiptResult =
  { ok: true; receipt: DownloadReceipt } | { ok: false; error: string };

/**
 * Parse a `sevyn net download` receipt ("ok bytes=<n>
 * sha256=<hex> path=<path>"). Anything else is a failure — the
 * caller shows it instead of offering Install.
 */
export function parseDownloadReceipt(out: string): DownloadReceiptResult {
  const line = out.trim();
  const m = line.match(/^ok bytes=(\d+) sha256=([0-9a-f]{64}) path=(.+)$/);
  if (m === null)
    return { ok: false, error: "unexpected output from sevyn net download" };
  return {
    ok: true,
    receipt: {
      bytes: parseInt(m[1], 10),
      sha256: m[2],
      path: m[3],
    },
  };
}

/** The ids with a cached icon, from `sevyn files list` (empty when the cache dir is missing). */
export function readCachedIconIds(exec: CliExec): Set<string> {
  try {
    const { code, out } = exec("sevyn files list " + ICON_CACHE_DIR);
    if (code !== 0) return new Set();
    const ids = new Set<string>();
    for (const line of out.split("\n")) {
      if (!line.startsWith("f ")) continue;
      const name = line.slice(2);
      if (name.endsWith(".png")) ids.add(name.slice(0, -".png".length));
    }
    return ids;
  } catch {
    return new Set();
  }
}

export interface DownloadApp {
  readonly id: string;
  readonly name: string;
  readonly bundle: string;
}

/** Where an Install/Update/Get action gets its bundle from. */
export type InstallSource = "download" | "pristine" | "unavailable";

/**
 * Decide the bundle source for an install action. A non-empty
 * catalog bundle ALWAYS downloads: the catalog is the newest
 * published build, while the pristine bundle is whatever shipped
 * in the image — preferring pristine (the old rule) reinstalled
 * the image-age build forever, so stock apps like Music and Calls
 * never actually took a Store update. The pristine bundle is only
 * the fallback for a catalog entry with no bundle to fetch
 * (offline reinstall of a stock app); with neither, the app is
 * genuinely unavailable.
 */
export function installSource(
  app: { readonly bundle: string },
  hasPristine: boolean,
): InstallSource {
  if (app.bundle !== "") return "download";
  if (hasPristine) return "pristine";
  return "unavailable";
}

/** Dotted-version compare: >0 when a is newer, <0 when older, 0 when equal. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = parseInt(pa[i] ?? "0", 10);
    const nb = parseInt(pb[i] ?? "0", 10);
    const va = Number.isNaN(na) ? 0 : na;
    const vb = Number.isNaN(nb) ? 0 : nb;
    if (va !== vb) return va - vb;
  }
  return 0;
}

/**
 * Build-aware update check: (version, build) lexicographic. A
 * build-only republish (same version, higher build — the Tokrah
 * 1.0.3 builds 16->22 trap) IS an update. Missing build counts as
 * 0 on both sides, so an old installed bundle with no build field
 * still sees a catalog build>0 as an update (the bootstrap path),
 * and a catalog entry with no build never spuriously updates.
 */
export function updateAvailable(
  catalog: { readonly version: string; readonly build?: number },
  installed: { readonly version: string; readonly build?: number } | undefined,
): boolean {
  if (installed === undefined) return false;
  const byVersion = compareVersions(catalog.version, installed.version);
  if (byVersion !== 0) return byVersion > 0;
  return (catalog.build ?? 0) > (installed.build ?? 0);
}

export type DownloadResult =
  { ok: true; path: string; info: VerifyInfo } | { ok: false; error: string };

/**
 * Download a catalog app's bundle and verify it. On success the
 * caller opens its install dialog with the returned path and info
 * — the same dialog the pristine flow uses, so the signature and
 * permissions shown are what `sevyn app verify` reported for the
 * actual downloaded bundle. On any failure the caller shows the
 * error and offers nothing.
 */
export async function downloadAndVerify(
  execAsync: AsyncCliExec,
  execSync: CliExec,
  catalogUrl: string,
  app: DownloadApp,
): Promise<DownloadResult> {
  if (!isSafeAppId(app.id))
    return { ok: false, error: "the store catalog has an unsafe app id" };
  if (app.bundle === "")
    return { ok: false, error: app.name + " has no downloadable bundle." };
  const url = resolveCatalogUrl(catalogUrl, app.bundle);
  const path = downloadPath(app.id);
  const downloaded = await execAsync(downloadCommand(url, path));
  if (downloaded.code !== 0) {
    const detail = downloaded.out.trim();
    return {
      ok: false,
      error: detail === "" ? "Could not download " + app.name + "." : detail,
    };
  }
  const receipt = parseDownloadReceipt(downloaded.out);
  if (!receipt.ok) return { ok: false, error: receipt.error };
  if (receipt.receipt.path !== path)
    return {
      ok: false,
      error: "The download landed in an unexpected place.",
    };
  const verified = verifyBundle(execSync, path);
  if (!verified.ok) return { ok: false, error: verified.error };
  if (verified.id !== app.id)
    return {
      ok: false,
      error: "The downloaded bundle is " + verified.name + ", not " + app.name + ".",
    };
  return { ok: true, path, info: verified };
}
