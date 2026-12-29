import { useRef, useState } from "react";
import { Pencil, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { refreshCrews } from "@/lib/crews";
import { useSubmitScope } from "@/lib/dictation/submit-scope";
import { isImeKey } from "@/lib/ime-key";
import { renderLinkified } from "@/lib/linkify";
import { CREW_LIMITS, type Crew, type CrewNote } from "../../../shared/crew.ts";
import { Section } from "./ProjectFields";

/**
 * What the orchestrator and the user want remembered in a project
 * (docs/architecture/crew-lead.md#notes). Each note is saved by itself, so an
 * edit here can't undo one the orchestrator makes meanwhile.
 */
export function ProjectNotes({ crew }: { crew: Crew }) {
  /** The notes that are open to be written, by id: saving one, or taking one away, leaves the others as they are. */
  const [editing, setEditing] = useState<Record<string, string>>({});
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const change = (id: string, text: string) => setEditing((cur) => ({ ...cur, [id]: text }));
  const close = (id: string) => setEditing(({ [id]: _closed, ...rest }) => rest);

  const write = async (id: string, send: () => Promise<unknown>): Promise<void> => {
    const sent = editingRef.current[id];
    setBusy(true);
    setFailed(null);
    try {
      await send();
      await refreshCrews();
      // What was written on meanwhile stays open.
      if (editingRef.current[id] === sent) close(id);
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const submitScope = useSubmitScope();
  const save = (id: string): Promise<void> => submitScope.track(async () => {
    const text = editingRef.current[id];
    if (text?.trim() && !busy) await write(id, () => api.writeCrewNote(crew.id, id, text));
  });
  const editor = (id: string, label: string) => (
    <div className="space-y-2 px-3 py-2">
      <Textarea
        aria-label={label}
        data-testid="project-note-text"
        autoFocus
        rows={3}
        value={editing[id] ?? ""}
        maxLength={CREW_LIMITS.note}
        placeholder="We use Postgres, never SQLite, because…"
        onChange={(e) => change(id, e.target.value)}
        onKeyDown={(e) => {
          if (isImeKey(e)) return;
          if (e.key === "Escape") close(id);
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save(id);
        }}
        dictate="prose"
      />
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={() => close(id)}>Cancel</Button>
        <Button type="button" size="sm" blocked={busy || !editing[id]?.trim()} onClick={() => void save(id)}>Save note</Button>
      </div>
    </div>
  );
  const added = Object.keys(editing).filter((id) => !crew.notes.some((n) => n.id === id));

  return (
    <div ref={submitScope.ref} className="space-y-1.5">
      <Section
        title="Notes"
        action="Add"
        testId="project-notes"
        onAction={() => change(crypto.randomUUID().slice(0, 8), "")}
        empty="Nothing noted yet. The orchestrator writes down what later work has to know, and so can you. Every task it prepares gets the notes."
      >
        {[
          ...crew.notes.map((note) => (
            <li key={note.id}>
              {editing[note.id] !== undefined ? editor(note.id, "Note") : (
                <NoteRow
                  note={note}
                  onEdit={() => change(note.id, note.text)}
                  onRemove={() => void write(note.id, () => api.deleteCrewNote(crew.id, note.id))}
                />
              )}
            </li>
          )),
          ...added.map((id) => <li key={id}>{editor(id, "New note")}</li>),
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
        <p className="whitespace-pre-wrap break-words text-sm">{renderLinkified(note.text)}</p>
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
