import { useState } from "react";
import { Pencil, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { refreshCrews } from "@/lib/crews";
import { useSubmitScope } from "@/lib/dictation/submit-scope";
import { isImeKey } from "@/lib/ime-key";
import { CREW_LIMITS, type Crew, type CrewNote } from "../../../shared/crew.ts";
import { Section } from "./ProjectFields";

/**
 * What the orchestrator and the user want remembered in a project
 * (docs/architecture/crew-lead.md#notes). Each note is saved by itself, so an
 * edit here can't undo one the orchestrator makes meanwhile.
 */
export function ProjectNotes({ crew }: { crew: Crew }) {
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const write = async (send: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setFailed(null);
    try {
      await send();
      await refreshCrews();
      setEditing(null);
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const submitScope = useSubmitScope();
  const save = (): Promise<void> => submitScope.track(async () => {
    if (editing?.text.trim() && !busy) await write(() => api.writeCrewNote(crew.id, editing.id, editing.text));
  });
  const editor = (label: string) => (
    <div className="space-y-2 px-3 py-2">
      <Textarea
        aria-label={label}
        data-testid="project-note-text"
        autoFocus
        rows={3}
        value={editing?.text ?? ""}
        maxLength={CREW_LIMITS.note}
        placeholder="We use Postgres, never SQLite, because…"
        onChange={(e) => setEditing((cur) => cur && { ...cur, text: e.target.value })}
        onKeyDown={(e) => {
          if (isImeKey(e)) return;
          if (e.key === "Escape") setEditing(null);
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save();
        }}
        dictate="prose"
      />
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
        <Button type="button" size="sm" blocked={busy || !editing?.text.trim()} onClick={() => void save()}>Save note</Button>
      </div>
    </div>
  );
  const added = editing !== null && !crew.notes.some((n) => n.id === editing.id);

  return (
    <div ref={submitScope.ref} className="space-y-1.5">
      <Section
        title="Notes"
        action="Add"
        testId="project-notes"
        onAction={() => setEditing({ id: crypto.randomUUID().slice(0, 8), text: "" })}
        empty="Nothing noted yet. The orchestrator writes down what later work has to know, and so can you. Every task it prepares gets the notes."
      >
        {[
          ...crew.notes.map((note) => (
            <li key={note.id}>
              {editing?.id === note.id ? editor("Note") : (
                <NoteRow
                  note={note}
                  onEdit={() => setEditing({ id: note.id, text: note.text })}
                  onRemove={() => void write(() => api.deleteCrewNote(crew.id, note.id))}
                />
              )}
            </li>
          )),
          ...(added ? [<li key="new">{editor("New note")}</li>] : []),
        ]}
      </Section>
      {failed && <Notice tone="danger" data-testid="project-note-error">Not saved: {failed}</Notice>}
    </div>
  );
}

function NoteRow({ note, onEdit, onRemove }: { note: CrewNote; onEdit: () => void; onRemove: () => void }) {
  return (
    <div className="flex items-start gap-2.5 px-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="whitespace-pre-wrap break-words text-sm">{note.text}</p>
        <p className="text-xs text-muted-foreground">
          {note.byLead ? "By the orchestrator" : "By you"}, {new Date(note.updatedAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}
        </p>
      </div>
      <Button type="button" size="icon" variant="ghost" className="size-7 shrink-0" aria-label="Change this note" title="Change this note" onClick={onEdit}>
        <Pencil className="size-3.5" aria-hidden />
      </Button>
      <Button type="button" size="icon" variant="ghost" className="size-7 shrink-0" aria-label="Take this note away" title="Take this note away" onClick={onRemove}>
        <X className="size-3.5" aria-hidden />
      </Button>
    </div>
  );
}
