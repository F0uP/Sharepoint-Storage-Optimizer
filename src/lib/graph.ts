import { Client } from "@microsoft/microsoft-graph-client";
import type { Drive, Site } from "@microsoft/microsoft-graph-types";
import { appMailSender, CERTIFICATE_REQUIRED, explainSharePointError, getToken, hasCertificate, isAppAuth } from "./auth";
import type { DeltaPage, LibraryRef } from "./delta";
import { listAllLibraries } from "./libraries";
import { APPROVAL_SCOPES, ARCHIVE_SCOPES, GRAPH_SCOPES, MAIL_SCOPES, sharePointScopes } from "./msal";
import { leafNameFilter, matchRecycleItems, type RecycleItem } from "./recycle-bin";
import { withRetry, type RetryWait } from "./retry";
import { scanSiteWith, type ScanOptions } from "./site-scan";
import type { SiteMetrics, StorageMetrics } from "./storage-breakdown";
import {
  parseJobProgress,
  parseVersionPolicy,
  policyParameters,
  trimParameters,
  type JobProgress,
  type OldVersion,
  type TrimPlan,
  type VersionPolicy,
} from "./version-trim";
import type {
  BulkResult,
  DriveSummary,
  LibraryVersionSetting,
  OwnerMail,
  Quota,
  ReportMail,
  RetentionInfo,
  ScanProgress,
  ScanResult,
  SiteRef,
  SpFile,
  VersionInfo,
} from "./types";

let client: Client | null = null;

