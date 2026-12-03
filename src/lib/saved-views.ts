import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { CATEGORY_META } from "./file-types";
import type { FileCategory } from "./types";

/**
 * Saved filter combinations of the file list ("Videos > 1 GB, older than 2 years, in Projektarchiv"). They
 * apply to every site: the library is remembered by name, a missing one is simply not filtered.
 */

export interface FileFilters {
  category: FileCategory | "all";
  query: string;
  /** minimum size in bytes ("0" = any) */
  minSize: string;
  /** minimum age in years ("0" = any) */
  minAge: string;
  library: string | null;
  folder: string | null;
  aiOnly: boolean;
}

export const NO_FILTERS: FileFilters = { category: "all", query: "", minSize: "0", minAge: "0", library: null, folder: null, aiOnly: false };

export interface SavedView {
  id: string;
  name: string;
  filters: FileFilters;
}

export const sameFilters = (a: FileFilters, b: FileFilters) =>
  a.category === b.category &&
  a.query.trim() === b.query.trim() &&
  a.minSize === b.minSize &&
  a.minAge === b.minAge &&
  a.library === b.library &&
  a.folder === b.folder &&
  a.aiOnly === b.aiOnly;

const SIZE_LABEL: Record<string, string> = { [String(1024 ** 2)]: "> 1 MB", [String(10 * 1024 ** 2)]: "> 10 MB", [String(100 * 1024 ** 2)]: "> 100 MB", [String(1024 ** 3)]: "> 1 GB" };

/** Short description of the active filters – also the suggested name of a new view. */
export function describeFilters(f: FileFilters): string[] {
  return [
    f.category !== "all" && CATEGORY_META[f.category].plural,
    f.minSize !== "0" && (SIZE_LABEL[f.minSize] ?? "Mindestgröße"),
    f.minAge !== "0" && `älter als ${f.minAge} ${f.minAge === "1" ? "Jahr" : "Jahre"}`,
    f.library && `in ${f.library}`,
    f.folder && `Ordner ${f.folder.split("/").at(-1)}`,
    f.query.trim() && `„${f.query.trim()}“`,
    f.aiOnly && "KI-Vorschläge",
  ].filter((x): x is string => Boolean(x));
}

interface SavedViewsState {
  views: SavedView[];
  add(name: string, filters: FileFilters): SavedView;
  remove(id: string): void;
}

export const useSavedViews = create<SavedViewsState>()(
  persist(
    (set) => ({
      views: [],
      add: (name, filters) => {
        const view = { id: `view-${Date.now().toString(36)}`, name: name.trim().slice(0, 60), filters };
        set((s) => ({ views: [...s.views.filter((v) => v.name !== view.name), view] }));
        return view;
      },
      remove: (id) => set((s) => ({ views: s.views.filter((v) => v.id !== id) })),
    }),
    { name: "spo:views", storage: createJSONStorage(() => localStorage) },
  ),
);
