import type { SpFile } from "./types";

/**
 * Site-wide version management with SharePoint's own server-side jobs:
 * - a trim job deletes existing old versions in every library (permanently – they skip the recycle bin)
 * - a version policy caps the versions kept from now on (new and existing libraries)
 * Values from Microsoft.SharePoint.Client (FileVersionBatchDeleteMode, VersionPolicyTrimMode).
 */

const DAY = 864e5;

/** One old version of a file (from the version scan), newest first. */
export interface OldVersion {
  bytes: number;
  /** creation time, epoch ms */
  at: number;
  /** version label, e.g. "3.0" – SharePoint deletes single versions by it */
  id?: string;
}

export type TrimPlan = { mode: "automatic" } | { mode: "age"; days: number } | { mode: "count"; keep: number };

export interface TrimChoice {
  id: string;
  plan: TrimPlan;
  label: string;
  hint: string;
  /** Microsoft advises against it – user activity can then delete versions that are still needed */
  risky?: boolean;
}

export const TRIM_CHOICES: TrimChoice[] = [
  {
    id: "automatic",
    plan: { mode: "automatic" },
    label: "Automatisch (empfohlen)",
    hint: "SharePoints eigener Algorithmus: alle Versionen der letzten 30 Tage, danach stündliche, tägliche und wöchentliche Stände – höchstens 500 je Datei.",
  },
  { id: "age-365", plan: { mode: "age", days: 365 }, label: "Versionen älter als 1 Jahr löschen", hint: "Jüngere Versionen bleiben unverändert." },
  { id: "age-180", plan: { mode: "age", days: 180 }, label: "Versionen älter als 6 Monate löschen", hint: "Jüngere Versionen bleiben unverändert." },
  { id: "age-90", plan: { mode: "age", days: 90 }, label: "Versionen älter als 3 Monate löschen", hint: "Jüngere Versionen bleiben unverändert." },
  { id: "count-100", plan: { mode: "count", keep: 100 }, label: "Nur die letzten 100 Versionen behalten", hint: "Ältere Versionen jeder Datei werden gelöscht." },
  {
    id: "count-25",
    plan: { mode: "count", keep: 25 },
    label: "Nur die letzten 25 Versionen behalten",
    hint: "Microsoft rät von weniger als 100 Versionen ab – ältere Stände sind danach unwiederbringlich weg.",
    risky: true,
  },
];

/** Body of Site.StartDeleteFileVersionsByMode – unused fields are -1, as SharePoint's own tools send them. */
export function trimParameters(plan: TrimPlan) {
  switch (plan.mode) {
    case "age":
      return { BatchDeleteMode: 0, DeleteOlderThanDays: plan.days, MajorVersionLimit: -1, MajorWithMinorVersionsLimit: -1 };
    case "count":
      // minor versions are kept for the most recent majors only
      return { BatchDeleteMode: 1, DeleteOlderThanDays: -1, MajorVersionLimit: plan.keep, MajorWithMinorVersionsLimit: Math.min(plan.keep, 10) };
    case "automatic":
      return { BatchDeleteMode: 2, DeleteOlderThanDays: -1, MajorVersionLimit: -1, MajorWithMinorVersionsLimit: -1 };
  }
}

/** Automatic limits: per age band, one version per period is kept (Microsoft's "plan version storage"). */
function automaticKey(age: number, at: number): string | null {
  if (age < 30 * DAY) return null; // all kept
  if (age < 60 * DAY) return `h${Math.floor(at / 36e5)}`;
  if (age < 180 * DAY) return `d${Math.floor(at / DAY)}`;
  return `w${Math.floor(at / (7 * DAY))}`;
}

/**
 * The old versions a plan would delete – an approximation of SharePoint's rules, good for an estimate.
 * `history` is newest first; the current version is not part of it but counts towards count limits.
 */
