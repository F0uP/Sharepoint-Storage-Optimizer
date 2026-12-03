import { describe, expect, it } from "vitest";
import { makeScan, GB } from "../../tests/factories";
import { inBytes, storageBreakdown, type SiteMetrics } from "./storage-breakdown";
import type { DriveSummary } from "./types";

const TB = 1024 * GB;
const drive = (id: string, totalBytes: number, fileCount = 1000, webUrl = ""): DriveSummary => ({ id, name: `Bibliothek ${id}`, webUrl, fileCount, totalBytes });

function scanOf(drives: DriveSummary[], used: number, deleted = 0) {
  return makeScan([], { drives, quota: { total: 25 * TB, used, remaining: 25 * TB - used, deleted } });
}

describe("storageBreakdown", () => {
  it("explains a quota far above the current files: old versions, recycle bin, retention, rest", () => {
    // the case from the field: 1.6 TB used, 719 GB of files
    const scan = scanOf([drive("a", 600 * GB, 200_000), drive("b", 119 * GB, 50_135)], 1600 * GB, 40 * GB);
    const metrics: SiteMetrics = {
      libraries: new Map([
        ["a", { files: 200_000, currentBytes: 600 * GB, totalBytes: 1400 * GB }],
        ["b", { files: 50_135, currentBytes: 119 * GB, totalBytes: 129 * GB }],
      ]),
      hold: { bytes: 21 * GB, files: 300 },
    };
    const result = storageBreakdown(scan, metrics)!;
    expect(result.segments.map((s) => [s.id, Math.round(s.bytes / GB)])).toEqual([
      ["files", 719],
      ["versions", 810],
      ["recycle", 40],
      ["hold", 21],
      ["other", 10],
    ]);
    expect(result.segments.reduce((s, x) => s + x.bytes, 0)).toBe(1600 * GB);
    expect(result.libraries.map((l) => [l.id, Math.round(l.versionBytes / GB)])).toEqual([
      ["a", 800],
      ["b", 10],
    ]);
  });

  it("shows files SharePoint has but the scan did not read", () => {
    const scan = scanOf([drive("a", 200 * GB)], 1000 * GB);
    const metrics: SiteMetrics = { libraries: new Map([["a", { files: 9000, currentBytes: 900 * GB, totalBytes: 950 * GB }]]), hold: null };
    const result = storageBreakdown(scan, metrics)!;
    expect(result.segments.find((s) => s.id === "unread")!.bytes).toBe(700 * GB);
  });

  it("ignores small differences and libraries without metrics", () => {
    const scan = scanOf([drive("a", 100 * GB), drive("b", 50 * GB)], 300 * GB);
    const metrics: SiteMetrics = { libraries: new Map([["a", { files: 1, currentBytes: 100.5 * GB, totalBytes: 180 * GB }]]) };
    const result = storageBreakdown(scan, metrics)!;
    expect(result.segments.map((s) => s.id)).toEqual(["files", "versions", "other"]);
    expect(result).toMatchObject({ unknownLibraries: 1, holdKnown: false });
  });

  it("does not count the retention library twice when it was scanned as a library", () => {
    const scan = scanOf([drive("a", 100 * GB), drive("h", 5 * GB, 10, "https://x/sites/a/PreservationHoldLibrary")], 200 * GB);
    const result = storageBreakdown(scan, { libraries: new Map(), hold: { bytes: 5 * GB, files: 10 } })!;
    expect(result.segments.find((s) => s.id === "hold")).toBeUndefined();
  });

  it("needs the used storage", () => {
    expect(storageBreakdown(makeScan([], { quota: undefined }), null)).toBeNull();
  });
});

describe("inBytes", () => {
  it("recognises figures in KB", () => {
    expect(inBytes({ files: 1, currentBytes: 100 * 1024 ** 2, totalBytes: 200 * 1024 ** 2 }, 100 * GB)).toEqual({
      files: 1,
      currentBytes: 100 * GB,
      totalBytes: 200 * GB,
    });
    // bytes stay bytes – also when the scan read clearly less
    expect(inBytes({ files: 1, currentBytes: 900 * GB, totalBytes: 950 * GB }, 200 * GB).currentBytes).toBe(900 * GB);
  });
});
