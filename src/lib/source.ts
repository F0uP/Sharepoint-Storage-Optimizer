import * as demo from "./demo";
import * as live from "./graph";
import type { ApprovalRequest } from "./graph";
import type { ScanOptions } from "./site-scan";
import type { SiteMetrics, StorageMetrics } from "./storage-breakdown";
import type { VersionDeletion } from "./graph";
import type { JobProgress, OldVersion, TrimPlan, VersionPolicy } from "./version-trim";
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

type Progress = (done: number, total: number) => void;

/** Everything the UI needs from a storage backend – implemented by Graph (live) and the demo generator. */
export interface DataSource {
  searchSites(query: string): Promise<SiteRef[]>;
  siteQuotas(sites: SiteRef[], onProgress?: Progress): Promise<Map<string, Quota | undefined>>;
  /** see ScanOptions: `base` fetches only changes, `resumable` continues interrupted scans, `onPartial` delivers interim results */
  scanSite(site: SiteRef, onProgress: (p: ScanProgress) => void, signal?: AbortSignal, options?: Omit<ScanOptions, "signal">): Promise<ScanResult>;
  deleteFiles(files: SpFile[], permanent: boolean, onProgress?: Progress): Promise<BulkResult>;
  /** `drives` tells which (sub)site – and therefore which recycle bin – a file belongs to */
  restoreFiles(site: SiteRef, files: SpFile[], deletedAfter: string, onProgress?: Progress, drives?: DriveSummary[]): Promise<BulkResult>;
  /** SharePoint's storage metrics per library (old versions, file count) and the retention library */
  siteMetrics(site: SiteRef, scan: ScanResult): Promise<SiteMetrics>;
  /** storage metrics of one folder; `relative`: path below the library root */
  folderMetrics(site: SiteRef, scan: ScanResult, drive: DriveSummary, relative: string): Promise<StorageMetrics>;
  scanVersions(files: SpFile[], onProgress?: Progress): Promise<Map<string, VersionInfo>>;
  cleanVersions(files: SpFile[], onProgress?: Progress): Promise<BulkResult>;
  /** single old versions by label – into the recycle bin or permanently */
  deleteVersions(jobs: { file: SpFile; versions: OldVersion[] }[], permanent: boolean, onProgress?: Progress): Promise<VersionDeletion>;
  getVersionSettings(site: SiteRef, drives: DriveSummary[]): Promise<LibraryVersionSetting[]>;
  /** site-wide version policy (new libraries; applying it also starts a job for the existing ones) */
  getVersionPolicy(site: SiteRef): Promise<VersionPolicy>;
  setVersionPolicy(site: SiteRef, policy: Exclude<VersionPolicy, { mode: "tenant" }>): Promise<void>;
  versionPolicyProgress(site: SiteRef): Promise<JobProgress>;
  /** SharePoint's server-side job that permanently trims old versions in every library */
  startVersionTrim(site: SiteRef, plan: TrimPlan): Promise<void>;
  versionTrimProgress(site: SiteRef): Promise<JobProgress>;
  cancelVersionTrim(site: SiteRef): Promise<void>;
  setVersionLimit(site: SiteRef, setting: LibraryVersionSetting, limit: number): Promise<void>;
  emptyRecycleBin(site: SiteRef): Promise<{ secondStage: boolean }>;
  refreshQuota(site: SiteRef): Promise<Quota | undefined>;
  getDownloadUrls(files: SpFile[]): Promise<Map<string, string>>;
  createUploadSession(file: SpFile): Promise<string>;
  sendMails(mails: OwnerMail[], onProgress?: Progress): Promise<BulkResult>;
  sendReportMail(mail: ReportMail): Promise<void>;
  getThumbnails(files: SpFile[]): Promise<Map<string, string>>;
  getRetentionLabels(files: SpFile[]): Promise<Map<string, RetentionInfo>>;
  getPreservationHold(site: SiteRef): Promise<{ bytes: number; files: number } | null>;
  archiveSite(site: SiteRef): Promise<void>;
  createApproval(request: ApprovalRequest): Promise<string>;
  getApproval(id: string): Promise<{ state: string; result?: string }>;
}

