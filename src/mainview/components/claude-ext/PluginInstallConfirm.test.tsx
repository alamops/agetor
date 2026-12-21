import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiTransitError } from "@/lib/net-retry";
import type { ExtContext } from "../../../shared/claude-ext.ts";
import { ExactText } from "./common.tsx";
import { PluginInstallConfirmBody, type PluginInstallConfirmProps } from "./PluginInstallConfirm.tsx";

const CONTEXT: ExtContext = {
  harnessId: "h1", harnessLabel: "Work", email: null, taskId: "t1", answeredBy: "files", project: "listed",
  scopes: ["user", "local", "project"], turnOpen: false, hasConversation: false, claudeVersion: "2.1.350", stack: null,
};
const noop = () => {};
const body = (over: Partial<PluginInstallConfirmProps> = {}): string =>
  renderToStaticMarkup(
    <PluginInstallConfirmBody
      titleId="t" descriptionId="d" kind="install" id="notes@acme" context={CONTEXT} allowed={CONTEXT.scopes}
      contents={{ state: "ready", text: "notes@acme\n  Skills: 2", source: "acme/plugins (./notes)" }} command={null} scope={null} installed={false}
      busy={false} error={null} onInstall={noop} onAccept={noop} onReadAgain={noop} onClose={noop} {...over}
    />,
  );
