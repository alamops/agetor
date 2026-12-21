import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Loader2, Plus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Disclosure } from "@/components/ui/disclosure";
import { Field, FieldLabel } from "@/components/ui/field";
import { Notice } from "@/components/ui/notice";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import {
  isClaudeExtBusy,
  isClaudeExtDeclined,
  openClaudeExt,
  runClaudeExtAction,
  useClaudeExt,
  useClaudeExtRead,
  type ClaudeExtAction,
  type ClaudeExtTabProps,
} from "@/lib/claude-ext-store";
import {
  CONVERSATION_COST_NOTE,
  EXT_TONE_CLASS,
  RESTART_SESSION_NOTE,
  SERVER_SWITCH_NOTE,
  intentConfirm,
  serverStatusView,
} from "@/lib/claude-ext-view";
import { cn } from "@/lib/utils";
import {
  EXT_MIN_CLAUDE,
  type CensusResponse,
  type ExtChangeResult,
  type ExtConfigScope,
  type ExtContext,
  type ExtOk,
  type Overview,
  type ProjectServerDecisionResponse,
  type RedactedMcpConfig,
  type RestartReason,
  type ServerRow,
  type ServerRowStatus,
  type ServerSource,
  type ServersResponse,
  type ServerStatusResponse,
  type StrictReason,
} from "../../../shared/claude-ext.ts";
import { escapeCapped, escapeControlChars } from "../../../shared/terminal-text.ts";
import { FORM_OPEN_REASON, stableKeys, useFormSlot } from "./PermissionsTab.tsx";
import { FileEntry, NO_ENTRY, ProjectServersSection, approvalConfirm, costsConversation, entryText, hasDecisionCard } from "./ProjectServersSection.tsx";
import { APPLY_KEY, BUSY_BUTTON_CLASS, ExactText, freeText, readErrorText, reportChange, RESTART_KEY, subjectText, toastFailure, toastText, useMountedRef, type ChangeSubject } from "./common.tsx";
import { FOCUS_HOME } from "./focus-home.ts";
import { ConnectorForm, RequestError, ServerForm } from "./ServerForm.tsx";
import { ServerPasteForm } from "./ServerPasteForm.tsx";
import { SignInFlow, useSignIns } from "./SignInFlow.tsx";

/* ── What the tab says ──────────────────────────────────────────────────── */

/** Why a session has no MCP servers. `live`: the task's own session is the one that has none; otherwise the next one would. */
export function strictNote(reason: StrictReason, claudeVersion: string | null, live: boolean): string {
  const effect = live ? "the session was started with no MCP servers" : "a session started now gets no MCP servers";
  const then = live ? ", then restart the session" : "";
  switch (reason) {
    case "unreadable":
      return `A .mcp.json file of this task could not be read, so Agetor cannot tell which servers need your approval, and ${effect}. Repair the file${then}.`;
    case "claude-too-old":
      return `Claude Code ${claudeVersion ?? "of this account"} cannot hold back a server you have not approved, so ${effect}. Update Claude Code to ${EXT_MIN_CLAUDE} or newer${then}.`;
    case "error":
      return `Agetor could not check this repository’s servers, so ${effect}.${live ? " Restart the session to try again." : ""}`;
  }
}

const CONNECTED_UNREAD = "Whether it connected could not be read.";

const RESTART_WHY: Record<RestartReason, string> = {
  "stale-server": "A server that is not approved any more still runs in this session. A restart stops it.",
  "load-approved": "A server you approved loads when the session is restarted.",
  "duplicate-found": "A plugin and a claude.ai connector offer the same server, and this session runs the connector’s. After a restart it runs the plugin’s.",
  "signed-in": "The account was signed in again after this session started. A restart takes the new sign-in.",
};

/** The order of the groups. A user's and a local server's group is named by the rows' own label. */
const GROUPS: readonly { source: Exclude<ServerSource, "project">; title?: string }[] = [
  { source: "user" },
  { source: "local" },
  { source: "plugin", title: "Plugins" },
  { source: "claudeai", title: "claude.ai connectors" },
  { source: "managed" },
  { source: "dynamic" },
  { source: "pipeline" },
];

/**
 * A failed row with no scope that offers Remove is what an edit that stopped half way left of its old entry, its copy in
 * Agetor's folder: a running row with no scope offers nothing. It has the name of the server beside it, which may still run.
 */
const isLeftover = (row: Pick<ServerRow, "source" | "scope" | "status" | "actions">): row is ServerRow & { source: ExtConfigScope } =>
  (row.source === "user" || row.source === "local" || row.source === "project") && row.scope === null && row.status === "failed"
  && row.actions.includes("remove");

/**
 * What a row is, which is not its place in the list. A backup's own entry and an edit's leftover can have the name and the group
 * of another row, and several edits can leave one of the same name (they ran in different folders, or their folder moved): only
 * what each row says tells those apart, the file its copy is in.
 */
const rowIdentity = (row: ServerRow): string =>
  JSON.stringify([row.source, row.sourceLabel, row.name, ...(row.own ? ["own"] : []), ...(isLeftover(row) ? ["left", row.error ?? ""] : [])]);

/** The key of every row of a list, for React and for what the tab remembers of a row: no two are the same. */
const rowKeysOf = (rows: readonly ServerRow[]): ReadonlyMap<ServerRow, string> => {
  const keys = stableKeys(rows, rowIdentity);
  return new Map(rows.map((row, i) => [row, keys[i]!]));
};

/** Rows that wait for the user first; the rest keep the core's order. */
const waitsFirst = (rows: ServerRow[]): ServerRow[] => [...rows.filter(hasDecisionCard), ...rows.filter((r) => !hasDecisionCard(r))];