const liveSource: DataSource = {
  searchSites: live.searchSites,
  siteQuotas: live.siteQuotas,
  scanSite: live.scanSite,
  deleteFiles: live.deleteFiles,
  restoreFiles: live.restoreFiles,
  siteMetrics: live.siteMetrics,
  folderMetrics: live.folderMetrics,
  scanVersions: live.scanVersions,
  cleanVersions: live.cleanVersions,
  deleteVersions: live.deleteVersions,
  getVersionSettings: live.getVersionSettings,
  getVersionPolicy: live.getVersionPolicy,
  setVersionPolicy: live.setVersionPolicy,
  versionPolicyProgress: live.versionPolicyProgress,
  startVersionTrim: live.startVersionTrim,
  versionTrimProgress: live.versionTrimProgress,
  cancelVersionTrim: live.cancelVersionTrim,
  setVersionLimit: live.setVersionLimit,
  emptyRecycleBin: live.emptyRecycleBin,
  refreshQuota: (site) => live.getSiteQuota(site.id),
  getDownloadUrls: live.getDownloadUrls,
  createUploadSession: live.createUploadSession,
  sendMails: live.sendMails,
  sendReportMail: live.sendReportMail,
  getThumbnails: live.getThumbnails,
  getRetentionLabels: live.getRetentionLabels,
  getPreservationHold: live.getPreservationHold,
  archiveSite: live.archiveSite,
  createApproval: live.createApproval,
  getApproval: live.getApproval,
};

const demoSource: DataSource = {
  searchSites: demo.demoSearchSites,
  siteQuotas: demo.demoSiteQuotas,
  scanSite: demo.demoScanSite,
  deleteFiles: demo.demoDeleteFiles,
  restoreFiles: demo.demoRestoreFiles,
  siteMetrics: demo.demoSiteMetrics,
  folderMetrics: (site, scan, drive, relative) => demo.demoFolderMetrics(site, scan, relative ? `${drive.name}/${relative}` : drive.name),
  scanVersions: demo.demoScanVersions,
  cleanVersions: demo.demoCleanVersions,
  deleteVersions: demo.demoDeleteVersions,
  getVersionSettings: demo.demoVersionSettings,
  getVersionPolicy: demo.demoGetVersionPolicy,
  setVersionPolicy: demo.demoSetVersionPolicy,
  versionPolicyProgress: demo.demoVersionPolicyProgress,
  startVersionTrim: demo.demoStartVersionTrim,
  versionTrimProgress: demo.demoVersionTrimProgress,
  cancelVersionTrim: demo.demoCancelVersionTrim,
  setVersionLimit: demo.demoSetVersionLimit,
  emptyRecycleBin: async () => {
    await new Promise((r) => setTimeout(r, 900));
    return { secondStage: true };
  },
  refreshQuota: async () => undefined,
  getDownloadUrls: demo.demoDownloadUrls,
  createUploadSession: async () => {
    throw new Error("Im Demo-Modus werden keine Dateien hochgeladen.");
  },
  sendMails: demo.demoSendMails,
  sendReportMail: async () => {
    // the demo sends nothing – it only takes a moment
    await new Promise((r) => setTimeout(r, 700));
  },
  getThumbnails: demo.demoThumbnails,
  getRetentionLabels: demo.demoRetentionLabels,
  getPreservationHold: demo.demoPreservationHold,
  archiveSite: demo.demoArchiveSite,
  createApproval: demo.demoCreateApproval,
  getApproval: demo.demoGetApproval,
};

export function getSource(mode: "live" | "demo"): DataSource {
  return mode === "live" ? liveSource : demoSource;
}
