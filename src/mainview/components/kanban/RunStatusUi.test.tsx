// The run panel's new surfaces for the agent host (docs/plans/agent-host-claude-sdk.md T63): the trust card, the
// queue with its uncertain rows, the background-commands list, the run notes with the Sign in action, and a tab's Stop
// button. Rendered to static markup like the other component tests here (no DOM harness); the click-through lives in e2e.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PendingTmuxPrompt } from "@/lib/api";
import { queueRows } from "@/lib/queue-view";
import { backgroundCommandRows } from "@/lib/background-commands";
import { trustCardView, CLAUDE_TRUST_CARD_TITLE } from "@/lib/trust-card";
import { LEGACY_RUN_NOTE } from "@/lib/run-notes";
import { CLAUDE_SIGN_IN_STATUS_PREFIX, type QueuedInputView, type Run, type Subagent } from "../../../shared/types.ts";
import { TrustCard } from "./TrustCard.tsx";
import { QueuedMessagesView } from "./QueuedMessages.tsx";
import { BackgroundCommandsView } from "./BackgroundCommands.tsx";
import { RunNotes, SignInNotice } from "./RunNotes.tsx";
import { SubagentStopButton } from "./SubagentStopButton.tsx";
import { SubagentTabItem } from "./RunPanel.tsx";

const noop = async () => {};

