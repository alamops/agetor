import { isImeKey } from "@/lib/ime-key";
import { useEffect, useMemo, useRef, useState } from "react";
import { Blocks, BookText, Bot, ChevronDown, Plug, Puzzle, Settings2, Sparkles } from "lucide-react";
import type { AvailableExtension } from "@/lib/api";
import type { SavedPrompt } from "../../../shared/types.ts";
import { filterPromptsForPicker } from "@/lib/prompt-picker";
import { IDENTIFIER_INPUT_PROPS } from "@/lib/identifier-input";
import { cn } from "@/lib/utils";

interface Props {
  /** Available MCP / skill / plugin / agent entries. Empty disables selection but the
   *  trigger still renders (with an empty-state hint inside the popover). */
  extensions: AvailableExtension[];
  /** User-global reusable prompt snippets, rendered as a fourth "Saved
   *  Prompts" group below MCP/skills/plugins. Omitted/empty just hides the
   *  group — the trigger and the other groups are unaffected. */
  savedPrompts?: SavedPrompt[];
  /** Current textarea value. */
  value: string;
  /** Setter for the textarea value. */
  onChange: (next: string) => void;
  /** A saved prompt's content is about to go into the text (called before `onChange`): the person did not type it. */
  onTextInserted?: () => void;
  /** The textarea this picker inserts into — we read/restore the caret here. */
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  /** Which side the popover floats on. "below" (New Task form, room beneath)
   *  or "above" (chat-style send field pinned to the panel bottom). */
  placement?: "above" | "below";
  /** Horizontal edge the popover aligns to. "left" (default) anchors the
   *  popover's left to the trigger; "right" anchors its right — use that when
   *  the trigger sits near a container's right edge (e.g. the right-aligned
   *  label row in the New Task sidebar) so the popover stays on-screen. */
  align?: "left" | "right";
  /** Disables the trigger (e.g. before a workdir is picked / no live session). */
  disabled?: boolean;
  /** Fired when the popover opens — lets a caller refetch `savedPrompts` so
   *  edits made in Settings mid-session show up without a remount. */
  onPromptsOpen?: () => void;
  /** `"toolbar"` (default): a compact trigger in the composer's label row
   *  (RunPanel's send box). `"launch"`: the task-launch surfaces — a full-width
   *  trigger and popover, and no Agents group (those surfaces pick an agent
   *  profile in the Agent section instead). */
  variant?: "toolbar" | "launch";
  /** Opens the extensions manager. Only a Claude task has one; left out, the popover offers no "Manage" action. */
  onManage?: () => void;
}

const KINDS = [
  { kind: "mcp", label: "MCP Servers", Icon: Plug },
  { kind: "skill", label: "Skills", Icon: Sparkles },
  { kind: "plugin", label: "Plugins", Icon: Puzzle },
  { kind: "agent", label: "Agents", Icon: Bot },
] as const;

/** The groups the `"launch"` variant shows: no Agents. */
const LAUNCH_KINDS = KINDS.filter((k) => k.kind !== "agent");

/** A group row is either an MCP/skill/plugin/agent entry or a saved prompt — the
 *  tag lets the flattened keyboard-nav list and the row renderer dispatch
 *  without conflating the two shapes. */
type Row = { tag: "ext"; ext: AvailableExtension } | { tag: "prompt"; prompt: SavedPrompt };

/**
 * "Extensions" picker that sits above the prompt / message textarea. A single
 * button opens a searchable, grouped popover of the MCP servers, skills,
 * plugins, agents, and saved prompts reachable for the current agent + workdir.
 * Selecting an MCP/skill/plugin/agent inserts its `insert` token (`/skill` or
 * `@mcp` / `@plugin` / `@agent`); selecting a saved prompt inserts its content.
 *
 * Complements — doesn't replace — the `/` SlashAutocomplete: that one is a
 * typeahead for slash-invokable commands; this is an always-available browse
 * affordance that also covers MCP servers and plugins, which aren't typeable.
 */
