// The run panel's entry points to the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.15): which tasks
// have them, which messages open the manager instead of being sent, and the link card's actions. That the box is emptied and
// nothing is sent or saved is in e2e/run-panel-header.spec.ts.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MANAGER_SLASH_COMMANDS } from "../../../shared/claude-ext.ts";
import { CLAUDE_LINK_LABEL_CONTINUE, CLAUDE_LINK_LABEL_DECLINE } from "../../../shared/tmux-choice-class.ts";
import type { AvailableCommand } from "../../../shared/types.ts";
import { BacklogTray, TmuxPromptCard, claudeExtensionsOf, composerEnterAction, managerSlashOf, withManagerCommands } from "./RunPanel.tsx";

const harnesses = [{ id: "claude-code", kind: "claude-code" as const }, { id: "work", kind: "claude-code" as const }, { id: "codex", kind: "codex" as const }];

describe("claudeExtensionsOf", () => {
  test("Claude tasks of every account, and no other kind", () => {
    expect(claudeExtensionsOf({ agent: "claude-code", pipelineId: null }, harnesses)).toBe("yes");
    expect(claudeExtensionsOf({ agent: "work", pipelineId: null }, harnesses)).toBe("yes");
    expect(claudeExtensionsOf({ agent: "codex", pipelineId: null }, harnesses)).toBe("no");
  });

  test("a deleted account is not taken for Claude, although its kind falls back to it", () => {
    expect(claudeExtensionsOf({ agent: "gone", pipelineId: null }, harnesses)).toBe("no");
  });

  test("before the list is loaded the built-in accounts are known, and any other one is not", () => {
    expect(claudeExtensionsOf({ agent: "claude-code", pipelineId: null }, [])).toBe("yes");
    expect(claudeExtensionsOf({ agent: "codex", pipelineId: null }, [])).toBe("no");
    expect(claudeExtensionsOf({ agent: "work", pipelineId: null }, [])).toBe("loading");
  });

  test("a pipeline parent runs no agent", () => {
    expect(claudeExtensionsOf({ agent: "claude-code", pipelineId: "p1" }, harnesses)).toBe("no");
    expect(claudeExtensionsOf({ agent: "work", pipelineId: "p1" }, [])).toBe("no");
  });
});

describe("managerSlashOf", () => {
  test("a bare manager command of a Claude task, with what it asks for", () => {
    expect(managerSlashOf("yes", " /mcp ", [])).toEqual({ tab: "servers" });
    expect(managerSlashOf("yes", "/reload-plugins", [])).toEqual({ tab: "plugins", intent: "reload" });
  });

  test("another agent's task sends the text", () => {
    expect(managerSlashOf("no", "/mcp", [])).toBeNull();
  });

  test("while the account is not known a manager command waits, and only that", () => {
    const image = { path: "/tmp/a.png", isDirectory: false };
    expect(managerSlashOf("loading", "/mcp", [])).toBe("wait");
    expect(managerSlashOf("loading", "/mcp", [image])).toBeNull();
    expect(managerSlashOf("loading", "fix the build", [])).toBeNull();
  });

  test("a message with a file, or with more than the command, is a message", () => {
    expect(managerSlashOf("yes", "/mcp", [{ path: "/tmp/a.png", isDirectory: false }])).toBeNull();
    expect(managerSlashOf("yes", "/mcp\nand then fix the build", [])).toBeNull();
    expect(managerSlashOf("yes", "what does /mcp do", [])).toBeNull();
    expect(managerSlashOf("yes", "/code-review", [])).toBeNull();
  });
});

describe("composerEnterAction", () => {
  const s = { manager: null, canSend: true, modalPending: false, archived: false };
  test("a manager command goes first: before the first run, with a card open, and on an archived task", () => {
    for (const over of [{}, { canSend: false }, { modalPending: true }, { canSend: false, archived: true }]) {
      expect(composerEnterAction({ ...s, ...over, manager: { tab: "servers" } })).toBe("manager");
      // Not sent to an agent, and not saved either, until it is known whose it is.
      expect(composerEnterAction({ ...s, ...over, manager: "wait" })).toBe("wait");
    }
  });

  test("any other text is sent, or saved where it cannot be sent", () => {
    expect(composerEnterAction(s)).toBe("send");
    expect(composerEnterAction({ ...s, canSend: false })).toBe("save");
    expect(composerEnterAction({ ...s, modalPending: true })).toBe("save");
    expect(composerEnterAction({ ...s, canSend: false, archived: true })).toBe("nothing");
  });
});

describe("withManagerCommands", () => {
  test("offers every manager command once, and keeps the agent's own", () => {
    const own: AvailableCommand[] = [
      { name: "/review", description: "Review", source: "builtin", kind: "command" },
      { name: "/mcp", description: "Another one", source: "project", kind: "command" },
    ];
    const names = withManagerCommands(own).map((c) => c.name);
    expect(names).toEqual([...MANAGER_SLASH_COMMANDS.map((c) => c.name), "/review"]);
    // Each row really opens the manager: none of them may go to Claude.
    for (const c of MANAGER_SLASH_COMMANDS) expect(managerSlashOf("yes", `${c.name} `, [])).not.toBeNull();
  });
});

describe("the link card", () => {
  const card = (paneText: string, labels: string[]) =>
    renderToStaticMarkup(
      <TmuxPromptCard
        req={{ id: "i1", kind: "tmux_prompt", taskId: "t1", createdAt: 1, paneText, choices: labels.map((label, i) => ({ key: String(i + 1), label })) } as Parameters<typeof TmuxPromptCard>[0]["req"]}
        onResolved={() => {}}
      />,
    );

  test("an MCP server's link can be opened and copied, beside the card's own answers", () => {
    const html = card("docs asks you to open a link\nhttps://auth.example.com/go", [CLAUDE_LINK_LABEL_CONTINUE, CLAUDE_LINK_LABEL_DECLINE]);
    expect(html).toContain('data-testid="claude-link-open"');
    expect(html).toContain('data-testid="claude-link-copy"');
    expect(html).toContain(CLAUDE_LINK_LABEL_CONTINUE);
  });

  test("an ordinary permission card that ends in an address gets neither", () => {
    expect(card("Fetch this?\nhttps://example.com", ["Yes", "No"])).not.toContain("claude-link-");
  });
});

describe("a saved manager command", () => {
  const item = (id: string, text: string) => ({ id, text, references: [], createdAt: 1 }) as unknown as Parameters<typeof BacklogTray>[0]["items"][number];
  const tray = (over: Partial<Parameters<typeof BacklogTray>[0]> = {}) =>
    renderToStaticMarkup(
      <BacklogTray
        items={[item("a", "/mcp"), item("b", "fix the build")]}
        canSend={false}
        busy={false}
        readOnly={false}
        startingFolder="/repos/shop"
        opensManager={(m) => managerSlashOf("yes", m.text, m.references) !== null}
        onSend={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onMove={() => {}}
        {...over}
      />,
    );
  const button = (html: string, label: string) => new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`).exec(html)?.[0];

  test("opens the manager also where nothing can be sent; another message still waits for a session", () => {
    const html = tray();
    const open = button(html, "Open the extensions manager");
    expect(open).toBeDefined();
    expect(open).not.toContain("disabled=");
    expect(button(html, "Send now")).toContain("disabled=");
  });

  test("waits for a change that is under way, and is only shown on an archived task", () => {
    expect(button(tray({ busy: true }), "Open the extensions manager")).toContain("disabled=");
    expect(button(tray({ readOnly: true }), "Open the extensions manager")).toBeUndefined();
  });
});
