import { useMemo } from "react";
import { storageBreakdown } from "@/lib/storage-breakdown";
import { useApp } from "@/lib/store";

/** What the used storage of the open site is made of (see lib/storage-breakdown.ts). */
export function useStorageBreakdown() {
  const scan = useApp((s) => s.scan);
  const metrics = useApp((s) => s.metrics);
  const loading = useApp((s) => s.metricsLoading);
  const breakdown = useMemo(() => (scan ? storageBreakdown(scan, metrics) : null), [scan, metrics]);
  return { breakdown, metrics, loading };
}