/** The row a typed name means: its own name first, then any case, then a plugin's server by its last part when only one has it. */
export function findServer(rows: readonly ServerRow[], asked: string, wants?: ServerRow["actions"][number]): ServerRow | null {
  const best = (found: ServerRow[]): ServerRow | null => (wants && found.find((r) => r.actions.includes(wants))) || (found[0] ?? null);
  const name = asked.trim();
  const lower = name.toLowerCase();
  const exact = rows.filter((r) => r.name === name);
  const anyCase = rows.filter((r) => r.name.toLowerCase() === lower || r.displayName?.toLowerCase() === lower);
  const part = rows.filter((r) => r.name.toLowerCase().endsWith(`:${lower}`));
  return best(exact) ?? best(anyCase) ?? (part.length === 1 ? part[0]! : null);
}

/** Rows of servers no session runs: a sign-in is never theirs, also when a running one has the same name. */
const NOT_RUNNING: ReadonlySet<ServerRowStatus> = new Set(["held-new", "held-changed", "rejected", "approved-waiting", "hidden", "unidentified", "not-loaded"]);

const editable = (row: ServerRow): row is ServerRow & { scope: ExtConfigScope; config: RedactedMcpConfig } => row.scope !== null && row.config !== null;

/** A row's name in a sentence or a title, where a very long one is cut; the row itself has it whole. */
const shown = (row: ServerRow): string => escapeCapped(row.displayName ?? row.name, 80);

/** Every action of a row has its key, so one action disables the row's other controls. */
const keysOf = (row: ServerRow): string[] => [
  ...["toggle", "reconnect", "sign-in", "sign-out", "approve", "reject", "pick"].map((verb) => `${verb}:${row.name}`),
  ...(row.scope ? [`edit:${row.scope}:${row.name}`, `remove:${row.scope}:${row.name}`] : []),
  ...(isLeftover(row) ? [`remove:${row.source}:${row.name}`] : []),
];

/** A confirmation with more than one sentence. */
const sentences = (...parts: (string | null | undefined)[]): ReactNode => (
  <div className="space-y-2">{parts.filter(Boolean).map((p) => <p key={p} className="break-words">{p}</p>)}</div>
);

/* ── The session's own state ────────────────────────────────────────────── */

function SessionNotices({ taskId, overview, data, isBusy, onApply, onRestart }: {
  taskId: string | null;
  overview: Overview | null;
  data: ServersResponse;
  isBusy: (key: string) => boolean;
  onApply: (mode: "now" | "next-session") => void;
  onRestart: () => void;
}) {
  const { context, strict, holdOff } = data;
  const live = taskId !== null && context.answeredBy === "live";
  const waiting = live ? (overview?.waitingChanges ?? 0) : 0;
  // The user put these off before: the count leaves them out, and the rows still say they wait.
  const putOff = live && waiting === 0 && data.servers.some((s) => s.status === "approved-waiting" && s.project?.connects === "apply");
  // The list can be newer than the overview.
  const restart: RestartReason | null = !live ? null
    : overview?.restart ? overview.restart
    : data.servers.some((s) => s.status === "removed-from-file") ? "stale-server"
    : data.servers.some((s) => s.status === "approved-waiting" && s.project?.connects === "restart") ? "load-approved"
    : null;
  const working = isBusy(APPLY_KEY) || isBusy(RESTART_KEY);
  const violated = data.servers.filter((s) => s.violation);
  return (
    <>
      {strict ? (
        <Notice tone="danger" data-testid="claude-ext-servers-strict" data-reason={strict}>
          <p className="break-words">{strictNote(strict, context.claudeVersion, live)}</p>
        </Notice>
      ) : null}
      {violated.length > 0 ? (
        <Notice tone="danger" data-testid="claude-ext-servers-violation">
          <p className="break-words">Claude started {violated.map((r) => `“${shown(r)}”`).join(", ")} although Agetor held {violated.length === 1 ? "it" : "them"} back. Reject what you do not know, then restart the session.</p>
        </Notice>
      ) : null}
      {holdOff ? (
        <Notice tone="warning" data-testid="claude-ext-servers-hold-off">
          <p className="break-words">AGETOR_CLAUDE_EXT_HOLD=0 is set, so this repository’s servers start without your approval.</p>
        </Notice>
      ) : null}
      {waiting > 0 || putOff ? (
        <Notice tone="warning" data-testid="claude-ext-servers-waiting">
          <p className="font-medium">{putOff ? "An approved server waits" : waiting === 1 ? "One change waits" : `${waiting} changes wait`} for this conversation.</p>
          <p>{CONVERSATION_COST_NOTE}</p>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button type="button" size="sm" blocked={working || context.turnOpen} onClick={() => onApply("now")} data-testid="claude-ext-servers-apply-now">
              {isBusy(APPLY_KEY) ? "Applying…" : "Apply now"}
            </Button>
            {putOff ? null : (
              <Button type="button" size="sm" variant="outline" blocked={working} onClick={() => onApply("next-session")} data-testid="claude-ext-servers-apply-next">
                From the next session
              </Button>
            )}
          </div>
          {context.turnOpen ? <p>Claude is working. “Apply now” is possible when this turn ends.</p> : null}
        </Notice>
      ) : null}
      {live && (restart || strict || violated.length > 0) ? (
        <Notice tone={strict || violated.length > 0 ? "muted" : "warning"} data-testid="claude-ext-servers-restart-notice" data-reason={restart ?? undefined}>
          {restart ? <p className="break-words font-medium">{RESTART_WHY[restart]}</p> : null}
          <Button type="button" size="sm" variant="outline" blocked={working || context.turnOpen} onClick={onRestart} data-testid="claude-ext-servers-restart">
            {isBusy(RESTART_KEY) ? "Restarting…" : "Restart session"}
          </Button>
          <p>{context.turnOpen ? "Claude is working. You can restart when this turn ends." : RESTART_SESSION_NOTE}</p>
        </Notice>
      ) : null}
    </>
  );
}

/* ── One server ─────────────────────────────────────────────────────────── */

interface RowHandlers {
  toggle: (row: ServerRow, on: boolean) => void;
  reconnect: (row: ServerRow) => void;
  signIn: (row: ServerRow, opener: HTMLElement) => void;
  signOut: (row: ServerRow) => void;
  edit: (row: ServerRow, opener: HTMLElement) => void;
  remove: (row: ServerRow) => void;
  approve: (row: ServerRow) => void;
  reject: (row: ServerRow) => void;
  pick: (row: ServerRow, connector: string) => void;
  clearPick: (row: ServerRow) => void;
}

