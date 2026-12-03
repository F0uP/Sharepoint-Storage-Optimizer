import { describe, expect, it } from "vitest";
import { makeFile, MB } from "../../tests/factories";
import {
  describePolicy,
  estimateStale,
  estimateTrim,
  isUnchangedFor,
  parseJobProgress,
  parseVersionPolicy,
  policyParameters,
  trimParameters,
  versionsToDelete,
  type OldVersion,
} from "./version-trim";

const DAY = 864e5;
const NOW = Date.parse("2026-12-01T12:00:00Z");
/** one old version per `everyDays` days, newest first */
const history = (count: number, everyDays: number, bytes = MB): OldVersion[] =>
  Array.from({ length: count }, (_, i) => ({ bytes, at: NOW - (i + 1) * everyDays * DAY }));

describe("trimParameters", () => {
  it("sends SharePoint's mode numbers with -1 for unused fields", () => {
    expect(trimParameters({ mode: "age", days: 180 })).toEqual({ BatchDeleteMode: 0, DeleteOlderThanDays: 180, MajorVersionLimit: -1, MajorWithMinorVersionsLimit: -1 });
    expect(trimParameters({ mode: "count", keep: 100 })).toEqual({ BatchDeleteMode: 1, DeleteOlderThanDays: -1, MajorVersionLimit: 100, MajorWithMinorVersionsLimit: 10 });
    expect(trimParameters({ mode: "automatic" })).toEqual({ BatchDeleteMode: 2, DeleteOlderThanDays: -1, MajorVersionLimit: -1, MajorWithMinorVersionsLimit: -1 });
  });
});

describe("versionsToDelete", () => {
  it("deletes by age, never versions younger than 30 days", () => {
    const h = history(10, 20); // 20 … 200 days old
    expect(versionsToDelete(h, { mode: "age", days: 90 }, NOW)).toHaveLength(6);
    expect(versionsToDelete(h, { mode: "age", days: 7 }, NOW)).toHaveLength(9);
  });

  it("keeps the newest versions by count – the current version counts, too", () => {
    expect(versionsToDelete(history(10, 1), { mode: "count", keep: 4 }, NOW)).toEqual(history(10, 1).slice(3));
    expect(versionsToDelete(history(2, 1), { mode: "count", keep: 100 }, NOW)).toEqual([]);
  });

  it("keeps one version per period for automatic limits", () => {
    // daily saves for a year: all of the last 30 days, then fewer and fewer
    const h = history(365, 1);
    const kept = h.length - versionsToDelete(h, { mode: "automatic" }, NOW).length;
    expect(kept).toBeGreaterThan(29 + 30 + 100);
    expect(kept).toBeLessThan(29 + 30 + 120 + 30);
    // never more than 500 including the current version
    const many = history(800, 0.01);
    expect(many.length - versionsToDelete(many, { mode: "automatic" }, NOW).length).toBe(499);
  });
});

describe("estimateTrim", () => {
  it("adds up what a plan frees in the analysed files", () => {
    const files = [
      makeFile({ versionBytes: 10 * MB, versionHistory: history(10, 60) }),
      makeFile({ versionBytes: 2 * MB, versionHistory: history(2, 5) }),
      makeFile(),
    ];
    expect(estimateTrim(files, { mode: "age", days: 365 }, NOW)).toEqual({ analyzedFiles: 2, analyzedBytes: 12 * MB, files: 1, versions: 4, bytes: 4 * MB });
  });
});

describe("versions of unchanged files", () => {
  const changed = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

  it("counts a file as finished once it was not changed for the given days", () => {
    expect(isUnchangedFor({ modified: changed(91) }, 90, NOW)).toBe(true);
    expect(isUnchangedFor({ modified: changed(89) }, 90, NOW)).toBe(false);
    expect(isUnchangedFor({ modified: "kaputt" }, 90, NOW)).toBe(false);
    expect(isUnchangedFor({ modified: changed(400) }, 0, NOW)).toBe(false);
  });

  it("estimates the old versions of finished files only", () => {
    const files = [
      makeFile({ modified: changed(200), versionCount: 11, versionBytes: 40 * MB }),
      makeFile({ modified: changed(10), versionCount: 5, versionBytes: 8 * MB }), // still being worked on
      makeFile({ modified: changed(300), versionCount: 1, versionBytes: 0 }), // no old versions
      makeFile({ modified: changed(300) }), // not analysed
    ];
    expect(estimateStale(files, 90, NOW)).toEqual({ analyzedFiles: 3, files: 1, versions: 10, bytes: 40 * MB });
  });
});

describe("parseJobProgress", () => {
  it("reads the JSON string SharePoint returns", () => {
    const value = JSON.stringify({ Status: "Completed", StorageReleasedInBytes: "1073741824", VersionsDeleted: 42, CompleteTimeInUTC: "2026-12-01T10:00:00Z" });
    expect(parseJobProgress({ value })).toMatchObject({ state: "done", releasedBytes: 1024 * MB, versionsDeleted: 42, completedAt: "2026-12-01T10:00:00.000Z" });
  });

  it("knows no job, running jobs and the .NET \"no date\"", () => {
    expect(parseJobProgress({ value: JSON.stringify({ Status: "NoRequestFound" }) }).state).toBe("none");
    expect(parseJobProgress(JSON.stringify({ Status: "InProgress" })).state).toBe("running");
    const timesOnly = { LastProcessTimeInUTC: "2026-12-01T09:00:00Z", CompleteTimeInUTC: "0001-01-01T00:00:00" };
    expect(parseJobProgress({ value: JSON.stringify(timesOnly) })).toMatchObject({ state: "running", completedAt: undefined });
    expect(parseJobProgress({ value: "kaputt" }).state).toBe("unknown");
  });
});

describe("version policy", () => {
  it("reads the site template", () => {
    expect(parseVersionPolicy({ MajorVersionLimit: -1 })).toEqual({ mode: "tenant" });
    expect(parseVersionPolicy({ MajorVersionLimit: 500, VersionPolicies: { DefaultTrimMode: 2 } })).toEqual({ mode: "automatic" });
    expect(parseVersionPolicy({ MajorVersionLimit: 100, VersionPolicies: { DefaultTrimMode: 1, DefaultExpireAfterDays: 365 } })).toEqual({
      mode: "limit",
      majorVersionLimit: 100,
      expireAfterDays: 365,
    });
    expect(describePolicy({ mode: "limit", majorVersionLimit: 100, expireAfterDays: 365 })).toBe("Höchstens 100 Versionen, keine älter als 365 Tage");
  });

  it("builds the job parameters for existing libraries", () => {
    expect(policyParameters({ mode: "automatic" })).toEqual({ enableAutoTrim: true, majorVersionLimit: -1, majorWithMinorVersionsLimit: -1, expireAfterDays: -1 });
    expect(policyParameters({ mode: "limit", majorVersionLimit: 100, expireAfterDays: 0 })).toEqual({
      enableAutoTrim: false,
      majorVersionLimit: 100,
      majorWithMinorVersionsLimit: 10,
      expireAfterDays: 0,
    });
  });
});
