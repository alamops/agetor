import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { api, type AvailableCommand, type AvailableExtension } from "@/lib/api";
import { mergeAgentCapabilities } from "@/lib/agent-capabilities";
import { useClaudeExtVersion } from "@/lib/claude-ext-store";
import { Textarea } from "@/components/ui/textarea";
import type { DictateProp } from "../dictation/DictationMic.tsx";
import { FieldLabel } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { listedFirst } from "@/lib/crews";
import { normalizeSkillName } from "../../../shared/agent-profile.ts";
import type { SavedPrompt, TaskReference } from "../../../shared/types.ts";
import {
  ReferencesPicker,
  captureDroppedOrPastedItems,
  dropHintMessage,
  mergeRefs,
  type CapturedItem,
} from "./ReferencesPicker";
import { SlashAutocomplete } from "./SlashAutocomplete";
import { ExtensionPicker } from "./ExtensionPicker";
import { AtFileAutocomplete } from "./AtFileAutocomplete";
import { AtHighlightBackdrop } from "./AtHighlightBackdrop";
import {
  useProjectFiles,
  useProjectFileScopes,
  searchProjectFiles,
  resolveNamedScopePath,
  FOCUS_REFRESH_MIN_AGE_MS,
  MULTI_SCOPE_CONCURRENCY,
  multiScopesOrNull,
  type FileScope,
  type NamedFileScope,
} from "@/lib/use-project-files";
import { mapWithConcurrency } from "@/lib/map-with-concurrency";
import { spliceAtSelection, readCaret, restoreCaret } from "@/lib/textarea-insert";
import { unresolvedAtTokens, isSafeClientRelPath, isListedPath, isHandleLikeAtToken } from "@/lib/at-highlight";
import { multiScopeStatTargets } from "@/lib/at-scope-targets";
import { findAtTokens } from "../../../shared/at-refs.ts";

/** Stable empty set so clearing the on-disk override doesn't churn state
 *  identity (and thus the warning memo) on every effect pass. */
const EMPTY_PATH_SET: ReadonlySet<string> = new Set();

// ---------------------------------------------------------------------------
// Voice dictation (docs/plans/agetor-whisper.md T10, D10)
// ---------------------------------------------------------------------------

/** How many expected words a composer hands the dictation engine (the server keeps at most 100 in all). */
export const DICTATION_PROJECT_WORDS_MAX = 40;

/** A hash, a commit sha or a worktree id: never a word anyone says, so never worth priming the model with. */
const OPAQUE_WORD = /^(?:[0-9a-f]{7,40}|[0-9a-f-]{16,})$/i;

/** The last path segment of `p`, without trailing slashes. */
function lastSegment(p: string): string {
  const trimmed = p.replace(/[/\\]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}

/**
 * The project's names for the dictation engine's expected words (D10):
 * trimmed, deduplicated, at most 60 characters each, at most
 * `DICTATION_PROJECT_WORDS_MAX` in all. Best effort: an opaque id (a sha, a
 * worktree uuid), `HEAD` and empty values are dropped. Callers pass repository
 * names, branch names and anything else the form knows.
 */
export function dictationProjectWords(candidates: ReadonlyArray<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const word = (raw ?? "").trim();
    if (!word || word.length > 60 || word === "HEAD" || OPAQUE_WORD.test(word) || seen.has(word)) continue;
    seen.add(word);
    out.push(word);
    if (out.length >= DICTATION_PROJECT_WORDS_MAX) break;
  }
  return out;
}

/** The basename of a directory path, as a project word candidate. */
export function projectNameOf(dir: string | null | undefined): string {
  return dir ? lastSegment(dir) : "";
}

/** File and folder basenames of the `@` tokens in `text`, in order of appearance. Handles like `@octocat` are not files. */
function atTokenWords(text: string): string[] {
  if (!text.includes("@")) return [];
  const words: string[] = [];
  for (const t of findAtTokens(text)) {
    const path = t.path.replace(/\/+$/, "");
    if (!path || isHandleLikeAtToken(path)) continue;
    words.push(lastSegment(path));
    if (words.length >= DICTATION_PROJECT_WORDS_MAX) break;
  }
  return words;
}

/**
 * The dictation options a composer takes, forwarded to its textarea's
 * `dictate` (`DictateOptions` without `kind`, which is always `"prose"`).
 * Every field is optional, and the composer already adds the repository and
 * branch names of its `fileScope` / `fileScopes` and the basenames of the
 * `@` tokens in its text to `projectWords`.
 */
export interface PromptComposerDictation {
  /** The task whose draft this composer edits (RunPanel's send box). */
  taskId?: string;
  /** A `registerSink` id, for a composer that can vanish while dictating (New Task's prompt). */
  sinkId?: string;
  /** The task's title, read when recording starts, for the "added to <title>'s draft" notice. */
  taskTitle?: () => string | undefined;
  /** Extra expected words (the project's names the composer can't see). */
  projectWords?: string[];
}

/**
 * Shared prompt-composer block: the label row + Extensions picker, the
 * prompt `<Textarea>` with its `/` autocomplete and drag/paste-to-attach
 * wiring, and the References picker beneath it.
 *
 * Lifted **verbatim** out of `NewTaskForm.tsx` (its capabilities effect,
 * saved-prompts loader, `applyCaptured`/`reportCapture`/`onPromptPaste`
 * capture handlers, and the prompt-block JSX) — this module is the single
 * source of truth for that behavior now, consumed by four call sites:
 * `NewTaskForm`, `CreateTaskFromIssueDialog`, `ResolveConflictsDialog`, and
 * `RunPanel`'s send dock (via the layout slots below — `toolbar`/`actions`/
 * `notice`/`inputAdornment`/`trailing`/`hint`/`hintClassName`). There is no
 * separate copy left to keep in lockstep — this file is it.
 *
 * **The `capture` seam**: `usePromptCapture` needs a real, dispatch-shaped
 * (`Dispatch<SetStateAction<...>>`) prompt/references setter to safely
 * serialize two captures that land back-to-back across an async boundary
 * (see `applyCaptured` below). When the caller doesn't supply one, this
 * component derives a bridge from its `value`/`onChange` props, backed by a
 * ref that's refreshed on every render (see `valueRef`/`referencesRef`
 * below) — that keeps each individual functional-update call closure-safe
 * across an async boundary (e.g. one capture's `setPrompt((cur) => …)`
 * firing after a keystroke or a SlashAutocomplete/ExtensionPicker insertion
 * lands in between). What the bridge can't do is serialize *two* functional
 * updates dispatched in the same tick, before the parent has re-rendered and
 * refreshed the ref — only a real `useState` dispatcher does that. `NewTaskForm`
 * owns a full aside-wide drop zone (`onAsideDrop`) where two such
 * same-tick captures are a real scenario, so it builds its own
 * `usePromptCapture` from its actual `useState` dispatchers and passes the
 * result in via the `capture` prop, sharing the exact same drop-hint/caret
 * path the textarea's own paste handler uses. A dialog with no outer drop
 * zone has no such race in practice and can just let the composer own its
 * own internal instance.
 *
 * **The caret-before-focus rule**: any future code that inserts text into
 * the prompt textarea programmatically must call `setSelectionRange` (or
 * otherwise position the caret) *before* calling `.focus()`, never after —
 * `SlashAutocomplete` syncs its tracked caret off the native `focus` event,
 * so focusing first makes it read the stale pre-insert offset, which can
 * land inside a `/token`, pop the slash menu, and swallow the next Enter via
 * `preventDefault`. See `ExtensionPicker.tsx`'s `insertText` for the
 * canonical example of getting this right.
 *
 * **The `@` file-reference layer**: `fileScope` (a `{ dir, ref? }` pair — see
 * `useProjectFiles`/`FileScope`) tells this composer which project tree the
 * `@` popover (`AtFileAutocomplete`) lists and the in-field highlight
 * (`AtHighlightBackdrop`) validates against; `null`/omitted disables both
 * with no fetch. `AtHighlightBackdrop` must render as the FIRST child of the
 * textarea's `relative` wrapper — it paints highlight marks *behind* the
 * textarea's own text via DOM order, not z-index, so the textarea itself
 * needs `relative` (not just its wrapper) for that stacking to hold; a
 * static (non-positioned) textarea would let the absolutely-positioned
 * backdrop painted-later win instead. `AtFileAutocomplete` sits after
 * `SlashAutocomplete` in the same wrapper and shares its `placement`. The two
 * popovers coexist without fighting over the same keystroke because `/` only
 * triggers at BOF or after whitespace/a `@`-token boundary the same way `@`
 * does — `findActiveAtQuery`'s grammar excludes `/` from ever appearing
 * inside an open `@` slice, so an `@src/` query never pops the slash menu.
 *
 * **Voice dictation** (docs/plans/agetor-whisper.md T10): the textarea carries
 * the shared `dictate` prop, so a mic sits bottom-right inside the prompt box on
 * every surface that uses this composer. `dictation` (below) is how a surface
 * tunes it (`taskId`, `sinkId`, `taskTitle`, `projectWords`) or switches it off
 * (`null`); it is never `undefined` on the textarea, because toggling `dictate`
 * between `undefined` and a value remounts the field. A dictated `Textarea`
 * sits in a `relative` wrapper `div`, directly inside the `relative` block this
 * file renders, so `AtHighlightBackdrop` (absolute `inset-0` of that block)
 * still overlays the textarea exactly, and both popovers still anchor to the
 * block. The mic adds `pr-10` to the textarea only while it shows, and the
 * backdrop mirrors the textarea's computed padding, so wrapped text and the
 * highlight marks keep lining up. Layout classes for the wrapper go in
 * `textareaWrapperClassName`; the field keeps `textareaClassName`.
 */