/**
 * The connector hidden for a plugin's server: chosen where Agetor could not tell which one it is, chosen again, or taken back.
 * Only the user's own choice can be changed; one found by its address is a fact.
 */
function ConnectorPick({ row, busy, onPick, onClear }: { row: ServerRow; busy: boolean; onPick: (connector: string) => void; onClear: () => void }) {
  const id = useId();
  // A hidden row is the connector picked before.
  const current = row.status === "hidden" ? row.name : "";
  const [connector, setConnector] = useState(current);
  const candidates = row.candidates ?? [];
  // One that left the list meanwhile is no choice any more.
  const value = candidates.includes(connector) ? connector : "";
  const canPick = row.actions.includes("pick-connector");
  return (
    <div className="space-y-2">
      {row.status === "unidentified" ? (
        <p className="break-words">Claude dropped this plugin’s server, because a claude.ai connector offers the same one. Agetor could not tell which connector it is. Choose it, and the plugin’s server runs from the next session.</p>
      ) : row.status !== "hidden" ? (
        <p className="break-words text-muted-foreground" data-testid="claude-ext-servers-picked-running">You chose to hide this connector, because a plugin offers the same server. Sessions started from now on run the plugin’s server instead.</p>
      ) : null}
      {canPick ? (
        <Field controlId={id}>
          <FieldLabel>{current === "" ? "Connector to hide" : "Hide another connector instead"}</FieldLabel>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 max-w-full flex-1 basis-40">
              {/* Off while the choice is saved, yet focusable: `disabled` would drop the keyboard focus. */}
              <Select
                id={id}
                value={value}
                aria-disabled={busy || undefined}
                onChange={(e) => !busy && setConnector(e.target.value)}
                className={cn("h-8 text-xs", BUSY_BUTTON_CLASS)}
                data-testid="claude-ext-servers-pick-select"
              >
                <option value="">Choose a connector</option>
                {candidates.map((c) => <option key={c} value={c}>{escapeControlChars(c)}</option>)}
              </Select>
            </div>
            <Button type="button" size="sm" variant="outline" blocked={busy || value === "" || value === current} onClick={() => onPick(value)} data-testid="claude-ext-servers-pick">
              {busy ? "Saving…" : current === "" ? "Hide it" : "Hide that one instead"}
            </Button>
          </div>
        </Field>
      ) : null}
      {row.actions.includes("clear-pick") ? (
        <Button type="button" size="sm" variant="outline" blocked={busy} onClick={onClear} aria-label={`Show ${escapeControlChars(row.name)} again`} data-testid="claude-ext-servers-clear-pick">
          Show it again
        </Button>
      ) : null}
    </div>
  );
}

/** Why a stored server is not in the session, true for each way it can come to that. */
const notLoadedReason = (strict: boolean): string =>
  strict
    ? "Stored, and not loaded: this session was started with no MCP servers."
    : "Stored, and not loaded in this session. It may have been added after the session started, or another server of the same name runs in its place.";

