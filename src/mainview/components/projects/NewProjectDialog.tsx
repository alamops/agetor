import { useEffect, useId, useState } from "react";
import { FolderKanban } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Notice } from "@/components/ui/notice";
import { api } from "@/lib/api";
import { createCrew, crewCopy } from "@/lib/crews";
import { useSubmitScope } from "@/lib/dictation/submit-scope";
import { type Crew, NEW_PROJECT_LEAD_PREF } from "../../../shared/crew.ts";
import type { AgentStatus, Harness } from "../../../shared/types.ts";
import { EMPTY_SELECTION, ProjectFields, type ProjectSelection } from "./ProjectFields";

export function NewProjectDialog({ from, harnesses, agentStatuses, homeDir, onClose, onCreated, onImport }: {
  /** The project to start from; without one the form is empty. */
  from?: Crew;
  harnesses: Harness[];
  agentStatuses: AgentStatus[];
  homeDir: string;
  onClose: () => void;
  onCreated: (crew: Crew) => void;
  /** Take one from a file instead. */
  onImport: () => void;
}) {
  const uid = useId();
  const [value, setValue] = useState<ProjectSelection>(() => (from ? crewCopy(from) : EMPTY_SELECTION));
  // What Settings says a new project starts with, unless the switch was moved
  // first. Left out while it isn't known, and then the server reads it.
  useEffect(() => {
    api.listPreferences().then(
      (prefs) => setValue((cur) => ({ leadOff: prefs[NEW_PROJECT_LEAD_PREF] === "off", ...cur })),
      () => {},
    );
  }, []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Words still being transcribed into Instructions wait for the request (docs/architecture/dictation.md).
  const submitScope = useSubmitScope();
  const create = (): Promise<void> => submitScope.track(createNow);
  const createNow = async () => {
    setSaving(true);
    try {
      onCreated(await createCrew(value));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };
  return (
    <Dialog open onClose={onClose} labelledBy={`${uid}-title`} closeOnBackdrop={false} className="flex max-h-[calc(100vh-2rem)] w-[38rem] max-w-[92vw] flex-col p-0">
      <DialogHeader>
        <div className="min-w-0">
          <DialogTitle id={`${uid}-title`} className="flex items-center gap-2">
            <FolderKanban className="size-4" aria-hidden /> New project
          </DialogTitle>
          <DialogDescription>
            {from
              ? `Starts as a copy of "${from.name}", settings included, without its tasks, chat and notes.`
              : "Its tasks work with what you select here. You can change it any time."}
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody>
        <div ref={submitScope.ref}>
          <ProjectFields
            idPrefix="new-project"
            value={value}
            onChange={(patch) => setValue((cur) => ({ ...cur, ...patch }) as ProjectSelection)}
            harnesses={harnesses}
            agentStatuses={agentStatuses}
            homeDir={homeDir}
          />
        </div>
      </DialogBody>
      {error && <div className="px-4 pb-3"><Notice tone="danger">{error}</Notice></div>}
      <DialogFooter>
        {!from && <Button variant="ghost" className="mr-auto" onClick={onImport} data-testid="import-project">Import from a file…</Button>}
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={() => void create()} disabled={saving || !value.name.trim()} data-testid="create-project">Create project</Button>
      </DialogFooter>
    </Dialog>
  );
}
