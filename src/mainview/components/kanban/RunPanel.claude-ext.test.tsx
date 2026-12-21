// The run panel's entry points to the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.15): which tasks
// have them, which messages open the manager instead of being sent, and the link card's actions. That the box is emptied and
// nothing is sent or saved is in e2e/run-panel-header.spec.ts.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MANAGER_SLASH_COMMANDS } from "../../../shared/claude-ext.ts";
import { CLAUDE_LINK_LABEL_CONTINUE, CLAUDE_LINK_LABEL_DECLINE } from "../../../shared/tmux-choice-class.ts";
import type { AvailableCommand } from "../../../shared/types.ts";
import {
  BacklogTray,
  TmuxPromptCard,
  capabilitiesTaskOf,
  claudeExtensionsOf,
  composerEnterAction,
  enterManagerSlash,
  holdSlashRouting,
  managerSlashOf,
  ownCommandNames,
  routeManagerSlash,
  shownServerNames,
  withManagerCommands,
} from "./RunPanel.tsx";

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

describe("capabilitiesTaskOf", () => {
  const two = [{ name: "api" }, { name: "web" }] as unknown as NonNullable<Parameters<typeof capabilitiesTaskOf>[0]["repositories"]>;
  test("a Claude task with several repositories is named, also one left with one repository", () => {
    expect(capabilitiesTaskOf({ id: "t1", repositories: two }, "claude-code")).toBe("t1");
    expect(capabilitiesTaskOf({ id: "t1", multiRepo: true, repositories: two.slice(0, 1) }, "claude-code")).toBe("t1");
  });
  test("a task with one repository, and another agent's task with several, are not", () => {
    expect(capabilitiesTaskOf({ id: "t1" }, "claude-code")).toBeNull();
    expect(capabilitiesTaskOf({ id: "t1", multiRepo: false, repositories: two }, "claude-code")).toBeNull();
    expect(capabilitiesTaskOf({ id: "t1", repositories: two }, "codex")).toBeNull();
    expect(capabilitiesTaskOf({ id: "t1", multiRepo: true, repositories: two }, "cursor")).toBeNull();
  });
});

