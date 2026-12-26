// Renderers for the `MessageSegment[]` model produced by
// `src/shared/user-message.ts`'s `parseMessageSegments` — the general
// "beautify any tag" mechanism described in
// docs/plans/tagged-user-messages.md §3. `RunPanel.tsx`'s `UserMessageBlock`
// is the sole consumer: it recognizes a user turn's overall shape (plain
// command echo, local-command output, or a "tagged" message carrying other
// machine-emitted or user-authored tags) and, for the latter two, hands the
// segment array off to `MessageSegments` below to render as a stack of
// labeled blocks instead of literal `<tag>` text.
//
// Known machine tags (`local-command-stdout`, `forked-skill-launch`,
// `bash-input`, `bash-stdout`, `bash-stderr` — see `MACHINE_TAGS` in the
// shared module) get a dedicated, purpose-built rendering; every other tag
// falls back to `GenericTagBlock`, which pretty-prints a JSON body, renders
// prose as markdown, and recurses into nested tags (depth-capped) — so an
// unrecognized tag never regresses to raw `<name>…</name>` text.
//
// Styled with semantic tokens only (`text-primary`, `text-muted-foreground`,
// `bg-muted`, `border-border`, `text-danger`, …) — never literal palette
// classes — per the repo's dark/light theming convention (CLAUDE.md "UI
// conventions").
import type React from "react";
import { useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ChevronRight, GitFork, Settings2, Terminal } from "lucide-react";
import { openClaudeExt } from "@/lib/claude-ext-store";
import { cn } from "@/lib/utils";
import {
  isMachineEmittedMessage,
  normalizeDeliveredUserText,
  parseForkedSkillLaunch,
  parseUserMessage,
  forkedSkillLabel,
  parseMessageSegments,
  stripAnsiSgr,
  tryParseJsonBody,
  type ForkedSkillLaunch,
  type MessageSegment,
  type TagSegment,
} from "../../../shared/user-message.ts";
import { AGENT_INSTRUCTIONS_TAG } from "../../../shared/agent-profile.ts";
import { newsHeadlines, PROJECT_BRIEF_TAG, type ToolBlockCall } from "../../../shared/crew-lead.ts";
import { shownAddress } from "../../../shared/browser.ts";
import { PAGE_COMMENT_TAG, readPageComment } from "../../../shared/page-comment.ts";
import { managerSlashTarget } from "../../../shared/claude-ext-parse.ts";
import { USER_MD_COMPONENTS, MD_URL_TRANSFORM } from "./md-components";
import { UserHandoffMarkdown } from "@/components/handoff/HandoffMessage";

/** The existing 9px "you" / "command output" style label, hoisted here so
 *  every machine-emitted block (and `UserMessageBlock`'s own header) shares
 *  it instead of re-typing the class string. */
export function MachineLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-0.5 text-[9px] font-semibold uppercase tracking-wide text-primary/80">
      {children}
    </div>
  );
}

/** Badge shown above a user bubble's body when the message is one of
 *  Agetor's own automatic handoff-format reminders (`HANDOFF_REMINDER_MARKER`
 *  / `composeHandoffReminder` in `shared/pipeline.ts`) rather than something
 *  the user typed — `UserMessageBlock` strips the marker line itself from
 *  the rendered body and shows this instead, display-only, so the raw
 *  persisted event is untouched. */
export function HandoffReminderBadge() {
  return (
    <div
      data-testid="handoff-reminder-badge"
      className="mb-1 inline-flex w-fit items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-muted-foreground"
    >
      Automatic handoff reminder
    </div>
  );
}

/** Body of a `command-output` message / `local-command-stdout` tag — mono,
 *  muted, whitespace preserved. `output` is expected pre-cleaned (ANSI
 *  stripped, trimmed) by the caller; an empty string renders as "—". */
export function CommandOutputBody({ output }: { output: string }) {
  return (
    <div
      data-testid="command-output-block"
      className="whitespace-pre-wrap font-mono text-[11px] text-muted-foreground"
    >
      {output || "—"}
    </div>
  );
}

/** The command of a line (`/mcp` of `/mcp reconnect docs`): it ends at any blank, a tab or a second space included. */
export function slashCommandWord(line: string): string {
  return /^\S*/.exec(line.trim())![0];
}

