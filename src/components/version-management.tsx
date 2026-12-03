"use client";

import { useEffect, useMemo, useState } from "react";
import { CalendarX2Icon, CircleCheckIcon, ScissorsIcon, ShieldCheckIcon, TriangleAlertIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useStorageBreakdown } from "@/hooks/use-storage-breakdown";
import {
  cancelVersionTrimAction,
  deleteStaleVersionsAction,
  errorMessage,
  loadVersionPolicy,
  scanVersionsAction,
  setVersionPolicyAction,
  startVersionTrimAction,
  versionPolicyProgress,
  versionTrimProgress,
} from "@/lib/actions";
import { isAppAuth } from "@/lib/auth";
import { formatBytes, formatDate, formatNumber, formatRelative } from "@/lib/format";
import { useApp } from "@/lib/store";
import { useVersionJobs } from "@/lib/version-jobs";
import {
  describePolicy,
  estimateStale,
  estimateTrim,
  POLICY_CHOICES,
  TRIM_CHOICES,
  type JobProgress,
  type VersionPolicy,
} from "@/lib/version-trim";

/** SharePoint jobs take minutes to hours – the demo finishes in seconds */
const pollEvery = (demo: boolean) => (demo ? 1500 : 15_000);

/**
 * Trims existing old versions in all libraries of the site with SharePoint's server-side job – the
 * biggest lever when old versions fill the quota. Permanently: the versions skip the recycle bin.
 */
