import { toast } from "sonner";
import { backupSegments, type BackupLayout } from "./backup";
import { incompleteLibraries } from "./completeness";
import { libraryOf } from "./folders";
import type { SiteMetrics, StorageMetrics } from "./storage-breakdown";
import { useVersionJobs } from "./version-jobs";
import { describePolicy, isUnchangedFor, TRIM_CHOICES, type JobProgress, type TrimPlan, type VersionPolicy } from "./version-trim";
import type { BackupCopy } from "./csv";
import { demoTrend } from "./demo";
import { desktopBridge, type CompressQuality } from "./desktop";
import { OFFICE_EXT } from "./file-types";
import { formatBytes, formatDate, formatNumber } from "./format";
import { createEntry, loadHistory, restorableFiles, type HistoryEntry, type HistoryKind } from "./history";
import { isAbortError } from "./retry";
import { deleteScan as deleteCachedScan } from "./scan-cache";
import { clearCheckpoint, hasCheckpoint } from "./scan-checkpoint";
import { mergeScan, type ScanChanges } from "./site-scan";
import { getSource } from "./source";
import { loadCached, saveScan, useApp } from "./store";
import { loadTrend, recordSnapshot } from "./trend";
import type { BulkResult, LibraryVersionSetting, ScanResult, SiteRef, SpFile } from "./types";

type Progress = (done: number, total: number) => void;

/** the interactive full scan (scan screen) */
let scanController: AbortController | null = null;
/** the background update of the shown scan */
let syncController: AbortController | null = null;
/** settles when the running scan has let go of its checkpoint */
let scanTask: Promise<void> | null = null;

