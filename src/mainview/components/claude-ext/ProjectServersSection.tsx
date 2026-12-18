import { type ReactNode } from "react";
import { FolderGit2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { CONVERSATION_COST_NOTE, PROJECT_ACCESS_NOTE, type IntentConfirm } from "@/lib/claude-ext-view";
import { mcpDefinitionNote, type ExtContext, type ServerRow } from "../../../shared/claude-ext.ts";
import { escapeCapped, escapeControlChars } from "../../../shared/terminal-text.ts";
import { ExactText } from "./common.tsx";

type DecisionContext = Pick<ExtContext, "answeredBy" | "turnOpen" | "hasConversation">;

/**
 * A change of the running session's tools is paid for by the next message. A first turn that is still open counts too: the
 * change comes after it, and by then there is a conversation.
 */
export const costsConversation = (context: DecisionContext): boolean =>
  context.answeredBy === "live" && (context.hasConversation || context.turnOpen);

/** When an approval given now starts the server. */
export function approvalWhen(row: Pick<ServerRow, "project">, context: DecisionContext): string {
  // Nobody runs: there is no session to restart either.
  if (context.answeredBy !== "live") return "Once approved, it starts with the task’s next session.";
  if (!row.project?.liveConnect) return "Once approved, it loads after “Restart session”.";
  return context.turnOpen ? "Once approved, it connects when this turn ends." : "Once approved, it connects at once.";
}

const connectsHere = (row: Pick<ServerRow, "project">, context: DecisionContext): boolean => context.answeredBy === "live" && !!row.project?.liveConnect;

/**
 * What is asked before an approval: always when it costs the conversation, and when the entry is not on screen. Null: the card
 * shows all there is to know, and its button is enough.
 */
export function approvalConfirm(row: Pick<ServerRow, "name" | "project">, context: DecisionContext): (IntentConfirm & { cost: string | null }) | null {
  const cost = connectsHere(row, context) && costsConversation(context) ? CONVERSATION_COST_NOTE : null;
  if (cost === null && hasDecisionCard(row)) return null;
  return { title: `Approve “${escapeCapped(row.name, 80)}”?`, description: approvalWhen(row, context), confirmLabel: "Approve", cost };
}

/** An entry laid out, for `ExactText`, which writes out what hides or reorders text. */
export const entryText = (entry: unknown): string => JSON.stringify(entry, null, 2) ?? "null";

/** The entry an approval is about, as written in the file, and what it does. */
export function FileEntry({ row, entry, testId }: { row: ServerRow; entry: unknown; testId?: string }) {
  return (
    <div className="space-y-1">
      <p className="break-all">
        In <code className="font-mono" data-testid={testId && `${testId}-folder`}>{escapeControlChars(row.project!.folder)}</code>, file <code className="font-mono">.mcp.json</code>:
      </p>
      <ExactText strict text={entryText(entry)} label={`Entry of ${escapeControlChars(row.name)}`} testId={testId && `${testId}-entry`} className="text-foreground" />
      <p className="break-words" data-testid={testId && `${testId}-runs`}>{mcpDefinitionNote(entry)}</p>
    </div>
  );
}

/** Started and not ended: a server that failed, is off or waits for a sign-in does not run. */
const runs = (row: Pick<ServerRow, "status">): boolean => row.status === "connected" || row.status === "pending";

/** Why a decision is asked for. */
function decisionReason(row: ServerRow, holdOff: boolean): string {
  const what = row.project?.state === "changed" ? "Its entry in the file changed after you decided about it." : "This repository adds this server.";
  if (row.violation) return `${what} Claude started it although Agetor held it back.`;
  if (holdOff) return `${what} It starts without your approval, because AGETOR_CLAUDE_EXT_HOLD=0 is set.`;
  if (row.project?.state !== "changed") {
    if (row.status === "held-new" || row.status === "disabled") return `${what} It is not started before you approve it.`;
    return runs(row) ? `${what} It runs already, although you have not approved it.` : `${what} Claude started it already, although you have not approved it.`;
  }
  return runs(row)
    ? "Its entry in the file changed after you approved it. The approved one keeps running, and the new one is not started before you approve it."
    : "Its entry in the file changed after you decided about it, so it is not started before you approve the new one.";
}

function DecisionCard({ row, context, holdOff, busy, onApprove, onReject }: {
  row: ServerRow;
  context: ExtContext;
  holdOff: boolean;
  busy: boolean;
  onApprove: (row: ServerRow) => void;
  onReject: (row: ServerRow) => void;
}) {
  const info = row.project!;
  const seen = info.entry !== undefined;
  const canApprove = seen && row.actions.includes("approve");
  const canReject = row.actions.includes("reject");
  return (
    <div className="space-y-2 rounded-md border border-warning/40 bg-warning/5 p-2.5 text-xs" data-testid="claude-ext-servers-decision" data-state={info.state}>
      <p className="break-words">{decisionReason(row, holdOff)}</p>
      {seen ? <FileEntry row={row} entry={info.entry} testId="claude-ext-servers-decision" /> : <p className="break-words">{NO_ENTRY}</p>}
      {canApprove ? <p data-testid="claude-ext-servers-decision-when">{approvalWhen(row, context)}</p> : null}
      {canApprove || canReject ? (
        <div className="flex flex-wrap gap-2">
          {canApprove ? (
            <Button type="button" size="sm" blocked={busy} aria-label={`Approve ${escapeControlChars(row.name)}`} onClick={() => onApprove(row)} data-testid="claude-ext-servers-approve">
              {busy ? "Working…" : "Approve"}
            </Button>
          ) : null}
          {canReject ? (
            <Button type="button" size="sm" variant="outline" blocked={busy} aria-label={`Reject ${escapeControlChars(row.name)}`} onClick={() => onReject(row)} data-testid="claude-ext-servers-reject">
              Reject
            </Button>
          ) : null}
        </div>
      ) : !seen ? null : (
        <p className="break-words">It cannot be approved right now, because Agetor could not find out which repository the file belongs to.</p>
      )}
    </div>
  );
}

/** Whether the row's decision is asked with the entry in view, rather than by a button among the row's actions. */
export const hasDecisionCard = (row: Pick<ServerRow, "project">): boolean => row.project?.state === "new" || row.project?.state === "changed";

/** Nothing is approved unseen. */
export const NO_ENTRY = "Agetor was not given its entry in the file, so it cannot be approved from here. Close this window and open it again.";

export interface ProjectServersSectionProps {
  context: ExtContext;
  /** Servers start without an approval (`ServersResponse.holdOff`). */
  holdOff: boolean;
  /** Rows with source `project`, the ones that wait for a decision first. */
  rows: ServerRow[];
  /** The tab's own row, with the decision inside it. */
  renderRow: (row: ServerRow, decision: ReactNode) => ReactNode;
  isBusy: (row: ServerRow) => boolean;
  onApprove: (row: ServerRow) => void;
  onReject: (row: ServerRow) => void;
}

/** The servers of the task's repository, which start only once approved. */
export function ProjectServersSection({ context, holdOff, rows, renderRow, isBusy, onApprove, onReject }: ProjectServersSectionProps) {
  const note = PROJECT_ACCESS_NOTE[context.project];
  if (rows.length === 0 && note === null) return null;
  return (
    <section aria-labelledby="claude-ext-servers-project" className="space-y-2" data-testid="claude-ext-servers-group" data-source="project">
      <h3 id="claude-ext-servers-project" className="text-sm font-medium">This repository</h3>
      {note ? <Notice tone="muted" icon={<FolderGit2 className="size-3.5" />} data-testid="claude-ext-servers-project-note">{note}</Notice> : null}
      {rows.length > 0 ? (
        <ul className="space-y-2">
          {rows.map((row) =>
            renderRow(row, hasDecisionCard(row) ? <DecisionCard row={row} context={context} holdOff={holdOff} busy={isBusy(row)} onApprove={onApprove} onReject={onReject} /> : null))}
        </ul>
      ) : null}
    </section>
  );
}
