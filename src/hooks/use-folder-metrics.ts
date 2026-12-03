import { useCallback, useState } from "react";
import { loadFolderMetrics } from "@/lib/actions";
import { libraryOf, type FolderTree } from "@/lib/folders";
import { inBytes, type StorageMetrics } from "@/lib/storage-breakdown";
import { useApp } from "@/lib/store";

export type FolderMetricsState = StorageMetrics | "loading" | "unavailable";

/** results per scan and folder – reopening the panel does not ask SharePoint again */
const cache = new Map<string, StorageMetrics | "unavailable">();

/**
 * SharePoint's storage metrics of folders – their size including old versions. Loaded on request, a few at a
 * time; libraries come from the metrics already loaded for the site.
 */
export function useFolderMetrics(tree: FolderTree) {
  const scan = useApp((s) => s.scan);
  const siteMetrics = useApp((s) => s.metrics);
  const [loading, setLoading] = useState<Record<string, true>>({});
  // bumped when a result arrives – results themselves live in the cache
  const [, setVersion] = useState(0);
  const scanKey = scan ? `${scan.site.id}:${scan.scannedAt}` : "";

  const known = useCallback(
    (path: string): StorageMetrics | undefined => {
      const drive = scan && libraryOf(scan.drives, path);
      const m = drive?.name === path ? siteMetrics?.libraries.get(drive.id) : undefined;
      return m && inBytes(m, tree.byPath.get(path)?.bytes ?? 0);
    },
    [scan, siteMetrics, tree],
  );

  const load = useCallback(
    async (paths: string[]) => {
      const todo = paths.filter((p) => !known(p) && !cache.has(`${scanKey}:${p}`));
      if (!todo.length) return;
      setLoading((s) => ({ ...s, ...Object.fromEntries(todo.map((p) => [p, true] as const)) }));
      const queue = [...todo];
      const worker = async () => {
        for (let path = queue.shift(); path; path = queue.shift()) {
          let result: StorageMetrics | "unavailable";
          try {
            const m = await loadFolderMetrics(path);
            result = m ? inBytes(m, tree.byPath.get(path)?.bytes ?? 0) : "unavailable";
          } catch {
            result = "unavailable";
          }
          cache.set(`${scanKey}:${path}`, result);
          setVersion((v) => v + 1);
        }
      };
      await Promise.all(Array.from({ length: 4 }, worker));
    },
    [known, scanKey, tree],
  );

  const get = (path: string): FolderMetricsState | undefined =>
    known(path) ?? cache.get(`${scanKey}:${path}`) ?? (loading[path] ? "loading" : undefined);

  return { get, load };
}
