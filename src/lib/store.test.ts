import { beforeEach, describe, expect, it } from "vitest";
import { GB, MB, makeFile, makeScan } from "../../tests/factories";
import { useApp } from "./store";
import type { AiResult } from "./types";

const fileA = makeFile({ size: 100 * MB, versionBytes: 20 * MB });
const fileB = makeFile({ size: 50 * MB, versionBytes: 30 * MB, versionCount: 4 });

const ai: AiResult = {
  createdAt: "",
  provider: "OpenAI",
  model: "m",
  analyzedFiles: 2,
  summary: "",
  tips: [],
  recommendations: [
    { fileId: fileA.id, action: "delete", priority: "high", reason: "a" },
    { fileId: fileB.id, action: "archive", priority: "low", reason: "b" },
  ],
};

beforeEach(() => {
  useApp.getState().reset();
  // demo mode: no IndexedDB persistence in tests
  useApp.setState({ mode: "demo" });
  useApp.getState().setScan(makeScan([fileA, fileB]), ai);
});

const state = () => useApp.getState();

describe("removeFiles", () => {
  it("frees quota immediately when deleting permanently", () => {
    state().removeFiles([fileA.id], true);
    expect(state().scan!.files.map((f) => f.id)).toEqual([fileB.id]);
    expect(state().scan!.quota!.used).toBe(50 * GB - 120 * MB);
    expect(state().cleanup).toEqual({ freedBytes: 120 * MB, recycledBytes: 0, files: 1 });
  });

  it("moves bytes to the recycle bin otherwise", () => {
    state().removeFiles([fileA.id], false);
    expect(state().scan!.quota!.used).toBe(50 * GB);
    expect(state().scan!.quota!.deleted).toBe(2 * GB + 120 * MB);
    expect(state().cleanup.recycledBytes).toBe(120 * MB);
  });

  it("drops AI recommendations of deleted files and updates library totals", () => {
    state().removeFiles([fileA.id], true);
    expect(state().ai!.recommendations.map((r) => r.fileId)).toEqual([fileB.id]);
    expect(state().scan!.drives[0]).toMatchObject({ fileCount: 1, totalBytes: 50 * MB });
  });
});

describe("versions and recycle bin", () => {
  it("clears version history and frees its bytes", () => {
    state().clearVersions([fileB.id]);
    const b = state().scan!.files.find((f) => f.id === fileB.id)!;
    expect(b).toMatchObject({ versionBytes: 0, versionCount: 1 });
    expect(state().scan!.quota!.used).toBe(50 * GB - 30 * MB);
    expect(state().cleanup.freedBytes).toBe(30 * MB);
  });

  it("removes single versions – into the recycle bin they still count", () => {
    const history = [
      { bytes: 10 * MB, at: 3, id: "3.0" },
      { bytes: 10 * MB, at: 2, id: "2.0" },
      { bytes: 10 * MB, at: 1, id: "1.0" },
    ];
    useApp.setState({ scan: { ...state().scan!, files: [fileA, { ...fileB, versionHistory: history }] } });
    state().removeVersions(new Map([[fileB.id, history.slice(1)]]), false);
    const b = state().scan!.files.find((f) => f.id === fileB.id)!;
    expect(b).toMatchObject({ versionCount: 2, versionBytes: 10 * MB, versionHistory: [history[0]] });
    expect(state().scan!.quota).toMatchObject({ used: 50 * GB, deleted: 2 * GB + 20 * MB });
    expect(state().cleanup.recycledBytes).toBe(20 * MB);

    // permanently, and nothing left: no old versions any more
    state().removeVersions(new Map([[fileB.id, [history[0]]]]), true);
    expect(state().scan!.files.find((f) => f.id === fileB.id)).toMatchObject({ versionCount: 1, versionBytes: 0, versionHistory: [] });
    expect(state().scan!.quota!.used).toBe(50 * GB - 10 * MB);
  });

  it("accounts for an emptied recycle bin only when stage 2 was purged too", () => {
    state().recycleBinEmptied(false);
    expect(state().scan!.quota!.deleted).toBe(2 * GB);
    state().recycleBinEmptied(true);
    expect(state().scan!.quota!.deleted).toBe(0);
    expect(state().scan!.quota!.used).toBe(48 * GB);
  });
});

describe("AI recommendations", () => {
  it("can dismiss recommendations", () => {
    state().dismissAi([fileB.id]);
    expect(state().ai!.recommendations.map((r) => r.fileId)).toEqual([fileA.id]);
  });

  it("puts restored files back and takes them out of the recycle bin", () => {
    state().removeFiles([fileA.id], false);
    expect(state().scan!.quota!.deleted).toBe(2 * GB + 120 * MB);
    state().addFiles([fileA, fileA]);
    expect(state().scan!.files.map((f) => f.id)).toEqual([fileB.id, fileA.id]);
    expect(state().scan!.quota!.deleted).toBe(2 * GB);
    expect(state().cleanup).toMatchObject({ recycledBytes: 0, files: 0 });
  });

  it("applies compressed sizes and the freed space", () => {
    state().updateFiles(new Map([[fileB.id, 10 * MB]]), 70 * MB);
    const b = state().scan!.files.find((f) => f.id === fileB.id)!;
    expect(b).toMatchObject({ size: 10 * MB, versionBytes: 0, versionCount: 1 });
    expect(state().scan!.quota!.used).toBe(50 * GB - 70 * MB);
    expect(state().cleanup.freedBytes).toBe(70 * MB);
  });

  it("records history and restored ids", async () => {
    const { createEntry } = await import("./history");
    const entry = createEntry("delete", [fileA], 100 * MB, { permanent: false });
    state().pushHistory(entry);
    state().markRestored(entry.id, [fileA.id]);
    expect(state().history[0]).toMatchObject({ id: entry.id, restoredIds: [fileA.id] });
  });

  it("resets everything per site", () => {
    state().setSyncing({ items: 3 });
    state().selectSite({ id: "other", name: "Andere", webUrl: "https://x.sharepoint.com/sites/o" });
    expect(state()).toMatchObject({ scan: null, ai: null, view: "overview", syncing: null });
  });

  it("takes an updated scan and drops AI advice for files that are gone", async () => {
    const updated = makeScan([fileB], { scannedAt: "2026-11-25T00:00:00Z" });
    await state().applySync(updated);
    expect(state().scan).toBe(updated);
    expect(state().ai!.recommendations.map((r) => r.fileId)).toEqual([fileB.id]);
  });
});
