// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { describeFilters, NO_FILTERS, sameFilters, useSavedViews } from "./saved-views";

describe("saved views", () => {
  const filters = { ...NO_FILTERS, category: "video" as const, minSize: String(1024 ** 3), minAge: "2", library: "Projektarchiv" };

  it("describes the filters – also the suggested name", () => {
    expect(describeFilters(filters)).toEqual(["Videos", "> 1 GB", "älter als 2 Jahre", "in Projektarchiv"]);
    expect(describeFilters(NO_FILTERS)).toEqual([]);
  });

  it("recognises the active view, ignoring blanks around the search", () => {
    expect(sameFilters({ ...filters, query: " x " }, { ...filters, query: "x" })).toBe(true);
    expect(sameFilters(filters, NO_FILTERS)).toBe(false);
  });

  it("stores views and replaces one with the same name", () => {
    const { add, remove } = useSavedViews.getState();
    const first = add("Alte Videos", filters);
    add("Alte Videos", { ...filters, minAge: "5" });
    expect(useSavedViews.getState().views).toHaveLength(1);
    expect(useSavedViews.getState().views[0].filters.minAge).toBe("5");
    remove(useSavedViews.getState().views[0].id);
    expect(useSavedViews.getState().views).toEqual([]);
    expect(first.name).toBe("Alte Videos");
  });
});
