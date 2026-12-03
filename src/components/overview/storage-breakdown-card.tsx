"use client";

import type { ReactNode } from "react";
import { ArrowRightIcon, DatabaseZapIcon, InfoIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { RecycleBinButton } from "../recycle-bin-button";
import { useStorageBreakdown } from "@/hooks/use-storage-breakdown";
import { openSite } from "@/lib/actions";
import { hasCertificate, isAppAuth } from "@/lib/auth";
import { formatBytes, formatNumber, formatPercent } from "@/lib/format";
import type { SegmentId } from "@/lib/storage-breakdown";
import { useApp } from "@/lib/store";

const SEGMENTS: Record<SegmentId, { label: string; color: string; hint: string }> = {
  files: { label: "Aktuelle Dateien", color: "var(--chart-1)", hint: "Die aktuelle Version jeder eingelesenen Datei." },
  unread: {
    label: "Nicht eingelesen",
    color: "var(--destructive)",
    hint: "SharePoint meldet mehr Dateien, als der Scan gefunden hat – z. B. Ordner ohne Leserecht oder ein unterbrochener Scan.",
  },
  versions: {
    label: "Alte Versionen",
    color: "var(--chart-4)",
    hint: "Jede gespeicherte Version zählt in voller Größe – große Office-, Keynote- und Videodateien wachsen so schnell auf ein Vielfaches.",
  },
  recycle: { label: "Papierkorb", color: "var(--chart-2)", hint: "Beide Stufen des Papierkorbs – der Speicher wird erst beim Leeren frei." },
  hold: {
    label: "Aufbewahrung",
    color: "var(--chart-5)",
    hint: "Kopien gelöschter und geänderter Dateien unter Aufbewahrungsrichtlinien – frei erst nach Ablauf der Frist.",
  },
  other: { label: "Sonstiges", color: "var(--muted-foreground)", hint: "Listen, Seiten, Anhänge und Systemdaten." },
};

/** What the quota is made of – the answer to "why is the site so much bigger than its files?". */
export function StorageBreakdownCard() {
  const { breakdown, metrics, loading } = useStorageBreakdown();
  const mode = useApp((s) => s.mode);
  const site = useApp((s) => s.site);
  const fileCount = useApp((s) => s.scan?.files.length ?? 0);
  const setView = useApp((s) => s.setView);
  if (!breakdown) return null;

  const { used, segments, unknownLibraries, holdKnown, libraries } = breakdown;
  const files = segments.find((s) => s.id === "files")!.bytes;
  const unavailable = !metrics && !loading;
  const needsCertificate = mode === "live" && isAppAuth() && !hasCertificate();

  const actions: Partial<Record<SegmentId, ReactNode>> = {
    files: (
      <Button variant="ghost" size="sm" onClick={() => setView("files")}>
        Dateien <ArrowRightIcon />
      </Button>
    ),
    unread: site && mode === "live" && (
      <Button variant="ghost" size="sm" onClick={() => void openSite(site, true)}>
        <DatabaseZapIcon /> Neu einlesen
      </Button>
    ),
    versions: (
      <Button variant="ghost" size="sm" onClick={() => setView("optimize", { insight: "versions" })}>
        Bereinigen <ArrowRightIcon />
      </Button>
    ),
    recycle: <RecycleBinButton />,
  };

  const otherNote = [
    unknownLibraries > 0 && `enthält die alten Versionen von ${formatNumber(unknownLibraries)} ${unknownLibraries === 1 ? "Bibliothek" : "Bibliotheken"} ohne Speicherdaten`,
    !holdKnown && metrics && "und eine mögliche Aufbewahrungsbibliothek",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Card data-testid="storage-breakdown">
      <CardHeader>
        <CardTitle>Wofür der Speicher genutzt wird</CardTitle>
        <CardDescription className="text-pretty">
          {formatBytes(used)} belegt – davon {formatBytes(files)} ({formatPercent(files / used)}) aktuelle Dateien
          {files / used < 0.6 && !unavailable ? ". Der Rest steckt vor allem in dem, was die Dateiliste nicht zeigt:" : "."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex h-3 overflow-hidden rounded-full bg-muted" role="img" aria-label="Aufteilung des belegten Speichers">
          {segments.map((s) => (
            <div
              key={s.id}
              className="h-full border-r-2 border-card last:border-r-0"
              style={{ width: `${(s.bytes / used) * 100}%`, background: SEGMENTS[s.id].color, opacity: s.id === "other" ? 0.35 : 1 }}
            />
          ))}
        </div>

        {loading && !metrics && (
          <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
            <Spinner className="size-3" /> Alte Versionen und Aufbewahrung werden bei SharePoint ermittelt …
          </p>
        )}
        {unavailable && mode === "live" && (
          <p className="flex gap-2 rounded-lg border bg-muted/40 p-3 text-xs text-pretty text-muted-foreground">
            <InfoIcon className="mt-px size-3.5 shrink-0" />
            {needsCertificate
              ? "Für die Aufschlüsselung in Versionen und Aufbewahrung braucht der App-Zugriff ein Zertifikat – mit Client-Secret erlaubt SharePoint diese Abfrage nicht."
              : "SharePoint hat keine Speicherdaten geliefert – die Aufschlüsselung in Versionen und Aufbewahrung fehlt deshalb."}
          </p>
        )}

        <ul className="divide-y">
          {segments.map((s) => {
            const meta = SEGMENTS[s.id];
            return (
              <li
                key={s.id}
                className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1 py-2.5 first:pt-0 last:pb-0 sm:grid-cols-[auto_1fr_6rem_9rem] sm:gap-x-4"
                data-segment={s.id}
              >
                <span className="size-2.5 shrink-0 rounded-[3px]" style={{ background: meta.color, opacity: s.id === "other" ? 0.5 : 1 }} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-sm font-medium">
                    {s.id === "other" && unavailable ? "Nicht aufgeschlüsselt" : meta.label}
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button className="text-muted-foreground hover:text-foreground" aria-label={`Was ist „${meta.label}“?`}>
                          <InfoIcon className="size-3.5" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-xs text-pretty">{meta.hint}</TooltipContent>
                    </Tooltip>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {s.id === "files"
                      ? `${formatNumber(fileCount)} Dateien`
                      : s.id === "other" && otherNote
                        ? `Listen, Seiten, Systemdaten – ${otherNote}`
                        : meta.hint.split(" – ")[0]}
                  </div>
                </div>
                <div className="text-right tabular">
                  <div className="text-sm font-semibold whitespace-nowrap">{formatBytes(s.bytes)}</div>
                  <div className="text-xs text-muted-foreground">{formatPercent(s.bytes / used)}</div>
                </div>
                {/* on narrow screens the action moves below the text */}
                {actions[s.id] && (
                  <div className="col-span-2 col-start-2 flex sm:col-span-1 sm:col-start-auto sm:justify-end">{actions[s.id]}</div>
                )}
              </li>
            );
          })}
        </ul>

        {libraries.length > 1 && libraries[0].versionBytes > 0 && (
          <div className="rounded-lg border bg-muted/30 p-3">
            <div className="mb-2 text-xs font-medium">Alte Versionen nach Bibliothek</div>
            <ul className="space-y-1.5">
              {libraries
                .filter((l) => l.versionBytes > 0)
                .slice(0, 5)
                .map((l) => (
                  <li key={l.id} className="flex items-baseline justify-between gap-3 text-xs">
                    <span className="min-w-0 truncate">{l.name}</span>
                    <span className="shrink-0 text-muted-foreground tabular">
                      {formatBytes(l.versionBytes)} Versionen · {formatBytes(l.currentBytes)} Dateien
                    </span>
                  </li>
                ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
