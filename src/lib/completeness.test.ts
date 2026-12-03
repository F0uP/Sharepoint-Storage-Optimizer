import { describe, expect, it } from "vitest";
import { incompleteLibraries } from "./completeness";
import type { StorageMetrics } from "./storage-breakdown";
import type { DriveSummary } from "./types";

const drive = (id: string, fileCount: number): DriveSummary => ({ id, name: `Bibliothek ${id}`, webUrl: "", fileCount, totalBytes: 0 });
const counted = (entries: [string, number][]) =>
  new Map<string, StorageMetrics>(entries.map(([id, files]) => [id, { files, currentBytes: 0, totalBytes: 0 }]));

describe("incompleteLibraries", () => {
  it("reports libraries SharePoint counts clearly more files for, largest gap first", () => {
    const drives = [drive("a", 200_000), drive("b", 1_000), drive("c", 10_000)];
    const metrics = counted([
      ["a", 1_100_000],
      ["b", 1_000],
      ["c", 50_000],
    ]);
    expect(incompleteLibraries(drives, metrics)).toEqual([
      { name: "Bibliothek a", expected: 1_100_000, read: 200_000 },
      { name: "Bibliothek c", expected: 50_000, read: 10_000 },
    ]);
  });

  it("tolerates files added since the scan", () => {
    expect(incompleteLibraries([drive("a", 9_950)], counted([["a", 10_000]]))).toEqual([]);
    expect(incompleteLibraries([drive("a", 100_000)], counted([["a", 100_900]]))).toEqual([]);
  });

  it("skips libraries without metrics", () => {
    expect(incompleteLibraries([drive("a", 10)], new Map())).toEqual([]);
  });
});
