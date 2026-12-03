import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { toast } from "sonner";
import { latestScan } from "./actions";
import { aiInsight, computeInsights, potential } from "./analysis";
import { pricePerGb, yearlyCost } from "./costs";
import { demoTrend, generateDemoScan } from "./demo";
import { desktopBridge } from "./desktop";
import { formatBytes, formatCurrency, formatDate, formatNumber } from "./format";
import { loadHistory } from "./history";
import { useSettings } from "./settings";
import { getSource } from "./source";
import { useApp } from "./store";
import { loadTrend } from "./trend";
import type { ReportData } from "./report/report-document";
import type { SiteRef } from "./types";

/**
 * The storage report of a site by mail, weekly or monthly – for the site owners, the IT or the management.
 * Runs like the cleanup jobs while the app is open, in the desktop app also in the background.
 */

export type ReportCadence = "weekly" | "monthly";

export interface ReportRun {
  at: string;
  ok: boolean;
  message: string;
}

export interface ReportSchedule {
  id: string;
  site: SiteRef;
  recipients: string[];
  cadence: ReportCadence;
  enabled: boolean;
  demo: boolean;
  createdAt: string;
  nextRunAt: string;
  runs: ReportRun[];
}

export const CADENCE_LABEL: Record<ReportCadence, string> = {
  weekly: "Wöchentlich, montags 7 Uhr",
  monthly: "Monatlich, am 1. um 7 Uhr",
};

/** Next Monday / first of the next month at 07:00 local time – at the start of the working week. */
export function nextReportRun(cadence: ReportCadence, from: Date): string {
  const next = new Date(from);
  if (cadence === "weekly") {
    const days = (8 - next.getDay()) % 7 || 7;
    next.setDate(next.getDate() + days);
  } else {
    next.setDate(1);
    next.setMonth(next.getMonth() + 1);
  }
  next.setHours(7, 0, 0, 0);
  return next.toISOString();
}

interface ReportSchedulesState {
  schedules: ReportSchedule[];
  save(schedule: ReportSchedule): void;
  remove(id: string): void;
  recordRun(id: string, run: ReportRun): void;
}

export const useReportSchedules = create<ReportSchedulesState>()(
  persist(
    (set) => ({
      schedules: [],
      save: (schedule) =>
        set((s) => ({
          schedules: s.schedules.some((x) => x.id === schedule.id)
            ? s.schedules.map((x) => (x.id === schedule.id ? schedule : x))
            : [...s.schedules, schedule],
        })),
      remove: (id) => set((s) => ({ schedules: s.schedules.filter((x) => x.id !== id) })),
      recordRun: (id, run) =>
        set((s) => ({
          schedules: s.schedules.map((x) =>
            x.id === id ? { ...x, runs: [run, ...x.runs].slice(0, 10), nextRunAt: nextReportRun(x.cadence, new Date(run.at)) } : x,
          ),
        })),
    }),
    {
      name: "spo:report-schedules",
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ schedules: s.schedules.filter((x) => !x.demo) }),
    },
  ),
);