export function ExtensionPicker({
  extensions,
  savedPrompts,
  value,
  onChange,
  onTextInserted,
  textareaRef,
  placement = "below",
  align = "left",
  disabled,
  onPromptsOpen,
  variant = "toolbar",
  onManage,
}: Props) {
  const launch = variant === "launch";
  const kinds = launch ? LAUNCH_KINDS : KINDS;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Consume Escape (while the popover is open — this effect only runs
      // then) before it reaches Dialog's document listener, which registered
      // earlier and would otherwise run first and close the whole dialog
      // instead of just this popover. See the data-popover-open convention
      // in dialog.tsx.
      e.preventDefault();
      setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Focus the search box when the popover opens (and let the caller refetch
  // saved prompts so mid-session Settings edits show up); reset the query
  // when it closes.
  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => searchRef.current?.focus());
      onPromptsOpen?.();
    } else {
      setQuery("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (e: AvailableExtension) =>
      !q || (e.name + " " + e.description).toLowerCase().includes(q);
    const extGroups = kinds.map(({ kind, label, Icon }) => ({
      key: kind as string,
      label,
      Icon,
      rows: extensions.filter((e) => e.kind === kind && match(e)).map((ext): Row => ({ tag: "ext", ext })),
    }));
    const promptRows = filterPromptsForPicker(savedPrompts ?? [], query).map((prompt): Row => ({ tag: "prompt", prompt }));
    // Saved Prompts always renders last, after mcp/skill/plugin/agent.
    return [...extGroups, { key: "prompt", label: "Saved Prompts", Icon: BookText, rows: promptRows }]
      .filter((g) => g.rows.length > 0);
  }, [extensions, savedPrompts, query, kinds]);

  // Flattened, display-order list so ↑/↓ can move a single highlight across
  // group boundaries; the render derives each row's global index from this.
  const flat = useMemo(() => grouped.flatMap((g) => g.rows), [grouped]);

  // Reset the highlight whenever the filtered list changes so it never points
  // past the end.
  useEffect(() => { setActive(0); }, [query, flat.length]);

  // Keep the highlighted row scrolled into view.
  useEffect(() => {
    if (!open) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  // Splice `text` into the textarea at the caret — shared by both `ext.insert`
  // tokens and saved-prompt content so the two selection paths never diverge.
  const insertText = (text: string) => {
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const after = value.slice(caret);
    // Pad with a leading space when the caret isn't already at a boundary, and
    // a trailing space so the user keeps typing after the token.
    const needLead = before.length > 0 && !/\s$/.test(before);
    const piece = (needLead ? " " : "") + text + " ";
    const next = before + piece + after;
    onChange(next);
    const newCaret = before.length + piece.length;
    setOpen(false);
    requestAnimationFrame(() => {
      const t = textareaRef.current;
      if (!t) return;
      // Set the caret BEFORE focusing — SlashAutocomplete syncs its tracked
      // caret on the native `focus` event, so focusing first would make it
      // read the stale pre-insert offset (which can land inside a `/token`,
      // pop the slash menu, and swallow the next Enter via preventDefault).
      t.setSelectionRange(newCaret, newCaret);
      t.focus();
    });
  };

  const insert = (row: Row) => {
    if (row.tag === "prompt") onTextInserted?.();
    insertText(row.tag === "ext" ? row.ext.insert : row.prompt.content);
  };

  // Nothing is installed at all, as opposed to nothing that matches the search.
  const nothingFound = !extensions.some((e) => kinds.some((k) => k.kind === e.kind)) && (savedPrompts?.length ?? 0) === 0;
  const manage = onManage && (() => {
    // The manager gives the focus back to what had it, and the popover is gone by then.
    triggerRef.current?.focus();
    setOpen(false);
    onManage();
  });

  return (
    <div ref={rootRef} className={cn("relative min-w-0", launch && "w-full")}>
      <button
        ref={triggerRef}
        type="button"
        data-testid="extension-picker-trigger"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        title={launch
          ? "Insert an MCP server, skill or plugin reference, or a saved prompt"
          : "Insert an MCP server, skill, plugin, or agent reference, or a saved prompt"}
        className={cn(
          "inline-flex h-8 max-w-full items-center gap-1.5 rounded-md border border-input bg-background px-2.5 text-xs text-muted-foreground",
          launch && "w-full",
          "transition-colors hover:bg-accent/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-background disabled:hover:text-muted-foreground",
          open && "bg-accent/40 text-foreground",
        )}
      >
        <Blocks className="size-3.5 shrink-0" aria-hidden />
        <span className={cn("min-w-0 truncate", launch && "flex-1 text-left")}>
          {launch ? "MCP · Skills · Plugins · Prompts" : "MCP · Skills · Plugins · Agents · Prompts"}
        </span>
        <ChevronDown aria-hidden className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div
          data-popover-open=""
          // This popover only cares about Escape (to dismiss itself first,
          // ahead of an enclosing Dialog) — it doesn't want to swallow other
          // document-level shortcuts like RunPanel's Cmd/Ctrl+F. See the
          // `:not([data-popover-keys="escape-only"])` clause on that handler.
          data-popover-keys="escape-only"
          data-testid="extension-picker-popover"
          className={cn(
            "absolute z-30 max-w-[90vw] overflow-hidden rounded-md border border-border/60 bg-card text-card-foreground shadow-lg",
            launch ? "inset-x-0 w-full" : "w-72",
            placement === "above" ? "bottom-full mb-1" : "top-full mt-1",
            !launch && (align === "right" ? "right-0" : "left-0"),
          )}
        >
          <div className="border-b border-border/60 p-1.5">
            <input
              ref={searchRef}
              data-testid="extension-picker-search"
              {...IDENTIFIER_INPUT_PROPS}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (flat.length === 0) return;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActive((i) => (i + 1) % flat.length);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActive((i) => (i - 1 + flat.length) % flat.length);
                } else if (e.key === "Enter" && !isImeKey(e)) {
                  e.preventDefault();
                  const choice = flat[active];
                  if (choice) insert(choice);
                }
              }}
              placeholder="Search…"
              className="w-full rounded bg-muted/40 px-2 py-1 text-2xs outline-none placeholder:text-muted-foreground"
            />
          </div>
          <div ref={listRef} className="max-h-64 overflow-y-auto py-1">
            {grouped.length === 0 ? (
              <ExtensionPickerEmpty nothingFound={nothingFound} launch={launch} onManage={manage} />
            ) : (
              grouped.map((g, gi) => {
                // Global index of this group's first item in the flat list, so
                // the ↑/↓ highlight lines up with keyboard navigation.
                const base = grouped.slice(0, gi).reduce((n, x) => n + x.rows.length, 0);
                return (
                <div key={g.key}>
                  <div className="flex items-center gap-1.5 px-3 pb-0.5 pt-1.5 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                    <g.Icon className="size-3 opacity-70" />
                    {g.label}
                  </div>
                  <ul>
                    {g.rows.map((row, i) => {
                      const idx = base + i;
                      return (
                      <li key={row.tag === "ext" ? `${row.ext.kind}:${row.ext.name}` : `prompt:${row.prompt.id}`}>
                        <button
                          type="button"
                          data-idx={idx}
                          data-testid="extension-picker-row"
                          // mousedown so the textarea doesn't blur before insert.
                          onMouseDown={(ev) => { ev.preventDefault(); insert(row); }}
                          onMouseEnter={() => setActive(idx)}
                          className={cn(
                            "flex w-full items-start gap-2 px-3 py-1.5 text-left text-2xs",
                            idx === active ? "bg-accent text-accent-foreground" : "hover:bg-accent/40",
                          )}
                        >
                          {row.tag === "ext" ? (
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5">
                                <span className="font-mono">{row.ext.insert}</span>
                                <span
                                  className={cn(
                                    "rounded px-1 py-px text-3xs uppercase tracking-wide",
                                    row.ext.source === "project"
                                      ? "bg-primary/20 text-primary"
                                      : "bg-muted text-muted-foreground",
                                  )}
                                >
                                  {row.ext.source}
                                </span>
                              </span>
                              {row.ext.description && (
                                <span className="mt-0.5 block truncate text-muted-foreground">
                                  {row.ext.description}
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="min-w-0 flex-1">
                              <span className="font-medium">{row.prompt.name}</span>
                              <span className="mt-0.5 block truncate text-muted-foreground">
                                {row.prompt.content}
                              </span>
                            </span>
                          )}
                        </button>
                      </li>
                      );
                    })}
                  </ul>
                </div>
                );
              })
            )}
          </div>
          {manage && !nothingFound ? (
            <div className="border-t border-border/60 p-1">
              <ManageButton onClick={manage} />
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function ManageButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      data-testid="extension-picker-manage"
      onClick={onClick}
      className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left text-2xs text-foreground hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Settings2 className="size-3 shrink-0 opacity-70" aria-hidden />
      Manage MCP servers, plugins and skills
    </button>
  );
}

/** The list with no row in it. With nothing installed it offers the manager itself, where something can be added. */
export function ExtensionPickerEmpty({ nothingFound, launch, onManage }: { nothingFound: boolean; launch: boolean; onManage?: () => void }) {
  return (
    <>
      <p className="px-3 py-2 text-2xs text-muted-foreground">
        {!nothingFound
          ? "No matches."
          : launch
            ? "No MCP servers, skills or plugins found for this project, and no saved prompts."
            : "No MCP servers, skills, plugins, or agents found for this project, and no saved prompts."}
      </p>
      {nothingFound && onManage ? (
        <div className="px-1">
          <ManageButton onClick={onManage} />
        </div>
      ) : null}
    </>
  );
}