export function versionsToDelete(history: OldVersion[], plan: TrimPlan, now: number): OldVersion[] {
  switch (plan.mode) {
    case "age":
      // SharePoint never trims versions younger than 30 days by age
      return history.filter((v) => now - v.at > Math.max(30, plan.days) * DAY);
    case "count":
      return history.slice(Math.max(0, plan.keep - 1));
    case "automatic": {
      const seen = new Set<string>();
      const kept: OldVersion[] = [];
      const deleted: OldVersion[] = [];
      for (const v of history) {
        const key = automaticKey(now - v.at, v.at);
        if (key !== null && seen.has(key)) deleted.push(v);
        else {
          if (key !== null) seen.add(key);
          kept.push(v);
        }
      }
      // at most 500 versions including the current one
      return [...deleted, ...kept.slice(499)];
    }
  }
}

export interface TrimEstimate {
  /** files with version history that were analysed */
  analyzedFiles: number;
  /** bytes of old versions in those files */
  analyzedBytes: number;
  files: number;
  versions: number;
  bytes: number;
}

export function estimateTrim(files: SpFile[], plan: TrimPlan, now = Date.now()): TrimEstimate {
  const estimate: TrimEstimate = { analyzedFiles: 0, analyzedBytes: 0, files: 0, versions: 0, bytes: 0 };
  for (const f of files) {
    if (!f.versionHistory?.length) continue;
    estimate.analyzedFiles++;
    estimate.analyzedBytes += f.versionBytes ?? 0;
    const gone = versionsToDelete(f.versionHistory, plan, now);
    if (!gone.length) continue;
    estimate.files++;
    estimate.versions += gone.length;
    for (const v of gone) estimate.bytes += v.bytes;
  }
  return estimate;
}

/* ------------------------------------------------- versions of finished files */

/** A file unchanged for at least `days` days counts as finished – its old versions are no longer needed. */
export function isUnchangedFor(file: Pick<SpFile, "modified">, days: number, now: number): boolean {
  const modified = Date.parse(file.modified);
  return days > 0 && Number.isFinite(modified) && now - modified >= days * DAY;
}

export interface StaleEstimate {
  /** files with analysed version history */
  analyzedFiles: number;
  /** of those: unchanged for the given days and with old versions */
  files: number;
  versions: number;
  /** bytes of their old versions */
  bytes: number;
}

/** What deleting the old versions of all files unchanged for `days` days frees (analysed files only). */
export function estimateStale(files: SpFile[], days: number, now: number): StaleEstimate {
  const estimate: StaleEstimate = { analyzedFiles: 0, files: 0, versions: 0, bytes: 0 };
  for (const f of files) {
    if (f.versionCount === undefined) continue;
    estimate.analyzedFiles++;
    if ((f.versionCount ?? 1) < 2 || !isUnchangedFor(f, days, now)) continue;
    estimate.files++;
    estimate.versions += f.versionCount - 1;
    estimate.bytes += f.versionBytes ?? 0;
  }
  return estimate;
}

/* --------------------------------------------------------------- job progress */

export type JobState = "none" | "running" | "done" | "cancelled" | "failed" | "unknown";

export interface JobProgress {
  state: JobState;
  releasedBytes?: number;
  versionsDeleted?: number;
  processed?: number;
  lastProcessedAt?: string;
  completedAt?: string;
}

/** .NET writes DateTime.MinValue for "not yet" */
function validTime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = Date.parse(value);
  return Number.isFinite(t) && t > Date.UTC(2000, 0, 1) ? new Date(t).toISOString() : undefined;
}

