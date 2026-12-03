"use client";

import { useState } from "react";
import { create } from "zustand";
import { CircleAlertIcon, CircleCheckIcon, SendIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { appMailSender, currentIdentity, isAppAuth } from "@/lib/auth";
import { EMAIL_PATTERN } from "@/lib/entra";
import { formatDate, formatRelative } from "@/lib/format";
import {
  CADENCE_LABEL,
  newReportSchedule,
  nextReportRun,
  sendReport,
  useReportSchedules,
  type ReportCadence,
  type ReportSchedule,
} from "@/lib/report-mail";
import { useApp } from "@/lib/store";
import { toast } from "sonner";

interface DialogState {
  schedule: ReportSchedule | null;
  open(schedule: ReportSchedule): void;
  close(): void;
}

/** One place to open the dialog from – report button, command menu and the automation list. */
export const useReportScheduleDialog = create<DialogState>()((set) => ({
  schedule: null,
  open: (schedule) => set({ schedule }),
  close: () => set({ schedule: null }),
}));

/** Opens the report mail of the open site – the existing one or a new one addressed to the user. */
export function openReportSchedule() {
  const { site, mode } = useApp.getState();
  if (!site || !mode) return;
  const demo = mode === "demo";
  const existing = useReportSchedules.getState().schedules.find((s) => s.site.id === site.id && s.demo === demo);
  if (existing) return useReportScheduleDialog.getState().open(existing);
  const me = demo ? "" : isAppAuth() ? appMailSender() : currentIdentity().detail;
  useReportScheduleDialog.getState().open(newReportSchedule(site, EMAIL_PATTERN.test(me) ? [me] : [], demo));
}

/** Renders the dialog when it was opened (mounted once in the workspace). */
export function ReportScheduleHost() {
  const schedule = useReportScheduleDialog((s) => s.schedule);
  const close = useReportScheduleDialog((s) => s.close);
  return schedule ? <ReportScheduleDialog key={schedule.id} schedule={schedule} onClose={close} /> : null;
}

const splitRecipients = (text: string) =>
  text
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

export function ReportScheduleDialog({ schedule, onClose }: { schedule: ReportSchedule; onClose(): void }) {
  const save = useReportSchedules((s) => s.save);
  const remove = useReportSchedules((s) => s.remove);
  const stored = useReportSchedules((s) => s.schedules.find((x) => x.id === schedule.id));
  const isNew = !stored;
  const [draft, setDraft] = useState(schedule);
  const [recipients, setRecipients] = useState(schedule.recipients.join(", "));
  const [sending, setSending] = useState(false);
  const mode = useApp((s) => s.mode);
  const runs = stored?.runs ?? [];
  const list = splitRecipients(recipients);
  const invalid = list.filter((r) => !EMAIL_PATTERN.test(r));
  const missingSender = mode === "live" && isAppAuth() && !appMailSender();
  const canSave = list.length > 0 && invalid.length === 0;

  function persist() {
    const cadenceChanged = draft.cadence !== stored?.cadence;
    const next = { ...draft, recipients: list, nextRunAt: cadenceChanged ? nextReportRun(draft.cadence, new Date()) : draft.nextRunAt };
    save(next);
    return next;
  }

  async function sendNow() {
    setSending(true);
    try {
      const run = await sendReport(persist());
      if (run.ok) toast.success("Bericht gesendet", { description: run.message });
      else toast.error("Bericht nicht gesendet", { description: run.message });
    } finally {
      setSending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !sending && onClose()}>
      <DialogContent className="flex max-h-[min(880px,92svh)] flex-col overflow-hidden sm:max-w-lg">
        <DialogHeader className="text-left">
          <DialogTitle>Bericht per Mail</DialogTitle>
          <DialogDescription>
            Der Speicherbericht von „{draft.site.name}“ als PDF im Anhang, mit einer kurzen Zusammenfassung in der Mail. Wird
            gesendet, solange die App geöffnet ist – in der Desktop-App auch im Hintergrund.
          </DialogDescription>
        </DialogHeader>

        <div className="-mx-4 min-h-0 flex-1 overflow-y-auto px-4">
          <FieldGroup>
            <Field data-invalid={invalid.length > 0 || undefined}>
              <FieldLabel htmlFor="report-recipients">Empfänger</FieldLabel>
              <Input
                id="report-recipients"
                value={recipients}
                onChange={(e) => setRecipients(e.target.value)}
                placeholder="name@firma.de, it@firma.de"
                aria-invalid={invalid.length > 0}
              />
              {invalid.length > 0 ? (
                <FieldError>Keine gültige E-Mail-Adresse: {invalid.join(", ")}</FieldError>
              ) : (
                <FieldDescription>Mehrere Adressen mit Komma trennen.</FieldDescription>
              )}
            </Field>
            <Field>
              <FieldLabel htmlFor="report-cadence">Rhythmus</FieldLabel>
              <Select value={draft.cadence} onValueChange={(v) => setDraft((d) => ({ ...d, cadence: v as ReportCadence }))}>
                <SelectTrigger id="report-cadence" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(CADENCE_LABEL) as ReportCadence[]).map((c) => (
                    <SelectItem key={c} value={c}>
                      {CADENCE_LABEL[c]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="report-enabled">Aktiv</FieldLabel>
                <FieldDescription>
                  {draft.enabled ? `Nächster Versand ${formatRelative(draft.nextRunAt)} (${formatDate(draft.nextRunAt)})` : "Pausiert"}
                </FieldDescription>
              </FieldContent>
              <Switch id="report-enabled" checked={draft.enabled} onCheckedChange={(v) => setDraft((d) => ({ ...d, enabled: v }))} />
            </Field>
            {missingSender && (
              <p className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-pretty">
                Im App-Zugriff wird aus einem festen Postfach gesendet – lege es unter Einstellungen → Microsoft 365 als Absender fest.
              </p>
            )}

            {runs.length > 0 && (
              <div>
                <div className="mb-2 text-sm font-medium">Letzte Sendungen</div>
                <ul className="space-y-2 text-xs">
                  {runs.map((r) => (
                    <li key={r.at} className="flex items-start gap-2">
                      {r.ok ? (
                        <CircleCheckIcon className="mt-px size-3.5 shrink-0 text-success" />
                      ) : (
                        <CircleAlertIcon className="mt-px size-3.5 shrink-0 text-destructive" />
                      )}
                      <span className="min-w-0 flex-1 break-words">{r.message}</span>
                      <span className="shrink-0 text-muted-foreground">{formatRelative(r.at)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </FieldGroup>
        </div>

        <DialogFooter className="sm:justify-between">
          {!isNew ? (
            <Button
              variant="ghost"
              className="text-destructive hover:text-destructive"
              onClick={() => {
                remove(schedule.id);
                onClose();
              }}
              disabled={sending}
            >
              <Trash2Icon /> Löschen
            </Button>
          ) : (
            <span />
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <Button variant="outline" onClick={sendNow} disabled={sending || !canSave}>
              {sending ? <Spinner /> : <SendIcon />} Jetzt senden
            </Button>
            <Button
              onClick={() => {
                persist();
                onClose();
              }}
              disabled={sending || !canSave}
            >
              Speichern
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
