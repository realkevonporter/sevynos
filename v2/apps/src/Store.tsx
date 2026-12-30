// SevynOS v2 — P7 App Store (on-device).
//
// The browse + discovery layer on top of the existing install path —
// NOT a new install mechanism. The catalog comes from the hosted
// feed (see CATALOG_URL); Install reuses the exact Files flow
// (verifyBundle -> confirm dialog -> installBundle, from
// ../../rn/renderer/app-install), which runs `sevyn app verify` /
// `sevyn app install` through appd. Installed state comes from
// Sevyn.listApps() (appd LIST, the same source as the dock), and
// Uninstall runs the `sevyn app uninstall` CLI forwarder (sevyn.c).
// The Store is FREE and open — trust by badge, not gate: every app
// page shows its signature state honestly (trusted / self-signed /
// none), and the badge shows what the catalog claims while the
// install dialog shows what `sevyn app verify` reports for the
// actual bundle (the dialog is authoritative at install time).
//
// Catalog fetch: `sevyn net fetch` speaks HTTPS (TLS transport,
// 2026-12-06: OpenSSL, staged CA bundle + hostname verification,
// fail-closed), so the on-device fetch uses the https form of the
// catalog URL. The fetch follows redirects (<= 5, no https->http
// downgrade) and decodes chunked bodies; a body over the 64 KB
// exec-bridge cap fails loudly instead of truncating into a
// half-parsed catalog. A fetch failure lands in the honest
// "couldn't reach the store" state below — never a faked catalog,
// never silently stale data.
//
// The Web apps tab is the curated PWA catalog (Office / YouTube /
// Facebook / Instagram / WhatsApp / X) from sevyn-webd — honest
// web-app labelling, Add to Dock via the Browser's two-step
// install, uninstall through the same dialog as catalog apps.
// See parsePwaCatalogReply below.
//
// Bundle source (installSource in store-download.ts): whenever
// the catalog entry carries a bundle, Update and Get download it
// — the catalog is the newest published build. The pristine
// bundle (/usr/share/sevyn/pristine/<id>.sevyn) is only the
// fallback for a catalog entry with no bundle to fetch.
// Preferring pristine (the old rule) reinstalled the image-age
// build forever, so stock apps never took a Store update. A
// download resolves the bundle path against the catalog origin
// and `sevyn net download` streams it to /data/store-downloads,
// then the same verify -> install flow runs on the downloaded
// file (store-download.ts). Catalog icons for non-stock apps
// download the same way into /data/store-icons and paint from
// the cached file; a failed icon keeps the monogram fallback.
// Update is the same verify -> install flow (the loader's
// install replaces an installed app).

import * as React from "react";
import { View, Text, Image, Pressable, ScrollView, TextInput } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { resolveAccent, selectionTint, typeStyle, useTheme } from "./theme";
import { runCli, runCliAsync } from "./cli";
import { quoteCliArg } from "./files-meta";
import type { PwaCatalogApp } from "./browser/webd";

export type { PwaCatalogApp };
import { appIconHeroPath, appIconSmallPath, isStockAppIcon } from "./icons";
import { VectorIcon } from "./vector-icon";
import {
  installBundle,
  verifyBundle,
  type VerifyInfo,
} from "../../rn/renderer/app-install";
import {
  downloadAndVerify,
  downloadCommand,
  installSource,
  updateAvailable as catalogUpdateAvailable,
  readCachedIconIds,
  resolveCatalogUrl,
  iconCachePath,
  isSafeAppId,
} from "./store-download";

// The hosted catalog (P8 serves it). https: `sevyn net fetch`
// speaks TLS now (see the header), and the store forces HTTPS
// (plain http 301s to https).
export const CATALOG_URL = "https://api.sevynos.org/store/catalog.json";
export const CATALOG_FALLBACK_URL = "https://store.sevynos.org/catalog.json";
export const ICON_ORIGIN_URL = "https://store.sevynos.org/catalog.json";

// The stock bundles staged in the image (make-bundles.py). Only
// the empty-catalog-bundle fallback installs from pristine.
export const PRISTINE_DIR = "/usr/share/sevyn/pristine";

export type CatalogSignature = "trusted" | "self-signed" | "none";
export const SHELL_SLOTS = ["dock","top-bar","launcher","control-center","notification-center","desktop-widget"] as const;
export type ShellSlot = (typeof SHELL_SLOTS)[number];
export const SHELL_SLOT_LABELS: Record<ShellSlot,string> = {dock:"Dock","top-bar":"Top Bar",launcher:"Launcher","control-center":"Control Center","notification-center":"Notification Center","desktop-widget":"Desktop Widgets"};

export interface CatalogApp {
  id: string;
  name: string;
  version: string;
  /** Monotonic republish counter within a version; 0 when absent. */
  build: number;
  description: string;
  category: string;
  icon: string;
  permissions: string[];
  signature: CatalogSignature;
  bundle: string;
  featured: boolean;
  publisherType: "company" | "individual" | "official";
  publisherId: string;
  publisherName: string;
  sizeBytes: number;
  publishedAt: string;
  kind: "app" | "shell-component";
  slot: ShellSlot | null;
}

export interface Catalog {
  version: number;
  updated: string;
  apps: CatalogApp[];
}

type CatalogResult = { ok: true; catalog: Catalog } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  if (value.some((v) => typeof v !== "string")) return null;
  return value as string[];
}

/**
 * Validate the catalog shape strictly: a wrong shape is an error,
 * never a half-rendered store. Unknown extra fields are ignored;
 * a missing/invalid required field fails the whole catalog.
 */
export function parseCatalog(text: string): CatalogResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: "the store catalog is not valid JSON",
    };
  }
  if (!isRecord(parsed))
    return { ok: false, error: "the store catalog is not an object" };
  if (typeof parsed.version !== "number")
    return { ok: false, error: "the store catalog has no version" };
  const updated = asString(parsed.updated);
  if (updated === null)
    return { ok: false, error: "the store catalog has no updated date" };
  if (!Array.isArray(parsed.apps))
    return { ok: false, error: "the store catalog has no app list" };
  const apps: CatalogApp[] = [];
  for (const entry of parsed.apps) {
    if (!isRecord(entry))
      return { ok: false, error: "the store catalog has a bad app entry" };
    const id = asString(entry.id);
    const name = asString(entry.name);
    const version = asString(entry.version);
    const build =
      typeof entry.build === "number" && Number.isInteger(entry.build) && entry.build >= 0
        ? entry.build
        : 0;
    const description = asString(entry.description);
    const category = asString(entry.category);
    const icon = asString(entry.icon);
    const bundle = asString(entry.bundle);
    const permissions = asStringArray(entry.permissions);
    const signature = asString(entry.signature);
    const kind = entry.kind === undefined ? "app" : asString(entry.kind);
    const slotRaw = entry.slot === undefined ? null : asString(entry.slot);
    const slot = slotRaw !== null && (SHELL_SLOTS as readonly string[]).includes(slotRaw) ? (slotRaw as ShellSlot) : null;
    if (
      id === null ||
      id === "" ||
      name === null ||
      name === "" ||
      version === null ||
      version === "" ||
      description === null ||
      category === null ||
      category === "" ||
      icon === null ||
      bundle === null ||
      permissions === null ||
      (signature !== "trusted" && signature !== "self-signed" && signature !== "none") ||
      (kind !== "app" && kind !== "shell-component") ||
      (kind === "shell-component" && slot === null) ||
      (kind === "app" && slotRaw !== null)
    ) {
      return { ok: false, error: "the store catalog has a bad app entry" };
    }
    apps.push({
      id,
      name,
      version,
      build,
      description,
      category: kind === "shell-component" ? "Shell Components" : category,
      icon,
      permissions,
      signature,
      bundle,
      featured: entry.featured === true,
      publisherType:
        entry.publisherType === "company" || entry.publisherType === "individual"
          ? entry.publisherType
          : "official",
      publisherId: asString(entry.publisherId) ?? "sevynos",
      publisherName: asString(entry.publisherName) ?? "SevynOS",
      sizeBytes:
        typeof entry.sizeBytes === "number" && entry.sizeBytes >= 0 ? entry.sizeBytes : 0,
      publishedAt: asString(entry.publishedAt) ?? "",
      kind: kind as "app" | "shell-component",
      slot,
    });
  }
  return { ok: true, catalog: { version: parsed.version, updated, apps } };
}