/** Cheap look before a user turn is parsed: a typed or expanded slash command, or a local command's output. */
const MAYBE_COMMAND = /^\s*(?:\/[a-z]|<command-(?:message|name|args)>|<local-command-stdout>)/;

/**
 * The manager commands (`/mcp`, `/plugin install x`, …) among a Claude task's
 * user turns, by position: at the command itself and at the output that
 * answered it. Such a turn went to Claude before the manager took these
 * commands over, and Claude answered that they are not available. An output
 * whose command is out of view is recognized by naming the command first.
 * A sentence that starts with a command, and a command of the person's own
 * with that name (`own`, which Claude ran), get nothing, nor does what
 * answered them. `known` answers whether the task has a connector of a name
 * (`managerSlashTarget`): a known one of several words gets the action, and
 * a sentence after "claude.ai" does not.
 */
export function managerCommandLines(
  events: readonly { stream: string; data: string }[],
  own?: ReadonlySet<string>,
  known?: (name: string) => boolean,
): Map<number, string> {
  const out = new Map<number, string>();
  const isManager = (line: string): boolean => managerSlashTarget(line, known) !== null && !own?.has(slashCommandWord(line));
  // The manager command of the last command turn; null after a command turn that was not one; undefined before any.
  let last: string | null | undefined;
  events.forEach((e, i) => {
    if (e.stream !== "user") return;
    const parsed = MAYBE_COMMAND.test(e.data) ? parseUserMessage(normalizeDeliveredUserText(e.data.replace(/\r\n?/g, "\n"))) : null;
    if (parsed?.kind === "command" && parsed.command.references.length === 0) {
      const line = `${parsed.command.name} ${parsed.command.args}`.trim();
      last = isManager(line) ? line : null;
      if (last !== null) out.set(i, last);
    } else if (parsed?.kind === "command-output") {
      const named = last === undefined ? (/^\/[a-z-]+(?= isn['’]t available)/.exec(parsed.output)?.[0] ?? null) : last;
      if (named !== null && isManager(named)) out.set(i, named);
      last = undefined;
    } else {
      last = undefined;
    }
  });
  return out;
}

/** "Open" beside a manager command of an earlier turn: shows its tab and row, and starts nothing, not even a question. */
export function OpenManagerButton({ taskId, command }: { taskId: string; command: string }) {
  const open = () => {
    // `managerCommandLines` decided the line, also a connector's name of several words, which a target without `known` drops.
    const target = managerSlashTarget(command, () => true);
    if (target) openClaudeExt({ scope: { task: taskId }, tab: target.tab, ...(target.focus === undefined ? {} : { focus: target.focus }) });
  };
  return (
    <button
      type="button"
      data-testid="open-claude-ext"
      onClick={open}
      aria-label={`Open the extensions manager for ${slashCommandWord(command)}`}
      className="inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-2xs font-medium text-foreground hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Settings2 className="size-3" aria-hidden /> Open
    </button>
  );
}

/** A `<forked-skill-launch>` tag — a background-forkable skill kicked off
 *  from this turn. Renders as a compact card naming the skill (and, when
 *  present, the first 8 chars of the forked agent's id) rather than the raw
 *  JSON body. */
export function ForkedSkillCard({ launch }: { launch: ForkedSkillLaunch }) {
  return (
    <div
      data-testid="forked-skill-card"
      className="inline-flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-[11px]"
    >
      <GitFork className="size-3 text-primary" />
      <span>Skill launched in background</span>
      <span className="rounded-md border border-primary/40 bg-primary/15 px-1.5 py-0.5 font-mono text-[11px] font-medium text-primary">
        {forkedSkillLabel(launch)}
      </span>
      {launch.agentId && (
        <span
          className="font-mono text-[10px] text-muted-foreground"
          title={launch.agentId}
        >
          agent {launch.agentId.slice(0, 8)}
        </span>
      )}
    </div>
  );
}

/** A `<bash-input>` tag — the command line of a `!`-prefixed shell escape. */
export function ShellInputBlock({ command }: { command: string }) {
  return (
    <div data-testid="shell-input-block">
      <MachineLabel>shell</MachineLabel>
      <div className="flex items-start gap-1">
        <Terminal className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
        <span className="whitespace-pre-wrap font-mono text-[11px] text-foreground">
          $ {command.trim()}
        </span>
      </div>
    </div>
  );
}

/** A `<bash-stdout>` / `<bash-stderr>` tag from the same shell escape.
 *  Renders nothing when `body` is empty/whitespace-only — an empty stdout
 *  next to a populated stderr contributes no block at all, mirroring the
 *  existing `parsed.output || "—"` idiom (that fallback lives one level up,
 *  in `parseUserMessage`'s `command-output` kind — this tag-level block has
 *  nothing worth showing for an empty body, so it simply omits itself). */
export function ShellOutputBlock({
  kind,
  body,
}: {
  kind: "stdout" | "stderr";
  body: string;
}) {
  const trimmed = body.trim();
  if (!trimmed) return null;
  const isError = kind === "stderr";
  return (
    <div data-testid="shell-output-block" data-kind={kind}>
      <MachineLabel>{isError ? "shell error" : "shell output"}</MachineLabel>
      <div
        className={cn(
          "whitespace-pre-wrap font-mono text-[11px]",
          isError ? "text-danger" : "text-muted-foreground",
        )}
      >
        {trimmed}
      </div>
    </div>
  );
}

/** An `<agent_instructions_defined_by_the_user>` tag — the preamble
 *  `composeLaunchPrompt` (`shared/agent-profile.ts`) injects ahead of a
 *  task's first-run prompt when it was launched from a saved agent profile
 *  (plan `agent-profiles.md` D3/D11). Collapsed by default: the text after
 *  the closing tag ("Your task:" + the actual prompt) renders as ordinary
 *  user text via the normal segment flow right below this block, same as
 *  any other tag — this component only owns the instructions body itself.
 *  The brief in front of an orchestrator's first message looks the same. */
export function AgentInstructionsBlock({ body, brief = false }: { body: string; brief?: boolean }) {
  const [open, setOpen] = useState(false);
  const trimmed = body.trim();
  return (
    <div
      data-testid={brief ? "project-brief-block" : "agent-instructions-block"}
      data-state={open ? "expanded" : "collapsed"}
      className="my-1 rounded-md border border-border bg-muted/30"
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-[9px] font-semibold uppercase tracking-wide text-primary/80 hover:bg-muted/40"
      >
        <ChevronRight
          className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")}
          aria-hidden
        />
        {brief ? "Project brief" : "Agent instructions"}
      </button>
      {open && trimmed && (
        <div className="agetor-md px-2 pb-1.5 pt-0.5">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={USER_MD_COMPONENTS}
            urlTransform={MD_URL_TRANSFORM}
          >
            {trimmed}
          </ReactMarkdown>
        </div>
      )}
    </div>
  );
}

/** What an orchestrator or a task was told by itself: a line for each thing that happened,
 *  and the message as it was sent behind a fold. */
export function ProjectNewsBlock({ body }: { body: string }) {
  return <FoldedLines testId="project-news-block" title="Sent when something happened" lines={newsHeadlines(body)} body={body} />;
}

/** What a comment on a page or a device in the browser is on, with what the agent was told of it behind a fold. The comment follows. */
export function PageCommentBlock({ attrs, body }: { attrs: string; body: string }) {
  const { url, device, what, lines } = readPageComment(attrs, body);
  return <FoldedLines testId="page-comment-block" title={device ? "A comment on a device" : "A comment on a page"} lines={[`On ${what}`, device || shownAddress(url)]} body={lines.join("\n")} />;
}

/** The end of a reply in which an orchestrator asks for its tools
 *  (docs/architecture/crew-lead.md#without-the-tools): their names, and what it
 *  wrote behind a fold. */
export function ToolRequestBlock({ calls, body }: { calls: readonly ToolBlockCall[] | null; body: string }) {
  let line = "Its tools did not load";
  if (calls === null) line = "Asked for tools in a way that can't be read";
  else if (calls.length > 0) line = `Asked for ${[...new Set(calls.map((c) => c.tool))].join(", ")}`;
  return <FoldedLines testId="tool-request-block" title="What the orchestrator wrote" lines={[line]} body={body} />;
}

function FoldedLines({ testId, title, lines, body }: { testId: string; title: string; lines: readonly string[]; body: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid={testId} data-state={open ? "expanded" : "collapsed"} className="my-1 rounded-md border border-border bg-muted/30">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title={title}
        className="flex w-full items-start gap-1.5 px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted/40"
      >
        <ChevronRight className={cn("mt-0.5 size-3 shrink-0 transition-transform", open && "rotate-90")} aria-hidden />
        <span className="flex min-w-0 flex-col gap-0.5">
          {lines.map((line, i) => <span key={i} className="[overflow-wrap:anywhere]">{line}</span>)}
        </span>
      </button>
      {open && <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words border-t border-border px-2 py-1.5 font-mono text-2xs text-muted-foreground">{body.trim()}</pre>}
    </div>
  );
}

/** Fallback rendering for any tag not otherwise recognized above — including
 *  a `forked-skill-launch` whose body fails to parse as valid JSON. Shows
 *  the raw (lowercase) tag name as a mono pill, any attributes muted beside
 *  it, and the body as: pretty-printed JSON when it parses as an
 *  object/array, a recursive `MessageSegments` pass when nested tags might be
 *  present and the recursion depth budget isn't exhausted, or plain markdown
 *  otherwise. An empty/whitespace-only body renders no body at all — just
 *  the header. */
export function GenericTagBlock({
  segment,
  depth,
}: {
  segment: TagSegment;
  depth: number;
}) {
  const isEmpty = segment.body.trim() === "";
  // Both parses run in the render body, but only ever need to redo the work
  // when the underlying tag body changes — not on every re-render (e.g. a
  // sibling's Show more/less toggle). Hooks are called unconditionally
  // (both memos compute regardless of `isEmpty`/`jsonValue`) and only the
  // JSX below branches on their results.
  const jsonValue = useMemo(
    () => (isEmpty ? undefined : tryParseJsonBody(segment.body)),
    [isEmpty, segment.body],
  );
  const nestedSegments = useMemo(
    () => parseMessageSegments(segment.body),
    [segment.body],
  );

  return (
    <div
      data-testid="user-tag-block"
      data-tag={segment.name}
      className="my-1 rounded-md border border-border bg-muted/30 px-2 py-1"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="rounded border border-border bg-background/60 px-1 font-mono text-[10px] text-muted-foreground">
          {segment.name}
        </span>
        {segment.attrs && (
          <span className="font-mono text-[10px] text-muted-foreground/70">
            {segment.attrs}
          </span>
        )}
      </div>
      {!isEmpty && (
        <div className="mt-1">
          {jsonValue !== undefined ? (
            <pre className="whitespace-pre-wrap font-mono text-[11px] text-muted-foreground">
              {JSON.stringify(jsonValue, null, 2)}
            </pre>
          ) : depth < 3 ? (
            <MessageSegments segments={nestedSegments} depth={depth + 1} />
          ) : (
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={USER_MD_COMPONENTS}
              urlTransform={MD_URL_TRANSFORM}
            >
              {segment.body.trim()}
            </ReactMarkdown>
          )}
        </div>
      )}
    </div>
  );
}

/** True for a `bash-stdout`/`bash-stderr` segment whose body is empty or
 *  whitespace-only — the two cases `ShellOutputBlock` itself renders as
 *  `null`. Every other segment kind always renders something (a text
 *  segment is never blank per `parseMessageSegments`; every other tag
 *  renders at least its name pill via `GenericTagBlock`, or a card). */
function rendersNothing(seg: MessageSegment): boolean {
  return (
    seg.kind === "tag" &&
    (seg.name === "bash-stdout" || seg.name === "bash-stderr") &&
    seg.body.trim() === ""
  );
}

/**
 * Dispatch a full `MessageSegment[]` — the output of `parseMessageSegments`
 * — into a vertical stack of rendered blocks: text segments as markdown,
 * known machine tags via their dedicated renderer, everything else via
 * `GenericTagBlock`. `depth` bounds `GenericTagBlock`'s recursion into
 * nested tags (see `parseMessageSegments`'s own same-name-nesting handling
 * for why a tag's body can itself contain tags); callers rendering a
 * top-level message omit it (defaults to 0). Keys are index-based — segments
 * are derived fresh from one immutable string on every parse, so there's no
 * stable identity to key on and no reordering to worry about.
 *
 * A silent `!`-shell-escape parses to `<bash-stdout></bash-stdout><bash-stderr>
 * </bash-stderr>` — two segments that each render as `null` (see
 * `ShellOutputBlock`) — which would otherwise leave a bordered, blank "you"
 * bubble with no label at all. `visibleSegments` drops those dead segments
 * up front so that case can be detected: when the input carried at least one
 * segment but nothing is left to render, fall back to a labeled "—" block,
 * mirroring `userMessageLines`'s `cmd› —` guard (shared/user-message.ts).
 *
 * The container itself is `.agetor-md` (see index.css) so a text segment's
 * markdown gets the same heading/paragraph rhythm as everywhere else the
 * class is used — a plain `flex flex-col gap-1` here would collapse that
 * spacing to a uniform 0.25rem gap and keep a leading heading's `margin-top`.
 */
export function MessageSegments({
  segments,
  depth = 0,
}: {
  segments: MessageSegment[];
  depth?: number;
}) {
  const visibleSegments = segments.filter((seg) => !rendersNothing(seg));

  if (segments.length > 0 && visibleSegments.length === 0) {
    return (
      <div data-testid="message-segments">
        <MachineLabel>shell output</MachineLabel>
        <CommandOutputBody output="" />
      </div>
    );
  }

  return (
    <div data-testid="message-segments" className="agetor-md">
      {visibleSegments.map((seg, i) => {
        if (seg.kind === "text") {
          // Renders exactly the user-markdown body it always did, except
          // that on a pipeline step's prompt bubble each inlined
          // untrusted-handoff span becomes a handoff card
          // (`docs/plans/formatted-handoff.md` D1b). No `pathRoots`: the
          // caller already folded paths in these segments, leaving the
          // handoff spans verbatim (`mapTextOutsideHandoffSpans`).
          return <UserHandoffMarkdown key={i} text={seg.text} />;
        }

        if (seg.name === "local-command-stdout") {
          return (
            <div key={i}>
              <MachineLabel>command output</MachineLabel>
              <CommandOutputBody output={stripAnsiSgr(seg.body).trim()} />
            </div>
          );
        }

        if (seg.name === "forked-skill-launch") {
          const launch = parseForkedSkillLaunch(seg.body);
          return launch ? (
            <ForkedSkillCard key={i} launch={launch} />
          ) : (
            <GenericTagBlock key={i} segment={seg} depth={depth} />
          );
        }

        if (seg.name === "bash-input") {
          return <ShellInputBlock key={i} command={seg.body} />;
        }

        if (seg.name === "bash-stdout") {
          return <ShellOutputBlock key={i} kind="stdout" body={seg.body} />;
        }

        if (seg.name === "bash-stderr") {
          return <ShellOutputBlock key={i} kind="stderr" body={seg.body} />;
        }

        if (seg.name === AGENT_INSTRUCTIONS_TAG) {
          return <AgentInstructionsBlock key={i} body={seg.body} />;
        }

        if (seg.name === PROJECT_BRIEF_TAG) {
          return <AgentInstructionsBlock key={i} body={seg.body} brief />;
        }

        if (seg.name === PAGE_COMMENT_TAG) {
          return <PageCommentBlock key={i} attrs={seg.attrs} body={seg.body} />;
        }

        return <GenericTagBlock key={i} segment={seg} depth={depth} />;
      })}
    </div>
  );
}

/** True when `segments` carries any user-authored text — i.e. it's NOT the
 *  case that every segment is a machine-emitted tag. Drives `UserMessageBlock`'s
 *  header: a purely machine-emitted message (e.g. the forked-skill-launch
 *  fixture) shows no "you" label at all, since every block it renders
 *  already carries its own label. */
export function hasAuthoredContent(segments: MessageSegment[]): boolean {
  return !isMachineEmittedMessage(segments);
}