function ServerRowItem({ row, account, strict, busy, formOpen, highlighted, handlers, rowRef, decision, children }: {
  row: ServerRow;
  /** The asked account's name, for a row it has of its own. */
  account: string;
  /** The session was started with no MCP servers. */
  strict: boolean;
  busy: boolean;
  /** A form is open in the tab, and another one would replace it. */
  formOpen: boolean;
  highlighted: boolean;
  handlers: RowHandlers;
  rowRef: (el: HTMLLIElement | null) => void;
  /** The repository's entry and its decision, when there is one to take. */
  decision: ReactNode;
  /** The sign-in or the edit form that is open for the row. */
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const status = serverStatusView(row);
  const name = escapeControlChars(row.displayName ?? row.name);
  const can = (action: ServerRow["actions"][number]): boolean => row.actions.includes(action);
  const hasSwitch = can("enable") || can("disable");
  const from = row.source === "plugin" || row.source === "project" || row.own ? escapeControlChars(row.sourceLabel) : null;
  const details = row.config !== null || (row.tools?.length ?? 0) > 0 || row.serverVersion !== undefined;

  const button = (action: ServerRow["actions"][number], label: string, onClick: (opener: HTMLElement) => void, variant: "outline" | "ghost" = "ghost", blocked = false) =>
    can(action) ? (
      // Not `disabled`: it keeps the focus, and a blocked one can say why it does nothing.
      <Button
        type="button"
        size="sm"
        variant={variant}
        className={cn("h-7 px-2", BUSY_BUTTON_CLASS)}
        aria-disabled={busy || blocked || undefined}
        title={blocked ? FORM_OPEN_REASON : undefined}
        aria-label={`${label} ${name}`}
        onClick={(e) => {
          if (!busy && !blocked) onClick(e.currentTarget);
        }}
        data-testid={`claude-ext-servers-${action}`}
      >
        {label}
      </Button>
    ) : null;

  return (
    <li
      ref={rowRef}
      {...FOCUS_HOME}
      data-testid="claude-ext-servers-row"
      data-name={row.name}
      data-source={row.source}
      data-status={row.status}
      aria-busy={busy || undefined}
      className={cn(
        "min-w-0 space-y-2 rounded-md border border-border p-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        highlighted && "border-primary/60 bg-accent/40",
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <div className="min-w-0 flex-1 basis-40">
          <p className="truncate text-sm font-medium" title={name}>{name}</p>
          {from ? <p className="truncate text-2xs text-muted-foreground" title={from}>{from}</p> : null}
        </div>
        {row.own ? (
          <span className={cn("max-w-full truncate rounded-full px-2 py-0.5 text-2xs font-medium", "border border-primary/50 text-foreground")} title={`Only on ${account}`} data-testid="claude-ext-servers-own">
            Only on {account}
          </span>
        ) : null}
        {row.toolCount !== null && (row.toolCount > 0 || row.status === "connected") ? (
          <span className="shrink-0 text-2xs text-muted-foreground" data-testid="claude-ext-servers-tool-count">{row.toolCount === 1 ? "1 tool" : `${row.toolCount} tools`}</span>
        ) : null}
        <span className={cn("max-w-full truncate rounded-full px-2 py-0.5 text-2xs font-medium", EXT_TONE_CLASS[status.tone])} title={status.label} data-tone={status.tone} data-testid="claude-ext-servers-status">
          {status.label}
        </span>
        {busy ? <Loader2 aria-label="Working" role="status" className="size-3.5 shrink-0 animate-spin text-muted-foreground" /> : null}
        {hasSwitch ? (
          <Switch
            checked={row.status !== "disabled"}
            blocked={busy}
            onCheckedChange={(on) => handlers.toggle(row, on)}
            aria-label={`${name} on or off. ${SERVER_SWITCH_NOTE}`}
            title={SERVER_SWITCH_NOTE}
            // On the right, also when a narrow window puts it on a line of its own.
            className="ml-auto"
            data-testid="claude-ext-servers-switch"
          />
        ) : null}
      </div>

      {row.error ? <p className="max-h-32 overflow-y-auto whitespace-pre-line break-words text-danger" data-testid="claude-ext-servers-row-error">{freeText(row.error)}</p> : null}
      {row.status === "hidden" && row.hidden ? (
        <p className="break-words text-muted-foreground" data-testid="claude-ext-servers-hidden-reason">
          {row.hidden.picked ? "You chose to hide it" : "Hidden"}, because the plugin “{escapeControlChars(row.hidden.plugin)}” offers the same server, and Claude runs only one of the two. The plugin’s runs, as “{escapeControlChars(row.hidden.server)}”.
        </p>
      ) : null}
      {row.status === "removed-from-file" ? (
        <p className="break-words text-muted-foreground">Its entry is gone from the repository’s .mcp.json. It stops when the session is restarted.</p>
      ) : null}
      {row.status === "not-loaded" ? <p className="break-words text-muted-foreground" data-testid="claude-ext-servers-not-loaded">{notLoadedReason(strict)}</p> : null}
      {can("pick-connector") || can("clear-pick") ? (
        <ConnectorPick row={row} busy={busy} onPick={(c) => handlers.pick(row, c)} onClear={() => handlers.clearPick(row)} />
      ) : row.status === "unidentified" ? (
        <p className="break-words text-muted-foreground">Claude dropped this plugin’s server for a claude.ai connector, and no connector is left to choose from. Check for duplicates again below.</p>
      ) : null}

      {decision}

      <div className="flex flex-wrap items-center gap-1 empty:hidden">
        {button("sign-in", "Sign in", (opener) => handlers.signIn(row, opener), "outline")}
        {decision ? null : button("approve", "Approve", () => handlers.approve(row), "outline")}
        {decision ? null : button("reject", "Reject", () => handlers.reject(row))}
        {button("reconnect", "Reconnect", () => handlers.reconnect(row))}
        {button("edit", "Edit", (opener) => handlers.edit(row, opener), "ghost", formOpen)}
        {button("sign-out", "Sign out", () => handlers.signOut(row))}
        {button("remove", "Remove", () => handlers.remove(row))}
      </div>

      {children}

      {details ? (
        <Disclosure open={open} onOpenChange={setOpen} label="Details" testId="claude-ext-servers-details">
          <div className="space-y-2">
            {row.serverVersion ? <p className="break-words text-muted-foreground">Version {escapeControlChars(row.serverVersion)}</p> : null}
            {row.config ? <ExactText strict text={entryText(row.config)} label={`Definition of ${name}`} /> : null}
            {row.tools && row.tools.length > 0 ? (
              <ul aria-label={`Tools of ${name}`} tabIndex={0} className="max-h-48 space-y-0.5 overflow-y-auto font-mono text-2xs">
                {row.tools.map((t) => <li key={t} className="break-all">{escapeControlChars(t)}</li>)}
              </ul>
            ) : null}
          </div>
        </Disclosure>
      ) : null}
    </li>
  );
}

/* ── The tab ────────────────────────────────────────────────────────────── */

type AddMode = "form" | "paste" | "connector";
const ADD_MODES: readonly { value: AddMode; label: string }[] = [
  { value: "form", label: "Fill in a form" },
  { value: "paste", label: "Paste" },
  { value: "connector", label: "claude.ai connector" },
];

export type ServersTabProps = ClaudeExtTabProps;

/** MCP servers, claude.ai connectors and the repository's own servers. */
export function ServersTab({ scope, overview, intent, onIntentDone }: ServersTabProps) {
  const { data, error, loading, reload } = useClaudeExtRead(scope, "servers", api.listClaudeExtServers);
  const state = useClaudeExt();
  const confirm = useConfirm();
  const signIns = useSignIns(scope);
  const slot = useFormSlot<{ kind: "add" } | { kind: "edit"; key: string }>();
  const [addMode, setAddMode] = useState<AddMode>("form");
  const signInOpeners = useRef(new Map<string, HTMLElement>());
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const rowEls = useRef(new Map<string, HTMLLIElement>());

  /** The key of a row of the list that is shown. */
  const rowKeys = useMemo(() => rowKeysOf(data?.servers ?? []), [data]);
  const keyOf = (row: ServerRow): string => rowKeys.get(row) ?? rowIdentity(row);

  const mounted = useMountedRef();

  const taskId = "task" in scope ? scope.task : null;
  const isBusy = (key: string): boolean => isClaudeExtBusy(state, scope, key);
  const rowBusy = (row: ServerRow): boolean => keysOf(row).some(isBusy);

  /**
   * One action that has no form: it ends in a toast, also when the window is closed by then. `subject` names what it was about,
   * for when nobody knows whether it was done.
   */
  async function act<T>(key: string, failure: string, subject: ChangeSubject, run: ClaudeExtAction<T>["run"], done: (result: T) => void): Promise<void> {
    let result: T;
    try {
      result = await runClaudeExtAction<T>({ scope, key, run });
    } catch (e) {
      // The user said no to what it would replace on the stack's other accounts: nothing was changed, as they chose.
      if (!isClaudeExtDeclined(e)) toastFailure(failure, e, undefined, subject);
      return;
    }
    done(result);
  }
  /** "“notes” may or may not have been removed." */
  const serverSubject = (row: ServerRow, done: string): ChangeSubject => ({ what: `“${shown(row)}”`, done });

  /** A server approved here that needs a sign-in: the sign-in starts in its row, or, with the tab gone, the row is shown. */
  const signInLater = (name: string): void => {
    if (mounted.current) void signIns.begin(name);
    else openClaudeExt({ scope, tab: "servers", focus: name });
  };

  /** What an approval that started the server at once came to. Only `connected` is connected. */
  const reportApproved = (name: string, server: string, r: ProjectServerDecisionResponse): void => {
    const left = { waiting: 0, held: false, ...(r.note ? { note: r.note } : {}) };
    switch (r.status ?? null) {
      case "connected":
        return reportChange(`${name} is approved and connected`, left);
      case "pending":
        return reportChange(`${name} is approved. It is starting`, left);
      case "disabled":
        return reportChange(`${name} is approved. It is switched off, so it does not start`, left);
      case "failed":
        return toastFailure(`${name} is approved, but did not connect`, new Error(r.error ?? "Claude Code gave no reason."));
      case "needs-auth":
        toast.warning(`${name} is approved. It needs a sign-in`, {
          ...(left.note === undefined ? {} : { description: toastText(freeText(left.note)) }),
          duration: Infinity,
          action: { label: "Sign in", onClick: () => signInLater(server) },
        });
        return;
      case null:
        if (left.note === undefined) toast.info(`${name} is approved`, { description: CONNECTED_UNREAD });
        else reportChange(`${name} is approved`, { ...left, note: `${left.note}\n${CONNECTED_UNREAD}` });
    }
  };

  /* Actions that were confirmed, or need no question. */

  const setOn = (row: ServerRow, on: boolean) => {
    if (taskId === null) return;
    const switched = `switched ${on ? "on" : "off"}`;
    void act<ExtChangeResult>(`toggle:${row.name}`, `“${shown(row)}” was not ${switched}`, serverSubject(row, switched), () => api.toggleClaudeExtServer(taskId, row.name, on), (r) =>
      reportChange(`“${shown(row)}” is ${on ? "on" : "off"}`, r));
  };

  const reconnect = (row: ServerRow) =>
    void act<ServerStatusResponse>(`reconnect:${row.name}`, `“${shown(row)}” was not reconnected`, serverSubject(row, "reconnected"), () => api.reconnectClaudeExtServer(scope, row.name), (r) => {
      const name = `“${shown(row)}”`;
      if (r.status === "connected") toast.success(`${name} is connected`);
      else if (r.status === "pending") toast.info(`${name} is connecting`);
      else if (r.status === "needs-auth") toast.warning(`${name} needs a sign-in`);
      else if (r.status === null) toast.info(`${name} was reconnected`, { description: "Its state could not be read." });
      else toastFailure(`${name} did not connect`, new Error(r.error ?? "Claude Code gave no reason."));
    });

  const decide = (row: ServerRow, verdict: "approve" | "reject") => {
    const { folder, fingerprint } = row.project!;
    const name = `“${shown(row)}”`;
    const decided = verdict === "approve" ? "approved" : "rejected";
    void act<ProjectServerDecisionResponse>(
      `${verdict}:${row.name}`,
      `${name} was not ${decided}`,
      serverSubject(row, decided),
      () => (verdict === "approve" ? api.approveClaudeExtProjectServer : api.rejectClaudeExtProjectServer)(scope, row.name, { folder, fingerprint }),
      (r) => {
        if (verdict === "reject") return reportChange(`${name} is rejected`, r);
        if (r.error) return toastFailure(`${name} is approved, but did not connect`, new Error(r.error));
        if (r.connects === "now") return reportApproved(name, row.name, r);
        const when = {
          "turn-end": "is approved. It connects when this turn ends",
          apply: "is approved. It waits for “Apply now”",
          restart: data?.context.answeredBy === "live" ? "is approved. It loads after “Restart session”" : "is approved. It starts with the task’s next session",
          "not-in-session": "is approved. It does not load in this account’s sessions: their Claude arguments start them with no project servers",
        };
        // `when` says what is left to do; "waiting" would say it a second time.
        reportChange(`${name} ${when[r.connects ?? "restart"]}`, { waiting: 0, held: false, ...(r.note ? { note: r.note } : {}) });
      },
    );
  };

  const apply = (mode: "now" | "next-session") => {
    if (taskId === null) return;
    const subject = { what: "The waiting changes", done: mode === "now" ? "applied in this session" : "left to the next session" };
    void act<ExtChangeResult>(APPLY_KEY, "The changes were not applied", subject, () => api.applyClaudeExtChanges(taskId, mode), (r) =>
      mode === "now" ? reportChange("The changes are applied", r) : toast.success("The changes wait for the next session"));
  };

  /* Actions that ask first. */

  const askRestart = async () => {
    if (taskId === null) return;
    if (!(await confirm({ title: "Restart this session?", description: RESTART_SESSION_NOTE, confirmLabel: "Restart session" }))) return;
    void act<ExtOk>(RESTART_KEY, "The session was not restarted", { what: "The session", done: "restarted" }, () => api.restartClaudeExtSession(taskId), () =>
      toast.success("The session has ended", { description: "Your next message continues the conversation in a new one." }));
  };

  const cost = (context: ExtContext): string | null => (costsConversation(context) ? CONVERSATION_COST_NOTE : null);

  const handlers = (context: ExtContext): RowHandlers => ({
    reconnect,
    signIn: (row, opener) => {
      signInOpeners.current.set(row.name, opener);
      void signIns.begin(row.name);
    },
    edit: (row, opener) => slot.open({ kind: "edit", key: keyOf(row) }, opener),
    async toggle(row, on) {
      // It changes the tools of a conversation at once, so there it is asked for; elsewhere the switch is enough.
      if (costsConversation(context)) {
        const ok = await confirm({
          title: `Switch ${on ? "on" : "off"} “${shown(row)}”?`,
          description: sentences(SERVER_SWITCH_NOTE, cost(context)),
          confirmLabel: on ? "Switch on" : "Switch off",
        });
        if (!ok) return;
      }
      setOn(row, on);
    },
    async signOut(row) {
      const account = escapeControlChars(context.harnessLabel);
      const ok = await confirm({
        title: `Sign out of “${shown(row)}”?`,
        description: `Sessions of ${account} cannot use it until you sign in again.`,
        confirmLabel: "Sign out",
      });
      if (!ok) return;
      const subject = { what: `The sign-in of “${shown(row)}”`, done: "removed" };
      void act<ExtChangeResult>(`sign-out:${row.name}`, `“${shown(row)}” was not signed out`, subject, () => api.signOutClaudeExtServer(scope, row.name), (r) =>
        reportChange(`Signed out of “${shown(row)}”`, r));
    },
    async remove(row) {
      // A leftover is removed where its edit was made: the remove drops Agetor's copy of the old entry.
      const leftover = isLeftover(row);
      const storedIn = row.scope ?? (leftover ? row.source : null);
      if (storedIn === null) return;
      const where = `“${escapeControlChars(row.sourceLabel)}”${row.own ? ` on ${escapeControlChars(context.harnessLabel)}` : ""}`;
      const ok = await confirm({
        title: `Remove “${shown(row)}”?`,
        description: leftover
          ? sentences(
            `Agetor’s copy of its old entry is deleted, so it is not put back when Agetor starts again.`,
            `An entry of that name in ${where}, if there is one by then, is removed too.`,
          )
          : sentences(
            `Its entry in ${where} is deleted${storedIn === "project" ? ", in this task’s copy of the repository" : ""}.`,
            "Its sign-in and client secret go with it.",
          ),
        confirmLabel: "Remove",
        variant: "destructive",
      });
      if (!ok) return;
      void act<ExtChangeResult>(`remove:${storedIn}:${row.name}`, `“${shown(row)}” was not removed`, serverSubject(row, "removed"), () => api.removeClaudeExtServer(scope, row.name, storedIn, row.own === true), (r) =>
        reportChange(`“${shown(row)}” is removed`, r));
    },
    async approve(row) {
      const entry = row.project?.entry;
      // `row.config` can be what still runs, and the fingerprint is of what the file says now.
      if (entry === undefined) return toastFailure(`“${shown(row)}” was not approved`, new Error(NO_ENTRY));
      const ask = approvalConfirm(row, context);
      if (ask) {
        const ok = await confirm({
          title: ask.title,
          description: (
            <div className="space-y-2">
              {hasDecisionCard(row) ? null : <FileEntry row={row} entry={entry} />}
              <p>{ask.description}</p>
              {ask.cost ? <p>{ask.cost}</p> : null}
            </div>
          ),
          confirmLabel: ask.confirmLabel,
        });
        if (!ok) return;
      }
      decide(row, "approve");
    },
    async reject(row) {
      // It takes back something that was given; a first "no" to a new server starts and stops nothing.
      if (row.project?.state === "approved" || (row.project?.state === "changed" && row.status !== "held-changed")) {
        const ok = await confirm({
          title: `Reject “${shown(row)}”?`,
          description: "It is not started any more in this repository, for any task. One that runs now stops, at the latest when its session is restarted.",
          confirmLabel: "Reject",
          variant: "destructive",
        });
        if (!ok) return;
      }
      decide(row, "reject");
    },
    pick: (row, connector) => void pick(row, connector),
    clearPick: (row) => void clearPick(row),
  });

  /** The plugin servers the user hid this connector for: the row's own list, or, from a core that does not send one, the last check. */
  async function pickedFor(row: ServerRow, key: string): Promise<string[]> {
    if (row.pickedFor) return row.pickedFor;
    if (row.hidden) return [row.hidden.server];
    // The lane's signal ends the request of a look it gave up.
    const { census } = await runClaudeExtAction<CensusResponse>({ scope, key, readOnly: true, run: (signal) => api.getClaudeExtCensus(scope, { signal }) });
    return (census?.hidden ?? []).filter((h) => h.picked && h.connector === row.name).map((h) => h.server);
  }

  /** One choice about several plugin servers ended after some of them. `done`: "Saved", "Taken back". */
  const toldPart = (title: string, done: string, servers: readonly string[], saved: number): void => {
    const named = (of: readonly string[]) => of.map((s) => subjectText(s)).join(", ");
    toast.warning(title, { description: toastText(`${done} for ${named(servers.slice(0, saved))}. Not for ${named(servers.slice(saved))}.`), duration: Infinity });
  };

  /**
   * Hides `connector` for a plugin's server. A hidden row is the connector picked before: the choice is about every plugin server
   * it was picked for, each of which moves to the new one, as "Show it again" takes each back.
   */
  async function pick(row: ServerRow, connector: string): Promise<void> {
    const servers = row.hidden ? (row.pickedFor?.length ? row.pickedFor : [row.hidden.server]) : [row.name];
    let saved = 0;
    try {
      for (const server of servers) {
        await runClaudeExtAction<CensusResponse>({ scope, key: `pick:${row.name}`, run: () => api.pickClaudeExtConnector(scope, { server, connector }) });
        saved++;
      }
    } catch (e) {
      const partly = "The choice was saved for some of the plugin servers only";
      if (!isClaudeExtDeclined(e)) {
        const subject = { what: `The choice to hide “${escapeControlChars(connector)}”`, done: saved === 0 ? "saved" : "saved for every plugin server" };
        toastFailure(saved === 0 ? "The choice was not saved" : partly, e, undefined, subject);
        // Called off before anything was saved: nothing changed, as the user chose.
      } else if (saved > 0) toldPart(partly, "Saved", servers, saved);
      return;
    }
    toast.success(`“${escapeControlChars(connector)}” is hidden from the next session`);
  }

  async function clearPick(row: ServerRow): Promise<void> {
    const key = `pick:${row.name}`;
    let servers: string[];
    try {
      servers = await pickedFor(row, key);
    } catch (e) {
      // Only the check was read: nothing was taken back, whatever became of the request.
      toast.error(`“${shown(row)}” is still hidden`, { description: readErrorText(e), duration: Infinity });
      return;
    }
    if (servers.length === 0) {
      toast.info(`No choice to hide “${shown(row)}” was found`, { description: "Check for duplicates, then try again." });
      return;
    }
    let taken = 0;
    try {
      for (const server of servers) {
        await runClaudeExtAction<CensusResponse>({ scope, key, run: () => api.pickClaudeExtConnector(scope, { server, connector: null }) });
        taken++;
      }
    } catch (e) {
      const partly = "The choice was taken back for some of the plugin servers only";
      if (!isClaudeExtDeclined(e)) {
        const subject = { what: `The choice to hide “${shown(row)}”`, done: taken === 0 ? "taken back" : "taken back for every plugin server" };
        toastFailure(taken === 0 ? `“${shown(row)}” is still hidden` : partly, e, undefined, subject);
      } else if (taken > 0) toldPart(partly, "Taken back", servers, taken);
      return;
    }
    toast.success(`“${shown(row)}” is shown again from the next session`);
  }

  const closeSignIn = (row: ServerRow, hadFocus: boolean, signedIn: boolean) => {
    if (hadFocus) {
      const opener = signInOpeners.current.get(row.name);
      (opener?.isConnected && !signedIn ? opener : rowEls.current.get(keyOf(row)))?.focus();
    }
    signIns.close(row.name);
  };

  const checkDuplicates = () =>
    void act<CensusResponse>("census", "The check did not finish", { what: "The check for duplicate connectors", done: "finished" }, () => api.checkClaudeExtCensus(scope), ({ census }) => {
      if (census === null) return void toast.info("The check found nothing out", { description: "Check again in a moment." });
      const hidden = census.hidden.length;
      const unknown = census.unidentified.length;
      const found = hidden === 1 ? "One duplicate connector is hidden" : `${hidden} duplicate connectors are hidden`;
      // "None" is said only when every server Claude dropped was matched to its connector.
      if (unknown === 0) return void toast.success(hidden === 0 ? "No duplicate connector was found" : found);
      const open = unknown === 1
        ? "Claude dropped one plugin server for a connector Agetor could not name. Choose it in the list."
        : `Claude dropped ${unknown} plugin servers for connectors Agetor could not name. Choose them in the list.`;
      toast.warning(hidden === 0 ? "No duplicate connector could be named" : found, { description: open });
    });

  /* What a slash command or a notice asked for. It is shown once, when the list is there, and nothing is done unasked. */

  const taken = useRef<typeof intent>(null);
  useEffect(() => {
    if (!intent || !data || taken.current === intent) return;
    taken.current = intent;
    onIntentDone();
    const wants = intent.kind === "reconnect" || intent.kind === "enable" || intent.kind === "disable" ? intent.kind : undefined;
    if (wants === undefined && intent.kind !== "focus") return;
    const asked = intent.focus?.trim() ?? "";
    if (asked === "") return;
    const row = findServer(data.servers, asked, wants);
    if (!row) {
      toast.info(`There is no server “${escapeControlChars(asked)}” here`);
      return;
    }
    const key = keyOf(row);
    setHighlighted(key);
    const el = rowEls.current.get(key);
    el?.scrollIntoView({ block: "center" });
    el?.focus({ preventScroll: true });
    if (wants === undefined) return;
    if (!row.actions.includes(wants)) {
      const why =
        wants === "enable" && row.actions.includes("disable") ? "It is on already."
        : wants === "disable" && row.status === "disabled" ? "It is off already."
        : wants !== "reconnect" && taskId === null ? "Servers are switched on and off from a task, for its repository."
        : `Its state is: ${serverStatusView(row).label}.`;
      toast.info(`“${shown(row)}” cannot be ${wants === "reconnect" ? "reconnected" : wants === "enable" ? "switched on" : "switched off"}`, { description: why });
      return;
    }
    const ask = intentConfirm({ ...intent, focus: row.name }, data.context);
    if (!ask) return;
    void confirm({ title: ask.title, description: sentences(ask.description, wants === "reconnect" ? null : cost(data.context)), confirmLabel: ask.confirmLabel }).then((ok) => {
      if (!ok) return;
      if (wants === "reconnect") reconnect(row);
      else setOn(row, wants === "enable");
    });
  });

  // A row that left the list took its form with it: the form does not come back with the row.
  useLayoutEffect(() => {
    const { form } = slot;
    if (data && form?.kind === "edit" && !data.servers.some((r) => keyOf(r) === form.key && editable(r))) slot.close(form);
  }, [data, slot.form]);

  /* ── Rendering ────────────────────────────────────────────────────────── */

  if (overview && !overview.supported) {
    return (
      <Notice tone="warning" data-testid="claude-ext-servers-unsupported">
        <p className="font-medium">Restart session to manage</p>
        <p>This session was started by an older version of Agetor, which cannot answer for its servers.</p>
        <Button type="button" size="sm" variant="outline" blocked={isBusy(RESTART_KEY)} onClick={() => void askRestart()} data-testid="claude-ext-servers-restart">
          {isBusy(RESTART_KEY) ? "Restarting…" : "Restart session"}
        </Button>
        <p>{RESTART_SESSION_NOTE}</p>
      </Notice>
    );
  }
  const retry = (
    <Button type="button" size="sm" variant="outline" onClick={() => void reload()} data-testid="claude-ext-servers-retry">Try again</Button>
  );
  if (!data) {
    if (loading) {
      return (
        <div role="status" className="space-y-2" data-testid="claude-ext-servers-loading">
          <p className="text-xs text-muted-foreground">Loading servers…</p>
          {[0, 1, 2].map((i) => <div key={i} aria-hidden className="h-12 animate-pulse rounded-md bg-muted/40" />)}
        </div>
      );
    }
    return (
      <div className="space-y-2" data-testid="claude-ext-servers-error">
        <RequestError title="The servers could not be listed" error={error} read />
        {retry}
      </div>
    );
  }

  const { context, servers } = data;
  const on = handlers(context);
  const { form } = slot;
  const adding = form?.kind === "add";
  // The answer decides about the form it was sent from, so that one stays in view.
  const addBusy = isBusy("add") || isBusy("connector");
  const renderRow = (row: ServerRow, decision: ReactNode): ReactNode => {
    const key = keyOf(row);
    const signIn = signIns.of(row.name);
    return (
      <ServerRowItem
        key={key}
        row={row}
        account={escapeControlChars(context.harnessLabel)}
        strict={data.strict !== null}
        busy={rowBusy(row)}
        formOpen={form !== null}
        highlighted={highlighted === key}
        handlers={on}
        decision={decision}
        rowRef={(el) => {
          if (el) rowEls.current.set(key, el);
          else rowEls.current.delete(key);
        }}
      >
        {signIn && !NOT_RUNNING.has(row.status) ? (
          <SignInFlow scope={scope} context={context} signIn={signIn} status={row.status} onBegin={() => void signIns.begin(row.name)} onClose={(hadFocus, signedIn) => closeSignIn(row, hadFocus, signedIn)} />
        ) : null}
        {form?.kind === "edit" && form.key === key && editable(row) ? (
          <ServerForm
            scope={scope}
            context={context}
            edit={{ name: row.name, scope: row.scope, scopeLabel: row.sourceLabel, config: row.config, ...(row.own ? { own: true } : {}) }}
            onClose={() => slot.close()}
          />
        ) : null}
      </ServerRowItem>
    );
  };

  const project = servers.filter((s) => s.source === "project");
  // A backup's own entries stand apart: a change made for the stack goes to its first account, and these are not there.
  const own = servers.filter((s) => s.own);
  const groups = [
    ...GROUPS.map((g) => ({ ...g, rows: servers.filter((s) => s.source === g.source && !s.own) })),
    { source: "own" as const, title: `Only on ${context.harnessLabel}`, rows: own },
  ].filter((g) => g.rows.length > 0);
  const switches = servers.some((s) => s.actions.includes("enable") || s.actions.includes("disable"));

  return (
    <div className="min-w-0 space-y-4" data-testid="claude-ext-servers">
      {error ? (
        <Notice tone="warning" action={retry} data-testid="claude-ext-servers-stale">
          <p className="break-words">This list may be out of date. {readErrorText(error)}</p>
        </Notice>
      ) : null}
      <SessionNotices taskId={taskId} overview={overview} data={data} isBusy={isBusy} onApply={apply} onRestart={() => void askRestart()} />

      <Button
        type="button"
        size="sm"
        variant="outline"
        className={BUSY_BUTTON_CLASS}
        aria-expanded={adding}
        aria-disabled={form !== null || undefined}
        title={form !== null ? FORM_OPEN_REASON : undefined}
        onClick={(e) => {
          if (form !== null) return;
          setAddMode("form");
          slot.open({ kind: "add" }, e.currentTarget);
        }}
        data-testid="claude-ext-servers-add-open"
      >
        <Plus aria-hidden className="size-3.5" /> Add server
      </Button>
      {adding ? (
        <section aria-label="Add a server" className="space-y-3 rounded-md border border-border p-3" data-ext-form="" data-testid="claude-ext-servers-add-panel">
          <SegmentedControl
            aria-label="How to add it"
            size="sm"
            testId="claude-ext-servers-add-mode"
            value={addMode}
            disabled={addBusy}
            onChange={(v) => setAddMode(v as AddMode)}
            items={ADD_MODES.map((m) => ({ ...m, testId: `claude-ext-servers-add-mode-${m.value}`, title: addBusy ? "Wait until the server is added" : m.label }))}
          />
          {/* All three stay, so a half-filled one is still there after a look at another. */}
          {ADD_MODES.map(({ value }) => {
            const Form = value === "form" ? ServerForm : value === "paste" ? ServerPasteForm : ConnectorForm;
            return (
              <div key={value} hidden={addMode !== value}>
                <Form scope={scope} context={context} onClose={() => slot.close()} />
              </div>
            );
          })}
        </section>
      ) : null}

      {switches ? <p className="text-2xs text-muted-foreground" data-testid="claude-ext-servers-switch-note">On and off: {SERVER_SWITCH_NOTE}</p> : null}

      <ProjectServersSection context={context} holdOff={data.holdOff} rows={waitsFirst(project)} renderRow={renderRow} isBusy={rowBusy} onApprove={on.approve} onReject={on.reject} />

      {groups.map(({ source, title, rows }) => {
        const headingId = `claude-ext-servers-${source}`;
        return (
          <section key={source} aria-labelledby={headingId} className="space-y-2" data-testid="claude-ext-servers-group" data-source={source}>
            <h3 id={headingId} className="truncate text-sm font-medium">{escapeControlChars(title ?? rows[0]!.sourceLabel)}</h3>
            {source === "own" ? (
              <p className="break-words text-2xs text-muted-foreground" data-testid="claude-ext-servers-own-note">
                Stored on this account only. The stack’s first account, where changes for the whole stack are made, does not have them.
              </p>
            ) : null}
            <ul className="space-y-2">{rows.map((row) => renderRow(row, null))}</ul>
          </section>
        );
      })}
      {servers.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="claude-ext-servers-empty">No MCP servers yet. Add one, or install a plugin that brings its own.</p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground" data-testid="claude-ext-servers-census">
        <span className="min-w-0">
          {data.censusAt === null
            ? "Connectors were not compared with your plugins yet."
            : `Connectors that a plugin also offers were last looked for on ${new Date(data.censusAt).toLocaleString()}.`}
        </span>
        <Button type="button" size="sm" variant="ghost" className="h-7 px-2" blocked={isBusy("census")} onClick={checkDuplicates} data-testid="claude-ext-servers-census-check">
          {isBusy("census") ? "Checking…" : "Check again"}
        </Button>
      </div>
    </div>
  );
}
