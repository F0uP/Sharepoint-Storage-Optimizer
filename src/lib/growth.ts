import type { Snapshot } from "./trend";

/**
 * Growth alarm: sites without a limit of their own never run "full" – unusual growth is the warning sign
 * that matters there. Growth is measured over about a week of storage readings.
 */

const DAY = 864e5;
const GB = 1024 ** 3;

export interface Growth {
  /** growth of the files (without the recycle bin) between the two readings */
  bytes: number;
  days: number;
  /** the same, per 7 days */
  perWeek: number;
  since: string;
}

/**
 * The latest reading against the one closest to 7 days before it (5 to 14 days back). The recycle bin is left
 * out: deleting fills it without anything growing. null without suitable readings or when they are outdated.
 */
export function weeklyGrowth(trend: Snapshot[], now = Date.now()): Growth | null {
  const last = trend.at(-1);
  if (!last) return null;
  const lastAt = Date.parse(last.at);
  if (now - lastAt > 3 * DAY) return null;
  let best: Snapshot | undefined;
  for (const s of trend) {
    const age = (lastAt - Date.parse(s.at)) / DAY;
    if (age < 5 || age > 14) continue;
    if (!best || Math.abs(age - 7) < Math.abs((lastAt - Date.parse(best.at)) / DAY - 7)) best = s;
  }
  if (!best) return null;
  const days = (lastAt - Date.parse(best.at)) / DAY;
  const bytes = last.used - last.deleted - (best.used - best.deleted);
  return { bytes, days, perWeek: (bytes * 7) / days, since: best.at };
}

/** The growth when it exceeds the configured threshold (GB per week, 0 = off). */
export function growthAlert(trend: Snapshot[], thresholdGb: number, now = Date.now()): Growth | null {
  if (!(thresholdGb > 0)) return null;
  const growth = weeklyGrowth(trend, now);
  return growth && growth.perWeek >= thresholdGb * GB ? growth : null;
}

const ALERTS_KEY = "spo:growth-alerts";

/** Notifications at most once a week per site – the same growth must not ring at every check. */
export function shouldNotifyGrowth(siteId: string, now = Date.now()): boolean {
  try {
    const sent = JSON.parse(localStorage.getItem(ALERTS_KEY) ?? "{}") as Record<string, number>;
    if (now - (sent[siteId] ?? 0) < 7 * DAY) return false;
    localStorage.setItem(ALERTS_KEY, JSON.stringify({ ...sent, [siteId]: now }));
    return true;
  } catch {
    return true;
  }
}
