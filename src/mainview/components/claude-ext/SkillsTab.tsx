import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, FolderOpen, Info, Loader2, Plus, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { SegmentedControl, type SegmentedItem } from "@/components/ui/segmented-control";
import { api } from "@/lib/api";
import { isClaudeExtBusy, isClaudeExtDeclined, runClaudeExtAction, useClaudeExt, useClaudeExtRead, type ClaudeExtTabProps } from "@/lib/claude-ext-store";
import { EXT_TONE_CLASS, PROJECT_ACCESS_NOTE } from "@/lib/claude-ext-view";
import { cn } from "@/lib/utils";
import type { ExtConfigScope, ExtContext, ExtFileProblem, ExtScope, ExtSettingsResult, SkillRow, SkillState } from "../../../shared/claude-ext.ts";
import { escapeControlChars, escapeFreeText } from "../../../shared/terminal-text.ts";
import { BUSY_BUTTON_CLASS, keptText, reportChange, revealPath, toastFailure, toastText } from "./common.tsx";
import { stableKeys } from "./PermissionsTab.tsx";
import { ExtTextField } from "./fields.tsx";
import { SkillCreateForm, SkillErrorNotice } from "./SkillCreateForm.tsx";
import { SkillImportFlow, useSkillImportProgress } from "./SkillImportFlow.tsx";

export type SkillsTabProps = ClaudeExtTabProps;

const SKILLS_RELOAD_KEY = "skills-reload";

/* ── A skill's switch ───────────────────────────────────────────────────── */

const STATES: readonly { value: Exclude<SkillState, "name-only">; label: string; title: string }[] = [
  { value: "on", label: "On", title: "Claude can use it by itself, and you can call it by name." },
  { value: "user-invocable-only", label: "Only me", title: "You can call it by name. Claude does not know about it." },
  { value: "off", label: "Off", title: "Neither you nor Claude can use it." },
];
const NAME_ONLY = { label: "Name only", title: "Claude sees the skill's name, but not what it is for." };
const stateLabel = (state: SkillState): string => STATES.find((s) => s.value === state)?.label ?? NAME_ONLY.label;

/** Where the row's switch is stored, when it is not the account's own file. */
const SWITCH_PLACE: Record<ExtConfigScope, string | null> = {
  user: null,
  local: "Applies to this repository only",
  project: "Kept in the repository's shared settings",
};

const LOCKED_REASON: Partial<Record<SkillRow["source"], string>> = {
  plugin: "Comes with a plugin. Switch the plugin on or off in Plugins.",
  managed: "Your organization decides this.",
  synced: "It comes from your claude.ai account, so it cannot be changed here.",
};

/** A skill of a folder inside the repository: Claude names it `folder:skill`, and has no switch or folder of it for Agetor. */
const isNested = (row: SkillRow): boolean => (row.source === "project" || row.source === "user") && row.name.includes(":");
const NESTED_REASON = "It is in a folder inside the repository, which Agetor cannot switch or open.";

/** Why a row has no switch. */
const lockedReason = (row: SkillRow): string => (isNested(row) ? NESTED_REASON : (LOCKED_REASON[row.source] ?? "This skill can't be switched here."));

/** An account's name; its id when the list of accounts cannot be read. */
async function accountName(harnessId: string, context: ExtContext | null): Promise<string> {
  if (context?.harnessId === harnessId) return context.harnessLabel;
  try {
    return (await api.listHarnesses()).harnesses.find((h) => h.id === harnessId)?.label ?? harnessId;
  } catch {
    return harnessId;
  }
}

/**
 * A switch asked on a stack's backup account is stored on the stack's first account and copied from there. When the asked account
 * does not hold it yet (`mirrored: false`), the answer says where it changed and who does not have it, and what an account kept of
 * its own. Null: nothing to say. The core's `note`, when it gave one, says this in its own words and is shown instead.
 */
