import { useId, useState } from "react";
import { MessagesSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Field, FieldDescription, FieldLabel, fieldDescriptionId } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { TabPanel, Tabs } from "@/components/ui/tabs";
import { deleteCrew, useCrewEditor } from "@/lib/crews";
import { isImeKey } from "@/lib/ime-key";
import { CREW_LIMITS, EARLIER_TASKS_NAME, type Crew } from "../../../shared/crew.ts";
import type { AgentStatus, Harness } from "../../../shared/types.ts";
import { ProjectFields } from "./ProjectFields";

type Tab = "chat" | "setup" | "settings";

interface Props {
  crew: Crew;
  harnesses: Harness[];
  agentStatuses: AgentStatus[];
  homeDir: string;
  /** It was deleted: there is nothing left to show here. */
  onGone: () => void;
}

/** The middle of the project screen. Mount it under `key={crew.id}`: the tab
 *  and the unsaved edits belong to one project. */
export function ProjectMain({ crew, harnesses, agentStatuses, homeDir, onGone }: Props) {
  const tabsId = useId();
  const [tab, setTab] = useState<Tab>("setup");
  const { value, change, saving, error } = useCrewEditor(crew);
  return (
    <section aria-label={crew.name} className="flex min-w-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-border/60 px-5 pt-4">
        <div className="flex items-baseline justify-between gap-3">
          <h1 className="min-w-0 truncate text-base font-semibold" title={crew.name}>
            {crew.name}
            {crew.archivedAt !== null && <span className="ml-2 text-xs font-normal text-muted-foreground">Archived</span>}
          </h1>
          <span role="status" className="shrink-0 text-xs text-muted-foreground">{saving ? "Saving…" : ""}</span>
        </div>
        <Tabs<Tab>
          id={tabsId}
          value={tab}
          onChange={setTab}
          aria-label="Project"
          className="-ml-2 py-2"
          items={[
            { value: "chat", label: "Conversation" },
            { value: "setup", label: "Setup" },
            { value: "settings", label: "Settings" },
          ]}
        />
      </header>
      <TabPanel tabsId={tabsId} value={tab} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto max-w-2xl space-y-4">
          {error && <Notice tone="danger" data-testid="project-save-error">Not saved: {error}</Notice>}
          {tab === "chat" && (
            <div className="flex flex-col items-center gap-2 px-6 py-16 text-center">
              <MessagesSquare className="size-6 text-muted-foreground" aria-hidden />
              <p className="text-sm font-medium">The orchestrator isn't here yet</p>
              <p className="max-w-sm text-xs text-muted-foreground">
                This is where you will talk to it. Until then, start tasks with New task in the Tasks panel.
              </p>
            </div>
          )}
          {tab === "setup" && (
            <ProjectFields idPrefix="project" value={value} onChange={change} harnesses={harnesses} agentStatuses={agentStatuses} homeDir={homeDir} />
          )}
          {tab === "settings" && <ProjectSettings crew={value} onLimit={(maxParallel) => change({ maxParallel })} onArchive={(archived) => change({ archived })} onGone={onGone} />}
        </div>
      </TabPanel>
    </section>
  );
}

function ProjectSettings({ crew, onLimit, onArchive, onGone }: { crew: Crew; onLimit: (limit: number | null) => void; onArchive: (archived: boolean) => void; onGone: () => void }) {
  const confirm = useConfirm();
  const [limit, setLimit] = useState(crew.maxParallel === null ? "" : String(crew.maxParallel));
  const [failed, setFailed] = useState<string | null>(null);
  const parsed = limit.trim() === "" ? null : Number(limit);
  const valid = parsed === null || (Number.isInteger(parsed) && parsed >= 1 && parsed <= CREW_LIMITS.maxParallel);
  const remove = async () => {
    const ok = await confirm({
      title: `Delete "${crew.name}"?`,
      description: `Its tasks stay, under ${EARLIER_TASKS_NAME}. Folders, pipelines and Agents are not touched.`,
      confirmLabel: "Delete project",
      variant: "destructive",
    });
    if (!ok) return;
    try {
      await deleteCrew(crew.id);
      onGone();
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="space-y-6">
      <Field controlId="project-limit">
        <FieldLabel>Tasks at once</FieldLabel>
        <Input
          id="project-limit"
          data-testid="project-limit"
          inputMode="numeric"
          className="w-40"
          value={limit}
          placeholder="No limit"
          aria-invalid={!valid}
          aria-describedby={fieldDescriptionId("project-limit")}
          onChange={(e) => setLimit(e.target.value)}
          onBlur={() => {
            if (valid && parsed !== crew.maxParallel) onLimit(parsed);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isImeKey(e)) e.currentTarget.blur();
          }}
        />
        <FieldDescription className={valid ? undefined : "text-danger"}>
          {valid ? "Leave it empty for no limit. Over a limit, tasks wait in line and start by themselves." : `A whole number from 1 to ${CREW_LIMITS.maxParallel}, or empty for no limit.`}
        </FieldDescription>
      </Field>
      {failed && <Notice tone="danger">{failed}</Notice>}
      <div className="space-y-3 border-t border-border/60 pt-4">
        {crew.archivedAt === null ? (
          <Action title="Archive project" detail="Moves it to Archived, with its tasks. No new task can start in it.">
            <Button size="sm" variant="outline" onClick={() => onArchive(true)}>Archive</Button>
          </Action>
        ) : (
          <Action title="Restore project" detail="Moves it back to your projects.">
            <Button size="sm" variant="outline" onClick={() => onArchive(false)}>Restore</Button>
          </Action>
        )}
        <Action title="Delete project" detail={`Its tasks stay, under ${EARLIER_TASKS_NAME}.`}>
          <Button size="sm" variant="outline" className="text-danger hover:text-danger" onClick={() => void remove()}>Delete</Button>
        </Action>
      </div>
    </div>
  );
}

function Action({ title, detail, children }: { title: string; detail: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0">
        <p className="text-sm font-medium">{title}</p>
        <p className="text-xs text-muted-foreground">{detail}</p>
      </div>
      {children}
    </div>
  );
}
