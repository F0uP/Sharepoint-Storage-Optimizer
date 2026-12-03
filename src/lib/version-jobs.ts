import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { TrimPlan } from "./version-trim";

/**
 * Trim jobs started from this app, per site. SharePoint runs them on the server – they go on when the app is
 * closed – so the app remembers them to show their progress and to evaluate the result exactly once.
 */

export interface TrimRecord {
  plan: TrimPlan;
  startedAt: string;
  /** the result was taken over (history entry, fresh figures) */
  handled?: boolean;
  demo: boolean;
}

interface VersionJobsState {
  trims: Record<string, TrimRecord>;
  started(siteId: string, record: TrimRecord): void;
  handled(siteId: string): void;
  forget(siteId: string): void;
}

export const useVersionJobs = create<VersionJobsState>()(
  persist(
    (set) => ({
      trims: {},
      started: (siteId, record) => set((s) => ({ trims: { ...s.trims, [siteId]: record } })),
      handled: (siteId) => set((s) => (s.trims[siteId] ? { trims: { ...s.trims, [siteId]: { ...s.trims[siteId], handled: true } } } : s)),
      forget: (siteId) =>
        set((s) => {
          const trims = { ...s.trims };
          delete trims[siteId];
          return { trims };
        }),
    }),
    {
      name: "spo:version-jobs",
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ trims: Object.fromEntries(Object.entries(s.trims).filter(([, r]) => !r.demo)) }),
    },
  ),
);
