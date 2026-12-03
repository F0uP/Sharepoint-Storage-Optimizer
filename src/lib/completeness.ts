import type { StorageMetrics } from "./storage-breakdown";
import type { DriveSummary } from "./types";

export interface LibraryGap {
  name: string;
  /** files SharePoint counts */
  expected: number;
  /** files the scan read */
  read: number;
}

/**
 * Libraries for which SharePoint counts clearly more files than the scan read – largest gap first. Small
 * differences are normal (files added since the scan) and not reported.
 */
export function incompleteLibraries(drives: DriveSummary[], metrics: Map<string, StorageMetrics>): LibraryGap[] {
  const gaps: LibraryGap[] = [];
  for (const d of drives) {
    const expected = metrics.get(d.id)?.files;
    if (expected === undefined) continue;
    if (expected - d.fileCount > Math.max(50, expected * 0.01)) gaps.push({ name: d.name, expected, read: d.fileCount });
  }
  return gaps.sort((a, b) => b.expected - b.read - (a.expected - a.read));
}