export function newReportSchedule(site: SiteRef, recipients: string[], demo: boolean): ReportSchedule {
  const now = new Date();
  return {
    id: `report-${now.getTime().toString(36)}`,
    site,
    recipients,
    cadence: "weekly",
    enabled: true,
    demo,
    createdAt: now.toISOString(),
    nextRunAt: nextReportRun("weekly", now),
    runs: [],
  };
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Short summary in the mail itself – the details are in the attached PDF. */
export function reportMailHtml(data: ReportData): string {
  const { scan, potential: pot, price } = data;
  const top = data.insights
    .filter((i) => i.savings > 0)
    .toSorted((a, b) => b.savings - a.savings)
    .slice(0, 3);
  const row = (label: string, value: string) =>
    `<tr><td style="padding:4px 16px 4px 0;color:#737373">${label}</td><td style="padding:4px 0;font-weight:600">${value}</td></tr>`;
  return [
    `<div style="font-family:Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;color:#171717">`,
    `<p>Hallo,</p><p>hier ist der Speicherbericht für <strong>${escapeHtml(scan.site.name)}</strong> – Stand ${formatDate(data.generatedAt.toISOString())}.</p>`,
    `<table style="border-collapse:collapse;margin:12px 0">`,
    scan.quota ? row("Belegter Speicher", formatBytes(scan.quota.used)) : "",
    row("Dateien", `${formatNumber(scan.files.length)} (${formatBytes(scan.files.reduce((s, f) => s + f.size, 0))})`),
    row("Einsparpotenzial", `${formatBytes(pot.bytes)} · ca. ${formatCurrency(yearlyCost(pot.bytes, price))} pro Jahr`),
    row("Davon risikoarm", formatBytes(pot.safeBytes)),
    `</table>`,
    top.length
      ? `<p style="margin-bottom:4px">Größtes Potenzial:</p><ul style="margin-top:0">${top
          .map((i) => `<li>${escapeHtml(i.title)}: ${formatBytes(i.savings)} in ${formatNumber(i.rows.length)} Dateien</li>`)
          .join("")}</ul>`
      : "",
    `<p>Alle Details stehen im angehängten PDF.</p>`,
    `<p style="color:#737373;font-size:12px">Automatisch versendet vom SharePoint Storage Optimizer.</p>`,
    `</div>`,
  ].join("");
}

/** Report data of a site – from the open site, otherwise freshly from the cache plus the changes since. */
async function reportData(schedule: ReportSchedule): Promise<ReportData> {
  const app = useApp.getState();
  const price = pricePerGb(useSettings.getState().settings);
  const generatedAt = new Date();
  if (app.site?.id === schedule.site.id && app.scan && !app.scan.partial) {
    const insights = [...computeInsights(app.scan.files, Date.parse(app.scan.scannedAt)), aiInsight(app.scan.files, app.ai)];
    return {
      scan: app.scan,
      insights,
      potential: potential(insights, app.scan.quota),
      history: app.history,
      trend: app.trend,
      ai: app.ai,
      generatedAt,
      demo: app.mode === "demo",
      price,
    };
  }
  const scan = schedule.demo ? generateDemoScan(schedule.site) : await latestScan(schedule.site);
  const insights = computeInsights(scan.files, Date.parse(scan.scannedAt));
  const [history, trend] = schedule.demo
    ? [[], scan.quota ? demoTrend(schedule.site, scan.quota) : []]
    : await Promise.all([loadHistory(schedule.site.id), loadTrend(schedule.site.id)]);
  return { scan, insights, potential: potential(insights, scan.quota), history, trend, ai: null, generatedAt, demo: schedule.demo, price };
}

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Creates the report and sends it to the recipients now. */
export async function sendReport(schedule: ReportSchedule): Promise<ReportRun> {
  const at = new Date().toISOString();
  let run: ReportRun;
  try {
    if (!schedule.recipients.length) throw new Error("Keine Empfänger eingetragen.");
    const data = await reportData(schedule);
    // react-pdf is only loaded when a report is actually created
    const { renderReportPdf, reportFileName } = await import("./report/generate");
    const pdf = await renderReportPdf(data);
    await getSource(schedule.demo ? "demo" : "live").sendReportMail({
      to: schedule.recipients,
      subject: `Speicherbericht ${schedule.site.name} – ${formatDate(at)}`,
      html: reportMailHtml(data),
      attachment: { name: reportFileName(data), contentType: "application/pdf", base64: await toBase64(pdf) },
    });
    run = { at, ok: true, message: `An ${schedule.recipients.join(", ")} gesendet.` };
  } catch (e) {
    run = { at, ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  useReportSchedules.getState().recordRun(schedule.id, run);
  return run;
}

let running = false;

/** Sends every due report of the current mode (called by the automation timer and the desktop background check). */
export async function runDueReports(now = Date.now()) {
  const { mode } = useApp.getState();
  if (!mode || running) return;
  running = true;
  try {
    const due = useReportSchedules
      .getState()
      .schedules.filter((s) => s.enabled && s.demo === (mode === "demo") && Date.parse(s.nextRunAt) <= now);
    for (const schedule of due) {
      const run = await sendReport(schedule);
      if (!run.ok) {
        const title = `Speicherbericht „${schedule.site.name}“ nicht gesendet`;
        const bridge = desktopBridge();
        if (bridge) void bridge.notify(title, run.message);
        toast.error(title, { description: run.message });
      }
    }
  } finally {
    running = false;
  }
}