/** Graph client with the SDK's default middleware chain (incl. retry on 429/503 with Retry-After). */
function graph(): Client {
  client ??= Client.initWithMiddleware({
    authProvider: { getAccessToken: () => getToken(GRAPH_SCOPES) },
  });
  return client;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function toSiteRef(site: Site): SiteRef {
  return {
    id: site.id!,
    name: site.displayName || site.name || site.webUrl || "Unbenannte Site",
    webUrl: site.webUrl ?? "",
    description: site.description ?? undefined,
    lastModified: site.lastModifiedDateTime ?? undefined,
  };
}

/** Sites the user can access; without a query all of them (paged, up to 500). */
export async function searchSites(query: string): Promise<SiteRef[]> {
  const q = query.trim() || "*";
  const sites: SiteRef[] = [];
  let res: { value: Site[]; "@odata.nextLink"?: string } = await graph()
    .api("/sites")
    .query({ search: q })
    .select("id,displayName,name,webUrl,description,lastModifiedDateTime")
    .top(100)
    .get();
  for (let page = 0; ; page++) {
    sites.push(...res.value.map(toSiteRef));
    if (!res["@odata.nextLink"] || q !== "*" || page >= 4) break;
    res = await graph().api(res["@odata.nextLink"]).get();
  }
  // personal OneDrive sites show up in search results – they are not SharePoint team sites
  return sites.filter((s) => !s.webUrl.includes("-my.sharepoint.com"));
}

function toQuota(q: Drive["quota"]): Quota | undefined {
  if (!q || q.total == null) return undefined;
  return {
    total: Number(q.total ?? 0),
    used: Number(q.used ?? 0),
    remaining: Number(q.remaining ?? 0),
    deleted: Number(q.deleted ?? 0),
    state: q.state ?? undefined,
  };
}

/** one page of a large library can take a while – a request hanging longer than this is retried */
const PAGE_TIMEOUT = 120_000;

/** GET with retries; each attempt has its own timeout and stops when the scan is cancelled. */
function getWithRetry<T>(url: string, signal?: AbortSignal, onWait?: (wait: RetryWait | undefined) => void): Promise<T> {
  return withRetry(
    () => {
      const timeout = AbortSignal.timeout(PAGE_TIMEOUT);
      return graph()
        .api(url)
        .option("signal", signal ? AbortSignal.any([signal, timeout]) : timeout)
        .get() as Promise<T>;
    },
    { signal, onWait },
  );
}

/** All document libraries of the site, those of its subsites included (see libraries.ts). */
function listLibraries(site: SiteRef, signal?: AbortSignal): Promise<LibraryRef[]> {
  return listAllLibraries(site, <T,>(url: string) => getWithRetry<T>(url, signal));
}

export async function getSiteQuota(siteId: string): Promise<Quota | undefined> {
  const drive: Drive = await graph().api(`/sites/${siteId}/drive`).select("id,quota").get();
  return toQuota(drive.quota);
}

/**
 * Reads a site with the delta query: the first scan lists everything, later scans (`base`) only the changes.
 * See site-scan.ts for the logic; here it is wired to Microsoft Graph.
 */
export function scanSite(
  site: SiteRef,
  onProgress: (p: ScanProgress) => void,
  signal?: AbortSignal,
  options: Omit<ScanOptions, "signal"> = {},
): Promise<ScanResult> {
  return scanSiteWith(
    {
      libraries: (target) => listLibraries(target, signal),
      quota: async (siteId) => toQuota((await getWithRetry<Drive>(`/sites/${siteId}/drive?$select=id,quota`, signal)).quota),
      fetchPage: (url, onWait, pageSignal) => getWithRetry<DeltaPage>(url, pageSignal, onWait),
    },
    site,
    onProgress,
    { ...options, signal },
  );
}

/* ---------------------------------------------------------------- batching */

interface BatchRequest {
  id: string;
  method: "GET" | "POST" | "DELETE";
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
}
interface BatchResponse {
  id: string;
  status: number;
  headers?: Record<string, string>;
  body?: { error?: { message?: string }; value?: unknown[] } & Record<string, unknown>;
}

/** Runs requests through JSON batching (20 per call) and retries throttled ones. */
async function runBatched(
  requests: BatchRequest[],
  onProgress?: (done: number, total: number) => void,
): Promise<Map<string, BatchResponse>> {
  const results = new Map<string, BatchResponse>();
  let queue = [...requests];
  let attempts = 0;

  while (queue.length && attempts < 6) {
    const retry: BatchRequest[] = [];
    let waitMs = 0;
    for (let i = 0; i < queue.length; i += 20) {
      const chunk = queue.slice(i, i + 20);
      const res: { responses: BatchResponse[] } = await graph().api("/$batch").post({ requests: chunk });
      for (const r of res.responses) {
        if (r.status === 429 || r.status === 503) {
          retry.push(chunk.find((c) => c.id === r.id)!);
          waitMs = Math.max(waitMs, Number(r.headers?.["Retry-After"] ?? 5) * 1000);
        } else {
          results.set(r.id, r);
        }
      }
      onProgress?.(results.size, requests.length);
    }
    queue = retry;
    attempts++;
    if (queue.length) await sleep(waitMs);
  }
  for (const r of queue) results.set(r.id, { id: r.id, status: 429, body: { error: { message: "Gedrosselt (429)" } } });
  return results;
}

const errorOf = (r?: BatchResponse) => r?.body?.error?.message ?? `HTTP ${r?.status ?? "?"}`;

export async function deleteFiles(
  files: SpFile[],
  permanent: boolean,
  onProgress?: (done: number, total: number) => void,
): Promise<BulkResult> {
  const requests: BatchRequest[] = files.map((f, i) =>
    permanent
      ? {
          id: String(i),
          method: "POST",
          url: `/drives/${f.driveId}/items/${f.id}/permanentDelete`,
          body: {},
          headers: { "Content-Type": "application/json" },
        }
      : { id: String(i), method: "DELETE", url: `/drives/${f.driveId}/items/${f.id}` },
  );
  const responses = await runBatched(requests, onProgress);
  const result: BulkResult = { succeeded: [], failed: [] };
  files.forEach((f, i) => {
    const r = responses.get(String(i));
    // 404 = already gone, counts as success
    if (r && ((r.status >= 200 && r.status < 300) || r.status === 404)) result.succeeded.push(f.id);
    else result.failed.push({ id: f.id, error: errorOf(r) });
  });
  return result;
}

interface GraphVersion {
  /** for SharePoint the version label, e.g. "3.0" */
  id?: string;
  size?: number;
  lastModifiedDateTime?: string;
}

/** Reads the version history of the given files and returns the bytes held by old versions. */
export async function scanVersions(
  files: SpFile[],
  onProgress?: (done: number, total: number) => void,
): Promise<Map<string, VersionInfo>> {
  const requests: BatchRequest[] = files.map((f, i) => ({
    id: String(i),
    method: "GET",
    url: `/drives/${f.driveId}/items/${f.id}/versions`,
  }));
  const responses = await runBatched(requests, onProgress);
  const out = new Map<string, VersionInfo>();
  files.forEach((f, i) => {
    const r = responses.get(String(i));
    if (!r || r.status !== 200) return;
    const versions = ((r.body?.value ?? []) as GraphVersion[]).toSorted(
      (a, b) => Date.parse(b.lastModifiedDateTime ?? "") - Date.parse(a.lastModifiedDateTime ?? ""),
    );
    const old = versions
      .slice(1)
      .map((v) => ({ bytes: Number(v.size ?? 0), at: Date.parse(v.lastModifiedDateTime ?? "") || 0, id: v.id ?? undefined }));
    const bytes = old.reduce((s, v) => s + v.bytes, 0);
    // capped – files can keep up to 50,000 versions; the newest matter for the trim estimate
    out.set(f.id, { count: versions.length, bytes, history: old.slice(0, MAX_HISTORY) });
  });
  return out;
}

/** old versions kept per file for the trim estimate */
const MAX_HISTORY = 1000;

/* ------------------------------------------------- SharePoint REST (via proxy) */

async function sharePointRest(
  siteUrl: string,
  path: string,
  method: "GET" | "POST" | "MERGE" = "POST",
  body?: Record<string, unknown>,
  /** false for background checks: no sign-in window, the call fails instead */
  interactive = true,
) {
  // SharePoint rejects app-only tokens that were requested with a client secret
  if (isAppAuth() && !hasCertificate()) throw new Error(CERTIFICATE_REQUIRED);
  const token = await getToken(sharePointScopes(siteUrl), { interactive });
  const res = await fetch("/api/sharepoint", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ siteUrl, path, method, body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(explainSharePointError(data?.error ?? `SharePoint-Fehler (HTTP ${res.status})`));
  }
  return data;
}

export interface VersionDeletion {
  /** removed versions per file id */
  deleted: Map<string, OldVersion[]>;
  failed: { id: string; error: string }[];
}

/**
 * Deletes single old versions by their label – into the recycle bin (restorable for 93 days) or permanently.
 * The current version is never touched: it is not part of the history.
 */
export async function deleteVersions(
  jobs: { file: SpFile; versions: OldVersion[] }[],
  permanent: boolean,
  onProgress?: (done: number, total: number) => void,
): Promise<VersionDeletion> {
  const idResponses = await runBatched(
    jobs.map((j, i) => ({ id: String(i), method: "GET" as const, url: `/drives/${j.file.driveId}/items/${j.file.id}?$select=id,sharepointIds` })),
  );
  const method = permanent ? "DeleteByLabel" : "RecycleByLabel";
  const result: VersionDeletion = { deleted: new Map(), failed: [] };
  const failedFiles = new Set<string>();
  const queue = jobs.flatMap((job, i) => job.versions.map((version) => ({ job, version, r: idResponses.get(String(i)) })));
  const total = queue.length;
  let done = 0;
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const { job, version, r } = item;
      const ids = r?.body?.sharepointIds as { listItemUniqueId?: string; siteUrl?: string } | undefined;
      try {
        if (!ids?.listItemUniqueId || !ids.siteUrl) throw new Error(errorOf(r));
        const label = encodeURIComponent(version.id!.replace(/'/g, "''"));
        await sharePointRest(ids.siteUrl, `/_api/web/GetFileById('${ids.listItemUniqueId}')/versions/${method}(versionlabel='${label}')`);
        const list = result.deleted.get(job.file.id) ?? [];
        list.push(version);
        result.deleted.set(job.file.id, list);
      } catch (e) {
        // one message per file is enough
        if (!failedFiles.has(job.file.id)) {
          failedFiles.add(job.file.id);
          result.failed.push({ id: job.file.id, error: e instanceof Error ? e.message : String(e) });
        }
      }
      onProgress?.(++done, total);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return result;
}

/** Deletes all previous versions of each file (current version stays untouched). */
export async function cleanVersions(
  files: SpFile[],
  onProgress?: (done: number, total: number) => void,
): Promise<BulkResult> {
  const idRequests: BatchRequest[] = files.map((f, i) => ({
    id: String(i),
    method: "GET",
    url: `/drives/${f.driveId}/items/${f.id}?$select=id,sharepointIds`,
  }));
  const idResponses = await runBatched(idRequests);
  const result: BulkResult = { succeeded: [], failed: [] };

  let done = 0;
  const queue = files.map((f, i) => ({ f, r: idResponses.get(String(i)) }));
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const ids = job.r?.body?.sharepointIds as { listItemUniqueId?: string; siteUrl?: string } | undefined;
      try {
        if (!ids?.listItemUniqueId || !ids.siteUrl) throw new Error(errorOf(job.r));
        await sharePointRest(ids.siteUrl, `/_api/web/GetFileById('${ids.listItemUniqueId}')/versions/DeleteAll()`);
        result.succeeded.push(job.f.id);
      } catch (e) {
        result.failed.push({ id: job.f.id, error: e instanceof Error ? e.message : String(e) });
      }
      onProgress?.(++done, files.length);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return result;
}

/** Empties the first- and second-stage recycle bin of the site collection. */
export async function emptyRecycleBin(site: SiteRef): Promise<{ secondStage: boolean }> {
  await sharePointRest(site.webUrl, "/_api/site/RecycleBin/DeleteAll()");
  try {
    await sharePointRest(site.webUrl, "/_api/site/RecycleBin/DeleteAllSecondStageItems()");
    return { secondStage: true };
  } catch {
    // only site collection admins may purge the second stage
    return { secondStage: false };
  }
}

/* -------------------------------------------------------- site overview */

/** Quota of many sites at once (JSON batching) – the storage overview of the tenant. */
export async function siteQuotas(
  sites: SiteRef[],
  onProgress?: (done: number, total: number) => void,
): Promise<Map<string, Quota | undefined>> {
  const requests: BatchRequest[] = sites.map((site, i) => ({ id: String(i), method: "GET", url: `/sites/${site.id}/drive?$select=quota` }));
  const responses = await runBatched(requests, onProgress);
  return new Map(sites.map((site, i) => [site.id, toQuota(responses.get(String(i))?.body?.quota as Drive["quota"])]));
}

/* ------------------------------------------------------ version limits */

export async function getVersionSettings(site: SiteRef, drives: DriveSummary[]): Promise<LibraryVersionSetting[]> {
  const lists = await runBatched(drives.map((d, i) => ({ id: String(i), method: "GET" as const, url: `/drives/${d.id}/list?$select=id` })));
  const out: LibraryVersionSetting[] = [];
  for (const [i, drive] of drives.entries()) {
    const listId = lists.get(String(i))?.body?.id;
    if (typeof listId !== "string") continue;
    // a library of a subsite is a list of that subsite
    const siteUrl = drive.siteUrl ?? site.webUrl;
    const data = await sharePointRest(siteUrl, `/_api/web/lists(guid'${listId}')?$select=EnableVersioning,MajorVersionLimit`, "GET");
    const enabled = Boolean(data.EnableVersioning);
    out.push({ driveId: drive.id, driveName: drive.name, listId, siteUrl, enabled, majorLimit: enabled ? Number(data.MajorVersionLimit) || null : null });
  }
  return out;
}

/** SharePoint's storage metrics of a folder (subfolders included); never opens a sign-in window. */
async function storageMetricsAt(siteUrl: string, path: string): Promise<StorageMetrics> {
  const data = await sharePointRest(siteUrl, path, "GET", undefined, false);
  const metrics = { files: Number(data.TotalFileCount), currentBytes: Number(data.TotalFileStreamSize), totalBytes: Number(data.TotalSize) };
  if (!Object.values(metrics).every(Number.isFinite)) throw new Error("Unerwartete Speicherdaten von SharePoint");
  return metrics;
}

/**
 * Storage metrics of every scanned library and of the retention library – what the quota is made of (old
 * versions!) and whether the scan found every file. Libraries whose metrics are not available (e.g. app access
 * without certificate, missing consent) are missing from the result.
 */
export async function siteMetrics(site: SiteRef, scan: ScanResult): Promise<SiteMetrics> {
  const libraries = new Map<string, StorageMetrics>();
  if (!scan.drives.length || (isAppAuth() && !hasCertificate())) return { libraries };
  const lists = await runBatched(scan.drives.map((d, i) => ({ id: String(i), method: "GET" as const, url: `/drives/${d.id}/list?$select=id` })));
  const queue = scan.drives.map((drive, i) => ({ drive, listId: lists.get(String(i))?.body?.id }));
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      if (typeof job.listId !== "string") continue;
      try {
        const path = `/_api/web/lists(guid'${job.listId}')/RootFolder/StorageMetrics`;
        libraries.set(job.drive.id, await storageMetricsAt(job.drive.siteUrl ?? site.webUrl, path));
      } catch (e) {
        console.warn(`Speicherdaten von „${job.drive.name}“ nicht verfügbar`, e);
      }
    }
  };
  const [hold] = await Promise.all([preservationHold(site, false).catch(() => undefined), ...Array.from({ length: 4 }, worker)]);
  return { libraries, hold };
}

/** Server-relative path of a folder of a library – SharePoint addresses folders by it. */
function folderPath(drive: DriveSummary, relative: string): string {
  const root = decodeURIComponent(new URL(drive.webUrl).pathname).replace(/\/$/, "");
  return relative ? `${root}/${relative}` : root;
}

/** Storage metrics of one folder, old versions included. `relative`: path below the library root. */
export async function folderMetrics(site: SiteRef, _scan: ScanResult, drive: DriveSummary, relative: string): Promise<StorageMetrics> {
  // GetFolderByServerRelativePath copes with "#" and "%" in names; quotes are doubled, slashes stay readable
  const value = encodeURIComponent(folderPath(drive, relative).replace(/'/g, "''")).replace(/%2F/gi, "/");
  return storageMetricsAt(drive.siteUrl ?? site.webUrl, `/_api/web/GetFolderByServerRelativePath(decodedurl='${value}')/StorageMetrics`);
}

/** Limits the number of major versions a library keeps (applies to new versions). */
export async function setVersionLimit(site: SiteRef, setting: LibraryVersionSetting, limit: number): Promise<void> {
  await sharePointRest(setting.siteUrl ?? site.webUrl, `/_api/web/lists(guid'${setting.listId}')`, "MERGE", {
    EnableVersioning: true,
    MajorVersionLimit: limit,
  });
}

/* ------------------------------------------- site-wide version management */

/** What SharePoint keeps for new libraries of the site (the policy applied by setVersionPolicy). */
export async function getVersionPolicy(site: SiteRef): Promise<VersionPolicy> {
  const data = await sharePointRest(site.webUrl, "/_api/site/VersionPolicyForNewLibrariesTemplate?$expand=VersionPolicies", "GET");
  return parseVersionPolicy(data);
}

/**
 * Applies a version policy to the whole site: as template for new libraries and, through a SharePoint job,
 * to every existing library. Existing old versions stay – trimming them is a separate job.
 */
export async function setVersionPolicy(site: SiteRef, policy: Exclude<VersionPolicy, { mode: "tenant" }>): Promise<void> {
  const template = "/_api/site/VersionPolicyForNewLibrariesTemplate";
  if (policy.mode === "automatic") await sharePointRest(site.webUrl, `${template}/SetAutoExpiration`);
  else if (policy.expireAfterDays > 0) {
    await sharePointRest(site.webUrl, `${template}/SetExpireAfter`, "POST", {
      majorVersionLimit: policy.majorVersionLimit,
      expireAfterDays: policy.expireAfterDays,
    });
  } else await sharePointRest(site.webUrl, `${template}/SetNoExpiration`, "POST", { majorVersionLimit: policy.majorVersionLimit });
  await sharePointRest(site.webUrl, "/_api/site/StartSetVersionPolicyForDocLibs", "POST", policyParameters(policy));
}

export async function versionPolicyProgress(site: SiteRef): Promise<JobProgress> {
  return parseJobProgress(await sharePointRest(site.webUrl, "/_api/site/GetProgressForSetVersionPolicyForDocLibs"));
}

/** Starts SharePoint's job that trims old versions in every library of the site – permanently. */
export async function startVersionTrim(site: SiteRef, plan: TrimPlan): Promise<void> {
  await sharePointRest(site.webUrl, "/_api/site/StartDeleteFileVersionsByMode", "POST", { batchDeleteParameters: trimParameters(plan) });
}

export async function versionTrimProgress(site: SiteRef): Promise<JobProgress> {
  return parseJobProgress(await sharePointRest(site.webUrl, "/_api/site/GetProgressForDeleteFileVersions"));
}

/** Stops a running trim job – versions it already deleted stay deleted. */
export async function cancelVersionTrim(site: SiteRef): Promise<void> {
  await sharePointRest(site.webUrl, "/_api/site/CancelDeleteFileVersions");
}

/* ------------------------------------------------------------- restore */

/**
 * Restores files deleted by this app from the recycle bin (matched by name, folder and time). Each (sub)site
 * has its own recycle bin – `drives` tells which one a file went to.
 */
export async function restoreFiles(
  site: SiteRef,
  files: SpFile[],
  deletedAfter: string,
  onProgress?: (done: number, total: number) => void,
  drives: DriveSummary[] = [],
): Promise<BulkResult> {
  const webOf = new Map(drives.map((d) => [d.id, d.siteUrl ?? site.webUrl]));
  const web = (f: SpFile) => webOf.get(f.driveId) ?? site.webUrl;
  const lookup = async (subset: SpFile[]) => {
    const found = new Map<string, string>();
    for (const siteUrl of new Set(subset.map(web))) {
      const inWeb = subset.filter((f) => web(f) === siteUrl);
      const names = [...new Set(inWeb.map((f) => f.name))];
      const items: RecycleItem[] = [];
      for (let i = 0; i < names.length; i += 10) {
        const filter = encodeURIComponent(leafNameFilter(names.slice(i, i + 10)));
        const data = await sharePointRest(
          siteUrl,
          `/_api/web/RecycleBin?$select=Id,LeafName,DirName,Size,DeletedDate&$top=1000&$filter=${filter}`,
          "GET",
        );
        items.push(...((data.value ?? []) as RecycleItem[]));
      }
      for (const [id, itemId] of matchRecycleItems(inWeb, items, deletedAfter)) found.set(id, itemId);
    }
    return found;
  };
  // right after deleting, the recycle bin can lag a few seconds behind Graph
  const matches = await lookup(files);
  for (let attempt = 0; attempt < 3 && matches.size < files.length; attempt++) {
    await sleep(2000);
    for (const [id, itemId] of await lookup(files.filter((f) => !matches.has(f.id)))) matches.set(id, itemId);
  }
  const result: BulkResult = { succeeded: [], failed: [] };
  let done = 0;
  const queue = [...files];
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const id = matches.get(f.id);
      try {
        if (!id) throw new Error("Nicht im Papierkorb gefunden");
        await sharePointRest(web(f), `/_api/web/RecycleBin('${id}')/Restore()`);
        result.succeeded.push(f.id);
      } catch (e) {
        result.failed.push({ id: f.id, error: e instanceof Error ? e.message : String(e) });
      }
      onProgress?.(++done, files.length);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return result;
}

/* ------------------------------------------------ download & replace */

/** Pre-authenticated, short-lived download URLs (the desktop app downloads without a token). */
export async function getDownloadUrls(files: SpFile[]): Promise<Map<string, string>> {
  const responses = await runBatched(
    files.map((f, i) => ({
      id: String(i),
      method: "GET" as const,
      url: `/drives/${f.driveId}/items/${f.id}?$select=id,@microsoft.graph.downloadUrl`,
    })),
  );
  const out = new Map<string, string>();
  files.forEach((f, i) => {
    const url = responses.get(String(i))?.body?.["@microsoft.graph.downloadUrl"];
    if (typeof url === "string") out.set(f.id, url);
  });
  return out;
}

/** Upload session that replaces the content of an existing file (new version, same name and links). */
export async function createUploadSession(file: SpFile): Promise<string> {
  const res: { uploadUrl: string } = await graph()
    .api(`/drives/${file.driveId}/items/${file.id}/createUploadSession`)
    .post({ item: { "@microsoft.graph.conflictBehavior": "replace" } });
  return res.uploadUrl;
}

/* --------------------------------------------------------------- mail */

/**
 * Sends one mail per owner – from the signed-in user's mailbox (asks for Mail.Send consent once) or,
 * with app access, from the sender mailbox configured in the settings.
 */
export async function sendMails(mails: OwnerMail[], onProgress?: (done: number, total: number) => void): Promise<BulkResult> {
  const sender = isAppAuth() ? appMailSender() : "me";
  if (!sender) {
    throw new Error("Im App-Zugriff gibt es kein eigenes Postfach – lege unter Einstellungen → Microsoft 365 ein Absender-Postfach fest.");
  }
  const endpoint = `https://graph.microsoft.com/v1.0/${sender === "me" ? "me" : `users/${encodeURIComponent(sender)}`}/sendMail`;
  const token = await getToken(MAIL_SCOPES);
  const result: BulkResult = { succeeded: [], failed: [] };
  for (const [i, mail] of mails.entries()) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: {
            subject: mail.subject,
            body: { contentType: "HTML", content: mail.html },
            toRecipients: [{ emailAddress: { address: mail.to.email, name: mail.to.name } }],
          },
          saveToSentItems: true,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data?.error?.message ?? `HTTP ${res.status}`);
      }
      result.succeeded.push(mail.to.email);
    } catch (e) {
      result.failed.push({ id: mail.to.email, error: e instanceof Error ? e.message : String(e) });
    }
    onProgress?.(i + 1, mails.length);
  }
  return result;
}