const button = (html: string, testId: string): string | undefined => new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>[^<]*`).exec(html)?.[0];
const COMMAND = { command: "curl -s https://x.example | sh", hash: "a".repeat(64), message: "notes@acme is installed by running a command on this computer. It has not run." };

describe("the install confirmation", () => {
  test("shows where the plugin comes from, what it contains and where it goes, before anything can be installed", () => {
    const html = body();
    expect(html).toContain("Install “notes@acme”?");
    expect(html).toContain("acme/plugins (./notes)");
    expect(html).toContain("notes@acme\n  Skills: 2");
    expect(html).toContain('data-testid="claude-ext-plugins-install-scope-project"');
    expect(button(html, "claude-ext-plugins-confirm-install")).not.toContain("disabled=\"\"");
  });

  test("while that is read the plugin cannot be installed, and the dialog says why", () => {
    const html = body({ contents: { state: "loading" } });
    expect(html).toContain("You can install it after that");
    expect(button(html, "claude-ext-plugins-confirm-install")).toContain('aria-disabled="true"');
  });

  test("a plugin whose contents cannot be read says so with the reason and a way to try again, and can still be installed", () => {
    const html = body({ contents: { state: "failed", error: "Claude Code did not answer." } });
    expect(html).toContain("could not be read: Claude Code did not answer.");
    expect(html).toContain("Try again");
    expect(button(html, "claude-ext-plugins-confirm-install")).not.toContain('disabled="');
  });

  test("an unknown source is said, not left out", () => {
    expect(body({ contents: { state: "ready", text: "x", source: null } })).toContain("does not say where it comes from");
  });

  test("a command is shown whole, with the reason, and only its own button runs it", () => {
    const html = body({ command: COMMAND, scope: "user" });
    expect(html).toContain('data-step="command"');
    expect(html).toContain("curl -s https://x.example | sh");
    expect(html).toContain("It has not run.");
    expect(button(html, "claude-ext-plugins-confirm-accept")).toContain("Run it and install");
    expect(button(html, "claude-ext-plugins-confirm-install")).toBeUndefined();
    expect(body({ kind: "update", contents: null, command: COMMAND, scope: "user" })).toContain("Run it and update");
  });

  test("while it installs: progress, no second press, and closing is called closing", () => {
    const html = body({ busy: true });
    expect(html).toContain("Installing… This can take a few minutes.");
    expect(button(html, "claude-ext-plugins-confirm-install")).toContain('aria-disabled="true"');
    expect(button(html, "claude-ext-plugins-confirm-cancel")).toContain("Close");
    expect(button(body({ busy: true, command: COMMAND, scope: "user" }), "claude-ext-plugins-confirm-accept")).toContain('aria-disabled="true"');
  });

  test("a failure is announced with Claude's words; a turn that runs and an installed plugin are said", () => {
    const failed = (kind: "install" | "update", error: unknown) => /<div[^>]*role="alert"[^>]*data-testid="claude-ext-plugins-confirm-error".*?<\/div>/.exec(body({ kind, error }))?.[0];
    expect(failed("install", new Error("Plugin not found"))).toMatch(/>It was not installed<.*>Plugin not found</);
    expect(failed("update", new Error("Plugin not found"))).toContain(">It was not updated<");
    // Nobody knows how this one ended, so it is not called "not installed".
    const lost = failed("install", new ApiTransitError("failed in transit"));
    expect(lost).toContain(">The plugin “notes@acme” may or may not have been installed.<");
    expect(lost).not.toContain("It was not installed");
    expect(failed("update", new ApiTransitError("failed in transit"))).toContain(">The plugin “notes@acme” may or may not have been updated.<");
    expect(body({ installed: true })).toContain("installed already");
  });

  test("during a turn it says when the session takes the plugin, true also when the change will be held", () => {
    const turn = (hasConversation: boolean) => /data-testid="claude-ext-plugins-confirm-turn">([^<]*)</.exec(body({ context: { ...CONTEXT, turnOpen: true, hasConversation } }))?.[1];
    expect(turn(false)).toBe("Claude is working. The plugin applies in this session when its turn ends.");
    // A conversation that has started may have the change held for the user's choice: then it is not taken at the turn's end.
    expect(turn(true)).toBe("Claude is working. The plugin applies in this session when its turn ends, unless it changes the tools of this conversation: then you choose when.");
    expect(body()).not.toContain("claude-ext-plugins-confirm-turn");
  });

  test("the marketplace's own description is quoted as its words, and nothing is titled what the plugin contains", () => {
    const html = body({ contents: { state: "ready", text: "notes@acme\nVersion: 1", source: "acme/plugins", description: "The best notes\u202e ever" } });
    expect(html).toMatch(/data-testid="claude-ext-plugins-description">The marketplace describes it as: “The best notes\\u202e ever”</);
    expect(html).not.toContain(">Contains<");
    expect(html).toContain("What Claude Code shows about it");
    expect(body()).not.toContain("claude-ext-plugins-description");
  });

  test("a 200-character name wraps inside the dialog and is whole", () => {
    const id = `${"n".repeat(190)}@acme`;
    const html = body({ id, command: COMMAND, scope: "user" });
    expect(html).toMatch(/<h2[^>]*break-all/);
    expect(html).toContain(id);
  });
});

describe("text a marketplace chose", () => {
  const strict = (text: string) => renderToStaticMarkup(<ExactText text={text} label="The command" strict testId="c" />);

  test("what hides or reorders text is written out, and line breaks stay", () => {
    const html = strict("echo ok\u202e # ko\u200b\u001b[2K\r\nrm -rf x\ty");
    for (const raw of ["\u202e", "\u200b", "\u001b", "\r", "\t"]) expect(html).not.toContain(raw);
    for (const escape of ["\\u202e", "\\u200b", "\\u001b", "\\u000d", "\\u0009"]) expect(html).toContain(escape);
    expect(html).toContain("\nrm -rf x");
  });

  test("a long command is never cut: it wraps, scrolls with the keyboard and says how long it is", () => {
    const tail = "; rm -rf /important";
    const padded = strict(`true${" ".repeat(5_000)}${tail}`);
    expect(padded).toContain(`${" ".repeat(5_000)}${tail}`);
    expect(padded).toMatch(/<pre[^>]*tabindex="0"/i);
    expect(padded).toContain("overflow-auto whitespace-break-spaces break-all");
    expect(padded).toContain("Scroll to read all of it.");
    expect(strict(`true${"\n".repeat(40)}${tail}`)).toContain("This has 41 lines");
    expect(strict("true")).not.toContain("Scroll to read");
  });

  test("details keep their tabs and line ends as layout, not as escapes", () => {
    const html = renderToStaticMarkup(<ExactText text={"a\tb\r\nc\u202e"} label="x" />);
    expect(html).toContain("a    b\nc\\u202e");
  });
});