export async function stackSwitchNote(result: Pick<ExtSettingsResult, "mirrored" | "writeAccount" | "kept">, context: ExtContext | null): Promise<string | null> {
  if (result.mirrored || result.writeAccount === null) return null;
  const first = escapeControlChars(await accountName(result.writeAccount, context));
  const asked = context && context.harnessId !== result.writeAccount ? escapeControlChars(context.harnessLabel) : null;
  const where = asked
    ? `It changed on ${first}, the stack’s first account. ${asked} and the stack’s other accounts do not have it yet.`
    : `It changed on ${first}. The stack’s other accounts do not have it yet.`;
  return [where, keptText(result.kept)].filter((p) => p !== null).join(" ");
}

/** What a switch is about, also `runClaudeExtAction`'s key: the skill and where its switch is stored, as two can have one name. */
const switchKey = (row: SkillRow): string => `skill-state:${row.stateScope}:${row.name}`;

/**
 * What each skill is switched to, shown from the click on. Arrow keys pass over a choice on their way to the next one, so the
 * control stays usable while a change is stored; changes are stored in the order they were made, and the last one stays.
 */
export function useSkillSwitches(scope: ExtScope, reload: () => Promise<void>, context: ExtContext | null = null) {
  const [chosen, setChosen] = useState<ReadonlyMap<string, SkillState>>(new Map());
  const turns = useRef(new Map<string, number>());
  const stateOf = (row: SkillRow): SkillState => chosen.get(switchKey(row)) ?? row.state;

  async function choose(row: SkillRow, state: SkillState): Promise<void> {
    if (state === stateOf(row)) return;
    const key = switchKey(row);
    const turn = (turns.current.get(key) ?? 0) + 1;
    turns.current.set(key, turn);
    setChosen((m) => new Map(m).set(key, state));
    const shownName = escapeControlChars(row.displayName);
    try {
      const result = await runClaudeExtAction({
        scope,
        key,
        run: () => api.setClaudeExtSkillState(scope, row.name, { state, scope: row.stateScope }),
      });
      const notEverywhere = !result.mirrored && result.writeAccount !== null;
      // The core's note says what the copy left out; the tab's own words only stand in for one it did not give.
      const said = result.note ? escapeFreeText(result.note) : await stackSwitchNote(result, context);
      if (notEverywhere) toast.warning(`${shownName} was switched to “${stateLabel(state)}”, but not yet on every account`, { ...(said === null ? {} : { description: toastText(said) }), duration: Infinity });
      // What it says can be something to do, or only what happened on another account.
      else if (said) toast.warning(`${shownName}: the switch is saved`, { description: toastText(said), duration: Infinity });
    } catch (e) {
      // "Cancel" to what the stack's other accounts would lose: nothing was changed, as the user chose.
      if (!isClaudeExtDeclined(e)) {
        toastFailure(`Couldn't switch ${shownName} to “${stateLabel(state)}”`, e, undefined, { what: `The skill ${shownName}`, done: `switched to “${stateLabel(state)}”` });
      }
    }
    // Until the list says it itself, or it would jump back to the old state for a moment.
    await reload();
    if (turns.current.get(key) !== turn) return;
    setChosen((m) => {
      const next = new Map(m);
      next.delete(key);
      return next;
    });
  }

  return { stateOf, choose, keyOf: switchKey };
}

/* ── A row ──────────────────────────────────────────────────────────────── */

export interface SkillRowViewProps {
  row: SkillRow;
  /** What the switch shows: `row.state`, or what was just chosen. */
  state: SkillState;
  saving: boolean;
  /** Nothing can be changed in this session. The tab says why. */
  blocked: boolean;
  highlighted?: boolean;
  onState: (state: SkillState) => void;
  onOpen: (path: string) => void;
}

