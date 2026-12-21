// Earlier `/mcp`-family messages of a Claude task: which turns get an "Open" action, and that it only opens the manager.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { __forTest, getClaudeExtState } from "../../lib/claude-ext-store.ts";
import { OpenManagerButton, managerCommandLines, slashCommandWord } from "./MessageSegments.tsx";
import { UserMessageBlock } from "./RunPanel.tsx";

const user = (data: string) => ({ stream: "user", data });
const xml = (name: string, args = "") => user(`<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`);
const output = (text: string) => user(`<local-command-stdout>${text}</local-command-stdout>`);

beforeEach(() => __forTest.reset());
afterEach(() => __forTest.reset());

describe("managerCommandLines", () => {
  test("the command, typed or expanded by Claude, and the output after it", () => {
    const lines = managerCommandLines([user("/mcp"), output("/mcp isn't available in this environment."), xml("plugin", "install a@b"), output("No.")]);
    expect([...lines]).toEqual([[0, "/mcp"], [1, "/mcp"], [2, "/plugin install a@b"], [3, "/plugin install a@b"]]);
  });

  test("what comes between a command and its output and is not the user's does not part them", () => {
    expect([...managerCommandLines([user("/hooks"), { stream: "status", data: "x" }, output("done")]).keys()]).toEqual([0, 2]);
  });

  test("other commands, their outputs and ordinary messages get nothing", () => {
    const lines = managerCommandLines([user("/model opus"), output("Set model"), user("tell me about /mcp"), output("free"), { stream: "assistant", data: "/mcp" }]);
    expect(lines.size).toBe(0);
  });

  test("an output belongs to the last command only", () => {
    expect([...managerCommandLines([user("/mcp"), user("thanks"), output("Set model")]).keys()]).toEqual([0]);
    expect([...managerCommandLines([user("/mcp"), output("one"), output("two")]).keys()]).toEqual([0, 1]);
  });

  test("an output whose command is out of view is recognized by the command it names", () => {
    expect([...managerCommandLines([output("/skills isn’t available in this environment.")])]).toEqual([[0, "/skills"]]);
    expect(managerCommandLines([output("/model isn't available")]).size).toBe(0);
  });

  test("a sentence that starts with a command was a message, and what answered it gets nothing either", () => {
    expect(managerCommandLines([user("/login keeps failing, can you look at why?"), output("/login isn't available in this environment.")]).size).toBe(0);
    expect(managerCommandLines([xml("mcp", "servers will not start since the update"), output("/mcp isn't available in this environment.")]).size).toBe(0);
  });

  test("a command of the person's own with a manager command's name was theirs, and so was its answer", () => {
    const own = new Set(["/mcp"]);
    expect(managerCommandLines([user("/mcp"), output("Listed 3 servers."), xml("mcp", "reconnect docs"), output("/mcp isn't available")], own).size).toBe(0);
    expect([...managerCommandLines([user("/mcp"), user("/hooks"), output("no")], own)]).toEqual([[1, "/hooks"], [2, "/hooks"]]);
    expect(managerCommandLines([output("/mcp isn't available in this environment.")], own).size).toBe(0);
  });

  test("a command that was sent with files was a message", () => {
    expect(managerCommandLines([user("/mcp\n\nReferenced files/folders:\n- /tmp/a.txt")]).size).toBe(0);
  });

  test("a claude.ai connector's name of several words: a known one gets the action, a sentence after claude.ai does not", () => {
    const known = (name: string) => name === "claude.ai Example Drive";
    const turns = [xml("mcp", "reconnect claude.ai Example Drive"), output("/mcp isn't available in this environment."), xml("mcp", "reconnect claude.ai broken")];
    expect([...managerCommandLines(turns, undefined, known)]).toEqual([
      [0, "/mcp reconnect claude.ai Example Drive"],
      [1, "/mcp reconnect claude.ai Example Drive"],
    ]);
    // Any name, as before a list was read: both may be connectors.
    expect([...managerCommandLines(turns, undefined, () => true).keys()]).toEqual([0, 1, 2]);
  });
});

describe("slashCommandWord", () => {
  test("the command ends at any blank, so a tab or two spaces after it do not hide whose it is", () => {
    for (const line of ["/mcp", "/mcp reconnect docs", "/mcp\treconnect docs", "/mcp  reconnect docs", " /mcp\u00a0x"]) expect(slashCommandWord(line)).toBe("/mcp");
  });
});

describe("the Open action", () => {
  test("shows the tab and the row, and asks for nothing", () => {
    const button = OpenManagerButton({ taskId: "t1", command: "/mcp disable docs" });
    (button.props as { onClick: () => void }).onClick();
    expect(getClaudeExtState().open).toEqual({ scope: { task: "t1" }, tab: "servers", intent: { kind: "focus", focus: "docs" } });
    (OpenManagerButton({ taskId: "t1", command: "/reload-plugins" }).props as { onClick: () => void }).onClick();
    expect(getClaudeExtState().open).toEqual({ scope: { task: "t1" }, tab: "plugins", intent: null });
  });

  test("opens a claude.ai connector's row whose name has several words", () => {
    (OpenManagerButton({ taskId: "t1", command: "/mcp reconnect claude.ai Example Drive" }).props as { onClick: () => void }).onClick();
    expect(getClaudeExtState().open).toEqual({ scope: { task: "t1" }, tab: "servers", intent: { kind: "focus", focus: "claude.ai Example Drive" } });
  });

  test("is on the command chip and on the command output, only when the turn is one", () => {
    const html = (text: string, managerCommand?: string) => renderToStaticMarkup(<UserMessageBlock text={text} taskId="t1" managerCommand={managerCommand} />);
    expect(html("/mcp", "/mcp")).toContain('data-testid="open-claude-ext"');
    expect(html(output("no").data, "/mcp")).toContain('data-testid="open-claude-ext"');
    expect(html("/mcp")).not.toContain("open-claude-ext");
    expect(html(output("no").data)).not.toContain("open-claude-ext");
  });
});