function source() {
  const { mode } = useApp.getState();
  if (!mode) throw new Error("Nicht angemeldet.");
  return getSource(mode);
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

const plural = (n: number, one: string, many: string) => `${formatNumber(n)} ${n === 1 ? one : many}`;

/** History and storage trend of a site: persisted in live mode, generated for the demo. */
async function loadSiteData(site: SiteRef, scan: ScanResult, fresh: boolean) {
  const { mode } = useApp.getState();
  if (mode === "demo") {
    useApp.getState().setSiteData({ history: [], trend: scan.quota ? demoTrend(site, scan.quota) : [] });
    return;
  }
  const [history, trend] = await Promise.all([
    loadHistory(site.id),
    fresh && scan.quota ? recordSnapshot(site, scan.quota) : loadTrend(site.id),
  ]);
  if (useApp.getState().site?.id === site.id) useApp.getState().setSiteData({ history, trend });
}

/** Stops a running scan and background update and waits until the scan has released its checkpoint. */
async function stopScans() {
  scanController?.abort();
  syncController?.abort();
  scanController = syncController = null;
  await scanTask;
}

/**
 * Opens a site. Live: a cached scan is shown right away and brought up to date in the background (only the
 * changes are fetched). Without a cache – or with `full` – the site is read completely; an interrupted
 * complete read continues where it stopped. `full` is a fresh start: the cached scan and any saved progress
 * of the site are dropped first.
 */
export async function openSite(site: SiteRef, full = false) {
  await stopScans();
  const store = useApp.getState();
  store.selectSite(site);
  const live = store.mode === "live";

  if (live && !full) {
    const cached = await loadCached(site.id);
    if (useApp.getState().site?.id !== site.id) return;
    if (cached.scan) {
      void useApp.getState().setScan(cached.scan, cached.ai ?? null);
      void loadSiteData(site, cached.scan, false);
      // the storage breakdown right away – the update of a large site can take a while
      void inspectStorage(site, cached.scan, "never");
      void refreshSite({ quiet: true });
      return;
    }
  }
  if (live && full) {
    await Promise.all([clearCheckpoint(site.id), deleteCachedScan(site.id).catch(() => {})]);
    completenessWarned.delete(site.id);
  }

  const controller = new AbortController();
  scanController = controller;
  useApp.getState().setProgress({ driveIndex: 0, driveCount: 0, items: 0 });
  const task = fullScan(site, controller, live);
  scanTask = task;
  await task;
  if (scanTask === task) scanTask = null;
}

/**
 * Complete read of a site. Live, the workspace opens with the first interim result and keeps working while
 * the rest is read in the background; interim results and the final one are merged with what the user did
 * meanwhile (deleted files do not come back).
 */
async function fullScan(site: SiteRef, controller: AbortController, live: boolean) {
  const current = () => !controller.signal.aborted && useApp.getState().site?.id === site.id;
  /** the scan result shown last – the base for merging the next one */
  let shown: ScanResult | null = null;
  let items = 0;

  /** shows a result; resolves once it is cached (interim results never are) */
  const show = (next: ScanResult): Promise<boolean> => {
    const store = useApp.getState();
    const before = shown;
    shown = next;
    if (next.partial) store.setSyncing({ items, full: true });
    if (before && store.scan) return store.applySync(mergeScan(before, store.scan, next, false).scan);
    if (next.partial) void loadSiteData(site, next, false);
    return store.setScan(next);
  };

  try {
    const result = await source().scanSite(
      site,
      (p) => {
        if (!current()) return;
        items = p.items;
        const store = useApp.getState();
        // scan screen until the first interim result, then a quiet indicator in the workspace
        if (store.scan) store.setSyncing({ items: p.items, full: true, waiting: p.waiting });
        else store.setProgress(p);
      },
      controller.signal,
      { resumable: live, onPartial: live ? (partial) => current() && void show(partial) : undefined },
    );
    if (!current()) return;
    const wasShown = shown !== null;
    const cached = await show(result);
    void loadSiteData(site, result, true);
    if (wasShown) toast.success("Site vollständig eingelesen", { description: `${formatNumber(result.files.length)} Dateien` });
    void inspectStorage(site, result, "always");
    // the saved progress is only needed until the result itself is cached
    if (cached) await clearCheckpoint(site.id);
  } catch (e) {
    if (!current() || isAbortError(e)) return;
    const resumable = live && (await hasCheckpoint(site.id));
    const hint = resumable ? " Der bisherige Fortschritt ist gespeichert – der nächste Versuch setzt dort fort." : "";
    if (shown) {
      // interim data stays visible, marked as incomplete
      toast.error("Einlesen unterbrochen", {
        description: `${errorMessage(e)} Die angezeigten Zahlen sind unvollständig.${hint}`,
        action: { label: "Fortsetzen", onClick: () => void openSite(site) },
        duration: 30_000,
      });
    } else {
      useApp.getState().selectSite(null);
      toast.error("Scan fehlgeschlagen", {
        description: `${errorMessage(e)}${hint}`,
        action: { label: "Erneut versuchen", onClick: () => void openSite(site) },
        duration: 15_000,
      });
    }
  } finally {
    if (useApp.getState().site?.id === site.id) useApp.getState().setSyncing(null);
  }
}

/** sites already warned about in this session – the warning is not repeated on every update */
const completenessWarned = new Set<string>();

/**
 * Loads SharePoint's storage metrics of the site. They explain the quota (old versions, retention) and show
 * whether the scan found every file. `warn` about missing files: "always" after a complete read, "once" per
 * session after an update, "never" for a scan just loaded from the cache.
 */
async function inspectStorage(site: SiteRef, scan: ScanResult, warn: "always" | "once" | "never") {
  if (!useApp.getState().mode || scan.partial) return;
  useApp.getState().setMetrics(useApp.getState().metrics, true);
  let metrics: SiteMetrics | null = null;
  try {
    metrics = await source().siteMetrics(site, scan);
  } catch (e) {
    console.warn("Speicherdaten nicht verfügbar", e);
  }
  const store = useApp.getState();
  if (store.site?.id !== site.id) return;
  store.setMetrics(metrics ?? store.metrics, false);

  if (!metrics || store.mode !== "live" || warn === "never" || (warn === "once" && completenessWarned.has(site.id))) return;
  const gaps = incompleteLibraries(scan.drives, metrics.libraries);
  if (!gaps.length) return;
  completenessWarned.add(site.id);
  const [first] = gaps;
  const more = gaps.length > 1 ? ` Dazu ${plural(gaps.length - 1, "weitere Bibliothek", "weitere Bibliotheken")}.` : "";
  toast.warning("Site möglicherweise nicht vollständig eingelesen", {
    description:
      `„${first.name}“: SharePoint zählt ${formatNumber(first.expected)} Dateien, eingelesen wurden ${formatNumber(first.read)}.${more}` +
      " Mögliche Ursachen: fehlende Leserechte auf einzelnen Ordnern oder ein unterbrochener Scan.",
    action: { label: "Komplett neu einlesen", onClick: () => void openSite(site, true) },
    duration: 60_000,
  });
}

/** Storage metrics of a folder of the open site (old versions included); null when it is no library folder. */
export async function loadFolderMetrics(path: string): Promise<StorageMetrics | null> {
  const { site, scan } = useApp.getState();
  const drive = scan && libraryOf(scan.drives, path);
  if (!site || !scan || !drive) return null;
  const relative = path === drive.name ? "" : path.slice(drive.name.length + 1);
  return source().folderMetrics(site, scan, drive, relative);
}

/** Back to the site picker – stops a running scan or update; an interrupted scan keeps its progress. */
export function leaveSite() {
  scanController?.abort();
  syncController?.abort();
  useApp.getState().selectSite(null);
}

function describeChanges({ added, changed, removed }: ScanChanges): string {
  const parts = [
    added && `${formatNumber(added)} neu`,
    changed && `${formatNumber(changed)} geändert`,
    removed && `${formatNumber(removed)} entfernt`,
  ].filter(Boolean);
  return parts.length ? `${parts.join(" · ")} (Dateien)` : "Keine Änderungen seit dem letzten Scan.";
}

/**
 * Brings the shown scan up to date in the background: only the changes since it are fetched, the user keeps
 * working meanwhile. If that fails, the shown data stays as it is. `quiet`: no message when nothing changed.
 */
export async function refreshSite({ quiet = false }: { quiet?: boolean } = {}) {
  const { site, scan: base, mode } = useApp.getState();
  if (!site || !base) return;
  // demo: generated anew; interrupted complete read: continue it
  if (mode !== "live" || base.partial) return openSite(site, mode !== "live");

  syncController?.abort();
  const controller = new AbortController();
  syncController = controller;
  const current = () => !controller.signal.aborted && useApp.getState().site?.id === site.id && useApp.getState().scan !== null;
  useApp.getState().setSyncing({ items: 0, full: !base.sync });

  try {
    const result = await source().scanSite(
      site,
      (p) => {
        // another site was opened meanwhile – stop fetching
        if (!current()) return controller.abort();
        useApp.getState().setSyncing({ items: p.items, full: p.kind === "full", waiting: p.waiting });
      },
      controller.signal,
      { base },
    );
    if (!current()) return;
    const { scan, changes } = mergeScan(base, useApp.getState().scan!, result);
    await useApp.getState().applySync(scan);
    void loadSiteData(site, scan, true);
    void inspectStorage(site, scan, "once");
    if (!quiet || changes.added + changes.changed + changes.removed > 0) {
      toast.success("Site aktualisiert", { description: describeChanges(changes) });
    }
  } catch (e) {
    if (!current() || isAbortError(e)) return;
    toast.error("Aktualisierung fehlgeschlagen", {
      description: `${errorMessage(e)} Angezeigt wird weiter der Stand vom ${formatDate(base.scannedAt)}.`,
      action: { label: "Erneut versuchen", onClick: () => void refreshSite() },
      duration: 15_000,
    });
  } finally {
    if (syncController === controller) {
      syncController = null;
      useApp.getState().setSyncing(null);
    }
  }
}

/**
 * Up-to-date file list of a site for background work (jobs, overall analysis): starts from the shown scan or
 * the cache and fetches only the changes. Keeps the cache current – or the shown scan, if the site is open.
 */
export async function latestScan(site: SiteRef, signal?: AbortSignal): Promise<ScanResult> {
  const app = useApp.getState();
  // an interim state (site still being read) is no base – it is incomplete
  const open = app.mode === "live" && app.site?.id === site.id && app.scan && !app.scan.partial ? app.scan : null;
  const base = open ?? (await loadCached(site.id)).scan ?? null;
  const result = await getSource("live").scanSite(site, () => {}, signal, { base });
  const now = useApp.getState();
  if (open && now.site?.id === site.id && now.scan) await now.applySync(mergeScan(open, now.scan, result, false).scan);
  else if (!open) await saveScan(result);
  return result;
}

async function refreshQuota() {
  const { site, mode } = useApp.getState();
  if (!site || mode !== "live") return;
  const quota = await getSource(mode).refreshQuota(site).catch(() => undefined);
  useApp.getState().setQuota(quota);
  if (quota) useApp.getState().setTrend(await recordSnapshot(site, quota));
}

function reportFailures(result: BulkResult, verb: string) {
  if (!result.failed.length) return;
  const first = result.failed[0].error;
  toast.error(`${plural(result.failed.length, "Datei konnte", "Dateien konnten")} nicht ${verb} werden`, { description: first });
}

function record(
  kind: HistoryKind,
  files: SpFile[],
  bytes: number,
  extra?: Parameters<typeof createEntry>[3],
  at?: Date,
): HistoryEntry {
  const entry = createEntry(kind, files, bytes, extra, at);
  useApp.getState().pushHistory(entry);
  return entry;
}

/**
 * Updates the state after a delete and offers undo while the files are still in the recycle bin.
 * `startedAt` is when deleting began – restore matches recycle bin items deleted after that moment.
 */
function applyDeletion(
  files: SpFile[],
  result: BulkResult,
  permanent: boolean,
  kind: "delete" | "backup",
  startedAt: Date,
  note?: string,
) {
  const ok = new Set(result.succeeded);
  const deleted = files.filter((f) => ok.has(f.id));
  const freed = deleted.reduce((s, f) => s + f.size, 0);
  useApp.getState().removeFiles(result.succeeded, permanent);
  if (deleted.length) {
    const entry = record(kind, deleted, freed + deleted.reduce((s, f) => s + (f.versionBytes ?? 0), 0), { permanent, note }, startedAt);
    toast.success(`${plural(deleted.length, "Datei", "Dateien")} ${kind === "backup" ? "gesichert und gelöscht" : "gelöscht"}`, {
      description: permanent
        ? `${formatBytes(freed)} sofort freigegeben.`
        : `${formatBytes(freed)} liegen jetzt im Papierkorb – leere ihn, um den Speicher freizugeben.`,
      ...(permanent ? {} : { action: { label: "Rückgängig", onClick: () => void restoreEntryAction(entry.id) }, duration: 10_000 }),
    });
  }
  reportFailures(result, "gelöscht");
  void refreshQuota();
}

export async function deleteFilesAction(files: SpFile[], permanent: boolean, onProgress?: Progress) {
  const startedAt = new Date();
  const result = await source().deleteFiles(files, permanent, onProgress);
  applyDeletion(files, result, permanent, "delete", startedAt);
  return result;
}

/** Puts the files of a history entry back from the recycle bin. */
export async function restoreEntryAction(entryId: string, onProgress?: Progress): Promise<BulkResult | undefined> {
  const { history, site } = useApp.getState();
  const entry = history.find((e) => e.id === entryId);
  if (!entry || !site) return;
  const files = restorableFiles(entry);
  if (!files.length) {
    toast.info("Nichts wiederherzustellen");
    return;
  }
  try {
    const result = await source().restoreFiles(site, files, entry.at, onProgress, useApp.getState().scan?.drives);
    const ok = new Set(result.succeeded);
    const restored = files.filter((f) => ok.has(f.id));
    useApp.getState().addFiles(restored);
    useApp.getState().markRestored(entry.id, result.succeeded);
    if (restored.length) {
      const bytes = restored.reduce((s, f) => s + f.size, 0);
      record("restore", restored, bytes);
      toast.success(`${plural(restored.length, "Datei", "Dateien")} wiederhergestellt`, {
        description: `${formatBytes(bytes)} sind wieder an ihrem ursprünglichen Ort.`,
      });
    }
    reportFailures(result, "wiederhergestellt");
    void refreshQuota();
    return result;
  } catch (e) {
    toast.error("Wiederherstellen fehlgeschlagen", { description: errorMessage(e) });
  }
}

export async function cleanVersionsAction(files: SpFile[], onProgress?: Progress) {
  const result = await source().cleanVersions(files, onProgress);
  const ok = new Set(result.succeeded);
  const cleaned = files.filter((f) => ok.has(f.id));
  const freed = cleaned.reduce((s, f) => s + (f.versionBytes ?? 0), 0);
  useApp.getState().clearVersions(result.succeeded);
  if (cleaned.length) {
    record("versions", cleaned, freed);
    toast.success(`Versionsverlauf von ${plural(cleaned.length, "Datei", "Dateien")} bereinigt`, {
      description: `${formatBytes(freed)} freigegeben.`,
    });
  }
  reportFailures(result, "bereinigt");
  void refreshQuota();
  return result;
}

/** Reads the version history of the largest files – where old versions hurt most. */
export async function scanVersionsAction(onProgress?: Progress) {
  const { scan } = useApp.getState();
  if (!scan) return;
  const bySize = scan.files.toSorted((a, b) => b.size - a.size);
  const targets = new Map<string, SpFile>();
  // every version counts in full – the largest files and Office documents (saved most often) hold most of it
  for (const f of bySize.slice(0, 1000)) targets.set(f.id, f);
  for (const f of bySize.filter((f) => OFFICE_EXT.has(f.ext)).slice(0, 1000)) targets.set(f.id, f);

  try {
    const map = await source().scanVersions([...targets.values()], onProgress);
    useApp.getState().applyVersions(map);
    const bytes = [...map.values()].reduce((s, v) => s + v.bytes, 0);
    toast.success("Versionsverlauf analysiert", { description: `${formatBytes(bytes)} in alten Versionen gefunden.` });
  } catch (e) {
    toast.error("Versionsanalyse fehlgeschlagen", { description: errorMessage(e) });
  }
}

export async function emptyRecycleBinAction() {
  const { site, scan } = useApp.getState();
  if (!site) return;
  try {
    const before = scan?.quota?.deleted ?? 0;
    const { secondStage } = await source().emptyRecycleBin(site);
    useApp.getState().recycleBinEmptied(secondStage);
    if (secondStage) {
      record("recycle-bin", [], before);
      toast.success("Papierkorb geleert", { description: "Der Speicher ist freigegeben." });
    } else {
      record("recycle-bin", [], 0, { note: "Nur Stufe 1 – Stufe 2 erfordert Websitesammlungs-Adminrechte" });
      toast.warning("Papierkorb (Stufe 1) geleert", {
        description: "Für den endgültigen Papierkorb (Stufe 2) sind Websitesammlungs-Adminrechte nötig.",
      });
    }
    void refreshQuota();
  } catch (e) {
    toast.error("Papierkorb konnte nicht geleert werden", { description: errorMessage(e) });
  }
}

/* --------------------------------------------------------- version limits */

export async function loadVersionSettings(): Promise<LibraryVersionSetting[]> {
  const { site, scan } = useApp.getState();
  if (!site || !scan) return [];
  return source().getVersionSettings(site, scan.drives);
}

export async function setVersionLimitAction(setting: LibraryVersionSetting, limit: number) {
  const { site } = useApp.getState();
  if (!site) return false;
  try {
    await source().setVersionLimit(site, setting, limit);
    record("version-limit", [], 0, { note: `${setting.driveName}: höchstens ${formatNumber(limit)} Versionen` });
    toast.success(`Versionslimit für „${setting.driveName}“ gesetzt`, {
      description: `Ab sofort höchstens ${formatNumber(limit)} Versionen pro Datei.`,
    });
    return true;
  } catch (e) {
    toast.error("Versionslimit konnte nicht gesetzt werden", { description: errorMessage(e) });
    return false;
  }
}

/* ------------------------------------------- site-wide version management */

export async function loadVersionPolicy(): Promise<VersionPolicy | null> {
  const { site } = useApp.getState();
  return site ? source().getVersionPolicy(site) : null;
}

/** Applies a version policy to new and existing libraries of the open site. */
export async function setVersionPolicyAction(policy: Exclude<VersionPolicy, { mode: "tenant" }>) {
  const { site } = useApp.getState();
  if (!site) return false;
  try {
    await source().setVersionPolicy(site, policy);
    record("version-limit", [], 0, { note: `Ganze Site: ${describePolicy(policy)}` });
    toast.success("Versionsgrenzen gesetzt", {
      description: `${describePolicy(policy)} – für neue Bibliotheken sofort, für bestehende per SharePoint-Job.`,
    });
    return true;
  } catch (e) {
    toast.error("Versionsgrenzen konnten nicht gesetzt werden", { description: errorMessage(e) });
    return false;
  }
}

export async function versionPolicyProgress(): Promise<JobProgress | null> {
  const { site } = useApp.getState();
  return site ? source().versionPolicyProgress(site) : null;
}

/** Starts SharePoint's job that permanently trims old versions in every library of the open site. */
export async function startVersionTrimAction(plan: TrimPlan) {
  const { site, mode } = useApp.getState();
  if (!site) return false;
  try {
    await source().startVersionTrim(site, plan);
    useVersionJobs.getState().started(site.id, { plan, startedAt: new Date().toISOString(), demo: mode === "demo" });
    toast.success("Versionen werden gekürzt", {
      description: "SharePoint arbeitet die Bibliotheken im Hintergrund ab – das kann bei großen Sites Stunden dauern.",
    });
    return true;
  } catch (e) {
    toast.error("Kürzen konnte nicht gestartet werden", { description: errorMessage(e) });
    return false;
  }
}

export async function cancelVersionTrimAction() {
  const { site } = useApp.getState();
  if (!site) return;
  try {
    await source().cancelVersionTrim(site);
    useVersionJobs.getState().handled(site.id);
    toast.info("Kürzen gestoppt", { description: "Bereits gelöschte Versionen bleiben gelöscht." });
  } catch (e) {
    toast.error("Kürzen konnte nicht gestoppt werden", { description: errorMessage(e) });
  }
}

/**
 * Progress of the trim job of the open site. When a job started here has finished, its result is taken over
 * once: history entry, fresh quota and storage breakdown, and the per-file version figures are read again.
 */
export async function versionTrimProgress(): Promise<JobProgress | null> {
  const { site } = useApp.getState();
  if (!site) return null;
  const progress = await source().versionTrimProgress(site);
  const job = useVersionJobs.getState().trims[site.id];
  if (progress.state !== "done" || !job || job.handled) return progress;
  useVersionJobs.getState().handled(site.id);
  const released = progress.releasedBytes ?? 0;
  record("versions", [], released, { note: `Ganze Site: ${TRIM_CHOICES.find((c) => sameTrimPlan(c.plan, job.plan))?.label ?? "alte Versionen gekürzt"}` });
  toast.success("Versionen gekürzt", {
    description: released ? `${formatBytes(released)} freigegeben.` : "SharePoint hat den Job abgeschlossen.",
  });
  const { scan, mode } = useApp.getState();
  if (mode === "demo" && scan?.quota && released) {
    useApp.getState().setQuota({ ...scan.quota, used: Math.max(0, scan.quota.used - released), remaining: scan.quota.remaining + released });
  } else void refreshQuota();
  const now = useApp.getState().scan;
  if (now) void inspectStorage(site, now, "never");
  if (now?.versionsScannedAt) void scanVersionsAction();
  return progress;
}

const sameTrimPlan = (a: TrimPlan, b: TrimPlan) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Deletes all old versions of the analysed files that have not been changed for at least `days` days – finished
 * files need no history. Into the recycle bin (each version by its label, restorable in SharePoint for 93 days)
 * or permanently (all versions of a file in one call). Files still being worked on are not touched.
 */
export async function deleteStaleVersionsAction(days: number, permanent: boolean, onProgress?: Progress) {
  const { scan } = useApp.getState();
  if (!scan) return;
  const now = Date.now();
  const targets = scan.files.filter((f) => (f.versionCount ?? 1) > 1 && isUnchangedFor(f, days, now));
  if (!targets.length) {
    toast.info("Nichts zu löschen", { description: `Keine analysierte Datei mit alten Versionen ist seit ${formatNumber(days)} Tagen unverändert.` });
    return;
  }
  const note = `Alle alten Versionen von Dateien, die seit ${formatNumber(days)} Tagen unverändert sind`;
  try {
    if (permanent) {
      const result = await source().cleanVersions(targets, onProgress);
      const ok = new Set(result.succeeded);
      const cleaned = targets.filter((f) => ok.has(f.id));
      const freed = cleaned.reduce((s, f) => s + (f.versionBytes ?? 0), 0);
      useApp.getState().clearVersions(result.succeeded);
      if (cleaned.length) {
        record("versions", cleaned, freed, { permanent: true, note });
        toast.success(`Alte Versionen von ${plural(cleaned.length, "Datei", "Dateien")} endgültig gelöscht`, {
          description: `${formatBytes(freed)} freigegeben.`,
        });
      }
      reportFailures(result, "bereinigt");
    } else {
      // deleting one by one needs the version labels of the analysis
      const jobs = targets.flatMap((file) => {
        const versions = (file.versionHistory ?? []).filter((v) => v.id);
        return versions.length ? [{ file, versions }] : [];
      });
      if (jobs.length < targets.length) {
        toast.warning(`${plural(targets.length - jobs.length, "Datei", "Dateien")} übersprungen`, {
          description: "Ihr Versionsverlauf wurde mit einer älteren App-Version analysiert – einmal neu analysieren, dann klappt es.",
        });
      }
      const result = await source().deleteVersions(jobs, false, onProgress);
      useApp.getState().removeVersions(result.deleted, false);
      const done = jobs.filter((j) => result.deleted.has(j.file.id));
      const versions = [...result.deleted.values()].reduce((s, list) => s + list.length, 0);
      const bytes = [...result.deleted.values()].flat().reduce((s, v) => s + v.bytes, 0);
      if (done.length) {
        record("versions", done.map((j) => j.file), bytes, { permanent: false, note });
        toast.success(`${plural(versions, "Version", "Versionen")} in den Papierkorb verschoben`, {
          description: `${formatBytes(bytes)} aus ${plural(done.length, "Datei", "Dateien")} – im SharePoint-Papierkorb 93 Tage wiederherstellbar; frei wird der Speicher beim Leeren.`,
        });
      }
      reportFailures({ succeeded: [...result.deleted.keys()], failed: result.failed }, "bereinigt");
    }
  } catch (e) {
    toast.error("Versionen konnten nicht gelöscht werden", { description: errorMessage(e) });
  }
  void refreshQuota();
}

/* ------------------------------------------------- backup & delete (desktop) */

export function canUseDesktopFeatures() {
  return Boolean(desktopBridge());
}

/**
 * Downloads the files into a local folder – laid out as chosen, with their original modification date and a
 * table of contents – then deletes what was saved.
 */
export async function backupAndDeleteAction(
  files: SpFile[],
  { folder, permanent, layout = "site" }: { folder: string; permanent: boolean; layout?: BackupLayout },
  onProgress?: (phase: "download" | "delete", done: number, total: number) => void,
) {
  const bridge = desktopBridge();
  if (!bridge) throw new Error("Nur in der Desktop-App verfügbar.");
  const { mode, site, scan } = useApp.getState();
  const siteName = site?.name ?? scan?.site.name ?? "Site";
  const saved: SpFile[] = [];
  const copies: BackupCopy[] = [];
  const failed: BulkResult["failed"] = [];

  for (let i = 0; i < files.length; i += 20) {
    const chunk = files.slice(i, i + 20);
    const urls = await source().getDownloadUrls(chunk);
    const jobs = chunk.flatMap((f) => {
      const url = urls.get(f.id);
      if (!url) {
        failed.push({ id: f.id, error: "Download-Link nicht verfügbar" });
        return [];
      }
      const relativePath = backupSegments(f, layout, siteName).join("/");
      return [{ id: f.id, url, relativePath, size: mode === "live" ? f.size : undefined, modified: f.modified }];
    });
    const res = await bridge.downloadFiles(folder, jobs);
    const ok = new Set(res.succeeded);
    for (const f of chunk) {
      if (!ok.has(f.id)) continue;
      saved.push(f);
      copies.push({ file: f, site: siteName, local: res.paths?.[f.id] ?? backupSegments(f, layout, siteName).join("/") });
    }
    failed.push(...res.failed);
    onProgress?.("download", Math.min(i + chunk.length, files.length), files.length);
  }

  if (failed.length) {
    toast.error(`${plural(failed.length, "Datei konnte", "Dateien konnten")} nicht gesichert werden – sie bleiben in SharePoint`, {
      description: failed[0].error,
    });
  }
  if (!saved.length) return { succeeded: [], failed };

  // the copies are complete – a missing table of contents is no reason to keep the originals
  let index: string | undefined;
  try {
    const { backupIndexCsv } = await import("./csv");
    index = await bridge.writeBackupIndex(folder, backupIndexCsv(copies));
  } catch (e) {
    toast.warning("Inhaltsverzeichnis konnte nicht geschrieben werden", { description: errorMessage(e) });
  }

  const startedAt = new Date();
  const result = await source().deleteFiles(saved, permanent, (d, t) => onProgress?.("delete", d, t));
  applyDeletion(saved, result, permanent, "backup", startedAt, `Gesichert in ${folder}${index ? ` · Inhaltsverzeichnis: ${index}` : ""}`);
  return { succeeded: result.succeeded, failed: [...failed, ...result.failed] };
}

/* -------------------------------------------------- compress media (desktop) */

export interface CompressOutcome {
  file: SpFile;
  status: "done" | "skipped" | "failed";
  before: number;
  after?: number;
  error?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Re-encodes videos/images locally, uploads the result as a new version of the same file and deletes
 * the old versions – only then is the space actually released. Optionally keeps the originals locally.
 */
export async function compressFilesAction(
  files: SpFile[],
  { quality, backupFolder }: { quality: CompressQuality; backupFolder?: string },
  onFile?: (index: number, outcome?: CompressOutcome) => void,
): Promise<CompressOutcome[]> {
  const { mode } = useApp.getState();
  const bridge = desktopBridge();
  const outcomes: CompressOutcome[] = [];

  for (const [index, file] of files.entries()) {
    onFile?.(index);
    const kind = file.category === "video" ? "video" : "image";
    let outcome: CompressOutcome;
    try {
      if (mode === "demo") {
        await sleep(450);
        const ratio = kind === "video" ? (quality === "strong" ? 0.28 : 0.42) : quality === "strong" ? 0.4 : 0.6;
        outcome = { file, status: "done", before: file.size, after: Math.round(file.size * ratio) };
      } else {
        if (!bridge) throw new Error("Nur in der Desktop-App verfügbar.");
        const url = (await source().getDownloadUrls([file])).get(file.id);
        if (!url) throw new Error("Download-Link nicht verfügbar");
        const res = await bridge.compressFile({
          url,
          name: file.name,
          kind,
          quality,
          ...(backupFolder ? { backupFolder, relativePath: `${file.path}/${file.name}` } : {}),
        });
        if (res.compressedBytes > res.originalBytes * 0.9) {
          await bridge.discardFile(res.tempId);
          outcome = { file, status: "skipped", before: res.originalBytes, after: res.compressedBytes };
        } else {
          await bridge.uploadFile(res.tempId, await source().createUploadSession(file));
          // the original is now an old version – delete it, otherwise nothing is freed
          const cleaned = await source().cleanVersions([file]);
          if (cleaned.failed.length) throw new Error(`Hochgeladen, aber alte Versionen nicht gelöscht: ${cleaned.failed[0].error}`);
          outcome = { file, status: "done", before: res.originalBytes, after: res.compressedBytes };
        }
      }
    } catch (e) {
      outcome = { file, status: "failed", before: file.size, error: errorMessage(e) };
    }
    outcomes.push(outcome);
    onFile?.(index, outcome);
  }

  const done = outcomes.filter((o) => o.status === "done");
  const sizes = new Map(done.map((o) => [o.file.id, o.after!]));
  const freed = done.reduce((s, o) => s + o.before - o.after! + (o.file.versionBytes ?? 0), 0);
  if (done.length) {
    useApp.getState().updateFiles(sizes, freed);
    record("compress", done.map((o) => o.file), freed, { note: quality === "strong" ? "Starke Komprimierung" : "Ausgewogene Komprimierung" });
    toast.success(`${plural(done.length, "Datei", "Dateien")} komprimiert`, { description: `${formatBytes(freed)} freigegeben.` });
    void refreshQuota();
  }
  return outcomes;
}

/* ---------------------------------------------------------------- retention */

export interface RetentionCheck {
  /** labelled as record – cannot be deleted, skipped */
  blocked: { file: SpFile; label: string }[];
  /** deletable, but retained: the space stays used in the Preservation Hold Library until the period ends */
  retained: { file: SpFile; label: string }[];
  checked: number;
}

/** Checks retention labels before deleting (up to 1000 files, the largest first). */
export async function checkRetention(files: SpFile[]): Promise<RetentionCheck> {
  const subset = files.toSorted((a, b) => b.size - a.size).slice(0, 1000);
  const labels = await source().getRetentionLabels(subset);
  const blocked: RetentionCheck["blocked"] = [];
  const retained: RetentionCheck["retained"] = [];
  for (const f of subset) {
    const info = labels.get(f.id);
    if (!info) continue;
    if (!info.deleteAllowed) blocked.push({ file: f, label: info.name });
    else if (info.retains) retained.push({ file: f, label: info.name });
  }
  return { blocked, retained, checked: subset.length };
}

export async function loadPreservationHold() {
  const { site } = useApp.getState();
  if (!site) return null;
  return source().getPreservationHold(site);
}