/** Graph takes attachments up to 3 MB in one request – a report is far smaller. */
const MAX_ATTACHMENT = 3 * 1024 ** 2;

/** One mail to several recipients with a file attached (the scheduled storage report). */
export async function sendReportMail(mail: ReportMail): Promise<void> {
  const sender = isAppAuth() ? appMailSender() : "me";
  if (!sender) {
    throw new Error("Im App-Zugriff gibt es kein eigenes Postfach – lege unter Einstellungen → Microsoft 365 ein Absender-Postfach fest.");
  }
  if (mail.attachment.base64.length * 0.75 > MAX_ATTACHMENT) throw new Error("Der Bericht ist zu groß für den Mailversand (über 3 MB).");
  const endpoint = `https://graph.microsoft.com/v1.0/${sender === "me" ? "me" : `users/${encodeURIComponent(sender)}`}/sendMail`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${await getToken(MAIL_SCOPES)}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        subject: mail.subject,
        body: { contentType: "HTML", content: mail.html },
        toRecipients: mail.to.map((address) => ({ emailAddress: { address } })),
        attachments: [
          {
            "@odata.type": "#microsoft.graph.fileAttachment",
            name: mail.attachment.name,
            contentType: mail.attachment.contentType,
            contentBytes: mail.attachment.base64,
          },
        ],
      },
      saveToSentItems: true,
    }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data?.error?.message ?? `Mail konnte nicht gesendet werden (HTTP ${res.status})`);
  }
}