/**
 * Parse a `sevyn net fetch` reply ("<status>\n<headers-json>\n<body>")
 * into the catalog. Any transport failure, non-200 status, or bad
 * JSON is a failure the UI reports honestly — never a fallback
 * catalog.
 */
export function parseFetchReply(code: number, out: string): CatalogResult {
  if (code !== 0) {
    const detail = out.trim();
    return {
      ok: false,
      error: detail === "" ? "couldn't reach the store" : detail,
    };
  }
  const firstNl = out.indexOf("\n");
  if (firstNl < 0) return { ok: false, error: "couldn't reach the store" };
  const status = parseInt(out.slice(0, firstNl), 10);
  if (Number.isNaN(status) || status !== 200) {
    return {
      ok: false,
      error:
        "the store answered " +
        (Number.isNaN(status) ? "without a status" : "HTTP " + status),
    };
  }
  const secondNl = out.indexOf("\n", firstNl + 1);
  if (secondNl < 0) return { ok: false, error: "couldn't reach the store" };
  return parseCatalog(out.slice(secondNl + 1));
}

// --- Curated web apps (PWA catalog) --------------------------------
//
// The major-app strategy: Office / YouTube / Facebook / Instagram /
// WhatsApp / X as honest web apps, served by sevyn-webd
// (`sevyn web pwa-catalog`) rather than the hosted catalog — the
// list is on-device, so the section works even when the store
// catalog can't be reached. Entries are labelled web apps
// everywhere (badge + copy): each runs in its own window from its
// site, updates straight from the site, signs in on the site
// itself (SevynOS never handles the password), and removes like
// other apps. Install is the Browser's Add to Dock two-step:
// webd packages the bundle (`pwa-catalog-install`), appd installs
// it (`sevyn app install`). A silent daemon is an honest
// "unavailable" note — never a faked list.

export type PwaCatalogResult =
  | { ok: true; apps: PwaCatalogApp[] }
  | { ok: false; error: string };

function daemonError(out: string, fallback: string): string {
  try {
    const parsed: unknown = JSON.parse(out);
    if (isRecord(parsed) && typeof parsed.error === "string" && parsed.error !== "")
      return parsed.error;
  } catch {}
  const detail = out.trim();
  return detail === "" ? fallback : detail;
}

/**
 * Parse a `sevyn web pwa-catalog` reply. Only entries the daemon
 * marks `webApp: true` render — the section never presents
 * anything as a web app (or as native) on its own say-so. A bad
 * entry fails the section honestly, like parseCatalog.
 */
export function parsePwaCatalogReply(code: number, out: string): PwaCatalogResult {
  if (code !== 0)
    return { ok: false, error: daemonError(out, "web apps are unavailable") };
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return { ok: false, error: "the web app catalog is not valid JSON" };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.apps))
    return { ok: false, error: "the web app catalog has no app list" };
  const apps: PwaCatalogApp[] = [];
  for (const entry of parsed.apps) {
    if (!isRecord(entry))
      return { ok: false, error: "the web app catalog has a bad app entry" };
    if (entry.webApp !== true) continue;
    const key = asString(entry.key);
    const id = asString(entry.id);
    const name = asString(entry.name);
    const host = asString(entry.host);
    if (!key || !id || !name || !host)
      return { ok: false, error: "the web app catalog has a bad app entry" };
    apps.push({
      key,
      id,
      name,
      description: asString(entry.description) ?? "",
      category: asString(entry.category) ?? "Web",
      startUrl: asString(entry.startUrl) ?? "",
      host,
      color: asString(entry.color) ?? "#6b7280",
      glyph: asString(entry.glyph) ?? name.slice(0, 1),
      display: asString(entry.display) ?? "standalone",
      webApp: true,
    });
  }
  return { ok: true, apps };
}

/** Step 1 of a catalog install: webd packages the site's bundle. */
export function pwaCatalogInstallCommand(key: string): string {
  return "sevyn web pwa-catalog-install " + quoteCliArg(key);
}

export type PwaBundleResult =
  | { ok: true; bundle: { id: string; name: string; path: string } }
  | { ok: false; error: string };

/** Parse a `sevyn web pwa-catalog-install` reply. */
export function parsePwaBundleReply(code: number, out: string): PwaBundleResult {
  if (code !== 0)
    return { ok: false, error: daemonError(out, "could not prepare the web app") };
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return { ok: false, error: "the browser daemon sent a bad reply" };
  }
  if (!isRecord(parsed) || !isRecord(parsed.bundle))
    return { ok: false, error: daemonError(out, "could not prepare the web app") };
  const id = asString(parsed.bundle.id);
  const name = asString(parsed.bundle.name);
  const path = asString(parsed.bundle.path);
  if (!id || !name || !path)
    return { ok: false, error: "the browser daemon sent a bad reply" };
  return { ok: true, bundle: { id, name, path } };
}

/** Step 2: appd installs the packaged bundle (dock updates live). */
export function pwaAppInstallCommand(path: string): string {
  return "sevyn app install " + quoteCliArg(path);
}

export { compareVersions } from "./store-download";

/** The pristine bundle path for a stock app id. */
export function pristinePath(appId: string): string {
  return PRISTINE_DIR + "/" + appId + ".sevyn";
}