export function SkillRowView({ row, state, saving, blocked, highlighted, onState, onOpen }: SkillRowViewProps) {
  const name = escapeControlChars(row.name);
  const title = escapeControlChars(row.displayName);
  const description = escapeFreeText(row.description);
  const canSwitch = row.actions.includes("set-state");
  const path = row.actions.includes("open") ? row.path : null;
  const under = canSwitch ? SWITCH_PLACE[row.stateScope] : lockedReason(row);
  const items: SegmentedItem[] = STATES.map((s) => ({ value: s.value, label: s.label, title: s.title, testId: `claude-ext-skills-state-${row.name}-${s.value}` }));
  return (
    <li
      className={cn("flex flex-wrap items-start gap-x-4 gap-y-2 px-3 py-2.5", highlighted && "bg-accent/50")}
      data-testid={`claude-ext-skills-row-${row.name}`}
      data-source={row.source}
      data-state={state}
    >
      <div className="min-w-0 flex-1 basis-64 space-y-0.5">
        <p className="truncate text-sm font-medium" title={title}>{title}</p>
        {description ? (
          <p className="line-clamp-2 break-words text-xs text-muted-foreground" title={description}>{description}</p>
        ) : null}
        <p className="flex min-w-0 flex-wrap gap-x-2 text-2xs text-muted-foreground">
          <span className="min-w-0 max-w-full truncate" title={escapeControlChars(row.sourceLabel)} data-testid={`claude-ext-skills-source-${row.name}`}>
            {escapeControlChars(row.sourceLabel)}
          </span>
          {row.displayName !== row.name ? <span className="min-w-0 max-w-full truncate font-mono" title={`/${name}`}>/{name}</span> : null}
          {row.tokens !== null ? <span title="What the skill's description takes up in every conversation">{row.tokens.toLocaleString()} tokens</span> : null}
        </p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <div className="flex items-center gap-1.5" aria-busy={saving || undefined}>
          {/* Keeps its place, so the control does not move under the pointer. */}
          <Loader2 aria-hidden className={cn("size-3.5 animate-spin text-muted-foreground motion-reduce:animate-none", !saving && "invisible")} />
          {state === "name-only" ? (
            <span
              className={cn("rounded px-1.5 py-0.5 text-2xs", EXT_TONE_CLASS.muted)}
              title={NAME_ONLY.title}
              data-testid={`claude-ext-skills-name-only-${row.name}`}
            >
              {NAME_ONLY.label}
            </span>
          ) : null}
          <SegmentedControl
            size="xs"
            className="flex-nowrap"
            aria-label={`Who can use ${title}${state === "name-only" ? ". Now: name only" : ""}`}
            testId={`claude-ext-skills-state-${row.name}`}
            value={state}
            disabled={blocked || !canSwitch}
            onChange={(next) => onState(next as SkillState)}
            items={items}
          />
          {path !== null ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-2xs"
              title={escapeControlChars(path)}
              aria-label={`Open the folder of ${title}`}
              onClick={() => onOpen(path)}
              data-testid={`claude-ext-skills-open-${row.name}`}
            >
              <FolderOpen aria-hidden className="size-3.5" /> Open
            </Button>
          ) : null}
        </div>
        {under ? <p className="max-w-64 text-right text-2xs text-muted-foreground">{under}</p> : null}
      </div>
    </li>
  );
}

/* ── The list ───────────────────────────────────────────────────────────── */

