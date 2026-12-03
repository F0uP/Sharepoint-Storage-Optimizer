// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { growthAlert, shouldNotifyGrowth, weeklyGrowth } from "./growth";
import type { Snapshot } from "./trend";

const GB = 1024 ** 3;
const DAY = 864e5;
const NOW = Date.parse("2026-12-01T12:00:00Z");
const reading = (daysAgo: number, usedGb: number, deletedGb = 0): Snapshot => ({
  at: new Date(NOW - daysAgo * DAY).toISOString(),
  used: usedGb * GB,
  total: 0,
  deleted: deletedGb * GB,
});

describe("weeklyGrowth", () => {
  it("compares the latest reading with the one about a week before", () => {
    const trend = [reading(30, 1000), reading(9, 1500), reading(7, 1540), reading(3, 1580), reading(0, 1600)];
    expect(weeklyGrowth(trend, NOW)).toMatchObject({ bytes: 60 * GB, days: 7, perWeek: 60 * GB });
  });

  it("leaves the recycle bin out – deleting is no growth", () => {
    const trend = [reading(7, 1500, 10), reading(0, 1500, 60)];
    expect(weeklyGrowth(trend, NOW)!.bytes).toBe(-50 * GB);
  });

  it("needs a reading 5 to 14 days back and a recent one", () => {
    expect(weeklyGrowth([reading(2, 1500), reading(0, 1600)], NOW)).toBeNull();
    expect(weeklyGrowth([reading(30, 1500), reading(0, 1600)], NOW)).toBeNull();
    expect(weeklyGrowth([reading(14, 1500), reading(10, 1600)], NOW)).toBeNull();
  });
});

describe("growthAlert", () => {
  it("rings above the threshold only", () => {
    const trend = [reading(7, 1000), reading(0, 1060)];
    expect(growthAlert(trend, 50, NOW)?.bytes).toBe(60 * GB);
    expect(growthAlert(trend, 100, NOW)).toBeNull();
    expect(growthAlert(trend, 0, NOW)).toBeNull();
  });
});

describe("shouldNotifyGrowth", () => {
  afterEach(() => localStorage.clear());

  it("notifies at most once a week per site", () => {
    expect(shouldNotifyGrowth("a", NOW)).toBe(true);
    expect(shouldNotifyGrowth("a", NOW + DAY)).toBe(false);
    expect(shouldNotifyGrowth("b", NOW + DAY)).toBe(true);
    expect(shouldNotifyGrowth("a", NOW + 8 * DAY)).toBe(true);
  });
});