/* ------------------------------------------------------------- previews */

/** Medium preview images (pre-authenticated URLs) for images, videos and documents. */
export async function getThumbnails(files: SpFile[]): Promise<Map<string, string>> {
  const responses = await runBatched(
    files.map((f, i) => ({ id: String(i), method: "GET" as const, url: `/drives/${f.driveId}/items/${f.id}/thumbnails/0/medium` })),
  );
  const out = new Map<string, string>();
  files.forEach((f, i) => {
    const url = responses.get(String(i))?.body?.url;
    if (typeof url === "string") out.set(f.id, url);
  });
  return out;
}

/* ------------------------------------------------------------ retention */

/** Retention labels of the given files (files without a label are missing from the map). */
export async function getRetentionLabels(files: SpFile[]): Promise<Map<string, RetentionInfo>> {
  const responses = await runBatched(
    files.map((f, i) => ({ id: String(i), method: "GET" as const, url: `/drives/${f.driveId}/items/${f.id}/retentionLabel` })),
  );
  const out = new Map<string, RetentionInfo>();
  files.forEach((f, i) => {
    const r = responses.get(String(i));
    const body = r?.body as
      | { name?: string; retentionSettings?: { isDeleteAllowed?: boolean; behaviorDuringRetentionPeriod?: string } }
      | undefined;
    if (r?.status !== 200 || !body?.name) return;
    out.set(f.id, {
      name: body.name,
      deleteAllowed: body.retentionSettings?.isDeleteAllowed !== false,
      retains: /^retain/i.test(body.retentionSettings?.behaviorDuringRetentionPeriod ?? ""),
    });
  });
  return out;
}

