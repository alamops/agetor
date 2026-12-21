import { useEffect, useRef, useState } from "react";
import { api as realApi, type HarnessesPayload } from "@/lib/api";
import { claudeExtScopeKey, useClaudeExtVersion } from "@/lib/claude-ext-store";
import type { ExtScope, Overview } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { useMountedRef } from "./common.tsx";

/* Whose configuration the manager's window shows: the task, the account with its address, and where a stack's changes go. */

/**
 * The parts are read one after another, so the heading never has more than one request under way beside the streams and the
 * store's two lanes. The order is what is shown first: `accounts` comes last, because that answer waits for Agetor's checks of
 * every agent's CLI (its version, its sign-in) when the last ones are too old, which can take seconds.
 */
const PARTS = ["task", "lastRun", "accounts"] as const;
type Part = (typeof PARTS)[number];

/** What was read so far; an absent part was not. */
export interface ScopeInfo {
  /** `agent` is the account the task's next session starts on. */
  task?: { title: string; agent: string };
  /** The account of the task's newest run; null for a task that never ran. A live session keeps it when the task is moved. */
  lastRun?: string | null;
  accounts?: Pick<HarnessesPayload, "harnesses" | "statuses" | "stacks">;
  /** The parts whose last read failed. What an earlier one gave stays. */
  failed: readonly Part[];
}

export interface ScopeAccount {
  label: string;
  email: string | null;
  /** Null when the account has nobody to copy to. */
  stack: { firstLabel: string; copiesSettings: boolean } | null;
}

/** The id of the account that answers for the scope; null while it is not known, also while it could be either of two. */
export function answeringAccount(scope: ExtScope, { task, lastRun }: ScopeInfo, overview: Pick<Overview, "session"> | null): string | null {
  if ("harness" in scope) return scope.harness;
  if (!task || lastRun === undefined) return null;
  if (lastRun === null || lastRun === task.agent) return task.agent;
  return overview === null ? null : overview.session === "live" ? lastRun : task.agent;
}

export function describeAccount(id: string, { harnesses, statuses, stacks = [] }: NonNullable<ScopeInfo["accounts"]>): ScopeAccount {
  const labelOf = (harnessId: string): string => harnesses.find((h) => h.id === harnessId)?.label ?? harnessId;
  const stack = stacks.find((s) => s.members.some((m) => m.harnessId === id));
  return {
    label: labelOf(id),
    email: statuses.find((s) => s.harnessId === id)?.account?.email ?? null,
    // The first member is the account changes are made on (`account-write.ts`).
    stack: stack && stack.members.length > 1 ? { firstLabel: labelOf(stack.members[0]!.harnessId), copiesSettings: stack.mirrorMode !== "safe" } : null,
  };
}

export function stackLine({ firstLabel, copiesSettings }: NonNullable<ScopeAccount["stack"]>): string {
  const line = `Changes are made on ${escapeControlChars(firstLabel)} and copied to the others`;
  return copiesSettings ? `${line}.` : `${line}, except permission rules, folders and hooks.`;
}

async function readPart(part: Part, scope: ExtScope): Promise<Partial<ScopeInfo>> {
  if (part === "accounts" || !("task" in scope)) return { accounts: await realApi.listHarnesses() };
  if (part === "lastRun") return { lastRun: (await realApi.listRuns(scope.task))[0]?.agent ?? null };
  const { title, agent } = await realApi.getTask(scope.task);
  return { task: { title, agent } };
}

/**
 * Everything is read when the window opens. After that a change of the extensions can have changed an account's address (a
 * sign-in) or come with a session on another account, and a session that started or ended can have moved the task to one.
 */