/** Several changes of the Claude extensions come together (an action's end and its event); one read is enough for them. */
const CAPABILITIES_REFRESH_DELAY_MS = 300;

/**
 * Fetches the `/` autocomplete commands and Extensions-picker entries
 * reachable for a given agent, scoped by the SAME `{ dir, ref? }` pair the
 * `@` file popover already derives per surface (`FileScope` from
 * `use-project-files`) — lifted from `NewTaskForm`'s identical effect
 * verbatim, then rekeyed off `scope` instead of a separate `workdir`/`branch`
 * pair so every composer shares one derivation and can't drift from the `@`
 * listing's rule: `{dir}` for a live tree (an existing worktree, or an
 * isolation=none workdir) reads the working copy on disk; `{dir, ref}` for a
 * not-yet-created worktree reads project-level skills/commands/MCP at the
 * pinned ref — what the worktree will actually contain once it exists;
 * `null`/undefined `scope` (or a blank `scope.dir`) short-circuits to empty
 * lists without a fetch. A failed fetch also resolves to empty lists (no
 * autocomplete is no worse than none).
 *
 * `opts.enabled` (default `true`) lets a caller that hoists this hook above
 * a conditionally-mounted `PromptComposer` skip the disk walk entirely when
 * the composer's own internal call would otherwise be idle — see
 * `PromptComposerProps.capabilities`'s doc for why that hoisting exists.
 * `enabled: false` never fetches and reports back `{ commands: [],
 * extensions: [] }`.
 *
 * `opts.awaitReady` gates a multi-repository discovery (one request per
 * repository) on the caller's event stream — see
 * {@link discoverAgentCapabilities}. A single scope never waits.
 *
 * `opts.task` is the id of a Claude task with several repositories: its
 * session runs at the task's workspace root, which the core looks up and
 * reads with each repository. `opts.multiRepo` says the same of a launch with
 * several repositories, which has no task yet.
 *
 * The lists belong to what they were read for (agent, task, folders, one
 * repository or several): another one's are not shown while its own are read.
 *
 * The lists are read again when the Claude extensions changed
 * (`useClaudeExtVersion`): a server, plugin or skill was added, removed or
 * switched. The old ones stay until then, also when that read fails.
 */