export function VersionTrimCard() {
  const scan = useApp((s) => s.scan)!;
  const site = useApp((s) => s.site);
  const mode = useApp((s) => s.mode);
  const job = useVersionJobs((s) => (site ? s.trims[site.id] : undefined));
  const { breakdown } = useStorageBreakdown();
  const siteVersions = breakdown?.segments.find((s) => s.id === "versions")?.bytes ?? 0;
  const [choiceId, setChoiceId] = useState(TRIM_CHOICES[0].id);
  const choice = TRIM_CHOICES.find((c) => c.id === choiceId)!;
  const [confirmed, setConfirmed] = useState(false);
  const [starting, setStarting] = useState(false);
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [scanning, setScanning] = useState<{ done: number; total: number } | null>(null);
  // ages as of the version scan – that is when the histories were read
  const asOf = Date.parse(scan.versionsScannedAt ?? scan.scannedAt);
  const estimate = useMemo(() => estimateTrim(scan.files, choice.plan, asOf), [scan.files, choice, asOf]);

  // a job started from here: its progress on open and regularly while it runs
  const startedAt = job?.startedAt;
  useEffect(() => {
    if (!startedAt) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const next = await versionTrimProgress();
        if (cancelled || !next) return;
        setProgress(next);
        if (next.state === "running" || next.state === "unknown") timer = setTimeout(poll, pollEvery(mode === "demo"));
      } catch (e) {
        if (!cancelled) setProgress({ state: "unknown" });
        console.warn("Fortschritt des Kürzens nicht verfügbar", e);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [startedAt, mode]);

  const running = Boolean(job && !job.handled && progress?.state !== "done" && progress?.state !== "cancelled" && progress?.state !== "failed");
  const projected = estimate.analyzedBytes > 0 && siteVersions > estimate.analyzedBytes ? (estimate.bytes * siteVersions) / estimate.analyzedBytes : null;

  async function start() {
    setStarting(true);
    if (await startVersionTrimAction(choice.plan)) {
      setConfirmed(false);
      setProgress({ state: "running" });
    }
    setStarting(false);
  }

  async function analyse() {
    setScanning({ done: 0, total: 1 });
    await scanVersionsAction((done, total) => setScanning({ done, total }));
    setScanning(null);
  }

  return (
    <section className="mt-6 rounded-xl border bg-card p-5" aria-labelledby="trim-title">
      <div className="flex items-start gap-3">
        <ScissorsIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <h3 id="trim-title" className="text-sm font-medium">
            Alte Versionen site-weit kürzen
          </h3>
          <p className="mt-0.5 text-sm text-pretty text-muted-foreground">
            Ein SharePoint-Job löscht alte Versionen in allen Bibliotheken direkt auf dem Server – ohne jede Datei einzeln anzufassen.
            {siteVersions > 0 && ` Laut SharePoint belegen alte Versionen hier ${formatBytes(siteVersions)}.`}
          </p>
        </div>
      </div>

      {running ? (
        <div className="mt-4 rounded-lg border bg-muted/40 p-4" role="status" data-testid="trim-running">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Spinner className="size-4" /> Wird gekürzt: {TRIM_CHOICES.find((c) => JSON.stringify(c.plan) === JSON.stringify(job!.plan))?.label}
            </div>
            <Button variant="outline" size="sm" onClick={() => void cancelVersionTrimAction()}>
              Stoppen
            </Button>
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground tabular">
            Gestartet {formatRelative(job!.startedAt)}
            {progress?.releasedBytes ? ` · bisher ${formatBytes(progress.releasedBytes)} freigegeben` : ""}
            {progress?.versionsDeleted ? ` · ${formatNumber(progress.versionsDeleted)} Versionen gelöscht` : ""}. Die App darf geschlossen
            werden – SharePoint arbeitet auf dem Server weiter.
          </p>
        </div>
      ) : (
        <>
          {job?.handled && progress?.state === "done" && (
            <p className="mt-4 flex items-center gap-2 text-sm" data-testid="trim-done">
              <CircleCheckIcon className="size-4 text-success" />
              Zuletzt gekürzt{progress.completedAt ? ` am ${formatDate(progress.completedAt)}` : ""}
              {progress.releasedBytes ? ` · ${formatBytes(progress.releasedBytes)} freigegeben` : ""}
            </p>
          )}

          <div className="mt-4 grid gap-4 lg:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="trim-plan">Was gelöscht wird</Label>
              <Select
                value={choiceId}
                onValueChange={(v) => {
                  setChoiceId(v);
                  // a different plan needs a fresh confirmation
                  setConfirmed(false);
                }}
              >
                <SelectTrigger id="trim-plan" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TRIM_CHOICES.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-pretty text-muted-foreground">{choice.hint}</p>
            </div>

            <div className="rounded-lg border bg-muted/30 p-3 text-sm" data-testid="trim-estimate">
              <div className="text-xs font-medium text-muted-foreground">Voraussichtlich frei</div>
              {estimate.analyzedFiles === 0 ? (
                scanning ? (
                  <div className="mt-2 space-y-1.5">
                    <Progress value={(scanning.done / Math.max(1, scanning.total)) * 100} />
                    <div className="text-xs text-muted-foreground tabular">
                      {formatNumber(scanning.done)} von {formatNumber(scanning.total)} Dateien geprüft
                    </div>
                  </div>
                ) : (
                  <div className="mt-1 text-xs text-pretty text-muted-foreground">
                    Für eine Schätzung zuerst den Versionsverlauf der größten Dateien analysieren.
                    <Button variant="outline" size="sm" className="mt-2 flex" onClick={analyse}>
                      Versionsverlauf analysieren
                    </Button>
                  </div>
                )
              ) : (
                <>
                  <div className="mt-1 text-2xl font-semibold tracking-tight tabular">
                    {choice.plan.mode === "automatic" ? "≈ " : ""}
                    {formatBytes(projected ?? estimate.bytes)}
                  </div>
                  <div className="mt-1 text-xs text-pretty text-muted-foreground tabular">
                    {formatNumber(estimate.versions)} Versionen in {formatNumber(estimate.files)} der {formatNumber(estimate.analyzedFiles)}{" "}
                    analysierten Dateien ({formatBytes(estimate.bytes)})
                    {projected !== null && ` – hochgerechnet auf alle ${formatBytes(siteVersions)} Versionen der Site`}.
                    {choice.plan.mode === "automatic" && " Grobe Schätzung: SharePoint behält je Zeitraum eine Version."}
                  </div>
                </>
              )}
            </div>
          </div>

          <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
            <p className="flex gap-2 text-xs text-pretty">
              <TriangleAlertIcon className="mt-px size-3.5 shrink-0 text-destructive" />
              <span>
                <span className="font-medium">Endgültig:</span> Gelöschte Versionen landen nicht im Papierkorb und lassen sich nicht
                wiederherstellen. Die aktuelle Version jeder Datei bleibt immer erhalten.
                {choice.risky && " Microsoft rät von so wenigen Versionen ab."}
              </span>
            </p>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Checkbox id="trim-confirm" checked={confirmed} onCheckedChange={(v) => setConfirmed(v === true)} />
                <Label htmlFor="trim-confirm" className="text-xs font-normal">
                  Ich habe verstanden, dass die Versionen endgültig gelöscht werden
                </Label>
              </div>
              <Button
                size="sm"
                className="bg-destructive text-white hover:bg-destructive/90"
                disabled={!confirmed || starting || !site}
                onClick={start}
              >
                {starting ? <Spinner /> : <ScissorsIcon />} Kürzen starten
              </Button>
            </div>
          </div>
          {mode === "live" && (
            <p className="mt-2 text-xs text-muted-foreground">
              Benötigt Websitesammlungs-Adminrechte bzw. im App-Zugriff Sites.FullControl.All mit Zertifikat.
            </p>
          )}
        </>
      )}
    </section>
  );
}

/**
 * Deletes the old versions of files nobody has changed for a while – finished files need no history. Into the
 * recycle bin (restorable) or permanently; files still being worked on are left alone.
 */
export function StaleVersionsCard() {
  const scan = useApp((s) => s.scan)!;
  const [days, setDays] = useState("90");
  const [permanent, setPermanent] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [scanning, setScanning] = useState<{ done: number; total: number } | null>(null);
  const n = Math.round(Number(days));
  const valid = Number.isFinite(n) && n >= 1 && n <= 3650;
  // as of the version scan – the figures are from then
  const asOf = Date.parse(scan.versionsScannedAt ?? scan.scannedAt);
  const estimate = useMemo(() => (valid ? estimateStale(scan.files, n, asOf) : null), [scan.files, n, valid, asOf]);
  const running = progress !== null;

  async function run() {
    setProgress({ done: 0, total: 1 });
    await deleteStaleVersionsAction(n, permanent, (done, total) => setProgress({ done, total }));
    setProgress(null);
    setConfirmed(false);
  }

  async function analyse() {
    setScanning({ done: 0, total: 1 });
    await scanVersionsAction((done, total) => setScanning({ done, total }));
    setScanning(null);
  }

  return (
    <section className="mt-6 rounded-xl border bg-card p-5" aria-labelledby="stale-title">
      <div className="flex items-start gap-3">
        <CalendarX2Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <h3 id="stale-title" className="text-sm font-medium">
            Versionen unveränderter Dateien löschen
          </h3>
          <p className="mt-0.5 text-sm text-pretty text-muted-foreground">
            Wer eine Datei länger nicht mehr ändert, braucht ihren Versionsverlauf meist nicht mehr. Gelöscht werden alle alten
            Versionen solcher Dateien – die aktuelle bleibt, und Dateien, an denen noch gearbeitet wird, bleiben unberührt.
          </p>
        </div>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div className="space-y-3">
          <div className="space-y-2">
            <Label htmlFor="stale-days">Unverändert seit mindestens</Label>
            <InputGroup className="max-w-56">
              <InputGroupInput
                id="stale-days"
                inputMode="numeric"
                value={days}
                onChange={(e) => setDays(e.target.value.replace(/\D/g, "").slice(0, 4))}
                aria-invalid={!valid}
                disabled={running}
                className="tabular"
              />
              <InputGroupAddon align="inline-end">
                <InputGroupText>Tagen</InputGroupText>
              </InputGroupAddon>
            </InputGroup>
          </div>
          <div className="space-y-2">
            <Label id="stale-target-label">Gelöschte Versionen</Label>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              spacing={0}
              value={permanent ? "permanent" : "recycle"}
              onValueChange={(v) => {
                if (!v) return;
                setPermanent(v === "permanent");
                setConfirmed(false);
              }}
              aria-labelledby="stale-target-label"
              disabled={running}
            >
              <ToggleGroupItem value="recycle" className="px-3">
                In den Papierkorb
              </ToggleGroupItem>
              <ToggleGroupItem value="permanent" className="px-3">
                Endgültig löschen
              </ToggleGroupItem>
            </ToggleGroup>
            <p className="text-xs text-pretty text-muted-foreground">
              {permanent
                ? "Der Speicher wird sofort frei – die Versionen sind danach nicht wiederherstellbar."
                : "93 Tage im SharePoint-Papierkorb wiederherstellbar; der Speicher wird erst beim Leeren des Papierkorbs frei."}
            </p>
          </div>
        </div>

        <div className="rounded-lg border bg-muted/30 p-3 text-sm" data-testid="stale-estimate">
          <div className="text-xs font-medium text-muted-foreground">Betroffen</div>
          {!estimate ? (
            <div className="mt-1 text-xs text-destructive">Bitte 1 bis 3.650 Tage angeben.</div>
          ) : estimate.analyzedFiles === 0 ? (
            scanning ? (
              <div className="mt-2 space-y-1.5">
                <Progress value={(scanning.done / Math.max(1, scanning.total)) * 100} />
                <div className="text-xs text-muted-foreground tabular">
                  {formatNumber(scanning.done)} von {formatNumber(scanning.total)} Dateien geprüft
                </div>
              </div>
            ) : (
              <div className="mt-1 text-xs text-pretty text-muted-foreground">
                Welche Dateien alte Versionen haben, zeigt die Versionsanalyse.
                <Button variant="outline" size="sm" className="mt-2 flex" onClick={analyse}>
                  Versionsverlauf analysieren
                </Button>
              </div>
            )
          ) : (
            <>
              <div className="mt-1 text-2xl font-semibold tracking-tight tabular">{formatBytes(estimate.bytes)}</div>
              <div className="mt-1 text-xs text-pretty text-muted-foreground tabular">
                {formatNumber(estimate.versions)} alte Versionen in {formatNumber(estimate.files)} von {formatNumber(estimate.analyzedFiles)}{" "}
                analysierten Dateien (den größten und Office-Dateien).
              </div>
            </>
          )}
        </div>
      </div>

      {running ? (
        <div className="mt-4 space-y-1.5" role="status">
          <Progress value={(progress.done / Math.max(1, progress.total)) * 100} />
          <div className="text-xs text-muted-foreground tabular">
            {formatNumber(progress.done)} von {formatNumber(progress.total)} {permanent ? "Dateien" : "Versionen"} gelöscht
          </div>
        </div>
      ) : (
        <div className={cn("mt-4 flex flex-wrap items-center justify-between gap-3", permanent && "rounded-lg border border-destructive/30 bg-destructive/5 p-3")}>
          {permanent ? (
            <div className="flex items-center gap-2">
              <Checkbox id="stale-confirm" checked={confirmed} onCheckedChange={(v) => setConfirmed(v === true)} />
              <Label htmlFor="stale-confirm" className="text-xs font-normal">
                Ich habe verstanden, dass die Versionen endgültig gelöscht werden
              </Label>
            </div>
          ) : (
            <span />
          )}
          <Button
            size="sm"
            className={permanent ? "bg-destructive text-white hover:bg-destructive/90" : undefined}
            disabled={!estimate?.files || (permanent && !confirmed)}
            onClick={run}
          >
            <CalendarX2Icon />
            {estimate?.files ? `Alte Versionen von ${formatNumber(estimate.files)} Dateien löschen` : "Alte Versionen löschen"}
          </Button>
        </div>
      )}
    </section>
  );
}

/** Caps the versions every library keeps from now on – so the space does not fill up again. */
export function VersionPolicyCard() {
  const mode = useApp((s) => s.mode);
  // with a signed-in user, reading SharePoint may ask for consent – then only on request
  const loadsItself = mode === "demo" || isAppAuth();
  const [policy, setPolicy] = useState<VersionPolicy | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">(loadsItself ? "loading" : "idle");
  const [error, setError] = useState("");
  const [choiceId, setChoiceId] = useState(POLICY_CHOICES[0].id);
  const [saving, setSaving] = useState(false);
  const [applying, setApplying] = useState<JobProgress | null>(null);
  const choice = POLICY_CHOICES.find((c) => c.id === choiceId)!;

  function read() {
    return loadVersionPolicy().then(
      (p) => {
        setPolicy(p);
        setState("idle");
      },
      (e) => {
        setError(errorMessage(e));
        setState("error");
      },
    );
  }

  function load() {
    setState("loading");
    void read();
  }

  // read once when the card appears
  useEffect(() => {
    if (loadsItself) void read();
  }, [loadsItself]);

  // the job that applies the policy to existing libraries
  const running = applying?.state === "running";
  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(async () => setApplying(await versionPolicyProgress().catch(() => null)), pollEvery(mode === "demo"));
    return () => clearTimeout(timer);
  }, [running, applying, mode]);

  async function apply() {
    if (choice.policy.mode === "tenant") return;
    setSaving(true);
    if (await setVersionPolicyAction(choice.policy)) {
      setPolicy(choice.policy);
      setApplying({ state: "running" });
    }
    setSaving(false);
  }

  return (
    <section className="mt-6 rounded-xl border bg-card p-5" aria-labelledby="policy-title">
      <div className="flex items-start gap-3">
        <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <h3 id="policy-title" className="text-sm font-medium">
            Versionsgrenzen der ganzen Site
          </h3>
          <p className="mt-0.5 text-sm text-pretty text-muted-foreground">
            Legt fest, wie viele Versionen alle Bibliotheken künftig behalten – auch neu angelegte. Vorhandene alte Versionen kürzt der Job
            oben.
          </p>
          <p className="mt-2 text-xs text-muted-foreground" data-testid="policy-current">
            {state === "loading" ? (
              <span className="inline-flex items-center gap-1.5">
                <Spinner className="size-3" /> Aktuelle Einstellung wird gelesen …
              </span>
            ) : state === "error" ? (
              `Aktuelle Einstellung nicht lesbar: ${error}`
            ) : policy ? (
              <>
                Aktuell: <span className="font-medium text-foreground">{describePolicy(policy)}</span>
              </>
            ) : (
              <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={load}>
                Aktuelle Einstellung laden
              </Button>
            )}
          </p>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Select value={choiceId} onValueChange={setChoiceId}>
          <SelectTrigger className="w-full sm:w-80" aria-label="Neue Versionsgrenze">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {POLICY_CHOICES.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button size="sm" onClick={apply} disabled={saving || running}>
          {saving && <Spinner />} Für die ganze Site übernehmen
        </Button>
      </div>
      {applying && (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
          {running ? <Spinner className="size-3" /> : <CircleCheckIcon className="size-3.5 text-success" />}
          {running ? "SharePoint überträgt die Grenze auf die bestehenden Bibliotheken …" : "Auf alle bestehenden Bibliotheken übertragen."}
        </p>
      )}
    </section>
  );
}
