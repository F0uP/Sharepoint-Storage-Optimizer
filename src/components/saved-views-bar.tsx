"use client";

import { useState } from "react";
import { BookmarkIcon, BookmarkPlusIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { describeFilters, NO_FILTERS, sameFilters, useSavedViews, type FileFilters } from "@/lib/saved-views";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

/** Saved filter combinations as chips above the file list – one click applies a view. */
export function SavedViewsBar({ filters, onApply }: { filters: FileFilters; onApply(filters: FileFilters): void }) {
  const views = useSavedViews((s) => s.views);
  const add = useSavedViews((s) => s.add);
  const remove = useSavedViews((s) => s.remove);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const active = views.find((v) => sameFilters(v.filters, filters));
  const filtered = !sameFilters(filters, NO_FILTERS);

  function openNaming() {
    setName(describeFilters(filters).join(", ").slice(0, 60));
    setNaming(true);
  }

  function save() {
    const view = add(name || "Ansicht", filters);
    setNaming(false);
    toast.success(`Ansicht „${view.name}“ gespeichert`, { description: "Ein Klick darauf stellt die Filter wieder her – auch in anderen Sites." });
  }

  if (!views.length && !filtered) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Gespeicherte Ansichten">
      {views.map((v) => (
        <span
          key={v.id}
          className={cn(
            "inline-flex h-7 items-center overflow-hidden rounded-full border text-xs",
            v === active ? "border-foreground/40 bg-muted font-medium" : "bg-card",
          )}
        >
          <button
            className="flex h-full items-center gap-1.5 pr-1 pl-2.5 hover:bg-muted/60"
            onClick={() => onApply(v.id === active?.id ? NO_FILTERS : v.filters)}
            aria-pressed={v === active}
            title={describeFilters(v.filters).join(" · ")}
          >
            <BookmarkIcon className="size-3 text-muted-foreground" />
            {v.name}
          </button>
          <button
            className="grid h-full place-items-center px-1.5 text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            onClick={() => remove(v.id)}
            aria-label={`Ansicht „${v.name}“ löschen`}
          >
            <XIcon className="size-3" />
          </button>
        </span>
      ))}
      {filtered && !active && (
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={openNaming}>
          <BookmarkPlusIcon /> Ansicht speichern
        </Button>
      )}

      <Dialog open={naming} onOpenChange={setNaming}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader className="text-left">
            <DialogTitle>Ansicht speichern</DialogTitle>
            <DialogDescription>{describeFilters(filters).join(" · ")}</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              save();
            }}
            className="space-y-2"
          >
            <Label htmlFor="view-name">Name</Label>
            <Input id="view-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} autoFocus />
            <DialogFooter className="pt-2">
              <Button type="button" variant="outline" onClick={() => setNaming(false)}>
                Abbrechen
              </Button>
              <Button type="submit" disabled={!name.trim()}>
                Speichern
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