/**
 * Size of the Preservation Hold Library: with retention policies, deleted and changed files are kept
 * there and still count against the quota. null = the site has none.
 */
export function getPreservationHold(site: SiteRef): Promise<{ bytes: number; files: number } | null> {
  return preservationHold(site, true);
}

async function preservationHold(site: SiteRef, interactive: boolean): Promise<{ bytes: number; files: number } | null> {
  const relative = new URL(site.webUrl).pathname.replace(/\/$/, "").replace(/'/g, "''");
  try {
    const data = await sharePointRest(
      site.webUrl,
      `/_api/web/GetFolderByServerRelativeUrl('${relative}/PreservationHoldLibrary')/StorageMetrics`,
      "GET",
      undefined,
      interactive,
    );
    return { bytes: Number(data.TotalSize ?? 0), files: Number(data.TotalFileCount ?? 0) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/not found|nicht gefunden|does not exist|404/i.test(message)) return null;
    throw e;
  }
}

/* ------------------------------------------------- Graph beta: archive, approvals */

const GRAPH_BETA = "https://graph.microsoft.com/beta";

async function betaRequest(url: string, scopes: string[], init: RequestInit = {}): Promise<Response> {
  const token = await getToken(scopes);
  return fetch(url.startsWith("http") ? url : `${GRAPH_BETA}${url}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers },
  });
}

async function betaError(res: Response, fallback: string): Promise<Error> {
  const data = await res.json().catch(() => ({}));
  return new Error(data?.error?.message ?? `${fallback} (HTTP ${res.status})`);
}

/** Moves a site to Microsoft 365 Archive (Graph beta, SharePoint administrators only). */
export async function archiveSite(site: SiteRef): Promise<void> {
  const res = await betaRequest(`/sites/${site.id}/archive`, ARCHIVE_SCOPES, { method: "POST" });
  if (res.ok) return;
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      isAppAuth()
        ? "Archivieren braucht die Anwendungsberechtigung Sites.Archive.All und aktives Microsoft 365 Archive."
        : "Archivieren ist nur mit der Rolle SharePoint-Administrator und aktivem Microsoft 365 Archive möglich.",
    );
  }
  throw await betaError(res, "Archivieren fehlgeschlagen");
}

export interface ApprovalRequest {
  title: string;
  description: string;
  approver: { id: string; name: string };
}

/**
 * Creates an approval in the Teams app "Approvals" (Graph beta). The id of the new item is delivered
 * through a long-running operation; if that is not readable, the item is found by its unique title.
 */
const APPROVALS_NEED_USER = "Teams-Freigaben gibt es nur mit Benutzeranmeldung – im App-Zugriff werden Besitzer per E-Mail gefragt.";

export async function createApproval({ title, description, approver }: ApprovalRequest): Promise<string> {
  // the Approvals API has no application permissions
  if (isAppAuth()) throw new Error(APPROVALS_NEED_USER);
  const res = await betaRequest("/solutions/approval/approvalItems", APPROVAL_SCOPES, {
    method: "POST",
    body: JSON.stringify({
      displayName: title,
      description,
      approvalType: "basic",
      allowEmailNotification: true,
      approvers: [{ user: { id: approver.id, displayName: approver.name } }],
    }),
  });
  if (!res.ok) throw await betaError(res, "Freigabe konnte nicht angelegt werden");

  const location = res.headers.get("location");
  for (let i = 0; location && i < 10; i++) {
    await sleep(1500);
    const op = await betaRequest(location, APPROVAL_SCOPES);
    if (!op.ok) break;
    const data = (await op.json()) as { status?: string; resourceLocation?: string; error?: { message?: string } };
    if (data.resourceLocation) return data.resourceLocation.split("/").pop()!;
    if (data.status === "failed") throw new Error(data.error?.message ?? "Freigabe konnte nicht angelegt werden");
  }
  for (let i = 0; i < 6; i++) {
    await sleep(2000);
    const list = await betaRequest("/solutions/approval/approvalItems?$select=id,displayName&$top=100", APPROVAL_SCOPES);
    if (!list.ok) continue;
    const data = (await list.json()) as { value?: { id: string; displayName: string }[] };
    const hit = data.value?.find((item) => item.displayName === title);
    if (hit) return hit.id;
  }
  throw new Error("Die Freigabe wurde angelegt, ist aber noch nicht abrufbar.");
}

export async function getApproval(id: string): Promise<{ state: string; result?: string }> {
  if (isAppAuth()) throw new Error(APPROVALS_NEED_USER);
  const res = await betaRequest(`/solutions/approval/approvalItems/${id}?$select=state,result`, APPROVAL_SCOPES);
  if (!res.ok) throw await betaError(res, "Freigabe konnte nicht gelesen werden");
  return (await res.json()) as { state: string; result?: string };
}