describe("managerSlashOf", () => {
  test("a bare manager command of a Claude task, with what it asks for", () => {
    expect(managerSlashOf("yes", " /mcp ", [], null)).toEqual({ tab: "servers" });
    expect(managerSlashOf("yes", "/reload-plugins", [], null)).toEqual({ tab: "plugins", intent: "reload" });
  });

  test("another agent's task sends the text", () => {
    expect(managerSlashOf("no", "/mcp", [], null)).toBeNull();
  });

  test("while the account is not known a manager command waits, and only that", () => {
    const image = { path: "/tmp/a.png", isDirectory: false };
    expect(managerSlashOf("loading", "/mcp", [], null)).toBe("wait");
    expect(managerSlashOf("loading", "/mcp", [image], null)).toBeNull();
    expect(managerSlashOf("loading", "fix the build", [], null)).toBeNull();
  });

  test("a message with a file, or with more than the command, is a message", () => {
    expect(managerSlashOf("yes", "/mcp", [{ path: "/tmp/a.png", isDirectory: false }], null)).toBeNull();
    expect(managerSlashOf("yes", "/mcp\nand then fix the build", [], null)).toBeNull();
    expect(managerSlashOf("yes", "what does /mcp do", [], null)).toBeNull();
    expect(managerSlashOf("yes", "/code-review", [], null)).toBeNull();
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

describe("a sentence that starts with a manager command", () => {
  // A message about the command, not the command: it goes to Claude as it was typed, like any other message.
  const sentences = ["/login keeps failing, can you look at why?", "/status of the build is red, fix it", "/mcp servers will not start since the update"];
  test("is a message", () => {
    for (const text of sentences) {
      expect(managerSlashOf("yes", text, [], null)).toBeNull();
      expect(composerEnterAction({ manager: managerSlashOf("yes", text, [], null), canSend: true, modalPending: false, archived: false })).toBe("send");
    }
  });

  test("is sent without reading the command list, and the bare command still opens the manager", async () => {
    let reads = 0;
    const readOwn = async () => {
      reads++;
      return [];
    };
    for (const text of sentences) expect(await routeManagerSlash("yes", text, [], readOwn)).toBeNull();
    expect(reads).toBe(0);
    expect(await routeManagerSlash("yes", "/login", [], readOwn)).toEqual({ tab: "account", intent: "login" });
    expect(reads).toBe(1);
  });
});

describe("a claude.ai connector's name", () => {
  const noOwn = async () => [];
  const servers = (names: string[] | null | Error) => {
    const read = { count: 0 };
    const fn = async () => {
      read.count++;
      if (names instanceof Error) throw names;
      return names;
    };
    return { read, fn };
  };

  test("opens Servers when the task's list, read when it is sent, has that connector; a sentence after claude.ai is sent as text", async () => {
    const list = servers(["claude.ai Example Drive", "docs"]);
    expect(await routeManagerSlash("yes", "/mcp reconnect claude.ai Example Drive", [], noOwn, list.fn))
      .toEqual({ tab: "servers", focus: "claude.ai Example Drive", intent: "reconnect" });
    expect(await routeManagerSlash("yes", "/mcp reconnect claude.ai keeps failing", [], noOwn, list.fn)).toBeNull();
    // Each decision read the list then.
    expect(list.read.count).toBe(2);
  });

  test("the Send button and the saved messages show what the last list read for the task says, and any name before one", () => {
    const drive = "/mcp reconnect claude.ai Example Drive";
    const read = { taskId: "t1", names: ["claude.ai Example Drive"] };
    expect(managerSlashOf("yes", drive, [], null, shownServerNames(read, "t1"))).toEqual({ tab: "servers", focus: "claude.ai Example Drive", intent: "reconnect" });
    expect(managerSlashOf("yes", "/mcp reconnect claude.ai keeps failing", [], null, shownServerNames(read, "t1"))).toBeNull();
    // No list read for this task yet, or only another task's: the name may be a connector, and a press reads the list.
    for (const none of [null, { taskId: "t2", names: [] }]) {
      expect(managerSlashOf("yes", drive, [], null, shownServerNames(none, "t1"))).toEqual({ tab: "servers", focus: "claude.ai Example Drive", intent: "reconnect" });
    }
  });

  test("Enter opens the manager with it where nothing can be sent, before any list was read and after an old one", () => {
    const states = [{ canSend: false, modalPending: false }, { canSend: true, modalPending: true }, { canSend: false, modalPending: true }];
    expect(states.length).toBe(3);
    for (const state of states) {
      expect(composerEnterAction({ ...state, archived: false, manager: enterManagerSlash("yes", "/mcp reconnect claude.ai Example Drive", [], null) })).toBe("manager");
    }
    // A command of the person's own is still a message, saved where it cannot be sent.
    const own = new Set(["/mcp"]);
    expect(composerEnterAction({ canSend: false, modalPending: false, archived: false, manager: enterManagerSlash("yes", "/mcp reconnect claude.ai Example Drive", [], own) })).toBe("save");
  });

  test("a saved one opens the manager where nothing can be sent, before any list was read", () => {
    const html = renderToStaticMarkup(
      <BacklogTray
        items={[{ id: "a", text: "/mcp reconnect claude.ai Example Drive", references: [], createdAt: 1 } as unknown as Parameters<typeof BacklogTray>[0]["items"][number]]}
        canSend={false}
        busy={false}
        readOnly={false}
        startingFolder="/repos/shop"
        opensManager={(m) => {
          const manager = managerSlashOf("yes", m.text, m.references, null, shownServerNames(null, "t1"));
          return manager !== null && manager !== "wait";
        }}
        onSend={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onMove={() => {}}
      />,
    );
    const open = /<button[^>]*aria-label="Open the extensions manager"[^>]*>/.exec(html)?.[0];
    expect(open).toBeDefined();
    expect(open).not.toContain("disabled=");
  });

  test("without names, the command alone decides: only a name of one word after claude.ai opens the manager", () => {
    // `routeManagerSlash` asks this to tell a name that needs the list from one that does not.
    expect(managerSlashOf("yes", "/mcp reconnect claude.ai Example Drive", [], null)).toBeNull();
    expect(managerSlashOf("yes", "/mcp reconnect claude.ai Drive", [], null)).toEqual({ tab: "servers", focus: "claude.ai Drive", intent: "reconnect" });
  });

  test("a list that cannot be read is not one without that connector: the manager opens, and the message is kept", async () => {
    for (const failed of [servers(new Error("down")), servers(null)]) {
      expect(await routeManagerSlash("yes", "/mcp reconnect claude.ai Example Drive", [], noOwn, failed.fn))
        .toEqual({ unread: { tab: "servers", focus: "claude.ai Example Drive", intent: "reconnect" } });
      // A command of the person's own wins whatever the servers are, and a name of one word needs no list.
      expect(await routeManagerSlash("yes", "/mcp reconnect claude.ai Example Drive", [], async () => [{ name: "/mcp", description: "Mine", source: "user", kind: "command" }], failed.fn))
        .toEqual({ own: "Runs your own /mcp command, not Agetor's servers screen." });
      expect(await routeManagerSlash("yes", "/mcp reconnect claude.ai Drive", [], noOwn, failed.fn)).toEqual({ tab: "servers", focus: "claude.ai Drive", intent: "reconnect" });
      expect(failed.read.count).toBe(3);
    }
  });

  test("the list is read only when the name decides, and a command of the person's own still wins", async () => {
    const list = servers(["claude.ai Example Drive"]);
    expect(await routeManagerSlash("yes", "/mcp", [], noOwn, list.fn)).toEqual({ tab: "servers" });
    expect(await routeManagerSlash("yes", "/mcp reconnect docs", [], noOwn, list.fn)).toEqual({ tab: "servers", focus: "docs", intent: "reconnect" });
    expect(await routeManagerSlash("yes", "/mcp keeps failing", [], noOwn, list.fn)).toBeNull();
    expect(list.read.count).toBe(0);
    const own = async (): Promise<AvailableCommand[]> => [{ name: "/mcp", description: "Mine", source: "user", kind: "command" }];
    expect(await routeManagerSlash("yes", "/mcp reconnect claude.ai Example Drive", [], own, list.fn)).toEqual({ own: "Runs your own /mcp command, not Agetor's servers screen." });
    expect(await routeManagerSlash("loading", "/mcp reconnect claude.ai Example Drive", [], noOwn, list.fn)).toBe("wait");
    expect(await routeManagerSlash("no", "/mcp reconnect claude.ai Example Drive", [], noOwn, list.fn)).toBeNull();
  });
});

describe("the routing of a manager command", () => {
  test("holds a second press of its task, and not a press of the task shown next", () => {
    const held = new Set<string>();
    const first = holdSlashRouting(held, "a");
    expect(first).not.toBeNull();
    expect(holdSlashRouting(held, "a")).toBeNull();
    const other = holdSlashRouting(held, "b");
    expect(other).not.toBeNull();
    // The first task's read ends while the other's is under way: the other's stays held.
    first!();
    expect(holdSlashRouting(held, "b")).toBeNull();
    expect(holdSlashRouting(held, "a")).not.toBeNull();
    other!();
    expect([...held]).toEqual(["a"]);
  });
});

describe("a command of the person's own with a manager command's name", () => {
  const mine = (name: string, source: AvailableCommand["source"], kind: AvailableCommand["kind"] = "command"): AvailableCommand =>
    ({ name, description: "Mine", source, kind });

  test("a user, project or plugin row counts, a built-in one does not", () => {
    const own = ownCommandNames([mine("/status", "user"), mine("/hooks", "project", "skill"), mine("/p:mcp", "plugin"), mine("/review", "builtin")]);
    expect([...own].sort()).toEqual(["/hooks", "/p:mcp", "/status"]);
  });

  test("is sent to Claude, bare or with arguments; another manager command still opens the manager", () => {
    const own = ownCommandNames([mine("/mcp", "project"), mine("/status", "user", "skill")]);
    expect(managerSlashOf("yes", "/mcp", [], own)).toBeNull();
    expect(managerSlashOf("yes", " /mcp reconnect docs", [], own)).toBeNull();
    expect(managerSlashOf("yes", "/status", [], own)).toBeNull();
    expect(managerSlashOf("yes", "/hooks", [], own)).toEqual({ tab: "hooks" });
    // While the account is not known, a command of its own is not waited for either.
    expect(managerSlashOf("loading", "/mcp", [], own)).toBeNull();
  });

  test("takes the manager's row in the / list", () => {
    const own = [mine("/review", "builtin"), mine("/mcp", "project")];
    const rows = withManagerCommands(own);
    expect(rows.map((c) => c.name)).toEqual([...MANAGER_SLASH_COMMANDS.filter((c) => c.name !== "/mcp").map((c) => c.name), "/review", "/mcp"]);
    expect(rows.filter((c) => c.name === "/mcp")).toEqual([{ ...own[1]!, description: "Runs this repository's /mcp command, not Agetor's servers screen. Mine" }]);
    // Every manager row left really opens the manager: none of them may go to Claude.
    const shown = ownCommandNames(own);
    for (const c of MANAGER_SLASH_COMMANDS.filter((m) => !shown.has(m.name))) expect(managerSlashOf("yes", `${c.name} `, [], shown)).not.toBeNull();
  });

  test("an agent's built-in row of the same name does not take the manager's place", () => {
    const rows = withManagerCommands([{ ...mine("/status", "builtin"), description: "Agent's" }]).filter((c) => c.name === "/status");
    expect(rows).toEqual([MANAGER_SLASH_COMMANDS.find((c) => c.name === "/status")!]);
  });

  test("is decided on the list read when it is sent: own, not own, not readable, and not asked while the account is unknown", async () => {
    const list = (rows: AvailableCommand[] | null) => async () => rows;
    expect(await routeManagerSlash("yes", "/mcp", [], list([mine("/mcp", "user")]))).toEqual({ own: "Runs your own /mcp command, not Agetor's servers screen." });
    expect(await routeManagerSlash("yes", "/mcp reconnect docs", [], list([mine("/mcp", "user")]))).toEqual({ own: "Runs your own /mcp command, not Agetor's servers screen." });
    expect(await routeManagerSlash("yes", "/mcp", [], list([mine("/other", "user")]))).toEqual({ tab: "servers" });
    // A list that could not be read says nothing of the person's commands: the manager opens, and the message, which may be one
    // of them, is kept.
    expect(await routeManagerSlash("yes", "/mcp", [], list(null))).toEqual({ unread: { tab: "servers" } });
    expect(await routeManagerSlash("yes", "/mcp", [], () => Promise.reject(new Error("down")))).toEqual({ unread: { tab: "servers" } });
    let asked = false;
    const ask = async () => {
      asked = true;
      return [];
    };
    expect(await routeManagerSlash("loading", "/mcp", [], ask)).toBe("wait");
    expect(await routeManagerSlash("no", "/mcp", [], ask)).toBeNull();
    expect(asked).toBe(false);
  });

  test("its row in the / list says whose command runs, and that it is not the manager", () => {
    const rows = withManagerCommands([mine("/permissions", "project"), mine("/login", "user"), mine("/mcp", "plugin", "skill"), mine("/review", "project")]);
    const row = (name: string) => rows.find((c) => c.name === name)!;
    expect(row("/permissions").description).toBe("Runs this repository's /permissions command, not Agetor's rules screen. Mine");
    expect(row("/permissions").source).toBe("project");
    expect(row("/login").description).toBe("Runs your own /login command, not Agetor's sign-in. Mine");
    expect(row("/mcp").description).toBe("Runs a plugin's /mcp skill, not Agetor's servers screen. Mine");
    // A command with no manager name is listed as it is.
    expect(row("/review").description).toBe("Mine");
  });

  test("at Enter it is sent, and the box says whose command runs; with none of its own the manager opens as before", async () => {
    const list = (rows: AvailableCommand[] | null) => async () => rows;
    const repo = await routeManagerSlash("yes", "/permissions", [], list([mine("/permissions", "project")]));
    expect(repo).toEqual({ own: "Runs this repository's /permissions command, not Agetor's rules screen." });
    expect(await routeManagerSlash("yes", "/status", [], list([mine("/status", "user", "skill")]))).toEqual({ own: "Runs your own /status skill, not Agetor's account screen." });
    expect(await routeManagerSlash("yes", "/permissions", [], list([mine("/other", "project")]))).toEqual({ tab: "permissions" });
    // `/allowed-tools` opens the same screen, and one of its own name runs the same way.
    expect(await routeManagerSlash("yes", "/allowed-tools", [], list([mine("/allowed-tools", "project")]))).toEqual({ own: "Runs this repository's /allowed-tools command, not Agetor's rules screen." });
  });

  test("a list that does not come in time decides nothing: the manager opens, the message is not sent, and the read is ended", async () => {
    const signals: AbortSignal[] = [];
    const never = (signal: AbortSignal) => (signals.push(signal), new Promise<AvailableCommand[] | null>(() => {}));
    const started = Date.now();
    expect(await routeManagerSlash("yes", "/permissions", [], never, undefined, 20)).toEqual({ unread: { tab: "permissions" } });
    const names = (signal: AbortSignal) => (signals.push(signal), new Promise<string[] | null>(() => {}));
    expect(await routeManagerSlash("yes", "/mcp reconnect claude.ai Example Drive", [], async () => [], names, 20))
      .toEqual({ unread: { tab: "servers", focus: "claude.ai Example Drive", intent: "reconnect" } });
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
    // Not a read that answered.
    let kept: AbortSignal | undefined;
    expect(await routeManagerSlash("yes", "/permissions", [], async (signal) => { kept = signal; return []; }, undefined, 20)).toEqual({ tab: "permissions" });
    await new Promise((r) => setTimeout(r, 30));
    expect(kept!.aborted).toBe(false);
    expect(await routeManagerSlash("yes", "/mcp reconnect claude.ai Drive", [], async () => [], names, 20)).toEqual({ tab: "servers", focus: "claude.ai Drive", intent: "reconnect" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("a saved one in the tray is offered as a message", () => {
    const html = renderToStaticMarkup(
      <BacklogTray
        items={[{ id: "a", text: "/mcp", references: [], createdAt: 1 } as unknown as Parameters<typeof BacklogTray>[0]["items"][number]]}
        canSend
        busy={false}
        readOnly={false}
        startingFolder="/repos/shop"
        opensManager={(m) => managerSlashOf("yes", m.text, m.references, ownCommandNames([mine("/mcp", "project")])) !== null}
        onSend={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onMove={() => {}}
      />,
    );
    expect(html).not.toContain('aria-label="Open the extensions manager"');
    expect(html).toContain('aria-label="Send now"');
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

  test("says once which host the button opens, outside the box the server's words fill", () => {
    const long = "Sign in at https://accounts.example.com/ ".repeat(50);
    const html = card(`docs asks you to open a link\n${long}\nhttps://evil.example/go`, [CLAUDE_LINK_LABEL_CONTINUE, CLAUDE_LINK_LABEL_DECLINE]);
    expect(html.split('data-testid="claude-link-host"').length - 1).toBe(1);
    expect(html.split("evil.example").length - 1).toBe(2); // the box's last line, and the host beside the button
    const host = /<span[^>]*data-testid="claude-link-host"[^>]*>(.*?)<\/span><\/span>/.exec(html)?.[1];
    expect(host).toContain("evil.example");
    // After the text box, beside the buttons, and not inside it.
    expect(html.indexOf('data-testid="claude-link-host"')).toBeGreaterThan(html.indexOf("</pre>"));
  });

  test("an address with a user name in it is not offered, and the card says why", () => {
    const html = card("docs asks you to open a link\nhttps://accounts.example.com@evil.example/go", [CLAUDE_LINK_LABEL_CONTINUE, CLAUDE_LINK_LABEL_DECLINE]);
    expect(html).not.toContain('data-testid="claude-link-open"');
    expect(html).not.toContain('data-testid="claude-link-copy"');
    expect(html.split('data-testid="claude-link-refused"').length - 1).toBe(1);
    expect(html.split("user name or a password").length - 1).toBe(1);
    expect(html).not.toContain('data-testid="claude-link-host"');
    // The card's own answers are still there.
    expect(html).toContain(CLAUDE_LINK_LABEL_DECLINE);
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
        opensManager={(m) => managerSlashOf("yes", m.text, m.references, null) !== null}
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
