/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Removable-volume helpers for the File Manager sidebar (ported from
 * the #122 File Explorer: same helpers, same names). The volume list
 * itself comes from `sevyn files volumes` — one tab-separated line
 * per mount: mountPoint, label, removable (0/1), sizeBytes,
 * availableBytes — parsed here by parseVolumesOutput.
 */

export interface VolumeLike {
  readonly mountPoint: string;
  readonly removable?: boolean | undefined;
  readonly label?: string | undefined;
}

/** One volume as reported by `sevyn files volumes`. */
export interface Volume {
  readonly mountPoint: string;
  readonly label: string;
  readonly removable: boolean;
  readonly sizeBytes: number;
  readonly availableBytes: number;
}

/**
 * Parse `sevyn files volumes` output into volumes. Malformed lines
 * (wrong field count, non-numeric sizes) are skipped, never thrown.
 */
export function parseVolumesOutput(out: string): Volume[] {
  const volumes: Volume[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const fields = line.split("\t");
    if (fields.length !== 5) continue;
    const [mountPoint, label, removable, size, avail] = fields as [
      string,
      string,
      string,
      string,
      string,
    ];
    const sizeBytes = Number(size);
    const availableBytes = Number(avail);
    if (
      !mountPoint ||
      !label ||
      !Number.isFinite(sizeBytes) ||
      !Number.isFinite(availableBytes)
    )
      continue;
    volumes.push({
      mountPoint,
      label,
      removable: removable === "1",
      sizeBytes,
      availableBytes,
    });
  }
  return volumes;
}

/**
 * Parse the `sevyn files clipboard` output — moved to the shared
 * renderer layer (`v2/rn/renderer/file-ops.ts`, clipboard fix 3),
 * where the shell's desktop reads the same file clipboard.
 * Re-exported here so Files and its unit test keep their import;
 * new code should import it from file-ops directly.
 */
export { parseClipboardOutput } from "../../rn/renderer/file-ops";

/** True when `path` is the volume's mount point or a folder inside it. */
export function isPathOnVolume(path: string, mountPoint: string): boolean {
  return path === mountPoint || path.startsWith(`${mountPoint}/`);
}

/**
 * Sidebar order: the internal drive (`/`) first, then other
 * non-removable volumes, then removable volumes alphabetically by
 * label. The volume service already lists the internal drive; this
 * only shapes the order for display.
 */
export function sortVolumesForSidebar<T extends VolumeLike>(volumes: readonly T[]): T[] {
  return [...volumes].sort((a, b) => {
    if (a.mountPoint === "/") return -1;
    if (b.mountPoint === "/") return 1;
    const aInternal = a.removable === false;
    const bInternal = b.removable === false;
    if (aInternal !== bInternal) return aInternal ? -1 : 1;
    return (a.label ?? a.mountPoint).localeCompare(b.label ?? b.mountPoint);
  });
}

/**
 * Detect unplug-during-browse: returns the mount point the user is browsing
 * when that device is no longer in the volume list (unplugged without
 * eject), or undefined when everything is fine.
 *
 * `seenMountPoints` accumulates every mount point the volume service has
 * ever reported, so a device that vanishes between polls is still
 * recognized even though the current list no longer contains it.
 */
export function detectUnpluggedBrowsePath(
  currentPath: string,
  seenMountPoints: ReadonlySet<string>,
  volumes: readonly VolumeLike[],
): string | undefined {
  if (currentPath === "/") return undefined;
  for (const mountPoint of seenMountPoints) {
    if (!isPathOnVolume(currentPath, mountPoint)) continue;
    const stillMounted = volumes.some((volume) => volume.mountPoint === mountPoint);
    if (!stillMounted) return mountPoint;
  }
  return undefined;
}

/**
 * Human-readable "X free of Y" capacity line for a volume.
 * Volumes that report no size info (0/0) show "Size unknown" instead of
 * a misleading "0 B free of 0 B".
 */
export function formatVolumeCapacity(
  sizeBytes: number,
  availableBytes: number,
  formatBytes: (bytes: number) => string,
): string {
  if (sizeBytes <= 0 && availableBytes <= 0) return "Size unknown";
  return `${formatBytes(availableBytes)} free of ${formatBytes(sizeBytes)}`;
}

/** Short human-readable byte count (B, KB, MB, GB), one decimal at most. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = Math.round(value * 10) / 10;
  return `${String(rounded)} ${units[unit] as string}`;
}

/**
 * System mounts the Devices sidebar must never offer as browsable /
 * ejectable volumes: the ESP and boot partitions. The CLI filters
 * these at the source (collect_volumes in sevyn.c); this is the
 * app-side half so an older CLI's listing cannot expose them either.
 * Mountd mounts removable sticks under /media/<label>, so a stick
 * whose label is an ESP name (a Windows ESP on a second disk, say)
 * is a system partition wearing a volume's clothes.
 */
const SYSTEM_MOUNT_POINTS = new Set(["/esp", "/efi", "/boot", "/boot/efi"]);
const SYSTEM_MOUNT_LABELS = new Set(["esp", "efi", "sevynesp", "boot"]);

export function isSystemMount(mountPoint: string): boolean {
  if (SYSTEM_MOUNT_POINTS.has(mountPoint)) return true;
  if (mountPoint.startsWith("/boot/") || mountPoint.startsWith("/efi/")) return true;
  const base = mountPoint.slice(mountPoint.lastIndexOf("/") + 1).toLowerCase();
  return mountPoint.startsWith("/media/") && SYSTEM_MOUNT_LABELS.has(base);
}

/**
 * Shape a raw `sevyn files volumes` listing for the sidebar: drop
 * system mounts (ESP/boot), and never mark the running system's
 * own mounts removable — booting from a USB stick makes / and
 * /data sit on a removable device, but ejecting either is never
 * on offer.
 */
export function volumesForSidebar(volumes: readonly Volume[]): Volume[] {
  return volumes
    .filter((v) => !isSystemMount(v.mountPoint))
    .map((v) =>
      v.mountPoint === "/" || v.mountPoint === "/data" ? { ...v, removable: false } : v,
    );
}