function numberAt(raw: Record<string, unknown>, pattern: RegExp): number | undefined {
  for (const [key, value] of Object.entries(raw)) {
    if (!pattern.test(key)) continue;
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * SharePoint reports job progress as a JSON string whose fields are not documented. Read defensively: a
 * status text if there is one, otherwise the timestamps; numbers by their likely names.
 */
export function parseJobProgress(value: unknown): JobProgress {
  let raw: unknown = value;
  if (raw && typeof raw === "object" && "value" in raw) raw = (raw as { value: unknown }).value;
  if (typeof raw === "string") {
    try {
      raw = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      return { state: "unknown" };
    }
  }
  if (!raw || typeof raw !== "object") return { state: "unknown" };
  const data = raw as Record<string, unknown>;
  const status = String(data.Status ?? data.status ?? "").toLowerCase();
  const completedAt = validTime(data.CompleteTimeInUTC ?? data.CompletedTimeInUTC);
  const lastProcessedAt = validTime(data.LastProcessTimeInUTC);
  let state: JobState;
  if (/norequest|notfound|^none$/.test(status)) state = "none";
  else if (/cancel|stopp/.test(status)) state = "cancelled";
  else if (/fail|error/.test(status)) state = "failed";
  else if (/complete|success|succeed|finish|done/.test(status)) state = "done";
  else if (status) state = "running";
  else if (completedAt) state = "done";
  else if (lastProcessedAt) state = "running";
  else state = "unknown";
  return {
    state,
    releasedBytes: numberAt(data, /released|freed/i),
    versionsDeleted: numberAt(data, /versions?deleted|deletedversions/i),
    processed: numberAt(data, /processed/i),
    lastProcessedAt,
    completedAt,
  };
}

/* ------------------------------------------------------------- version policy */

/** What SharePoint keeps from now on (SiteVersionPolicyManager / VersionPolicyTrimMode). */
export type VersionPolicy =
  | { mode: "tenant" }
  | { mode: "automatic" }
  /** expireAfterDays 0 = versions never expire by age */
  | { mode: "limit"; majorVersionLimit: number; expireAfterDays: number };

export const POLICY_CHOICES: { id: string; policy: VersionPolicy; label: string }[] = [
  { id: "automatic", policy: { mode: "automatic" }, label: "Automatisch (empfohlen)" },
  { id: "limit-500", policy: { mode: "limit", majorVersionLimit: 500, expireAfterDays: 0 }, label: "Höchstens 500 Versionen" },
  { id: "limit-100", policy: { mode: "limit", majorVersionLimit: 100, expireAfterDays: 0 }, label: "Höchstens 100 Versionen" },
  { id: "limit-100-365", policy: { mode: "limit", majorVersionLimit: 100, expireAfterDays: 365 }, label: "Höchstens 100 Versionen, keine älter als 1 Jahr" },
];

/** Reads VersionPolicyForNewLibrariesTemplate?$expand=VersionPolicies. */
export function parseVersionPolicy(data: unknown): VersionPolicy {
  const d = (data ?? {}) as { MajorVersionLimit?: unknown; VersionPolicies?: { DefaultTrimMode?: unknown; DefaultExpireAfterDays?: unknown } };
  const limit = Number(d.MajorVersionLimit);
  if (!Number.isFinite(limit) || limit < 0) return { mode: "tenant" };
  const trimMode = Number(d.VersionPolicies?.DefaultTrimMode);
  // VersionPolicyTrimMode: 0 NoExpiration, 1 ExpireAfter, 2 AutoExpiration
  if (trimMode === 2) return { mode: "automatic" };
  const days = Number(d.VersionPolicies?.DefaultExpireAfterDays);
  return { mode: "limit", majorVersionLimit: limit, expireAfterDays: trimMode === 1 && Number.isFinite(days) ? days : 0 };
}

export function describePolicy(policy: VersionPolicy): string {
  switch (policy.mode) {
    case "tenant":
      return "Wie im Mandanten eingestellt";
    case "automatic":
      return "Automatisch";
    case "limit":
      return `Höchstens ${policy.majorVersionLimit.toLocaleString("de-DE")} Versionen${
        policy.expireAfterDays ? `, keine älter als ${policy.expireAfterDays} Tage` : ""
      }`;
  }
}

/** Body of Site.StartSetVersionPolicyForDocLibs (applies the policy to every existing library). */
export function policyParameters(policy: Exclude<VersionPolicy, { mode: "tenant" }>) {
  return policy.mode === "automatic"
    ? { enableAutoTrim: true, majorVersionLimit: -1, majorWithMinorVersionsLimit: -1, expireAfterDays: -1 }
    : {
        enableAutoTrim: false,
        majorVersionLimit: policy.majorVersionLimit,
        majorWithMinorVersionsLimit: Math.min(policy.majorVersionLimit, 10),
        expireAfterDays: policy.expireAfterDays,
      };
}