export function developerName(app: CatalogApp): string {
  return app.publisherName || "SevynOS";
}
export function developerKind(app: CatalogApp): string {
  return app.publisherType === "company"
    ? "Company"
    : app.publisherType === "individual"
      ? "Individual developer"
      : "Official publisher";
}
export function isVerifiedDeveloper(app: CatalogApp): boolean {
  return (
    app.signature === "trusted" ||
    app.publisherType === "official" ||
    (app.publisherType === "company" && app.publisherId === "sevynos")
  );
}
export function formatSize(bytes: number): string {
  if (bytes <= 0) return "";
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

/** The ids with a bundle in pristine, from `sevyn files list`. */
function readPristineIds(): Set<string> {
  try {
    const { code, out } = runCli("sevyn files list " + PRISTINE_DIR);
    if (code !== 0) return new Set();
    const ids = new Set<string>();
    for (const line of out.split("\n")) {
      if (!line.startsWith("f ")) continue;
      const name = line.slice(2);
      if (name.endsWith(".sevyn")) ids.add(name.slice(0, -".sevyn".length));
    }
    return ids;
  } catch (e) {
    Sevyn.log(
      "STORE pristine list failed: " + (e instanceof Error ? e.message : String(e)),
    );
    return new Set();
  }
}

/** The installed apps, from appd LIST (the dock's source). */
function readInstalled(): Map<string, SevynAppInfo> {
  try {
    const map = new Map<string, SevynAppInfo>();
    for (const app of Sevyn.listApps() || []) map.set(app.id, app);
    return map;
  } catch (e) {
    Sevyn.log("STORE listApps failed: " + (e instanceof Error ? e.message : String(e)));
    return new Map();
  }
}

type Tab = "featured" | "browse" | "web" | "shell";

const CATEGORY_ALL = "All";
const CATEGORY_INSTALLED = "Installed";

export function Store(): React.ReactElement {
  const { mode, colors, accent, accentFill } = useTheme();
  const accentOnFill = resolveAccent(accent, mode).onFill;
  const danger =
    mode === "dark" ? tokens.color.danger.textDark : tokens.color.danger.textLight;

  const [catalog, setCatalog] = React.useState<Catalog | null>(null);
  const [catalogError, setCatalogError] = React.useState<string | null>(null);
  const [loadingCatalog, setLoadingCatalog] = React.useState<boolean>(true);
  // Mounted while the window lives: the catalog fetch is async and
  // must not setState after the window closes (the Files timer
  // pattern's stopped flag, as a ref so Refresh can reuse it).
  const mountedRef = React.useRef<boolean>(true);
  const [installed, setInstalled] = React.useState<Map<string, SevynAppInfo>>(() =>
    readInstalled(),
  );
  const [pristine, setPristine] = React.useState<Set<string>>(() => readPristineIds());
  const [tab, setTab] = React.useState<Tab>("featured");
  const [query, setQuery] = React.useState<string>("");
  const [category, setCategory] = React.useState<string>(CATEGORY_ALL);
  const [slotFilter, setSlotFilter] = React.useState<string>("all");
  const [sort, setSort] = React.useState<string>("featured");
  const [catalogSource, setCatalogSource] = React.useState<string>(CATALOG_URL);
  const [selected, setSelected] = React.useState<CatalogApp | null>(null);
  const [installDialog, setInstallDialog] = React.useState<{
    path: string;
    info: VerifyInfo;
    app: CatalogApp | null;
  } | null>(null);
  // Catalog apps and web apps share the uninstall confirm: both
  // are just an id + name to `sevyn app uninstall`.
  const [uninstallDialog, setUninstallDialog] = React.useState<{
    id: string;
    name: string;
    slot?: ShellSlot | null;
  } | null>(null);
  // Curated web apps from sevyn-webd (see parsePwaCatalogReply):
  // null until the first fetch lands; an error keeps the honest
  // unavailable note in the Web apps tab.
  const [webApps, setWebApps] = React.useState<PwaCatalogApp[] | null>(null);
  const [webAppsError, setWebAppsError] = React.useState<string | null>(null);
  const [loadingWebApps, setLoadingWebApps] = React.useState<boolean>(true);
  // The catalog key whose web app is installing, or null.
  const [webBusy, setWebBusy] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // The app id whose bundle is downloading, or null. One download
  // at a time: the button shows Downloading… until the download
  // resolves into the install dialog or an error.
  const [downloading, setDownloading] = React.useState<string | null>(null);
  // Cached catalog icons (app id -> local file path), from the icon
  // cache dir at mount plus downloads that finish while the window
  // lives. A catalog app with no cached icon renders the monogram.
  const [iconPaths, setIconPaths] = React.useState<Map<string, string>>(() => {
    const paths = new Map<string, string>();
    for (const id of readCachedIconIds(runCli)) paths.set(id, iconCachePath(id));
    return paths;
  });

  // The catalog fetch, async: a network round-trip must not freeze
  // the UI (runCliAsync, the M9 wifi-scan precedent). The mounted
  // guard is the Files timer pattern's stopped flag, as a ref — no
  // setInterval exists in the app runtime, and this is a single
  // fetch, not a poll.
  const fetchCatalog = React.useCallback(async (): Promise<void> => {
    setLoadingCatalog(true);
    setCatalogError(null);
    try {
      let source = CATALOG_URL;
      let reply = await runCliAsync("sevyn net fetch --method GET " + CATALOG_URL);
      let result = parseFetchReply(reply.code, reply.out);
      if (!result.ok) {
        source = CATALOG_FALLBACK_URL;
        reply = await runCliAsync("sevyn net fetch --method GET " + CATALOG_FALLBACK_URL);
        result = parseFetchReply(reply.code, reply.out);
      }
      if (!mountedRef.current) return;
      setCatalogSource(source);
      if (result.ok) {
        setCatalog(result.catalog);
        setCatalogError(null);
        void fetchMissingIcons(result.catalog);
      } else {
        setCatalog(null);
        setCatalogError(result.error);
      }
    } catch (e) {
      if (!mountedRef.current) return;
      setCatalog(null);
      setCatalogError(
        "couldn't reach the store (" + (e instanceof Error ? e.message : String(e)) + ")",
      );
    } finally {
      if (mountedRef.current) setLoadingCatalog(false);
    }
  }, []);

  // The web-app catalog is a local daemon verb, independent of
  // the hosted catalog fetch: the Web apps tab works offline, and
  // a silent daemon lands in the honest unavailable state.
  const fetchWebApps = React.useCallback(async (): Promise<void> => {
    setLoadingWebApps(true);
    try {
      const reply = await runCliAsync("sevyn web pwa-catalog");
      if (!mountedRef.current) return;
      const result = parsePwaCatalogReply(reply.code, reply.out);
      if (result.ok) {
        setWebApps(result.apps);
        setWebAppsError(null);
      } else {
        setWebApps(null);
        setWebAppsError(result.error);
      }
    } catch (e) {
      if (!mountedRef.current) return;
      setWebApps(null);
      setWebAppsError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mountedRef.current) setLoadingWebApps(false);
    }
  }, []);

  React.useEffect(() => {
    mountedRef.current = true;
    void fetchCatalog();
    void fetchWebApps();
    return () => {
      mountedRef.current = false;
    };
    // Fetch once on mount; Refresh re-runs it on demand.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function refreshInstalled(): void {
    setInstalled(readInstalled());
    setPristine(readPristineIds());
  }

  function refreshCatalog(): void {
    setSelected(null);
    setError(null);
    setStatus(null);
    void fetchCatalog();
    void fetchWebApps();
    refreshInstalled();
  }

  function installedFor(app: CatalogApp): SevynAppInfo | undefined {
    return installed.get(app.id);
  }

  function updateAvailable(app: CatalogApp): boolean {
    return catalogUpdateAvailable(app, installedFor(app));
  }

  // Install from pristine (the Files flow, unchanged) — only the
  // fallback for a catalog entry with no bundle to download (see
  // installSource): verify the pristine bundle first — a failed
  // verify says so and offers nothing; a verified bundle opens
  // the confirm dialog, and Install runs only from there. Only
  // called when the pristine bundle is on the device (see
  // actionFor); the guard stays as a safety net.
  function startInstall(app: CatalogApp): void {
    setError(null);
    if (!pristine.has(app.id)) {
      // Unreachable through the UI (actionFor only calls this when
      // the bundle is in pristine); the bundle vanished between
      // render and tap — a retry re-reads pristine.
      setError(app.name + " is no longer on this device — try again.");
      return;
    }
    const path = pristinePath(app.id);
    const result = verifyBundle(runCli, path);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setInstallDialog({ path, info: result, app });
  }

  // Download (the catalog-bundle path): resolve the catalog bundle
  // against the catalog origin, stream it to /data/store-downloads,
  // verify it with `sevyn app verify`, and open the same install
  // dialog the pristine flow uses — the signature and permissions
  // shown are what verify reported for the downloaded bundle. Any
  // failure says so and offers nothing; the downloaded file stays
  // in place for a retry (the verb is atomic, so a failed fetch
  // never leaves a partial bundle behind).
  async function startDownload(app: CatalogApp): Promise<void> {
    if (downloading !== null) return;
    setError(null);
    setStatus("Downloading " + app.name + "…");
    setDownloading(app.id);
    try {
      const result = await downloadAndVerify(runCliAsync, runCli, catalogSource, app);
      if (!mountedRef.current) return;
      if (!result.ok) {
        setStatus(null);
        setError(result.error);
        return;
      }
      setStatus(null);
      setInstallDialog({ path: result.path, info: result.info, app });
    } catch (e) {
      if (!mountedRef.current) return;
      setStatus(null);
      setError("Could not download " + app.name + ".");
      Sevyn.log("STORE download failed: " + (e instanceof Error ? e.message : String(e)));
    } finally {
      if (mountedRef.current) setDownloading(null);
    }
  }

  // Download the catalog icons the cache is missing, one at a
  // time, in the background: stock apps already have staged icons
  // and never hit the network. A failed icon download keeps the
  // monogram — icons are decorative, so failures log and move on
  // instead of surfacing an error for the whole listing. The
  // cache is re-read on every catalog fetch, so a Refresh picks
  // up icons cached by an earlier run without re-downloading.
  async function fetchMissingIcons(catalog: Catalog): Promise<void> {
    const cached = readCachedIconIds(runCli);
    for (const app of catalog.apps) {
      if (isStockAppIcon(app.id)) continue;
      if (cached.has(app.id) || iconPaths.has(app.id)) continue;
      if (!isSafeAppId(app.id)) continue;
      const url = resolveCatalogUrl(ICON_ORIGIN_URL, app.icon);
      if (url === "") continue;
      const path = iconCachePath(app.id);
      try {
        const { code } = await runCliAsync(downloadCommand(url, path));
        if (!mountedRef.current) return;
        if (code !== 0) {
          Sevyn.log("STORE icon download failed for " + app.id);
          continue;
        }
        setIconPaths((prev) => {
          const next = new Map(prev);
          next.set(app.id, path);
          return next;
        });
      } catch (e) {
        if (!mountedRef.current) return;
        Sevyn.log(
          "STORE icon download failed for " +
            app.id +
            ": " +
            (e instanceof Error ? e.message : String(e)),
        );
      }
    }
  }

  function confirmInstall(): void {
    if (!installDialog) return;
    const { path, info, app } = installDialog;
    const result = installBundle(runCli, path, info.id);
    setInstallDialog(null);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    if (app !== null && app.kind === "shell-component" && app.slot !== null) {
      const en = runCli("sevyn shell component enable " + app.slot + " " + quoteCliArg(info.id));
      if (en.code !== 0) {
        setError("Installed " + info.name + ", but enabling failed — stock " + SHELL_SLOT_LABELS[app.slot] + " kept. " + en.out.trim());
      } else {
        setStatus("Installed and enabled " + info.name + " (" + SHELL_SLOT_LABELS[app.slot] + "). Stock fallback stays if it fails to launch.");
      }
    } else setStatus("Installed " + info.name);
    Sevyn.log("STORE installed " + info.id);
    refreshInstalled();
  }

  function confirmUninstall(): void {
    if (!uninstallDialog) return;
    const app = uninstallDialog;
    setUninstallDialog(null);
    setError(null);
    if (app.slot) runCli("sevyn shell component disable " + app.slot);
    const { code, out } = runCli("sevyn app uninstall " + app.id);
    if (code !== 0) {
      const detail = out.trim();
      setError(detail === "" ? "could not uninstall " + app.name : detail);
      return;
    }
    setStatus("Uninstalled " + app.name);
    Sevyn.log("STORE uninstalled " + app.id);
    refreshInstalled();
  }

  // Add a curated web app to the Dock: webd packages the site's
  // bundle, appd installs it — the Browser's Add to Dock two-step,
  // driven from the Store. Failures say so and install nothing.
  async function installWebApp(app: PwaCatalogApp): Promise<void> {
    if (webBusy !== null) return;
    setError(null);
    setStatus(null);
    setWebBusy(app.key);
    try {
      const packaged = await runCliAsync(pwaCatalogInstallCommand(app.key));
      if (!mountedRef.current) return;
      const bundle = parsePwaBundleReply(packaged.code, packaged.out);
      if (!bundle.ok) {
        setError("Could not add " + app.name + " — " + bundle.error);
        return;
      }
      const installedReply = await runCliAsync(
        pwaAppInstallCommand(bundle.bundle.path),
      );
      if (!mountedRef.current) return;
      if (installedReply.code !== 0 || installedReply.out.startsWith("ERR")) {
        const detail = installedReply.out.trim().replace(/^ERR\s*/, "");
        setError(
          "Could not add " +
            app.name +
            (detail === "" ? "." : " — " + detail),
        );
        return;
      }
      setStatus(bundle.bundle.name + " added to the Dock");
      Sevyn.log("STORE web-app installed " + bundle.bundle.id);
      refreshInstalled();
    } catch (e) {
      if (!mountedRef.current) return;
      setError(
        "Could not add " +
          app.name +
          " — " +
          (e instanceof Error ? e.message : String(e)),
      );
    } finally {
      if (mountedRef.current) setWebBusy(null);
    }
  }

  function openApp(app: { id: string; name: string }): void {
    setError(null);
    try {
      if (!Sevyn.launchApp(app.id)) setError("Could not open " + app.name + ".");
    } catch (e) {
      setError("Could not open " + app.name + ".");
      Sevyn.log("STORE launch failed: " + (e instanceof Error ? e.message : String(e)));
    }
  }

  const categories = React.useMemo(() => {
    if (!catalog) return [CATEGORY_ALL];
    const seen = new Set<string>();
    for (const app of catalog.apps) if (app.kind === "app") seen.add(app.category);
    return [CATEGORY_ALL, CATEGORY_INSTALLED, ...[...seen].sort()];
  }, [catalog]);

  const visibleApps = React.useMemo(() => {
    if (!catalog) return [];
    const q = query.trim().toLowerCase();
    return catalog.apps
      .filter((app) => {
        if (tab === "shell") {
          if (app.kind !== "shell-component") return false;
          if (slotFilter !== "all" && app.slot !== slotFilter) return false;
        } else if (app.kind === "shell-component") return false;
        if (tab === "featured" && !app.featured) return false;
        if (tab === "browse" && category === CATEGORY_INSTALLED && !installed.has(app.id))
          return false;
        if (
          tab === "browse" &&
          category !== CATEGORY_ALL &&
          category !== CATEGORY_INSTALLED &&
          app.category !== category
        )
          return false;
        if (q === "") return true;
        return (
          app.name.toLowerCase().includes(q) ||
          app.description.toLowerCase().includes(q) ||
          app.category.toLowerCase().includes(q) ||
          developerName(app).toLowerCase().includes(q) ||
          app.publisherId.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (sort === "name") return a.name.localeCompare(b.name);
        if (sort === "developer")
          return (
            developerName(a).localeCompare(developerName(b)) ||
            a.name.localeCompare(b.name)
          );
        if (sort === "recent") return b.publishedAt.localeCompare(a.publishedAt);
        return Number(b.featured) - Number(a.featured) || a.name.localeCompare(b.name);
      });
  }, [catalog, tab, category, query, installed, sort, slotFilter]);

  function signatureBadge(app: CatalogApp): React.ReactElement {
    if (isVerifiedDeveloper(app)) {
      return (
        <View
          style={{
            backgroundColor: selectionTint(
              accent,
              mode,
              tokens.files.selectionAlpha[mode],
            ),
            borderRadius: 8,
            paddingLeft: 8,
            paddingRight: 8,
            paddingTop: 4,
            paddingBottom: 4,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <VectorIcon name="checkmark-circle" size={12} color={accentFill} style={{ marginRight: 4 }} />
            <Text style={{ ...typeStyle("caption2"), color: accentFill }}>Verified</Text>
          </View>
        </View>
      );
    }
    return (
      <View
        style={{
          backgroundColor: colors.hover,
          borderRadius: 8,
          paddingLeft: 8,
          paddingRight: 8,
          paddingTop: 4,
          paddingBottom: 4,
        }}
      >
        <Text style={{ ...typeStyle("caption2"), color: colors.textSecondary }}>
          {app.signature === "self-signed" ? "Self-signed" : "Unsigned"}
        </Text>
      </View>
    );
  }

  function signatureNote(app: CatalogApp): string {
    if (app.signature === "trusted")
      return "Signed with a trusted SevynOS key — the Store verified this badge against the catalog, and the installer verifies the bundle again before installing.";
    if (app.signature === "self-signed")
      return "Self-signed — the app carries a valid signature, but it was not signed with a trusted SevynOS key. The installer shows this again before installing.";
    return "Unsigned — this app carries no signature. The installer shows this again before installing.";
  }

  // The app's tile: the staged direction-C icon over the monogram
  // (the App.tsx template pattern) for stock apps; a cached
  // catalog icon for the rest (downloaded into /data/store-icons
  // on catalog load — the painter decodes it from disk exactly
  // like a staged icon); a neutral monogram for catalog apps with
  // no staged or cached icon.
  function appTile(app: CatalogApp, size: number): React.ReactElement {
    const stock = isStockAppIcon(app.id);
    const remote = !stock ? iconPaths.get(app.id) : undefined;
    const color = stock ? tileColorFor(app.id) : "#6b7280";
    return (
      <View
        style={{
          width: size,
          height: size,
          backgroundColor: color,
          borderRadius: 8,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 12,
        }}
      >
        <Text
          style={{
            ...typeStyle(size >= 64 ? "title1" : "title3"),
            fontWeight: "bold",
            color: "#ffffff",
            textAlign: "center",
          }}
        >
          {app.name.slice(0, 1)}
        </Text>
        {stock ? (
          <Image
            source={
              size >= 64 ? appIconHeroPath(app.id, mode) : appIconSmallPath(app.id, mode)
            }
            style={{ width: size, height: size, position: "absolute", left: 0, top: 0 }}
          />
        ) : remote !== undefined ? (
          <Image
            source={remote}
            style={{ width: size, height: size, position: "absolute", left: 0, top: 0 }}
          />
        ) : null}
      </View>
    );
  }

  function actionFor(app: CatalogApp): React.ReactElement {
    const found = installedFor(app);
    // A non-empty catalog bundle always downloads (the catalog is
    // the newest build); pristine is only the empty-bundle
    // fallback — see installSource.
    const source = installSource(app, pristine.has(app.id));
    if (found !== undefined && !updateAvailable(app)) {
      return secondaryButton("Open", () => openApp(app));
    }
    if (source === "unavailable") {
      // No catalog bundle to fetch and no pristine bundle on the
      // device: genuinely unavailable — no button that cannot work.
      return (
        <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
          Not available yet
        </Text>
      );
    }
    if (downloading === app.id) {
      return (
        <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
          Downloading…
        </Text>
      );
    }
    const start = (): void => {
      if (source === "download") void startDownload(app);
      else startInstall(app);
    };
    return primaryButton(found !== undefined ? "Update" : "Get", start);
  }

  function primaryButton(label: string, onPress: () => void): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          backgroundColor: accentFill,
          borderRadius: tokens.dialog.buttonRadius,
          height: tokens.dialog.buttonHeight,
          paddingLeft: 12,
          paddingRight: 12,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ ...typeStyle("body"), fontWeight: "bold", color: accentOnFill }}>
          {label}
        </Text>
      </Pressable>
    );
  }

  function secondaryButton(label: string, onPress: () => void): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          backgroundColor: colors.hover,
          borderRadius: tokens.dialog.buttonRadius,
          height: tokens.dialog.buttonHeight,
          paddingLeft: 12,
          paddingRight: 12,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text
          style={{ ...typeStyle("body"), fontWeight: "bold", color: colors.textPrimary }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function appRow(app: CatalogApp): React.ReactElement {
    const found = installedFor(app);
    // The row is a View, not a Pressable: the action button is a
    // Pressable of its own, and nested pressables have no defined
    // hit-test order in the renderer — the info area alone opens
    // the app page.
    return (
      <View
        key={app.id}
        style={{
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: colors.elevated,
          borderRadius: 8,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 10,
          paddingBottom: 10,
          marginTop: 8,
        }}
      >
        <Pressable
          onPress={() => {
            setError(null);
            setSelected(app);
          }}
          style={{ flex: 1, flexDirection: "row", alignItems: "center" }}
        >
          {appTile(app, 40)}
          <View style={{ flex: 1 }}>
            <Text
              style={{
                ...typeStyle("body"),
                fontWeight: "bold",
                color: colors.textPrimary,
              }}
            >
              {app.name}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", marginTop: 2 }}>
              <Text style={{ ...typeStyle("body"), color: accentFill }}>
                {developerName(app)}
              </Text>
              {isVerifiedDeveloper(app) ? (
                <VectorIcon name="checkmark-circle" size={13} color={accentFill} style={{ marginLeft: 4 }} />
              ) : null}
            </View>
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 2 }}
            >
              {app.version}
              {app.build > 0 ? " (build " + app.build + ")" : ""}
              {" • "}
              {app.category}
              {formatSize(app.sizeBytes) ? " • " + formatSize(app.sizeBytes) : ""}
              {found !== undefined ? " • Installed" : ""}
            </Text>
          </View>
        </Pressable>
        {signatureBadge(app)}
        <View style={{ marginLeft: 12 }}>{actionFor(app)}</View>
      </View>
    );
  }

  function webAppBadge(): React.ReactElement {
    return (
      <View
        style={{
          backgroundColor: colors.hover,
          borderRadius: 8,
          paddingLeft: 8,
          paddingRight: 8,
          paddingTop: 4,
          paddingBottom: 4,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <VectorIcon
            name="globe-outline"
            size={12}
            color={colors.textSecondary}
            style={{ marginRight: 4 }}
          />
          <Text style={{ ...typeStyle("caption2"), color: colors.textSecondary }}>
            Web app
          </Text>
        </View>
      </View>
    );
  }

  function webAppRow(app: PwaCatalogApp): React.ReactElement {
    const found = installed.get(app.id);
    const glyph = app.glyph.length <= 2 ? app.glyph : app.name.slice(0, 1);
    return (
      <View
        key={app.key}
        style={{
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: colors.elevated,
          borderRadius: 8,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 10,
          paddingBottom: 10,
          marginTop: 8,
        }}
      >
        <View
          style={{
            width: 40,
            height: 40,
            backgroundColor: app.color,
            borderRadius: 8,
            justifyContent: "center",
            alignItems: "center",
            marginRight: 12,
          }}
        >
          <Text
            style={{
              ...typeStyle("title3"),
              fontWeight: "bold",
              color: "#ffffff",
              textAlign: "center",
            }}
          >
            {glyph}
          </Text>
        </View>
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <Text
              style={{
                ...typeStyle("body"),
                fontWeight: "bold",
                color: colors.textPrimary,
                marginRight: 8,
              }}
            >
              {app.name}
            </Text>
            {webAppBadge()}
          </View>
          {app.description !== "" ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 2 }}
            >
              {app.description}
            </Text>
          ) : null}
          <Text
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 2 }}
          >
            {app.host}
            {" • "}
            {app.category}
            {found !== undefined ? " • Installed" : ""}
          </Text>
        </View>
        {found !== undefined ? (
          <View style={{ flexDirection: "row", marginLeft: 12 }}>
            {secondaryButton("Open", () => openApp(app))}
            {!found.protected ? (
              <View style={{ marginLeft: 8 }}>
                {secondaryButton("Uninstall", () => {
                  setError(null);
                  setUninstallDialog({ id: app.id, name: app.name });
                })}
              </View>
            ) : null}
          </View>
        ) : webBusy === app.key ? (
          <Text
            style={{
              ...typeStyle("body"),
              color: colors.textSecondary,
              marginLeft: 12,
            }}
          >
            Adding…
          </Text>
        ) : (
          <View style={{ marginLeft: 12 }}>
            {primaryButton("Add to Dock", () => void installWebApp(app))}
          </View>
        )}
      </View>
    );
  }

  function webAppsSection(): React.ReactElement {
    const q = query.trim().toLowerCase();
    const visible = (webApps ?? []).filter(
      (app) =>
        q === "" ||
        app.name.toLowerCase().includes(q) ||
        app.description.toLowerCase().includes(q) ||
        app.host.toLowerCase().includes(q) ||
        app.category.toLowerCase().includes(q),
    );
    return (
      <ScrollView style={{ flex: 1 }}>
        <Text
          style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 12 }}
        >
          Major apps as web apps: each one runs in its own window from its site,
          updates straight from the site, and removes like other apps. You sign in
          on the site itself — SevynOS doesn&apos;t handle your password.
        </Text>
        {loadingWebApps && webApps === null ? (
          <Text
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 16 }}
          >
            Loading web apps…
          </Text>
        ) : webAppsError !== null ? (
          <View style={{ marginTop: 16 }}>
            <Text
              style={{
                ...typeStyle("title3"),
                fontWeight: "bold",
                color: colors.textPrimary,
              }}
            >
              Web apps aren&apos;t available right now
            </Text>
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              The browser service didn&apos;t answer ({webAppsError}), so there&apos;s
              no list to show — the Store won&apos;t fake one.
            </Text>
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              {primaryButton("Try again", () => void fetchWebApps())}
            </View>
          </View>
        ) : visible.length === 0 ? (
          <Text
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 16 }}
          >
            {q === ""
              ? "No web apps in the catalog yet."
              : "No web apps match “" + query.trim() + "”."}
          </Text>
        ) : (
          visible.map((app) => webAppRow(app))
        )}
      </ScrollView>
    );
  }

  function appPage(app: CatalogApp): React.ReactElement {
    const found = installedFor(app);
    const isSelf = app.id === Sevyn.appId;
    return (
      <ScrollView style={{ flex: 1 }}>
        <Pressable
          onPress={() => setSelected(null)}
          style={{
            backgroundColor: colors.hover,
            borderRadius: tokens.dialog.buttonRadius,
            height: tokens.dialog.buttonHeight,
            paddingLeft: 12,
            paddingRight: 12,
            justifyContent: "center",
            alignSelf: "flex-start",
            marginTop: 4,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <VectorIcon name="chevron-back" size={15} color={colors.textPrimary} style={{ marginRight: 3 }} />
            <Text
              style={{
                ...typeStyle("body"),
                fontWeight: "bold",
                color: colors.textPrimary,
              }}
            >
              All apps
            </Text>
          </View>
        </Pressable>
        <View style={{ flexDirection: "row", alignItems: "center", marginTop: 16 }}>
          {appTile(app, 96)}
          <View style={{ flex: 1 }}>
            <Text
              style={{
                ...typeStyle("title1"),
                fontWeight: "bold",
                color: colors.textPrimary,
              }}
            >
              {app.name}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", marginTop: 4 }}>
              <Text style={{ ...typeStyle("body"), color: accentFill }}>
                {developerName(app)}
              </Text>
              {isVerifiedDeveloper(app) ? (
                <>
                  <VectorIcon name="checkmark-circle" size={13} color={accentFill} style={{ marginLeft: 4, marginRight: 3 }} />
                  <Text style={{ ...typeStyle("body"), color: accentFill }}>Verified</Text>
                </>
              ) : null}
            </View>
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 4 }}
            >
              Version {app.version}
              {app.build > 0 ? " (build " + app.build + ")" : ""}
              {" • "}
              {app.category}
              {formatSize(app.sizeBytes) ? " • " + formatSize(app.sizeBytes) : ""}
            </Text>
            <View style={{ flexDirection: "row", marginTop: 8 }}>
              {signatureBadge(app)}
            </View>
          </View>
        </View>
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 16 }}>
          {app.description}
        </Text>
        <Text
          style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 12 }}
        >
          {signatureNote(app)}
        </Text>
        <Text
          style={{
            ...typeStyle("title3"),
            fontWeight: "bold",
            color: colors.textPrimary,
            marginTop: 16,
          }}
        >
          Developer
        </Text>
        <Text style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}>
          {developerName(app)}
          {isVerifiedDeveloper(app) ? " — Verified" : ""} • {developerKind(app)} • @
          {app.publisherId}
        </Text>
        {catalog !== null &&
        catalog.apps.some(
          (other) => other.id !== app.id && other.publisherId === app.publisherId,
        ) ? (
          <View style={{ marginTop: 12 }}>
            <Text
              style={{
                ...typeStyle("title3"),
                fontWeight: "bold",
                color: colors.textPrimary,
              }}
            >
              More from {developerName(app)}
            </Text>
            {catalog.apps
              .filter(
                (other) => other.id !== app.id && other.publisherId === app.publisherId,
              )
              .slice(0, 5)
              .map((other) => appRow(other))}
          </View>
        ) : null}
        <Text
          style={{
            ...typeStyle("title3"),
            fontWeight: "bold",
            color: colors.textPrimary,
            marginTop: 16,
          }}
        >
          Permissions
        </Text>
        <Text style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}>
          {app.permissions.length === 0
            ? "No permissions requested."
            : "This app requests:"}
        </Text>
        {app.permissions.map((p) => (
          <Text
            key={p}
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 4 }}
          >
            - {p}
          </Text>
        ))}
        <View style={{ flexDirection: "row", marginTop: 16 }}>
          {actionFor(app)}
          {found !== undefined && !found.protected && !isSelf ? (
            <View style={{ marginLeft: 12 }}>
              <Pressable
                onPress={() => {
                  setError(null);
                  setUninstallDialog({ id: app.id, name: app.name, slot: app.slot });
                }}
                style={{
                  backgroundColor: colors.hover,
                  borderRadius: tokens.dialog.buttonRadius,
                  height: tokens.dialog.buttonHeight,
                  paddingLeft: 12,
                  paddingRight: 12,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    fontWeight: "bold",
                    color: colors.textPrimary,
                  }}
                >
                  Uninstall
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
        {found !== undefined && found.protected ? (
          <Text
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 12 }}
          >
            This app is protected and can&apos;t be uninstalled.
          </Text>
        ) : null}
        {isSelf ? (
          <Text
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 12 }}
          >
            The Store is running, so it can&apos;t uninstall itself.
          </Text>
        ) : null}
      </ScrollView>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.appBody, padding: 16 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Text
          style={{
            ...typeStyle("title1"),
            fontWeight: "bold",
            color: colors.textPrimary,
          }}
        >
          Store
        </Text>
        <Pressable
          onPress={refreshCatalog}
          style={{
            backgroundColor: colors.hover,
            borderRadius: tokens.dialog.buttonRadius,
            height: tokens.dialog.buttonHeight,
            paddingLeft: 12,
            paddingRight: 12,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              ...typeStyle("body"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            Refresh
          </Text>
        </Pressable>
      </View>
      <Text style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 4 }}>
        Apps by companies and individual developers — trust by badge, not gate.
        {catalog !== null
          ? " " +
            catalog.apps.length +
            " apps • " +
            new Set(catalog.apps.map((a) => a.publisherId)).size +
            " developers"
          : ""}
      </Text>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: colors.elevated,
          borderRadius: 8,
          height: 36,
          paddingLeft: 12,
          paddingRight: 12,
          marginTop: 12,
        }}
      >
        <VectorIcon name="search" size={16} color={colors.textSecondary} style={{ marginRight: 8 }} />
        <TextInput
          value={query}
          onChangeText={(text: string) => {
            setQuery(text);
          }}
          placeholder="Search apps or developers"
        // The search is the Store's front door: it takes focus on
        // mount so typing filters immediately (the Terminal input's
        // autoFocus precedent — the first autoFocus input wins).
          autoFocus
          style={{
            flex: 1,
            height: 36,
            color: colors.textPrimary,
          }}
        />
      </View>
      {selected === null ? (
        <View style={{ flexDirection: "row", marginTop: 12 }}>
          {(
            [
              ["featured", "Featured"],
              ["browse", "Browse"],
              ["web", "Web apps"],
              ["shell", "Shell Components"],
            ] as [Tab, string][]
          ).map(([value, label], i) => (
            <Pressable
              key={value}
              onPress={() => setTab(value)}
              style={{
                backgroundColor: tab === value ? accentFill : colors.hover,
                borderRadius: tokens.dialog.buttonRadius,
                height: tokens.dialog.buttonHeight,
                paddingLeft: 12,
                paddingRight: 12,
                justifyContent: "center",
                alignItems: "center",
                marginLeft: i === 0 ? 0 : 8,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: tab === value ? accentOnFill : colors.textPrimary,
                }}
              >
                {label}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {selected === null && tab === "browse" && catalog !== null ? (
        // A wrapping row, not a horizontal ScrollView: no existing
        // app uses one, and the renderer keys horizontal scrolling
        // off the ScrollView's own flexDirection — the chips are few
        // enough to wrap.
        <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 12 }}>
          {categories.map((cat) => (
            <Pressable
              key={cat}
              onPress={() => setCategory(cat)}
              style={{
                backgroundColor:
                  category === cat
                    ? selectionTint(accent, mode, tokens.files.selectionAlpha[mode])
                    : colors.hover,
                borderRadius: 16,
                height: 32,
                paddingLeft: 12,
                paddingRight: 12,
                justifyContent: "center",
                alignItems: "center",
                marginRight: 8,
                marginBottom: 8,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: category === cat ? "bold" : "normal",
                  color: category === cat ? accentFill : colors.textPrimary,
                }}
              >
                {cat}
                {catalog !== null && cat !== CATEGORY_ALL && cat !== CATEGORY_INSTALLED
                  ? " (" + catalog.apps.filter((a) => a.category === cat).length + ")"
                  : ""}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {selected === null && tab === "browse" && catalog !== null ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 4 }}>
          {[
            ["featured", "Featured"],
            ["name", "Name"],
            ["developer", "Developer"],
            ["recent", "Recently updated"],
          ].map(([value, label]) => (
            <Pressable
              key={value}
              onPress={() => setSort(value)}
              style={{
                backgroundColor: sort === value ? accentFill : colors.hover,
                borderRadius: 16,
                height: 32,
                paddingLeft: 12,
                paddingRight: 12,
                justifyContent: "center",
                alignItems: "center",
                marginRight: 8,
                marginBottom: 8,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: sort === value ? accentOnFill : colors.textPrimary,
                }}
              >
                {label}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {selected === null && tab === "shell" ? (
        <View>
          <Text style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 12 }}>
            Signed shell components replace the dock, top bar, launcher, control center, notification center, or desktop widgets. The lock screen is never replaceable. Stock fallback returns if a component fails.
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 12 }}>
            {[["all","All"],...SHELL_SLOTS.map((sl)=>[sl,SHELL_SLOT_LABELS[sl]] as [string,string])].map(([value,label])=>(
              <Pressable key={value} onPress={()=>setSlotFilter(value)} style={{backgroundColor:slotFilter===value?accentFill:colors.hover,borderRadius:16,height:32,paddingLeft:12,paddingRight:12,justifyContent:"center",alignItems:"center",marginRight:8,marginBottom:8}}>
                <Text style={{...typeStyle("body"),fontWeight:"bold",color:slotFilter===value?accentOnFill:colors.textPrimary}}>{label}</Text>
              </Pressable>))}
          </View>
        </View>
      ) : null}
      {selected === null && tab === "web" ? (
        webAppsSection()
      ) : selected !== null && catalog !== null ? (
        appPage(selected)
      ) : loadingCatalog ? (
        <Text
          style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 16 }}
        >
          Loading the store…
        </Text>
      ) : catalogError !== null ? (
        <View style={{ marginTop: 16 }}>
          <Text
            style={{
              ...typeStyle("title3"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            Couldn&apos;t reach the store
          </Text>
          <Text
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
          >
            {catalogError}
          </Text>
          <Text
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
          >
            Check the connection and try again — the Store shows nothing rather than a
            stale or faked catalog.
          </Text>
          <View style={{ flexDirection: "row", marginTop: 12 }}>
            <Pressable
              onPress={refreshCatalog}
              style={{
                backgroundColor: accentFill,
                borderRadius: tokens.dialog.buttonRadius,
                height: tokens.dialog.buttonHeight,
                paddingLeft: 12,
                paddingRight: 12,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text
                style={{ ...typeStyle("body"), fontWeight: "bold", color: accentOnFill }}
              >
                Try again
              </Text>
            </Pressable>
          </View>
        </View>
      ) : catalog !== null ? (
        <ScrollView style={{ flex: 1 }}>
          {tab === "featured" ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 12 }}
            >
              Featured apps
            </Text>
          ) : null}
          {visibleApps.length === 0 ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 16 }}
            >
              {query.trim() === ""
                ? tab === "shell"
                  ? "No shell components published yet — build your own with sevyn shell component create."
                  : "Nothing here yet."
                : "No apps match “" + query.trim() + "”."}
            </Text>
          ) : null}
          {visibleApps.map((app) => appRow(app))}
        </ScrollView>
      ) : null}
      {status !== null ? (
        <Text
          style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 12 }}
        >
          {status}
        </Text>
      ) : null}
      {error !== null ? (
        <Text style={{ ...typeStyle("body"), color: danger, marginTop: 12 }}>
          {error}
        </Text>
      ) : null}
      {/* .sevyn install confirm (Files Option B, same shape): only
          while a verified bundle awaits Install/Cancel. Alert tokens
          (manifest): 360 wide, radius 12, Cancel leading / Install
          trailing. The signature line is what `sevyn app verify`
          reported for the actual bundle — authoritative over the
          catalog badge. */}
      {installDialog ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "#00000066",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: tokens.dialog.alertWidth,
              borderRadius: tokens.dialog.alertRadius,
              backgroundColor: colors.elevated,
              padding: tokens.dialog.alertPadding,
            }}
          >
            <Text style={{ ...typeStyle("dialogTitle"), color: colors.textPrimary }}>
              Install {installDialog.info.name}?
            </Text>
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              Version {installDialog.info.version}
            </Text>
            {installDialog.info.system ? (
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 4,
                }}
              >
                This is a system app.
              </Text>
            ) : null}
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              {installDialog.info.permissions.length === 0
                ? "No permissions requested."
                : "This app requests:"}
            </Text>
            {installDialog.info.permissions.map((p) => (
              <Text
                key={p}
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 4,
                }}
              >
                - {p}
              </Text>
            ))}
            {installDialog.info.signature === "trusted" ? (
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 8,
                }}
              >
                Signed with a trusted SevynOS key.
              </Text>
            ) : null}
            {installDialog.info.signature === "self-signed" ? (
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 8,
                }}
              >
                This app is self-signed — it was not signed with a trusted SevynOS key.
              </Text>
            ) : null}
            {installDialog.info.signature === "none" ? (
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 8,
                }}
              >
                This app is unsigned.
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              <Pressable
                onPress={() => setInstallDialog(null)}
                style={{
                  width: tokens.dialog.buttonMinWidth,
                  height: tokens.dialog.buttonHeight,
                  borderRadius: tokens.dialog.buttonRadius,
                  backgroundColor: colors.hover,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    fontWeight: "bold",
                    color: colors.textPrimary,
                  }}
                >
                  Cancel
                </Text>
              </Pressable>
              <Pressable
                onPress={confirmInstall}
                style={{
                  width: tokens.dialog.buttonMinWidth,
                  height: tokens.dialog.buttonHeight,
                  borderRadius: tokens.dialog.buttonRadius,
                  backgroundColor: accentFill,
                  justifyContent: "center",
                  alignItems: "center",
                  marginLeft: 8,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    fontWeight: "bold",
                    color: accentOnFill,
                  }}
                >
                  Install
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}
      {/* Uninstall confirm: same alert shape, Cancel leading /
          Uninstall trailing. Uninstall runs `sevyn app uninstall`
          (appd UNINSTALL); protected apps never reach this dialog. */}
      {uninstallDialog ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "#00000066",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: tokens.dialog.alertWidth,
              borderRadius: tokens.dialog.alertRadius,
              backgroundColor: colors.elevated,
              padding: tokens.dialog.alertPadding,
            }}
          >
            <Text style={{ ...typeStyle("dialogTitle"), color: colors.textPrimary }}>
              Uninstall {uninstallDialog.name}?
            </Text>
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              This removes the app from this device. You can reinstall it from the Store
              afterwards.
            </Text>
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              <Pressable
                onPress={() => setUninstallDialog(null)}
                style={{
                  width: tokens.dialog.buttonMinWidth,
                  height: tokens.dialog.buttonHeight,
                  borderRadius: tokens.dialog.buttonRadius,
                  backgroundColor: colors.hover,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    fontWeight: "bold",
                    color: colors.textPrimary,
                  }}
                >
                  Cancel
                </Text>
              </Pressable>
              <Pressable
                onPress={confirmUninstall}
                style={{
                  width: tokens.dialog.buttonMinWidth,
                  height: tokens.dialog.buttonHeight,
                  borderRadius: tokens.dialog.buttonRadius,
                  backgroundColor: accentFill,
                  justifyContent: "center",
                  alignItems: "center",
                  marginLeft: 8,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    fontWeight: "bold",
                    color: accentOnFill,
                  }}
                >
                  Uninstall
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

// The registry tile colour for a stock app id (apps.ts: the single
// source of truth for id/name/color/glyph). The Store keeps its own
// copy because it renders tiles for catalog ids that may not be
// installed — and listApps only knows installed apps.
function tileColorFor(appId: string): string {
  switch (appId) {
    case "files":
      return "#3b82f6";
    case "terminal":
      return "#111827";
    case "browser":
      return "#0ea5e9";
    case "settings":
      return "#6b7280";
    case "music":
      return "#ec4899";
    case "music-mini-player":
      return "#ec4899";
    case "photos":
      return "#f59e0b";
    case "calendar":
      return "#ef4444";
    case "notes":
      return "#eab308";
    case "calculator":
      return "#8b5cf6";
    case "camera":
      return "#14b8a6";
    case "video":
      return "#6366f1";
    case "messages":
      return "#22c55e";
    case "calls":
      return "#7c3aed";
    case "store":
      return "#f97316";
    case "installer":
      return "#2563eb";
    default:
      return "#6b7280";
  }
}
