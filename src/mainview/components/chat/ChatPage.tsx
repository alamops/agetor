import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Bot, MessageSquarePlus, Settings2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { relativeTime } from "@/lib/tasks-table";
import { appendDictation } from "@/lib/dictation";
import { DictationButton } from "@/components/ui/dictation-button";
import type { Task } from "../../../shared/types.ts";

/** CSS variables the Chat page's slot publishes on `<html>` for the run panel's
 *  page layout (RunPanel `layout="page"`). */
export const HOME_CHAT_SLOT_VARS = ["--home-chat-top", "--home-chat-left", "--home-chat-width", "--home-chat-height"] as const;

const SUGGESTIONS = [
  "Create a task in one of my projects to fix a bug",
  "Build a workflow that plans, implements and reviews a change",
  "Create an agent that reviews pull requests",
  "What is running right now?",
];

export interface HomeAgentSummary {
  name: string;
  harnessLabel: string;
  model: string;
}

/**
 * The Chat page (docs/architecture/home-page.md): a ChatGPT-style chat with
 * the general agent. The left column lists Home chats; with none open, a
 * centered composer starts a new one. An open chat's conversation is the
 * app's one RunPanel instance in its page layout, placed over this page's
 * slot (the CSS variables above), so Home never opens a second event stream.
 */
export function ChatPage({
  chats,
  selectedChatId,
  agent,
  agentError,
  sending,
  onSend,
  onSelectChat,
  onNewChat,
  onOpenAgentSettings,
}: {
  chats: readonly Task[];
  selectedChatId: string | null;
  agent: HomeAgentSummary | null;
  agentError: string | null;
  sending: boolean;
  onSend: (text: string) => Promise<boolean>;
  onSelectChat: (chat: Task) => void;
  onNewChat: () => void;
  onOpenAgentSettings: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  return (
    <div className="flex min-h-0 flex-1" data-testid="chat-page">
      <aside className="flex w-64 shrink-0 flex-col border-r border-border/60" aria-label="Chats">
        <div className="p-3">
          <Button
            variant="outline"
            className="w-full justify-start"
            onClick={onNewChat}
            data-testid="chat-new"
          >
            <MessageSquarePlus className="size-4" aria-hidden />
            New chat
          </Button>
        </div>
        <div className="px-3 pb-1 text-3xs font-medium uppercase tracking-wide text-muted-foreground">Chats</div>
        <ul className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" data-testid="chat-list">
          {chats.length === 0 && <li className="px-2 py-1 text-xs text-muted-foreground">No chats yet.</li>}
          {chats.map((c) => {
            const active = c.id === selectedChatId;
            return (
              <li key={c.id}>
                <button
                  type="button"
                  data-testid="chat-item"
                  data-task-id={c.id}
                  aria-current={active ? "true" : undefined}
                  onClick={() => onSelectChat(c)}
                  className={cn(
                    "flex w-full flex-col rounded-md px-2 py-1.5 text-left transition-colors",
                    active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                  )}
                >
                  <span className="flex items-center gap-1.5 truncate text-sm">
                    {c.column === "running" && <span className="size-1.5 shrink-0 rounded-full bg-success" aria-label="Running" />}
                    {c.unread && c.column !== "running" && <span className="size-1.5 shrink-0 rounded-full bg-info" aria-label="Unread" />}
                    <span className="truncate">{c.title}</span>
                  </span>
                  <span className="text-3xs text-muted-foreground">{relativeTime(c.updatedAt, now)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>
      {selectedChatId ? (
        <ChatSlot />
      ) : (
        <Landing
          agent={agent}
          agentError={agentError}
          sending={sending}
          onSend={onSend}
          onOpenAgentSettings={onOpenAgentSettings}
        />
      )}
    </div>
  );
}

/** The area an open chat fills. Publishes its box as CSS variables so the
 *  run panel (rendered outside `<main>`) can sit exactly over it. */
function ChatSlot() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const publish = () => {
      const r = el.getBoundingClientRect();
      root.style.setProperty("--home-chat-top", `${r.top}px`);
      root.style.setProperty("--home-chat-left", `${r.left}px`);
      root.style.setProperty("--home-chat-width", `${r.width}px`);
      root.style.setProperty("--home-chat-height", `${r.height}px`);
    };
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    // A banner appearing above moves the slot without resizing it.
    ro.observe(document.body);
    window.addEventListener("resize", publish);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", publish);
      for (const v of HOME_CHAT_SLOT_VARS) root.style.removeProperty(v);
    };
  }, []);
  return <div ref={ref} className="min-h-0 min-w-0 flex-1" data-testid="chat-slot" />;
}

function Landing({
  agent,
  agentError,
  sending,
  onSend,
  onOpenAgentSettings,
}: {
  agent: HomeAgentSummary | null;
  agentError: string | null;
  sending: boolean;
  onSend: (text: string) => Promise<boolean>;
  onOpenAgentSettings: () => void;
}) {
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  // Grow with the text up to a cap, like a chat box.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  const canSend = text.trim().length > 0 && !sending && agent !== null;
  const send = async () => {
    if (!canSend) return;
    if (await onSend(text.trim())) setText("");
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-10">
      <div className="w-full max-w-2xl">
        <h1 className="mb-2 text-center text-2xl font-semibold tracking-tight">What should we work on?</h1>
        <p className="mb-6 text-center text-sm text-muted-foreground">
          Your general agent can create and run tasks, workflows and agents for you.
        </p>
        <div className="rounded-2xl border border-border bg-card p-3 shadow-sm focus-within:ring-1 focus-within:ring-ring">
          <textarea
            ref={inputRef}
            value={text}
            rows={2}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder="Ask your general agent…"
            aria-label="Message the general agent"
            data-testid="chat-composer"
            className="w-full resize-none bg-transparent px-1 text-sm outline-none placeholder:text-muted-foreground"
          />
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={onOpenAgentSettings}
              data-testid="chat-agent-chip"
              title="Choose the general agent in Settings"
              className="inline-flex items-center gap-1.5 rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <Bot className="size-3.5" aria-hidden />
              {agent ? (
                <>
                  <span className="font-medium text-foreground">{agent.name}</span>
                  <span>· {agent.harnessLabel}</span>
                </>
              ) : (
                <span>{agentError ? "Agent unavailable" : "Loading agent…"}</span>
              )}
              <Settings2 className="size-3" aria-hidden />
            </button>
            <span className="ml-auto text-3xs text-muted-foreground">Enter to send · Shift+Enter for a new line</span>
            <DictationButton
              testId="chat-dictation"
              disabled={sending}
              onText={(t) => setText((prev) => appendDictation(prev, t))}
            />
            <Button
              size="icon"
              className="size-8 rounded-full"
              disabled={!canSend}
              onClick={() => void send()}
              aria-label="Send"
              data-testid="chat-send"
            >
              <ArrowUp className="size-4" aria-hidden />
            </Button>
          </div>
        </div>
        {agentError && (
          <p className="mt-2 text-center text-xs text-danger" role="alert" data-testid="chat-agent-error">
            {agentError}
          </p>
        )}
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          {SUGGESTIONS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => {
                setText(s);
                inputRef.current?.focus();
              }}
              className="rounded-full border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            >
              {s}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