export function useAgentCapabilities(
  agent: string,
  scope: FileScope | FileScope[] | null | undefined,
  opts?: { enabled?: boolean; awaitReady?: (() => Promise<void>) | null; task?: string | null; multiRepo?: boolean },
): { commands: AvailableCommand[]; extensions: AvailableExtension[] } {
  const enabled = opts?.enabled ?? true;
  const task = opts?.task ?? null;
  const multiRepo = opts?.multiRepo ?? false;
  const [read, setRead] = useState<AgentCapabilities>(NO_CAPABILITIES);
  // A fresh closure every parent render in RunPanel (it binds the task id);
  // read through a ref so it never re-arms the effect below.
  const awaitReadyRef = useRef(opts?.awaitReady ?? null);
  awaitReadyRef.current = opts?.awaitReady ?? null;
  // One scope for a single-repository task; one per repository for a multi
  // task (issue #291). The workspace root is not a git repo, so discovery
  // there would find nothing from any selected repository.
  const scopes: FileScope[] = !scope ? [] : Array.isArray(scope) ? scope : [scope];
  const scopeKey = scopes.map((s) => `${s.dir}\0${s.ref ?? ""}`).join("\0");
  const version = useClaudeExtVersion();
  const askedRef = useRef<{ key: string; version: number } | null>(null);
  const targets = enabled ? scopes.filter((s) => !!s.dir?.trim()) : [];
  // What the lists are read for; null reads none.
  const key = targets.length === 0 ? null : `${agent}\0${task ?? ""}\0${multiRepo}\0${scopeKey}`;

  useEffect(() => {
    if (key === null) { askedRef.current = null; setRead(NO_CAPABILITIES); return; }
    const refresh = askedRef.current?.key === key && askedRef.current.version !== version;
    askedRef.current = { key, version };
    let cancelled = false;
    const load = () => void discoverAgentCapabilities(agent, targets, {
      awaitReady: awaitReadyRef.current,
      isCurrent: () => !cancelled,
      task,
      multiRepo,
    }).then((merged) => {
      // A read that failed leaves the lists of the same key, if there are any.
      if (!cancelled && merged) setRead({ key, commands: merged.commands, extensions: merged.extensions });
    });
    const timer = refresh ? setTimeout(load, CAPABILITIES_REFRESH_DELAY_MS) : null;
    if (timer === null) load();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
    // `key` is a string made of every input (the `scope` object is not a dep),
    // so a fresh-identity scope with equal fields never refetches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, version]);

  const { commands, extensions } = read.key === key ? read : NO_CAPABILITIES;
  return { commands, extensions };
}

/** Lists, and what they were read for. */
interface AgentCapabilities {
  key: string | null;
  commands: AvailableCommand[];
  extensions: AvailableExtension[];
}
/** One object, so a composer with no lists gets the same empty ones at every render. */
const NO_CAPABILITIES: AgentCapabilities = { key: null, commands: [], extensions: [] };

/**
 * The request half of {@link useAgentCapabilities}, kept outside the hook so
 * its request pattern is unit-testable without a React harness. One
 * `GET /agent-discovery` per scope, merged in scope order.
 *
 * A multi-repository discovery (2+ scopes) waits on `awaitReady` (RunPanel's
 * stream-ready gate) and keeps at most `MULTI_SCOPE_CONCURRENCY` requests in
 * flight, so opening a task never queues its event stream behind one
 * discovery per repository; `isCurrent` is re-checked before each request
 * and a superseded call resolves `null` having fetched nothing more. A
 * single scope fetches at once, unchanged.
 *
 * A discovery that could not read any scope resolves `null` too: whether the
 * lists shown until then stay is the hook's to decide. `partial` says that some scopes could not be read: what is not in the
 * lists may be in theirs.
 *
 * `opts.task` and `opts.multiRepo` go with every request (`api.listAgentCapabilities`), and `opts.signal` ends them.
 */
export async function discoverAgentCapabilities(
  agent: string,
  targets: readonly FileScope[],
  opts: { awaitReady?: (() => Promise<void>) | null; isCurrent?: () => boolean; task?: string | null; multiRepo?: boolean; signal?: AbortSignal } = {},
): Promise<{ commands: AvailableCommand[]; extensions: AvailableExtension[]; partial: boolean } | null> {
  const isCurrent = opts.isCurrent ?? (() => true);
  const multi = targets.length > 1;
  if (multi && opts.awaitReady) {
    await opts.awaitReady();
    if (!isCurrent()) return null;
  }
  // Pass the harness id (not just the kind) so aliased multi-account
  // harnesses read their own per-harness commands/skills — the server
  // resolves it via getByIdOrKind, so a built-in's id-equals-kind is still
  // honored unchanged.
  const results = await mapWithConcurrency(targets, multi ? MULTI_SCOPE_CONCURRENCY : targets.length, (s) =>
    !isCurrent()
      ? Promise.resolve(null)
      : api
        .listAgentCapabilities({ agent, workdir: s.dir.trim(), branch: s.ref?.trim() || undefined, ...(opts.task ? { task: opts.task } : {}), ...(opts.multiRepo ? { multiRepo: true } : {}), ...(opts.signal ? { signal: opts.signal } : {}) })
        .catch(() => null),
  );
  if (!isCurrent()) return null;
  if (results.every((r) => r === null)) return null;
  // Union in scope order, first occurrence wins (a name declared in two
  // repositories appears once). A failed scope contributes nothing. The
  // merge itself is the tested pure helper in
  // `src/mainview/lib/agent-capabilities.ts`.
  return { ...mergeAgentCapabilities(results), partial: results.includes(null) };
}

/**
 * User-global saved prompts — not keyed on agent/workdir, unlike
 * `useAgentCapabilities`'s lists. Loaded once on mount; `reload` is what the
 * Extensions picker's `onPromptsOpen` and the textarea's `onFocus` call, so
 * an edit made in Settings mid-session shows up without a remount. Lifted
 * from `NewTaskForm`'s `savedPrompts`/`loadSavedPrompts` verbatim.
 *
 * `opts.enabled` (default `true`) mirrors `useAgentCapabilities`'s flag, for
 * the same hoisting reason — see `PromptComposerProps.savedPrompts`'s doc.
 * `enabled: false` skips the mount-time fetch, `reload` becomes a no-op, and
 * `savedPrompts` state settles to `[]`.
 */
export function useSavedPrompts(opts?: { enabled?: boolean }): { savedPrompts: SavedPrompt[]; reload: () => void } {
  const enabled = opts?.enabled ?? true;
  const [savedPrompts, setSavedPrompts] = useState<SavedPrompt[]>([]);
  const reload = () => {
    if (!enabled) return;
    void api.listSavedPrompts().then(setSavedPrompts).catch(() => setSavedPrompts([]));
  };
  useEffect(() => {
    if (!enabled) { setSavedPrompts([]); return; }
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
  return { savedPrompts, reload };
}

/**
 * `Awaited<ReturnType<typeof captureDroppedOrPastedItems>>` — the shape a
 * drop/paste capture resolves to. Named locally rather than re-importing
 * `ReferencesPicker`'s re-exported `CaptureResult` type so this file's
 * public contract is pinned to the actual function signature it wraps.
 */
type CaptureResult = Awaited<ReturnType<typeof captureDroppedOrPastedItems>>;

/**
 * Drag/paste-to-attach wiring for the prompt textarea — lifted verbatim from
 * `NewTaskForm`'s `applyCaptured` + `reportCapture` + `onPromptPaste`. An
 * outer drop zone (e.g. `NewTaskForm`'s aside-wide `onAsideDrop`) can feed a
 * `captureDroppedOrPastedItems` result into `handleResult` to share this
 * exact path instead of duplicating it.
 */
export function usePromptCapture(opts: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  setPrompt: Dispatch<SetStateAction<string>>;
  setReferences: Dispatch<SetStateAction<TaskReference[]>>;
  /**
   * When supplied, capture status messages (attached/skipped/error hints)
   * are routed here INSTEAD of the hook's own `dropHint` state, which then
   * never leaves `null` (its setter is simply never called in that branch).
   * `clearDropHint()` calls `onReport(null)` the same way.
   *
   * RunPanel needs this: its `sendHint` is one shared status line written by
   * nine call sites (send, backlog CRUD, commit & push, resolve conflicts).
   * A separate drop-only hint here would let a stale send error and a fresh
   * drop hint render on screen at the same time — routing both through the
   * same setter keeps exactly one hint visible, matching RunPanel's existing
   * `reportSendCapture` → `setSendHint` behavior byte-for-byte.
   */
  onReport?: (message: string | null) => void;
  /**
   * Asked when a capture ends: an upload can outlive what the surface showed when it began. On false nothing is put into the
   * text or the references, and the surface has said what became of the items.
   */
  mayLand?: (items: readonly CapturedItem[]) => boolean;
}): {
  dropHint: string | null;
  clearDropHint: () => void;
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void | Promise<void>;
  handleResult: (result: CaptureResult) => void;
} {
  const { textareaRef, setPrompt, setReferences, onReport } = opts;
  const [dropHint, setDropHintState] = useState<string | null>(null);
  const setDropHint = (message: string | null) => {
    if (onReport) onReport(message);
    else setDropHintState(message);
  };

  const applyCaptured = (items: CapturedItem[]) => {
    if (!items.length) return;
    setReferences((cur) => mergeRefs(cur, items.map((i) => i.ref)));
    const marker = items.map((i) => `[${i.basename}]`).join(" ");
    // Read the caret synchronously (DOM state, not React state) then drive
    // setPrompt with a functional updater so two captures landing back-to-
    // back across an async boundary don't see stale `prompt` closures.
    const selection = readCaret(textareaRef.current);
    let caret = 0;
    setPrompt((cur) => {
      const r = spliceAtSelection(cur, selection, marker);
      caret = r.caret;
      return r.next;
    });
    restoreCaret(textareaRef.current, caret);
  };

  const reportCapture = (result: {
    items: CapturedItem[];
    skipped: number;
    skippedFolders: number;
    error?: string;
  }) => {
    setDropHint(dropHintMessage(result, {
      partialFolder: "Attached the files — one folder couldn't be attached; use the folder picker.",
      allFolder: "Couldn't attach the folder — use the folder picker instead.",
      nothingToAttach: "Nothing to attach — drag a file from Finder, or paste a screenshot.",
    }));
  };

  const onPaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const cd = e.clipboardData;
    if (!cd) return;
    // Only intercept when the clipboard actually carries a file — otherwise
    // let the default text paste run.
    const hasFile = Array.from(cd.items ?? []).some((it) => it.kind === "file");
    if (!hasFile) return;
    e.preventDefault();
    setDropHint(null);
    handleResult(await captureDroppedOrPastedItems(cd, { kind: "paste" }));
  };

  const handleResult = (result: CaptureResult) => {
    if (opts.mayLand?.(result.items) === false) return;
    reportCapture(result);
    applyCaptured(result.items);
  };

  return {
    dropHint,
    clearDropHint: () => setDropHint(null),
    onPaste,
    handleResult,
  };
}

export interface PromptComposerProps {
  value: string;
  onChange: (next: string) => void;
  /** A saved prompt's content is about to go into the text (called before `onChange`). A surface that tells the server the
   *  person typed the text (`typed` / `promptTyped`) must stop saying so. */
  onTextInserted?: () => void;
  agent: string;
  references: TaskReference[];
  onReferencesChange: (refs: TaskReference[]) => void;
  /**
   * Which project tree the `@` popover (`AtFileAutocomplete`) lists and the
   * in-field highlight (`AtHighlightBackdrop`) validates against — AND, as of
   * the branch-scoped-capabilities work, the same scope `useAgentCapabilities`
   * reads project-level skills/commands/MCP/plugin-enablement from, so the
   * `/` autocomplete and the Extensions picker can never disagree with the
   * `@` file listing about which tree they're describing. It's also the sole
   * gate for the Extensions picker's enabled state (`disabled` below) — a
   * consumer with no `fileScope.dir` gets a disabled-but-otherwise-inert
   * picker rather than one enabled with nothing to discover against.
   * `{ dir }` for a live tree — an existing worktree, or an isolation=none
   * task's workdir. `{ dir, ref }` for a not-yet-created worktree, listing
   * tracked files (and reading project-level capabilities) at the pinned
   * base ref (the shape the worktree will actually have once `startTask`
   * materializes it). `null`/omitted disables the `@` popover, highlighting,
   * the Extensions picker, and project-level capability discovery entirely —
   * no fetch is made for any of them.
   */
  fileScope?: FileScope | null;
  /** Every repository scope for a multi-repository task (issue #291). When
   *  present (non-empty) this replaces `fileScope` for the `@` listing,
   *  prefixing each entry with its workspace name — also for ONE entry, a
   *  multi task left with one repository. Pass `null` for a single task. */
  fileScopes?: NamedFileScope[] | null;
  /**
   * The multi-repository task's workspace root (issue #291). The agent's cwd
   * is this directory, not a repository, so `@records.md` (a file the agent
   * left at the root) DOES expand at send time even though no repository
   * listing contains it. Used only to stat unprefixed tokens before warning
   * that they won't resolve; ignored unless `fileScopes` is multi. `null`
   * leaves the listing-only verdict in place (a not-yet-started workspace
   * doesn't exist, so an unprefixed path genuinely cannot resolve there).
   */
  workspaceRoot?: string | null;
  /** Opaque token whose CHANGE triggers a listing `refresh()` — RunPanel
   *  passes `task.column`, so a run settling (running → review/ready/blocked)
   *  re-lists the tree the agent may have just written files into. The
   *  focus-refetch misses exactly that case: the cursor is often already in
   *  the composer when the run ends, so no blur/focus ever fires. Consumers
   *  without run state simply omit it (undefined never fires). */
  fileScopeRefreshToken?: unknown;
  /**
   * Resolves once the caller's event stream is ready (RunPanel passes its
   * stream-ready gate bound to the open task's id). A multi-repository
   * composer waits on it before its first per-repository listing and
   * discovery requests, so opening a task never puts one request per
   * repository ahead of the task's own event stream in the webview's
   * per-host connection budget. Absent (the New Task form and dialogs, which
   * have no stream) means no wait. A single-repository composer ignores it.
   */
  awaitReady?: () => Promise<void>;
  /**
   * Functional-updater-capable references setter for `usePromptCapture`'s
   * internal instance (see the `capture` prop doc). When the caller already
   * tracks `references` via `useState` it can pass that setter directly and
   * get the same closure-safety `NewTaskForm` gets; when absent, one is
   * derived from `references`/`onReferencesChange` — safe as long as this
   * composer's own render is the only writer racing itself, which holds for
   * every consumer that doesn't also own an outer drop zone (see `capture`).
   */
  setReferences?: Dispatch<SetStateAction<TaskReference[]>>;
  /** The textarea this composer wraps. Only needed by a consumer that also
   *  inserts text into it itself (e.g. an outer drop zone); otherwise an
   *  internal ref is created and used. */
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  /**
   * A pre-built `usePromptCapture` result, for a caller that owns its own
   * drop zone and wants to share this composer's drop-hint/caret path (see
   * the file header). `usePromptCapture` is always called internally too —
   * hooks can't be conditional — and is used only when this prop is absent.
   */
  capture?: ReturnType<typeof usePromptCapture>;
  /**
   * A pre-fetched `useAgentCapabilities` result, for a caller whose own
   * `<PromptComposer>` instance is conditionally mounted/unmounted (e.g.
   * RunPanel's send dock, which swaps out for a read-only footer on every
   * Main ↔ subagent tab switch and on the archived-without-canSend state).
   * `useAgentCapabilities` is always called internally too — hooks can't be
   * conditional — but with `enabled: !capabilities`, so it never fetches
   * while this prop is supplied. Hoisting the hook to the consumer's stable
   * parent component is what keeps its disk walk (MCP/skills/plugins
   * discovery) from refiring on every remount; the other three consumers
   * mount this component once and never supply it.
   */
  capabilities?: { commands: AvailableCommand[]; extensions: AvailableExtension[] };
  /**
   * A pre-fetched `useSavedPrompts` result, for the same remount-survival
   * reason as `capabilities` above. `useSavedPrompts` is still always
   * called internally (with `enabled: !savedPrompts`) so it never
   * mount-fetches while this prop is supplied.
   */
  savedPrompts?: { savedPrompts: SavedPrompt[]; reload: () => void };
  /** Opens the Claude extensions manager from the Extensions picker. Passed for a Claude task only. */
  onManageExtensions?: () => void;
  rows?: number;
  placeholder?: string;
  /** `null` renders no `<label>` at all (RunPanel's send dock has none —
   *  its toolbar row is picker + actions only). Defaults to `"Prompt"`,
   *  matching every existing consumer. */
  label?: string | null;
  referencesLabel?: string;
  startingFolder?: string;
  disabled?: boolean;
  /** Rendered right after the drop-hint line, inside the prompt block —
   *  e.g. a Gemini prompt-overage warning box. */
  footer?: ReactNode;
  /** Extra className on the outer wrapper (merged via `cn`/`tailwind-merge`,
   *  so passing e.g. `"space-y-1.5"` cleanly overrides the default
   *  `"space-y-3"` instead of producing two conflicting classes). */
  className?: string;
  /** Extra className on the inner group wrapping the toolbar row, the
   *  textarea row, and the hint/footer line (defaults to `"space-y-1"`,
   *  matching every existing consumer). RunPanel overrides this alongside
   *  `className` so its whole dock — References picker included — reads as
   *  one uniformly-spaced `space-y-1.5` stack, exactly as it does today
   *  (where all of this is one flat list of siblings, no inner grouping). */
  innerClassName?: string;

  /** Popover placement for BOTH the Extensions picker and the `/`
   *  autocomplete. "below" (default) suits a form with room beneath the
   *  field; pass "above" for a chat-style send box pinned to a panel's
   *  bottom edge, or the popover renders off-screen. */
  placement?: "above" | "below";
  /** Whether to render the label/picker row at all. `false` fully skips it
   *  — RunPanel renders its row only in certain send-states, so it passes
   *  the same boolean condition it used to gate the row directly. */
  toolbar?: boolean;
  /** Right-hand cluster rendered in the toolbar row, after the Extensions
   *  picker, inside its own `flex items-center gap-2` wrapper. Supplying
   *  this also flips the picker's popover to `align="left"` — it's no
   *  longer the rightmost element in the row (the default, label-only row
   *  keeps `align="right"`, matching every existing consumer). */
  actions?: ReactNode;
  /** Rendered between the references picker (when `referencesPosition` is
   *  `"before"`) and the toolbar row — e.g. RunPanel's archived-task
   *  "Sending will unarchive…" notice. Renders regardless of `toolbar`,
   *  same as that notice does today. */
  notice?: ReactNode;
  /** `ReferencesPicker`'s own `variant` — `"expandable"` (default, a
   *  collapsible `<details>`) or `"inline"` (RunPanel's always-open strip). */
  referencesVariant?: "expandable" | "inline";
  /** Whether the references picker renders before or after the rest of the
   *  composer. Defaults to `"after"`, matching every existing consumer;
   *  RunPanel's dock puts it first. */
  referencesPosition?: "before" | "after";
  /** Extra element rendered inside the `relative` textarea wrapper, after
   *  `SlashAutocomplete` — e.g. RunPanel's `MessageHistoryPicker` trigger,
   *  absolutely positioned over the textarea's corner. */
  inputAdornment?: ReactNode;
  /** Extra element rendered alongside the textarea — e.g. RunPanel's Send
   *  button. When supplied, the textarea's `relative` wrapper gains
   *  `flex-1` and both are wrapped together in a `flex items-stretch
   *  gap-2` row; when absent, the wrapper renders exactly as today
   *  (`<div className="relative">`, no extra row). */
  trailing?: ReactNode;
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  /** Called after the composer's own on-focus `reload()` (saved prompts
   *  refetch) — never instead of it. */
  onFocus?: () => void;
  /** Merged (via `cn`) with the textarea's default `"resize-none"`. */
  textareaClassName?: string;
  /** `data-testid` on the prompt `<textarea>`. Defaults to
   *  `"prompt-textarea"`, matching every existing consumer/e2e locator;
   *  RunPanel uses `"send-textarea"` to stay distinguishable. */
  textareaTestId?: string;
  /** Accessible name for the textarea when `label` is `null` (no visible
   *  `<label>`): RunPanel's send box passes "Message". */
  textareaAriaLabel?: string;
  /** Right-aligned cluster at the END of the toolbar row, after `actions` —
   *  RunPanel puts its Send button here so the actions and Send share a row. */
  toolbarEnd?: ReactNode;
  /** Rendered right above the textarea, below the toolbar row — RunPanel puts
   *  the replies waiting to be sent with the message here. */
  aboveInput?: ReactNode;
  /** `ExtensionPicker`'s variant. `"launch"` (the task-launch surfaces) puts
   *  the label on its own row and the picker full width under it, without the
   *  Agents group; `"toolbar"` (default) keeps both on one row (RunPanel). */
  extensionPickerVariant?: "toolbar" | "launch";
  /** Skills listed before the others, by name: those of the task's v2 project. */
  firstSkills?: readonly string[];
  /**
   * External override for the hint line normally driven by
   * `activeCapture.dropHint`. `undefined` (the default) leaves that
   * internal behavior untouched. Pass a value (including `null`) when the
   * caller routes capture reports elsewhere via `usePromptCapture`'s
   * `onReport` — e.g. RunPanel passes its own `sendHint` state, since its
   * `capture.dropHint` never leaves `null` once `onReport` is wired up.
   */
  hint?: string | null;
  /** Extra className merged (via `cn`) onto the hint paragraph's default
   *  `"text-3xs text-muted-foreground"` — applies whether the rendered
   *  text comes from `hint` or from `activeCapture.dropHint`. RunPanel
   *  passes `"mt-1"` so its dock's hint line keeps the same rendered class
   *  list it had before this prop existed. */
  hintClassName?: string;
  /**
   * The voice-dictation mic inside the prompt box. Omitted: a mic with kind
   * `"prose"`, expected words from the composer itself (the repository and
   * branch of `fileScope` / `fileScopes`, plus the file names of the `@`
   * tokens typed so far). An object tunes it; `null` shows no mic (the field
   * still keeps its wrapper, so switching never remounts the textarea). The
   * mic is also absent while dictation is off in Settings or unsupported, and
   * while the composer is `disabled`. See {@link PromptComposerDictation}.
   * RunPanel passes `{ taskId, taskTitle, projectWords }` here.
   */
  dictation?: PromptComposerDictation | null;
  /** Outer layout classes for the dictated textarea's wrapper `div` (`h-full`, `min-h-*`, ...): anything that sat on `textareaClassName` and sizes the box from outside. */
  textareaWrapperClassName?: string;
}

/**
 * The shared prompt composer: label row + Extensions picker, the prompt
 * textarea (with `/` autocomplete and drag/paste-to-attach), and the
 * References picker. Structure and classNames match `NewTaskForm`'s
 * original JSX exactly — see the file header.
 */
export function PromptComposer({
  value,
  onChange,
  onTextInserted,
  agent,
  references,
  onReferencesChange,
  setReferences,
  fileScope,
  fileScopes,
  workspaceRoot,
  fileScopeRefreshToken,
  awaitReady,
  textareaRef,
  capture,
  capabilities,
  savedPrompts: savedPromptsProp,
  onManageExtensions,
  rows = 6,
  placeholder = "What should the agent do? Type / for commands, @ for files.",
  label = "Prompt",
  referencesLabel = "Files / Folders",
  startingFolder,
  disabled,
  footer,
  className,
  innerClassName = "space-y-1",
  placement = "below",
  toolbar = true,
  actions,
  notice,
  referencesVariant = "expandable",
  referencesPosition = "after",
  inputAdornment,
  trailing,
  onKeyDown,
  onFocus,
  textareaClassName,
  textareaTestId = "prompt-textarea",
  textareaAriaLabel,
  toolbarEnd,
  aboveInput,
  extensionPickerVariant = "toolbar",
  firstSkills,
  hint,
  hintClassName,
  dictation,
  textareaWrapperClassName,
}: PromptComposerProps) {
  const internalTextareaRef = useRef<HTMLTextAreaElement>(null);
  const ref = textareaRef ?? internalTextareaRef;

  // Always call both hooks — hooks can't be conditional — but disable their
  // fetches whenever the caller supplied a pre-fetched result via
  // `capabilities`/`savedPrompts` (see those props' docs for why a caller
  // would hoist them). `?? internal` below picks whichever the caller
  // actually wants driving this render.
  const internalCapabilities = useAgentCapabilities(
    agent,
    multiScopesOrNull(fileScopes) ?? fileScope ?? null,
    // Every surface that lets this composer read starts a task; the run panel, which has one, reads for it and passes the lists.
    { enabled: !capabilities, awaitReady, multiRepo: multiScopesOrNull(fileScopes) !== null },
  );
  const available = capabilities ?? internalCapabilities;
  const { commands, extensions } = useMemo(() => {
    if (!firstSkills?.length) return available;
    const isFirst = (e: { kind: string; name: string }) => e.kind === "skill" && firstSkills.includes(normalizeSkillName(e.name));
    return { commands: listedFirst(available.commands, isFirst), extensions: listedFirst(available.extensions, isFirst) };
  }, [available, firstSkills]);
  const internalSavedPrompts = useSavedPrompts({ enabled: !savedPromptsProp });
  const { savedPrompts, reload } = savedPromptsProp ?? internalSavedPrompts;

  // `null`/undefined `fileScope` (no project/scope resolved yet) short-
  // circuits to no fetch and empty results — see `useProjectFiles`.
  // `projectFiles.error` (a failed listing's message) is intentionally
  // unused here — no error UI in this pass; it's available for a future
  // inline hint if that's ever wanted.
  // A multi-repository composer lists through `useProjectFileScopes` only:
  // the single-scope hook gets `null` there, so it fetches nothing (it used
  // to list the active repository a second time, unused).
  // Callers pass named `fileScopes` only for a multi-repository task — one
  // entry for a multi task left with one repository, whose cwd is still the
  // non-git workspace root — so presence, not a count, picks the multi path.
  const multiScope = multiScopesOrNull(fileScopes) !== null;
  const singleScopeFiles = useProjectFiles(multiScope ? null : fileScope ?? null);
  const multiScopeFiles = useProjectFileScopes(fileScopes ?? null, { awaitReady });
  const projectFiles = multiScope ? multiScopeFiles : singleScopeFiles;

  // Fire `refresh()` when the caller's run-settle token changes — never on
  // mount (the hook's own scope-change fetch covers that). Guarded by a ref
  // compare, not the effect merely running: `projectFiles` is a fresh object
  // every render, so the deps alone can't debounce this.
  const prevRefreshTokenRef = useRef(fileScopeRefreshToken);
  useEffect(() => {
    if (Object.is(prevRefreshTokenRef.current, fileScopeRefreshToken)) return;
    prevRefreshTokenRef.current = fileScopeRefreshToken;
    projectFiles.refresh();
  }, [fileScopeRefreshToken, projectFiles]);

  // Bridges for `usePromptCapture`'s internal instance below — it needs
  // `Dispatch`-shaped setters, but this component's public props are plain
  // `value`/`onChange` pairs. When the caller supplies `setReferences`
  // directly (or its own `capture`, built off real `useState` dispatchers),
  // these bridges are unused.
  //
  // A functional updater must read the *latest* prop, not the value closed
  // over at render time: `usePromptCapture.onPaste` awaits
  // `captureDroppedOrPastedItems` before calling `setPrompt((cur) => …)`, so
  // anything typed (or inserted by SlashAutocomplete/ExtensionPicker) during
  // that async window would otherwise be silently reverted by a stale `value`
  // closure. Mirroring the props into refs and reading `.current` inside the
  // bridge keeps each individual functional-update call closure-safe across
  // that boundary, because the ref is updated on every render in between.
  const valueRef = useRef(value);
  valueRef.current = value;
  const referencesRef = useRef(references);
  referencesRef.current = references;
  const bridgeSetPrompt: Dispatch<SetStateAction<string>> = (update) =>
    onChange(typeof update === "function" ? (update as (prev: string) => string)(valueRef.current) : update);
  const bridgeSetReferences: Dispatch<SetStateAction<TaskReference[]>> = (update) =>
    onReferencesChange(typeof update === "function" ? (update as (prev: TaskReference[]) => TaskReference[])(referencesRef.current) : update);

  // Hooks can't be conditional, so this always runs; `capture ?? internal`
  // below picks whichever the caller actually wants driving the textarea.
  const internalCapture = usePromptCapture({
    textareaRef: ref,
    setPrompt: bridgeSetPrompt,
    setReferences: setReferences ?? bridgeSetReferences,
  });
  const activeCapture = capture ?? internalCapture;

  // `hint` overrides the internal drop-hint rendering when a caller routes
  // capture reports elsewhere (see the prop doc) — `undefined` (the default)
  // means "not overridden", so every existing consumer falls back to
  // `activeCapture.dropHint` unchanged. `hintClassName` merges onto the
  // default classes the same way regardless of which source the text came
  // from — see that prop's doc.
  const hintText = hint !== undefined ? hint : activeCapture.dropHint;
  const hintClass = cn("text-3xs text-muted-foreground", hintClassName);
  // The label row's `<label htmlFor>` points here (the textarea's id).
  const textareaId = `prompt-composer-${useId()}`;

  const referencesPicker = (
    <ReferencesPicker
      variant={referencesVariant}
      label={referencesLabel}
      refs={references}
      onChange={onReferencesChange}
      startingFolder={startingFolder}
    />
  );

  // `relative` anchors SlashAutocomplete's/AtFileAutocomplete's popovers to
  // the textarea they decorate — keep the two together if this block ever
  // moves. `AtHighlightBackdrop` must be the FIRST child here (DOM order,
  // not z-index, is what puts its marks behind the textarea's real text —
  // see the file header) and the `Textarea` itself needs `relative` too, so
  // it — a later, *positioned* sibling — wins the paint order over the
  // earlier, absolutely-positioned backdrop.
  // Both the backdrop and the popover are gated on `fileScope` being
  // non-null — a composer with no scope (no `@` project tree resolved yet)
  // must cost nothing per keystroke: no `getComputedStyle` reads, no
  // highlight re-segmenting, no popover-query recompute. `useProjectFiles`
  // itself stays an unconditional hook call above (hooks can't be
  // conditional) but already short-circuits to empty results with no fetch
  // when `fileScope` is nullish, so gating only the JSX here is sufficient —
  // `projectFiles.entries`/`.validPaths` are just `[]`/`new Set()` in that
  // case and these two components would render as no-ops anyway, but never
  // mounting them at all is what actually removes their per-keystroke work
  // (see AtHighlightBackdrop's/AtFileAutocomplete's own layout-effect and
  // memo costs).
  const hasFileScope = multiScope
    ? (fileScopes ?? []).every((s) => !!s.dir)
    : !!(fileScope && fileScope.dir);

  // --- Unresolved `@` reference warning -----------------------------------
  // Send-time expansion (orchestrator `startTask`/`sendInput`) silently
  // leaves unresolvable tokens verbatim — the agent just receives literal
  // `@`-text. The unhighlighted state is the only passive signal, so this
  // warns actively while the draft holds a token that won't become a path.
  // Verdict layering, cheapest first:
  //   1. listing membership — same oracle as the highlight backdrop;
  //   2. known `@name` extension mentions (the ExtensionPicker's own insert
  //      syntax, e.g. `@github`) are never file references → never warned;
  //   3. LIVE scopes only (no `ref`): a debounced `/refs/resolve` stat
  //      rescues paths that exist on disk but aren't listed (gitignored
  //      `@.env`) — send-time expansion WILL resolve those, so warning
  //      would lie. Ref scopes skip the stat: a fresh worktree at the
  //      pinned ref contains exactly the listing, so listing = truth.
  //   4. TRUNCATED scopes (the base listing hit the 20k `MAX_PROJECT_FILES`
  //      cap, e.g. a monorepo): the capped listing can't prove a token
  //      unresolved on its own, so a token missing from it is neither warned
  //      NOR cleared until a debounced server-side full-depth search
  //      (`searchProjectFiles`, `GET /files/index?q=`) checks that ONE token
  //      by name — found → treated as listed (folded into `verifiedListed`,
  //      and the exact matched entry path is unioned into the highlight
  //      backdrop's `validPaths` via `verifiedEntryPaths` so it highlights
  //      too, same as step 1); confirmed absent from the full listing →
  //      recorded in `checkedMissing`, the only tokens allowed to warn while
  //      truncated. An unproven token (not checked yet, or the check is
  //      still in flight) never warns — that per-token guarantee is what
  //      replaces the old blanket "suppress the whole warning while
  //      truncated" behavior; non-truncated scopes never populate
  //      `checkedMissing`, so this step is a no-op for them.
  // Suppressed while the listing is loading/failed/empty — a partial or
  // absent set can't prove any token unresolved.
  const extensionNames = useMemo(
    () => new Set(extensions.map((e) => (e.insert.startsWith("@") ? e.insert.slice(1) : e.name))),
    [extensions],
  );
  const unlistedTokens = useMemo(() => {
    if (!hasFileScope || projectFiles.loading || projectFiles.error) return [];
    if (projectFiles.entries.length === 0) return [];
    return unresolvedAtTokens(value, projectFiles.validPaths).filter(
      (t) => !extensionNames.has(t.path) && !isHandleLikeAtToken(t.path),
    );
  }, [hasFileScope, projectFiles.loading, projectFiles.error, projectFiles.entries.length, projectFiles.validPaths, value, extensionNames]);
  // Paths the live-scope stat check confirmed on disk, keyed by token path
  // with any trailing "/" stripped.
  const [existsOnDisk, setExistsOnDisk] = useState<ReadonlySet<string>>(EMPTY_PATH_SET);
  // Stands in for `unlistedTokens` in the effect deps: the memo re-derives a
  // fresh array per keystroke, but an unchanged token set must not re-arm
  // the debounce timer.
  const unlistedKey = unlistedTokens.map((t) => t.path).join("\u0000");
  // Stable identity for the repository scopes, so a fresh-but-equal array
  // from a parent render never re-arms the effects below.
  const multiScopesKey = (fileScopes ?? []).map((s) => `${s.name}\0${s.dir}\0${s.ref ?? ""}`).join("\0");
  // The live scope(s) each unlisted token may exist in on disk, keyed by the
  // token path (trailing "/" stripped) the warning layer checks. A single live
  // scope maps plain token paths; a multi task maps each prefixed token to its
  // own repository scope and strips the workspace prefix — `<dir>/frontend/src/a`
  // is not a path inside any repository, so the old single-scope stat could
  // never rescue a gitignored file in a multi-repository task.
  //
  // An UNPREFIXED token on a multi task is checked against the workspace root
  // (the agent's actual cwd), not skipped. The merged listing only contains
  // paths inside each repository, so a root-level file the agent created
  // (`@notes.md`) looked unresolved even though send-time expansion resolves it
  // from the workspace root. When no workspace root is supplied (a
  // not-yet-started task) the listing verdict stands. A ref scope still lists
  // exactly what the worktree will contain, so it is skipped.
  const liveStatTargets = useMemo(() => {
    if (!hasFileScope) return [];
    if (multiScope) {
      return multiScopeStatTargets(unlistedTokens, fileScopes, workspaceRoot);
    }
    const dir = fileScope?.dir?.trim();
    if (!dir || (fileScope?.ref ?? "").trim()) return [];
    const paths = new Map<string, string>();
    for (const t of unlistedTokens) {
      const local = t.path.replace(/\/+$/, "");
      if (local && isSafeClientRelPath(local)) paths.set(local, local);
    }
    return paths.size > 0 ? [{ dir, paths }] : [];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- unlistedKey/multiScopesKey stand in for the arrays
  }, [hasFileScope, multiScope, unlistedKey, multiScopesKey, fileScope?.dir, fileScope?.ref, workspaceRoot]);
  const liveStatKey = liveStatTargets
    .map((t) => `${t.dir}\0${[...t.paths.keys()].join("\0")}`)
    .join("\u0001");
  useEffect(() => {
    if (liveStatTargets.length === 0) {
      setExistsOnDisk((prev) => (prev.size ? EMPTY_PATH_SET : prev));
      return;
    }
    let cancelled = false;
    // Debounced, and only ever in flight while the draft actually holds
    // unlisted tokens (rare) — this is not a per-keystroke request.
    const timer = setTimeout(async () => {
      try {
        const found = new Set<string>();
        // One target per repository (plus the workspace root) on a multi
        // task: bounded like every other per-repository fan-out.
        await mapWithConcurrency(liveStatTargets, MULTI_SCOPE_CONCURRENCY, async (target) => {
          // Superseded while queued behind the cap: don't spend a request.
          if (cancelled) return;
          const refs = await api.resolveRefs([...target.paths.keys()].map((p) => `${target.dir}/${p}`));
          if (cancelled) return;
          for (const r of refs) {
            if (!r.path.startsWith(`${target.dir}/`)) continue;
            const local = r.path.slice(target.dir.length + 1).replace(/\/+$/, "");
            const tokenKey = target.paths.get(local);
            if (tokenKey) found.add(tokenKey);
          }
        });
        if (!cancelled) setExistsOnDisk(found);
      } catch {
        // Stat unavailable — keep the listing verdict. Worst case is an
        // over-warn on a gitignored path until the next successful check;
        // it never under-warns.
      }
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- liveStatKey stands in for liveStatTargets (see above)
  }, [liveStatKey]);

  // --- Truncated-scope verification: per-token server-side search ---------
  // Only relevant once `projectFiles.truncated` is true — a capped listing
  // can't tell "not present" from "present but past the cap" apart, so
  // every unlisted token gets an individual server-side lookup before it's
  // allowed to either warn or stay unhighlighted. `verifiedListed`/
  // `checkedMissing` are keyed like `existsOnDisk` (token path, trailing "/"
  // stripped); `verifiedEntryPaths` separately keeps the exact matched
  // listing entry (slash intact for a directory) for the highlight
  // backdrop's `validPaths` union below.
  //
  // Deliberately runs on a LIVE truncated scope even for a token
  // `existsOnDisk` (the `/refs/resolve` stat above) already cleared: that
  // stat only feeds the WARNING oracle — it has no `validPaths`-shaped output
  // and never touches `verifiedEntryPaths`/`highlightValidPaths` below. So a
  // gitignored-but-present, past-the-cap file would stop being warned on
  // (thanks to `existsOnDisk`) yet still render unhighlighted forever if this
  // q-mode check were skipped whenever the on-disk stat already resolved it.
  // Both oracles are independently load-bearing on a live truncated scope —
  // this is not redundant double-checking.
  const [verifiedListed, setVerifiedListed] = useState<ReadonlySet<string>>(EMPTY_PATH_SET);
  const [verifiedEntryPaths, setVerifiedEntryPaths] = useState<ReadonlySet<string>>(EMPTY_PATH_SET);
  const [checkedMissing, setCheckedMissing] = useState<ReadonlySet<string>>(EMPTY_PATH_SET);
  // Stands in for `unlistedTokens` in the effect deps below, same reasoning
  // as `unlistedKey` above — includes each token's `isDirectory` flag since
  // that affects the `isListedPath` verdict for an otherwise-identical path.
  const unlistedKeyForVerify = unlistedTokens.map((t) => `${t.path} ${t.isDirectory ? "1" : "0"}`).join("  ");
  useEffect(() => {
    const clear = () => {
      setVerifiedListed((prev) => (prev.size ? EMPTY_PATH_SET : prev));
      setVerifiedEntryPaths((prev) => (prev.size ? EMPTY_PATH_SET : prev));
      setCheckedMissing((prev) => (prev.size ? EMPTY_PATH_SET : prev));
    };
    if (!projectFiles.truncated || !hasFileScope || unlistedTokens.length === 0) {
      clear();
      return;
    }
    // De-dupe by stripped path (a bare-typed and a slash-typed token for the
    // same path shouldn't cost two round-trips) and cap at 8 so a draft with
    // a pile of unresolved tokens can't fan out unboundedly. Deliberate
    // consequence: the 9th-and-later distinct unlisted token in a draft is
    // never added to `byKey`, so it never gets a `searchProjectFiles` call at
    // all — it stays permanently UNPROVEN for this render, exactly like a
    // token whose lookup came back `null` (see below). It's never added to
    // `checkedMissing` (never warned) and never to `verifiedEntryPaths`
    // (never highlighted past the cap). A draft with more than 8 broken `@`
    // refs is out of scope for this feature; the tokens within the cap still
    // behave correctly.
    const byKey = new Map<string, { path: string; isDirectory: boolean }>();
    for (const t of unlistedTokens) {
      const key = t.path.replace(/\/+$/, "");
      if (!isSafeClientRelPath(key) || byKey.has(key)) continue;
      byKey.set(key, { path: t.path, isDirectory: t.isDirectory });
      if (byKey.size >= 8) break;
    }
    if (byKey.size === 0) {
      clear();
      return;
    }
    let cancelled = false;
    // Debounced, and only ever in flight while the draft holds truncated-mode
    // unlisted tokens — not a per-keystroke request.
    const timer = setTimeout(async () => {
      const listed = new Set<string>();
      const entryPaths = new Set<string>();
      const missing = new Set<string>();
      // Bounded on a multi task, where each token is a request against one of
      // possibly many repositories; a single-repository draft keeps its one
      // unbounded round (at most 8 tokens, see above).
      const candidates = [...byKey.entries()];
      await mapWithConcurrency(candidates, multiScope ? MULTI_SCOPE_CONCURRENCY : candidates.length, async ([key, token]) => {
        // Multi-repository listing: the token must name its workspace first
        // (`backend/src/a.ts`). Search THAT repository for the repo-local
        // path — searching the single active repo with the prefixed path
        // could never match, so every valid prefixed token was falsely
        // confirmed missing.
        //
        // An unprefixed token is NOT confirmed missing here: it resolves
        // against the multi task's workspace root at send time (the agent's
        // cwd), and no repository's full-depth search covers that directory.
        // It is rescued by the live-root stat above when it exists there;
        // otherwise it stays unproven, which the warning layer already treats
        // as "never warn" in truncated mode. Confirming it missing made
        // `@notes.md` (a root file the agent wrote) flash a false warning.
        const named = multiScope ? resolveNamedScopePath(fileScopes, token.path) : null;
        if (multiScope && !named) return;
        const lookupPath = named ? named.path : token.path;
        const query = lookupPath.replace(/\/+$/, "");
        const scope = named?.scope ?? fileScope;
        if (!scope || !query) {
          missing.add(key);
          return;
        }
        // Superseded while queued behind the cap: don't spend a request.
        if (cancelled) return;
        const results = await searchProjectFiles(scope, query, 20);
        if (cancelled) return;
        // `null` means the REQUEST failed (network/server error) — NOT that
        // the server looked and found nothing (see `searchProjectFiles`'s
        // doc). Skip this candidate entirely: it lands in neither `listed`
        // nor `missing`, so it stays UNPROVEN — same fate as a token past the
        // cap-8 cutoff above — rather than being misread as "confirmed
        // missing" and warned on.
        if (results === null) return;
        const rowPaths = new Set(results.map((r) => r.path));
        if (isListedPath(rowPaths, lookupPath, token.isDirectory)) {
          listed.add(key);
          // The exact listing entry that matched: the token's own path when
          // it hit directly, else (only possible when the token wasn't typed
          // as a directory) the listing's slash-suffixed form of it. Re-add
          // the workspace prefix so `verifiedEntryPaths` stays in the same
          // `<name>/…` shape as `projectFiles.validPaths`.
          const matched = rowPaths.has(lookupPath) ? lookupPath : `${query}/`;
          entryPaths.add(named ? `${named.scope.name}/${matched}` : matched);
        } else {
          missing.add(key);
        }
      });
      if (cancelled) return;
      setVerifiedListed(listed);
      setVerifiedEntryPaths(entryPaths);
      setCheckedMissing(missing);
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- unlistedKeyForVerify/multiScopesKey stand in for the arrays; fileScope/fileScopes read via closure, keyed below
  }, [projectFiles.truncated, hasFileScope, unlistedKeyForVerify, multiScopesKey, multiScope, fileScope?.dir, fileScope?.ref]);

  const unresolvedWarning = useMemo(() => {
    const seen = new Set<string>();
    const unresolved = unlistedTokens.filter((t) => {
      const key = t.path.replace(/\/+$/, "");
      if (existsOnDisk.has(key) || verifiedListed.has(key)) return false;
      // Truncated mode: an unproven token (not yet checked, or still in
      // flight) must never warn — only one the remote search confirmed
      // absent from the full listing may. Non-truncated mode leaves
      // `checkedMissing` empty, so this condition is a no-op there and
      // behavior stays byte-identical to before this feature.
      if (projectFiles.truncated && !checkedMissing.has(key)) return false;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (unresolved.length === 0) return null;
    const shown = unresolved.slice(0, 3).map((t) => t.raw).join(", ");
    const extra = unresolved.length > 3 ? ` and ${unresolved.length - 3} more` : "";
    return unresolved.length === 1
      ? `${shown} doesn't match a project file — it will be sent as plain text, not expanded to a path`
      : `${unresolved.length} @ references don't match a project file (${shown}${extra}) — they'll be sent as plain text, not expanded to paths`;
  }, [unlistedTokens, existsOnDisk, verifiedListed, checkedMissing, projectFiles.truncated]);

  // Union in server-verified past-the-cap entries so a truncated scope's
  // highlight backdrop isn't limited to the (possibly incomplete) base
  // listing — see the truncated-scope verification block above.
  const highlightValidPaths = useMemo(
    () => (verifiedEntryPaths.size
      ? new Set([...projectFiles.validPaths, ...verifiedEntryPaths])
      : projectFiles.validPaths),
    [projectFiles.validPaths, verifiedEntryPaths],
  );

  // Dictation (D10): the project's names the model should expect. The scope's
  // repository and branch, the caller's own words and the `@` file names typed
  // so far, small and deduplicated. `dictate` is `null`, never `undefined`,
  // when the mic is off: `undefined` would remount the textarea.
  const extraWordsKey = dictation?.projectWords?.join("\u0000") ?? "";
  const scopeWords = useMemo(() => {
    const scopes: Array<FileScope & { name?: string }> = multiScope ? (fileScopes ?? []) : fileScope ? [fileScope] : [];
    return scopes.flatMap((s) => [s.name, projectNameOf(s.dir), s.ref]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- multiScopesKey and the scope's primitives stand in for the arrays
  }, [multiScope, multiScopesKey, fileScope?.dir, fileScope?.ref]);
  const atWords = useMemo(() => atTokenWords(value), [value]);
  const projectWords = useMemo(
    () => dictationProjectWords([...(dictation?.projectWords ?? []), ...scopeWords, ...atWords]),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- extraWordsKey stands in for dictation.projectWords
    [extraWordsKey, scopeWords, atWords],
  );
  const dictate: DictateProp | null =
    dictation === null
      ? null
      : {
          kind: "prose",
          ...(dictation?.taskId !== undefined ? { taskId: dictation.taskId } : {}),
          ...(dictation?.sinkId !== undefined ? { sinkId: dictation.sinkId } : {}),
          ...(dictation?.taskTitle !== undefined ? { taskTitle: dictation.taskTitle } : {}),
          projectWords,
        };

  const textareaBlock = (
    <div className={cn("relative", trailing && "flex-1")}>
      {hasFileScope && <AtHighlightBackdrop textareaRef={ref} value={value} validPaths={highlightValidPaths} />}
      <Textarea
        ref={ref}
        id={textareaId}
        data-testid={textareaTestId}
        aria-label={label === null ? textareaAriaLabel : undefined}
        placeholder={placeholder}
        value={value}
        onChange={(e) => { onChange(e.target.value); if (activeCapture.dropHint) activeCapture.clearDropHint(); }}
        onPaste={activeCapture.onPaste}
        // Refetch saved prompts (in addition to the popover-open refetch) and
        // the project file listing on focus — a deleted/edited prompt made in
        // Settings, or a file created by the agent/user since the last open,
        // shouldn't linger stale in the `/`/`@` autocompletes indefinitely.
        // `useProjectFiles.refresh()` dedupes in-flight requests, so this is
        // cheap even when nothing changed. A multi-repository listing is one
        // request per repository, so its focus refresh is coalesced: only
        // repositories listed more than FOCUS_REFRESH_MIN_AGE_MS ago are
        // refetched (the run-settle refresh above still forces all). The
        // caller's own `onFocus` (if any) fires after both.
        onFocus={() => {
          reload();
          if (multiScope) multiScopeFiles.refresh({ maxAgeMs: FOCUS_REFRESH_MIN_AGE_MS });
          else singleScopeFiles.refresh();
          onFocus?.();
        }}
        onKeyDown={onKeyDown}
        rows={rows}
        className={cn("relative resize-none", textareaClassName)}
        disabled={disabled}
        dictate={dictate}
        wrapperClassName={textareaWrapperClassName}
      />
      <SlashAutocomplete
        commands={commands}
        savedPrompts={savedPrompts}
        value={value}
        onChange={onChange}
        onTextInserted={onTextInserted}
        textareaRef={ref}
        placement={placement}
      />
      {hasFileScope && (
        <AtFileAutocomplete
          entries={projectFiles.entries}
          truncated={projectFiles.truncated}
          error={projectFiles.error}
          value={value}
          onChange={onChange}
          textareaRef={ref}
          placement={placement}
          fileScope={fileScope}
          fileScopes={multiScope ? fileScopes : null}
        />
      )}
      {inputAdornment}
    </div>
  );
  // When `trailing` is supplied (e.g. RunPanel's Send button), the textarea
  // wrapper gains `flex-1` (above) and both are wrapped in a `flex
  // items-stretch gap-2` row instead of `textareaBlock` rendering standalone.
  const textareaRow = trailing ? (
    <div className="flex items-stretch gap-2">
      {textareaBlock}
      {trailing}
    </div>
  ) : textareaBlock;

  return (
    <div className={cn("space-y-3", className)}>
      {referencesPosition === "before" && referencesPicker}
      <div className={innerClassName}>
        {notice}
        {toolbar && extensionPickerVariant === "launch" && (
          <div className="space-y-1.5">
            {label !== null && <FieldLabel htmlFor={textareaId}>{label}</FieldLabel>}
            <ExtensionPicker
              variant="launch"
              extensions={extensions}
              savedPrompts={savedPrompts}
              onPromptsOpen={reload}
              value={value}
              onChange={onChange}
              onTextInserted={onTextInserted}
              textareaRef={ref}
              placement={placement}
              disabled={disabled || !fileScope?.dir?.trim()}
              onManage={onManageExtensions}
            />
            {actions && <div className="flex flex-wrap items-center gap-1.5">{actions}</div>}
            {toolbarEnd && <div className="flex justify-end gap-2">{toolbarEnd}</div>}
          </div>
        )}
        {toolbar && extensionPickerVariant !== "launch" && (
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
            {label !== null && <FieldLabel htmlFor={textareaId}>{label}</FieldLabel>}
            <ExtensionPicker
              extensions={extensions}
              savedPrompts={savedPrompts}
              onPromptsOpen={reload}
              value={value}
              onChange={onChange}
              onTextInserted={onTextInserted}
              textareaRef={ref}
              placement={placement}
              align={actions ? "left" : "right"}
              disabled={disabled || !fileScope?.dir?.trim()}
              onManage={onManageExtensions}
            />
            {actions && <div className="flex flex-wrap items-center gap-1.5">{actions}</div>}
            {toolbarEnd && <div className="ml-auto flex shrink-0 items-center gap-2">{toolbarEnd}</div>}
          </div>
        )}
        {aboveInput}
        {textareaRow}
        {hintText && <p className={hintClass}>{hintText}</p>}
        {unresolvedWarning && (
          <p data-testid="at-unresolved-warning" className={cn("text-3xs text-warning", hintClassName)}>
            {unresolvedWarning}
          </p>
        )}
        {footer}
      </div>

      {referencesPosition === "after" && referencesPicker}
    </div>
  );
}