describe("TrustCard", () => {
  const req: PendingTmuxPrompt = {
    kind: "tmux_prompt", id: "c1", taskId: "t1", runId: "r1", fingerprint: "trust:r1", createdAt: 1,
    paneText: `${CLAUDE_TRUST_CARD_TITLE}\n  /work/api\n  /work/web`,
    choices: [{ key: "1", label: "Trust" }, { key: "2", label: "Don't trust" }],
  };
  const markup = renderToStaticMarkup(<TrustCard req={req} view={trustCardView(req)!} onResolved={() => {}} />);

  test("lists every repository and offers Trust and Don't trust as real buttons", () => {
    expect(markup).toContain('data-testid="trust-card"');
    expect(markup.match(/data-testid="trust-card-path"/g)).toHaveLength(2);
    expect(markup).toContain("/work/api");
    expect(markup).toContain("/work/web");
    expect(markup).toMatch(/<button[^>]*data-testid="trust-card-trust"[^>]*>Trust<\/button>/);
    expect(markup).toMatch(/<button[^>]*data-testid="trust-card-dont-trust"[^>]*>Don&#x27;t trust<\/button>/);
  });
});

describe("QueuedMessagesView", () => {
  const q = (id: string, pos: number, over: Partial<QueuedInputView> = {}): QueuedInputView => ({
    id, pos, state: "queued", source: "turn", text: `message ${id}`, hidden: false, echoedRunId: null, createdAt: 1, ...over,
  });
  const html = (queue: QueuedInputView[], reconnecting = false) =>
    renderToStaticMarkup(
      <QueuedMessagesView rows={queueRows(queue, { reconnecting })} onMove={noop} onRemove={noop} onSendAgain={noop} />,
    );

  test("nothing renders for an empty queue", () => {
    expect(html([])).toBe("");
  });

  test("an uncertain message says it may not have been delivered, with Send again and Dismiss", () => {
    const markup = html([q("u", 0, { state: "uncertain" })]);
    expect(markup).toContain("May not have been delivered");
    expect(markup).toMatch(/data-testid="queued-message-send-again"[^>]*>.*Send again/);
    expect(markup).toMatch(/aria-label="Dismiss message"[^>]*data-testid="queued-message-remove"[^>]*>.*Dismiss/);
    expect(markup).not.toContain("queued-message-up");
  });

  test("waiting rows get reorder and Remove; the first has no Up, the last no Down", () => {
    const markup = html([q("a", 0), q("b", 1)]);
    expect(markup.match(/data-testid="queued-message-up"/g)).toHaveLength(1);
    expect(markup.match(/data-testid="queued-message-down"/g)).toHaveLength(1);
    expect(markup.match(/data-testid="queued-message-remove"/g)).toHaveLength(2);
    expect(markup).not.toContain("send-again");
  });

  test("a reconnecting host marks the held rows", () => {
    expect(html([q("a", 0)], true)).toContain("Waiting for the agent host to reconnect");
  });

  test("a message is shown as text, never as markup", () => {
    const markup = html([q("a", 0, { text: "<img src=x onerror=alert(1)>" })]);
    expect(markup).not.toContain("<img");
    expect(markup).toContain("&lt;img");
  });
});

describe("BackgroundCommandsView", () => {
  test("each running command has its own Stop button named after it", () => {
    const rows = backgroundCommandRows({
      tasks: [{ id: "b1", type: "local_bash", description: "npm run dev", ambient: false }, { id: "b2", type: "local_bash", description: "tail -f log", ambient: false }],
      wakeups: 0,
    });
    const markup = renderToStaticMarkup(<BackgroundCommandsView taskId="t1" rows={rows} />);
    expect(markup).toContain("Background commands");
    expect(markup).toContain('aria-label="Stop command: npm run dev"');
    expect(markup).toContain('aria-label="Stop command: tail -f log"');
    expect(markup.match(/data-testid="background-command-stop"/g)).toHaveLength(2);
  });

  test("no commands renders nothing", () => {
    expect(renderToStaticMarkup(<BackgroundCommandsView taskId="t1" rows={[]} />)).toBe("");
  });
});

describe("RunNotes", () => {
  const run = (over: Partial<Run> = {}): Run => ({ id: "r1", taskId: "t1", agent: "claude-code", status: "running", startedAt: 1, endedAt: null, exitCode: null, ...over }) as Run;
  const ev = (stream: "status" | "assistant", data: string) => ({ runId: "r1", stream, data }) as const;

  test("a run that started before the update carries the spec's note", () => {
    const markup = renderToStaticMarkup(<RunNotes runs={[run({ legacyNote: LEGACY_RUN_NOTE })]} events={[]} />);
    expect(markup).toContain("Started before the update. If it looks stuck, press Stop; your next message continues it.");
  });

  test("a reconnecting run says so", () => {
    const markup = renderToStaticMarkup(<RunNotes runs={[run()]} events={[ev("status", "reconnecting to the agent host")]} />);
    expect(markup).toContain('data-testid="run-reconnecting"');
  });

  test("the sign-in status becomes a Sign in button with Claude's words as text", () => {
    const data = `${CLAUDE_SIGN_IN_STATUS_PREFIX}${JSON.stringify({ state: "required", message: "Please run /login <b>now</b>" })}`;
    const markup = renderToStaticMarkup(<RunNotes runs={[run({ status: "failed" })]} events={[ev("status", data)]} />);
    expect(markup).toMatch(/<button[^>]*data-testid="run-sign-in-button"[^>]*>Sign in<\/button>/);
    expect(markup).toContain("Please run /login &lt;b&gt;now&lt;/b&gt;");
  });

  test("nothing to say renders nothing", () => {
    expect(renderToStaticMarkup(<RunNotes runs={[run()]} events={[ev("assistant", "hi")]} />)).toBe("");
    expect(renderToStaticMarkup(<SignInNotice harnessId="h" message="m" />)).toContain("Sign in");
  });
});

describe("a tab's Stop button", () => {
  const sub = (over: Partial<Subagent> = {}): Subagent => ({
    id: "a1", taskId: "t1", runId: "r1", parentKind: "subagent", agentType: "Explore", description: "scan",
    spawnDepth: 1, sourcePath: "", status: "running", startedAt: 1, endedAt: null, ...over,
  });
  const stop = (s: Subagent) => renderToStaticMarkup(<SubagentStopButton taskId="t1" subagent={s} />);

  test("a running Claude subagent has a labelled Stop button", () => {
    expect(stop(sub())).toMatch(/<button[^>]*aria-label="Stop Explore: scan"/);
  });

  test("none for Copilot or Antigravity subagents, or a finished one", () => {
    expect(stop(sub({ parentKind: "copilot_subagent" }))).toBe("");
    expect(stop(sub({ parentKind: "antigravity_subagent" }))).toBe("");
    expect(stop(sub({ status: "completed" }))).toBe("");
  });

  test("the button is a sibling of the tab button, never inside it", () => {
    const markup = renderToStaticMarkup(<SubagentTabItem s={sub()} selected={false} onSelect={() => {}} taskId="t1" />);
    const tab = markup.match(/<button[^>]*role="tab"[\s\S]*?<\/button>/)![0];
    expect(tab).not.toContain("subagent-stop");
    expect(markup).toContain('data-testid="subagent-stop"');
  });
});
