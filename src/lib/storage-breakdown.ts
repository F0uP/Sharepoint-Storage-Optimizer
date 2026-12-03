import type { ScanResult } from "./types";

/**
 * Where the storage of a site goes. The quota counts far more than the current files: every old version
 * in full, the recycle bin (both stages), retained copies (Preservation Hold Library) and lists, pages and
 * system data. SharePoint's storage metrics per library tell current files and old versions apart.
 */

/** SharePoint's StorageMetrics of a library or folder (subfolders included). */
export interface StorageMetrics {
  files: number;
  /** current version of every file (TotalFileStreamSize) */
  currentBytes: number;
  /** current versions, old versions and metadata (TotalSize) */
  totalBytes: number;
}

export interface SiteMetrics {
  /** by drive id – libraries whose metrics are not available are missing */
  libraries: Map<string, StorageMetrics>;
  /** Preservation Hold Library: null = there is none, undefined = not available */
  hold?: { bytes: number; files: number } | null;
}

/** Old versions and metadata. */
export const versionBytes = (m: StorageMetrics) => Math.max(0, m.totalBytes - m.currentBytes);

/**
 * StorageMetrics are documented in bytes, some sources report KB. The current files of a library must
 * roughly match what the scan read – if they only do after × 1024, the figures are KB.
 */
export function inBytes(m: StorageMetrics, scannedBytes: number): StorageMetrics {
  if (scannedBytes > 0 && m.currentBytes > 0 && m.currentBytes * 100 < scannedBytes) {
    const ratio = (m.currentBytes * 1024) / scannedBytes;
    if (ratio > 0.5 && ratio < 2) return { ...m, currentBytes: m.currentBytes * 1024, totalBytes: m.totalBytes * 1024 };
  }
  return m;
}

export type SegmentId = "files" | "unread" | "versions" | "recycle" | "hold" | "other";

export interface StorageSegment {
  id: SegmentId;
  bytes: number;
}

export interface LibraryStorage {
  id: string;
  name: string;
  /** files SharePoint counts / files the scan read */
  files: number;
  readFiles: number;
  currentBytes: number;
  versionBytes: number;
}

export interface StorageBreakdown {
  used: number;
  /** display order; empty parts are left out */
  segments: StorageSegment[];
  /** libraries without metrics – their old versions are part of "other" */
  unknownLibraries: number;
  /** whether the retention library could be checked */
  holdKnown: boolean;
  /** largest first by old versions */
  libraries: LibraryStorage[];
}

/** less than this is noise (files added since the scan) */
const unreadThreshold = (current: number) => Math.max(100 * 1024 ** 2, current * 0.01);

export function storageBreakdown(scan: ScanResult, metrics: SiteMetrics | null): StorageBreakdown | null {
  const used = scan.quota?.used;
  if (!used) return null;
  let files = 0;
  let unread = 0;
  let versions = 0;
  let unknownLibraries = 0;
  const libraries: LibraryStorage[] = [];

  for (const d of scan.drives) {
    files += d.totalBytes;
    const raw = metrics?.libraries.get(d.id);
    if (!raw) {
      unknownLibraries++;
      continue;
    }
    const m = inBytes(raw, d.totalBytes);
    const old = versionBytes(m);
    versions += old;
    const gap = m.currentBytes - d.totalBytes;
    if (gap > unreadThreshold(m.currentBytes)) unread += gap;
    libraries.push({ id: d.id, name: d.name, files: m.files, readFiles: d.fileCount, currentBytes: m.currentBytes, versionBytes: old });
  }

  // the retention library is hidden and never scanned – unless Graph listed it as a library
  const holdScanned = scan.drives.some((d) => /\/PreservationHoldLibrary\/?$/i.test(d.webUrl));
  const hold = holdScanned ? 0 : (metrics?.hold?.bytes ?? 0);
  const recycle = scan.quota?.deleted ?? 0;
  const other = Math.max(0, used - files - unread - versions - recycle - hold);

  const segments: StorageSegment[] = (
    [
      { id: "files", bytes: files },
      { id: "unread", bytes: unread },
      { id: "versions", bytes: versions },
      { id: "recycle", bytes: recycle },
      { id: "hold", bytes: hold },
      { id: "other", bytes: other },
    ] satisfies StorageSegment[]
  ).filter((s) => s.id === "files" || s.bytes > 0);

  return {
    used,
    segments,
    unknownLibraries,
    holdKnown: holdScanned || metrics?.hold !== undefined,
    libraries: libraries.sort((a, b) => b.versionBytes - a.versionBytes),
  };
}