/** The skills that hold every word of the search. */
export function filterSkills(skills: readonly SkillRow[], query: string): SkillRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return skills.filter((s) => {
    const text = `${s.name}\n${s.displayName}\n${s.description}\n${s.sourceLabel}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/**
 * React keys for the rows: two sources can hold a skill of the same name, so a row's key is what it is, never its place in the
 * list. A row keeps its element, and the focus in it, when the search or a change takes away one above it.
 */
export const skillRowKeys = (rows: readonly SkillRow[]): string[] =>
  stableKeys(rows, (row) => JSON.stringify([row.source, row.sourceLabel, row.path, row.name]));

function FileProblemNotice({ problem }: { problem: ExtFileProblem }) {
  return (
    <Notice
      tone="warning"
      icon={<AlertTriangle className="size-3.5" />}
      data-testid="claude-ext-skills-problem"
      action={
        <Button type="button" size="sm" variant="outline" onClick={() => void revealPath(problem.path)}>
          Show file
        </Button>
      }
    >
      <p>
        {problem.code === "ext-settings-symlink"
          ? "This settings file is a link, which Agetor does not follow. Switches kept in it are not shown."
          : problem.code === "ext-settings-unknown-location"
            ? "Agetor could not tell where Claude keeps “Only me, this repository” for this task. Switches kept there may not be shown."
            : "This settings file could not be read. Switches kept in it are not shown."}
      </p>
      <p className="break-all font-mono text-2xs">{escapeControlChars(problem.path)}</p>
    </Notice>
  );
}

/** Every skill of the account and the repository: who can use it, where it is, a new one, and one from elsewhere. */
export function SkillsTab({ scope, overview, intent, onIntentDone }: SkillsTabProps) {
  const read = useClaudeExtRead(scope, "skills", api.listClaudeExtSkills);
  const state = useClaudeExt();
  const { stateOf, choose, keyOf } = useSkillSwitches(scope, read.reload, read.data?.context ?? null);
  const [mode, setMode] = useState<"list" | "create" | "import">("list");
  const [query, setQuery] = useState("");
  const [focused, setFocused] = useState<{ name: string } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const cameFrom = useRef<"create" | "import" | null>(null);
  const blockedId = useId();

  const { data, error, loading } = read;
  const context = data?.context ?? null;
  const blocked = overview?.supported === false;
  const reloading = isClaudeExtBusy(state, scope, SKILLS_RELOAD_KEY);
  const importing = useSkillImportProgress(scope);
  const skills = data?.skills ?? [];
  const shown = filterSkills(skills, query);
  const rowKeys = skillRowKeys(shown);
  const projectNote = context ? PROJECT_ACCESS_NOTE[context.project] : null;

  const open = (next: "create" | "import") => {
    cameFrom.current = next;
    setMode(next);
  };
  const close = useCallback(() => setMode("list"), []);
  // The form took the focus with it: back to the button that opened it.
  useEffect(() => {
    if (mode !== "list" || cameFrom.current === null) return;
    (cameFrom.current === "create" ? createButton : importButton).current?.focus();
    cameFrom.current = null;
  }, [mode]);

  // No slash command asks anything of this tab but a row to look at, which has to be read first.
  const settled = !loading;
  useEffect(() => {
    if (!intent) return;
    if (intent.kind === "focus" && intent.focus !== undefined) {
      if (!settled) return;
      setMode("list");
      setQuery("");
      setFocused({ name: intent.focus.trim().replace(/^\//, "") });
    }
    onIntentDone();
  }, [intent, settled, onIntentDone]);
  useEffect(() => {
    if (focused === null) return;
    const row = [...(list.current?.children ?? [])].find((el) => el.getAttribute("data-testid") === `claude-ext-skills-row-${focused.name}`);
    row?.scrollIntoView({ block: "nearest" });
  }, [focused]);

  async function reloadSkills(): Promise<void> {
    if (reloading) return;
    try {
      const done = await runClaudeExtAction({ scope, key: SKILLS_RELOAD_KEY, run: () => api.reloadClaudeExtSkills(scope) });
      reportChange(`Claude has ${done.count} ${done.count === 1 ? "skill" : "skills"}`, done);
    } catch (e) {
      if (!isClaudeExtDeclined(e)) toastFailure("Couldn't reload the skills", e, undefined, { what: "The skills", done: "reloaded" });
    }
  }

  if (mode !== "list" && !blocked) {
    return (
      <div data-testid="claude-ext-skills">
        {mode === "create" ? <SkillCreateForm scope={scope} context={context} onClose={close} /> : <SkillImportFlow scope={scope} context={context} onClose={close} />}
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="claude-ext-skills">
      <div className="flex flex-wrap items-center gap-2">
        <ExtTextField
          type="search"
          hideLabel
          label="Search skills"
          placeholder="Search skills"
          value={query}
          onChange={setQuery}
          className="min-w-40 flex-1"
          testId="claude-ext-skills-search"
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={blocked}
          aria-disabled={reloading || undefined}
          aria-describedby={blocked ? blockedId : undefined}
          className={BUSY_BUTTON_CLASS}
          title="Look again for skills that were added or changed outside Agetor"
          onClick={() => void reloadSkills()}
          data-testid="claude-ext-skills-reload"
        >
          <RefreshCw aria-hidden className={cn("size-3.5", reloading && "animate-spin motion-reduce:animate-none")} />
          {reloading ? "Reloading…" : "Reload"}
        </Button>
        <Button
          ref={importButton}
          type="button"
          size="sm"
          variant="outline"
          disabled={blocked}
          aria-describedby={blocked ? blockedId : undefined}
          onClick={() => open("import")}
          data-testid="claude-ext-skills-import"
        >
          {importing === "reading" ? "Import (reading files…)" : importing === "ready" ? "Import (files ready)" : "Import…"}
        </Button>
        <Button
          ref={createButton}
          type="button"
          size="sm"
          disabled={blocked}
          aria-describedby={blocked ? blockedId : undefined}
          onClick={() => open("create")}
          data-testid="claude-ext-skills-create"
        >
          <Plus aria-hidden className="size-3.5" /> New skill
        </Button>
      </div>

      {blocked ? (
        <Notice id={blockedId} tone="warning" icon={<AlertTriangle className="size-3.5" />} data-testid="claude-ext-skills-unsupported">
          Restart session to manage skills: this one was started by an older version of Agetor.
        </Notice>
      ) : null}
      {error != null ? (
        <SkillErrorNotice
          error={error}
          looked
          title={data ? "The skills could not be read again, so this list may be old" : "The skills could not be read"}
          testId="claude-ext-skills-error"
          action={
            <Button type="button" size="sm" variant="outline" onClick={() => void read.reload()} data-testid="claude-ext-skills-retry">
              Try again
            </Button>
          }
        />
      ) : null}
      {data?.problems.map((p) => <FileProblemNotice key={p.path} problem={p} />)}
      {data && context?.answeredBy === "files" && !blocked ? (
        <Notice tone="muted" icon={<Info className="size-3.5" />} data-testid="claude-ext-skills-from-files">
          Claude did not answer, so this is what the skill folders hold. Skills of plugins and of Claude Code itself are missing.
        </Notice>
      ) : null}
      {projectNote ? (
        <Notice tone="muted" icon={<Info className="size-3.5" />} data-testid="claude-ext-skills-project-note">
          {projectNote}
        </Notice>
      ) : null}

      {loading ? (
        <p role="status" className="flex items-center gap-2 py-6 text-xs text-muted-foreground" data-testid="claude-ext-skills-loading">
          <Loader2 aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" /> Loading skills…
        </p>
      ) : null}
      {data && skills.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted-foreground" data-testid="claude-ext-skills-empty">
          No skills yet. A skill is a folder of instructions Claude uses for one kind of work.
        </p>
      ) : null}
      {skills.length > 0 && shown.length === 0 ? (
        <p role="status" className="break-words py-6 text-center text-xs text-muted-foreground" data-testid="claude-ext-skills-no-match">
          No skill matches “{query.trim()}”.
        </p>
      ) : null}
      {shown.length > 0 ? (
        <ul ref={list} aria-label="Skills" className="divide-y divide-border/60 rounded-md border border-border" data-testid="claude-ext-skills-list">
          {shown.map((row, i) => (
            <SkillRowView
              key={rowKeys[i]}
              row={row}
              state={stateOf(row)}
              saving={isClaudeExtBusy(state, scope, keyOf(row))}
              blocked={blocked}
              highlighted={focused?.name === row.name}
              onState={(next) => void choose(row, next)}
              onOpen={(path) => void revealPath(path)}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}