function useScopeInfo(scope: ExtScope, session: Overview["session"] | null): ScopeInfo {
  const version = useClaudeExtVersion();
  const [info, setInfo] = useState<ScopeInfo>({ failed: [] });
  const mounted = useMountedRef();
  const wanted = useRef(new Set<Part>("task" in scope ? PARTS : ["accounts"]));
  const reading = useRef(false);
  const lastSession = useRef(session);

  async function read(): Promise<void> {
    if (reading.current) return;
    reading.current = true;
    const failed: Part[] = [];
    for (let part: Part | undefined; mounted.current && (part = PARTS.find((p) => wanted.current.has(p))); ) {
      const now = part;
      // Asked for again from here on: the answer under way may be from before that change.
      wanted.current.delete(now);
      try {
        const got = await readPart(now, scope);
        setInfo((was) => ({ ...was, ...got, failed: was.failed.filter((p) => p !== now) }));
      } catch {
        failed.push(now);
        setInfo((was) => ({ ...was, failed: [...was.failed.filter((p) => p !== now), now] }));
      }
    }
    // Tried again with the next change.
    for (const part of failed) wanted.current.add(part);
    reading.current = false;
  }

  useEffect(() => {
    if ("task" in scope) wanted.current.add("lastRun");
    wanted.current.add("accounts");
    void read();
  }, [version]);

  useEffect(() => {
    const before = lastSession.current;
    if (session !== null) lastSession.current = session;
    // The first answer only says what was the case when the window opened.
    if (before === null || session === null || before === session) return;
    wanted.current.add("task").add("lastRun");
    void read();
  }, [session]);
  return info;
}

export interface ScopeHeaderProps {
  scope: ExtScope;
  overview: Overview | null;
  /** Ids the dialog is named and described by. */
  titleId: string;
  descriptionId: string;
}

export function ScopeHeaderView({ scope, overview, titleId, descriptionId, info }: ScopeHeaderProps & { info: ScopeInfo }) {
  const isTask = "task" in scope;
  const id = answeringAccount(scope, info, overview);
  const account = id !== null && info.accounts ? describeAccount(id, info.accounts) : null;
  // Without the accounts' answer an account is still named by its id; a task's id says nothing to anybody.
  const name = account?.label ?? (info.failed.includes("accounts") ? id : null);
  const label = name === null ? null : escapeControlChars(name);
  const email = account?.email ? escapeControlChars(account.email) : null;
  const title = info.task ? escapeControlChars(info.task.title) : info.failed.includes("task") ? "This task" : null;
  // Which account it is stays unknown when the task or its runs could not be read.
  const loading = (isTask && title === null) || (label === null && !info.failed.includes("task") && !info.failed.includes("lastRun"));
  return (
    <div className="min-w-0 space-y-0.5" data-testid="claude-ext-scope" data-scope={claudeExtScopeKey(scope)}>
      <h2 id={titleId} className="text-base font-semibold">Claude Code extensions</h2>
      <div id={descriptionId} className="min-w-0 space-y-0.5 text-xs text-muted-foreground">
        <p className="flex min-w-0 flex-wrap items-center gap-x-1.5">
          {isTask && title !== null ? (
            <span className="max-w-full truncate font-medium text-foreground" title={title} data-testid="claude-ext-scope-task">{title}</span>
          ) : null}
          {label !== null ? (
            <span className="max-w-full truncate" title={label} data-testid="claude-ext-scope-account">{isTask ? `on ${label}` : label}</span>
          ) : null}
          {email !== null ? <span className="max-w-full truncate" title={email} data-testid="claude-ext-scope-email">({email})</span> : null}
          {loading ? (
            <span role="status" className="inline-flex h-4 items-center" data-testid="claude-ext-scope-loading">
              <span className="sr-only">Loading…</span>
              <span aria-hidden className="h-3 w-32 animate-pulse rounded bg-muted/60 motion-reduce:animate-none" />
            </span>
          ) : null}
        </p>
        {account?.stack ? <p className="break-words" data-testid="claude-ext-scope-stack">{stackLine(account.stack)}</p> : null}
      </div>
    </div>
  );
}

/** Give it a `key` made from the scope: what it read is about that scope only. */
export function ScopeHeader(props: ScopeHeaderProps) {
  return <ScopeHeaderView {...props} info={useScopeInfo(props.scope, props.overview?.session ?? null)} />;
}
