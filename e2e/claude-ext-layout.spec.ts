import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HarnessesPayload } from "../src/mainview/lib/api.ts";
import {
  CLAUDE_CONNECTORS_URL,
  HOOK_EVENT_CATALOG,
  MANAGER_TABS,
  extErrorStatus,
  type AccountResponse,
  type AccountSignInResponse,
  type ExtContext,
  type ExtErrorBody,
  type HooksResponse,
  type ManagerTab,
  type Overview,
  type PluginDetailsResponse,
  type PluginInstallRequest,
  type PluginOptionsResponse,
  type PluginsResponse,
  type RulesResponse,
  type ServerRow,
  type ServersResponse,
  type SignInStartResponse,
  type SkillImportPreview,
  type SkillsResponse,
} from "../src/shared/claude-ext.ts";
import { confirmDialog, managerTab, managerWindow, openManagerFromTask, openManagerTab, serverRow, taskNotice } from "./claude-ext-helpers";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, putPreference } from "./helpers";
import { openTask, runPanel } from "./host-e2e-util";

/**
 * Layout guardrail of the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §5, ledger row E4.1): its six
 * tabs, their forms, its dialogs and the task's notice keep everything inside, readable and reachable with the worst names,
 * addresses and messages, in light and dark, in a normal and a narrow window, in Chromium and WebKit.
 *
 * It drives the REAL app on a real task. Only the manager's own routes are answered here, like the board's rows in
 * `task-card-bounds.spec.ts`: 60 servers in every state at once is nothing one session can be brought into. The answers are
 * typed by the shared contract; the other `claude-ext-*.spec.ts` files cover what the routes really answer.
 *
 * `AGETOR_E2E_EXT_SHOTS=<folder>` also saves pictures of every tab, form and dialog there, for a person to look at.
 */

const SHOTS = process.env.AGETOR_E2E_EXT_SHOTS ?? "";

const NORMAL = { width: 1280, height: 900 };
const NARROW = { width: 560, height: 640 };
const SIZES = [NORMAL, NARROW];

// The window polls its tab: a handler can be at work when the test ends, and closing the page under it hangs the teardown.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/* ── The checker ────────────────────────────────────────────────────────── */

/**
 * Everything that is wrong with how `root` is laid out, a sentence each. Serialised into the page: it must stay
 * self-contained. `root` is a dialog's panel, or any block.
 *
 *  1. every visible element is inside `root`, and a dialog's panel (`fits`) inside the window;
 *  2. nothing but a one-line field scrolls sideways, and nothing is cut off without an ellipsis;
 *  3. an element and its text stay inside their row;
 *  4. flex and grid siblings do not overlap;
 *  5. nothing is squeezed: no cut name under 40 px, no text broken into a thin column;
 *  6. what an ellipsis cuts can be read whole in a tooltip;
 *  7. a button is at least 24x24 and has a name (the app's switch is 36x20);
 *  8. text has a contrast of 4.5:1, except on a control that is off. The app's own red button and the highlighted row of
 *     its picker are the same in every dialog of the app, so their colours are not this window's to answer for.
 */
function checkLayout(root: Element, { fits }: { fits: boolean }): string[] {
  const TOL = 0.75;
  type RGBA = [number, number, number, number];
  interface Box { left: number; right: number; top: number; bottom: number }
  const fails: string[] = [];
  const say = (what: string, e: Element) => {
    const id = e.closest("[data-testid]")?.getAttribute("data-testid") ?? "";
    fails.push(`${what}: ${e.tagName.toLowerCase()} in ${id} “${(e.textContent ?? "").trim().slice(0, 40)}”`);
  };

  const css = new Map<Element, CSSStyleDeclaration>();
  const style = (e: Element): CSSStyleDeclaration => {
    let s = css.get(e);
    if (!s) css.set(e, (s = getComputedStyle(e)));
    return s;
  };
  const rootBox = root.getBoundingClientRect();
  if (fits && (rootBox.left < -TOL || rootBox.top < -TOL || rootBox.right > innerWidth + TOL || rootBox.bottom > innerHeight + TOL)) {
    fails.push(`the dialog is ${Math.round(rootBox.width)}x${Math.round(rootBox.height)} and does not fit the window`);
  }

  const shown = (e: Element): boolean => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && style(e).visibility !== "hidden" && !e.closest(".sr-only");
  };
  const all = [...root.querySelectorAll<HTMLElement>("*")].filter((e) => !(e instanceof SVGElement) && shown(e));
  const clamped = (e: Element): boolean => style(e).textOverflow === "ellipsis" || !["none", "", "auto"].includes(style(e).getPropertyValue("-webkit-line-clamp"));
  const oneLineField = (e: Element): boolean => e instanceof HTMLInputElement || e instanceof HTMLSelectElement;
  const textNodes = (e: Element): Text[] => [...e.childNodes].filter((n): n is Text => n.nodeType === 3 && (n.textContent ?? "").trim() !== "");

  /** The part of a box that its scrolling and cutting ancestors leave visible, below `root`; `below`: also what is only scrolled out of sight. */
  const visible = (box: Box, from: Element | null, below = false): Box | null => {
    let { left, right, top, bottom } = box;
    for (let n = from; n && n !== root; n = n.parentElement) {
      const s = style(n);
      const r = n.getBoundingClientRect();
      if (s.overflowX !== "visible") [left, right] = [Math.max(left, r.left), Math.min(right, r.right)];
      if (!below && s.overflowY !== "visible") [top, bottom] = [Math.max(top, r.top), Math.min(bottom, r.bottom)];
    }
    return right - left > 0 && bottom - top > 0 ? { left, right, top, bottom } : null;
  };
  // A root that scrolls itself may be longer than it is high.
  const scrolls = style(root).overflowY !== "visible";
  const out = (b: Box): number => Math.max(rootBox.left - b.left, b.right - rootBox.right, ...(scrolls ? [] : [rootBox.top - b.top, b.bottom - rootBox.bottom]));

  for (const e of [root as HTMLElement, ...all]) {
    const s = style(e);
    const box = e.getBoundingClientRect();
    if (e !== root) {
      const seen = visible(box, e.parentElement);
      if (seen && out(seen) > TOL) say(`outside the window by ${Math.round(out(seen))}px`, e);
    }
    if (!oneLineField(e) && s.overflowX !== "visible" && e.scrollWidth > e.clientWidth + 1 && !clamped(e)) {
      say(s.overflowX === "hidden" ? `cut off by ${e.scrollWidth - e.clientWidth}px` : `scrolls sideways by ${e.scrollWidth - e.clientWidth}px`, e);
    }
    if (s.overflowY === "hidden" && e.scrollHeight > e.clientHeight + 2 && !clamped(e) && !oneLineField(e)) say(`cut off below by ${e.scrollHeight - e.clientHeight}px`, e);

    const parent = e.parentElement;
    if (e !== root && parent && !/absolute|fixed/.test(s.position)) {
      const ps = style(parent);
      const pr = parent.getBoundingClientRect();
      const by = Math.max(pr.left - box.left, box.right - pr.right);
      if (ps.overflowX === "visible" && ps.display !== "inline" && ps.display !== "contents" && by > TOL) say(`spills out of its row by ${Math.round(by)}px`, e);
    }
    for (const node of textNodes(e)) {
      let row: Element = e;
      while (row !== root && row.parentElement && style(row).display === "inline") row = row.parentElement;
      const rr = row.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(node);
      let worst = 0;
      for (const line of range.getClientRects()) {
        const seen = visible(line, e, true);
        if (seen) worst = Math.max(worst, rr.left - seen.left, seen.right - rr.right, rootBox.left - seen.left, seen.right - rootBox.right);
      }
      if (worst > TOL) say(`text spills by ${Math.round(worst)}px`, e);
    }

    if (/flex|grid/.test(s.display)) {
      const kids = [...e.children].filter((k) => shown(k) && !/absolute|fixed/.test(style(k).position));
      for (const [i, a] of kids.entries()) {
        for (const b of kids.slice(i + 1)) {
          const [x, y] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
          const across = Math.min(x.right, y.right) - Math.max(x.left, y.left);
          if (across > 1 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1) say(`overlaps “${(b.textContent ?? "").trim().slice(0, 20)}” by ${Math.round(across)}px`, a);
        }
      }
    }

    const cut = clamped(e) && (e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 4);
    if (cut && box.width < 40) say(`cut to ${Math.round(box.width)}px`, e);
    if (cut && !e.closest("[title]")) say("cut, and its whole text is in no tooltip", e);
    // A name without a space has to be broken somewhere; ordinary words have not.
    const longest = Math.max(...(e.textContent ?? "").split(/\s+/).map((word) => word.length));
    if (textNodes(e).length > 0 && s.display !== "inline" && box.width < 110 && longest <= 20) {
      const range = document.createRange();
      range.selectNodeContents(e);
      const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
      if (lines >= 5) say(`squeezed into ${lines} lines of ${Math.round(box.width)}px`, e);
    }

    if (e.matches("button, [role=button]")) {
      const least = e.getAttribute("role") === "switch" ? [36, 20] : [24, 24];
      if (box.width < least[0]! - TOL || box.height < least[1]! - TOL) say(`a target of ${Math.round(box.width)}x${Math.round(box.height)}`, e);
      if ((e.textContent ?? "").trim() === "" && !e.getAttribute("aria-label") && !e.getAttribute("aria-labelledby")) say("a button without a name", e);
    }
  }

  const parse = (text: string): RGBA | null => {
    const rgb = /^rgba?\(([^)]+)\)$/.exec(text);
    const srgb = /^color\(srgb ([^)]+)\)$/.exec(text);
    const parts = (rgb ?? srgb)?.[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
    if (!parts) return null;
    const full = rgb ? 255 : 1;
    return [parts[0]! / full, parts[1]! / full, parts[2]! / full, parts[3] ?? 1];
  };
  const mix = (a: RGBA, b: RGBA, t: number): RGBA => [a[0] * t + b[0] * (1 - t), a[1] * t + b[1] * (1 - t), a[2] * t + b[2] * (1 - t), 1];
  const behind = new Map<Element, RGBA>();
  const background = (e: Element | null): RGBA => {
    if (!e) return [1, 1, 1, 1];
    let c = behind.get(e);
    if (!c) {
      const own = parse(style(e).backgroundColor);
      c = background(e.parentElement);
      if (own) c = mix(own, c, own[3]);
      behind.set(e, c);
    }
    return c;
  };
  const light = (c: RGBA): number => {
    const f = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  for (const e of all) {
    if (textNodes(e).length === 0 || e.closest(":disabled, [aria-disabled=true], .bg-destructive, [role=option]")) continue;
    const color = parse(style(e).color);
    if (!color) {
      say(`a colour this check cannot read (${style(e).color})`, e);
      continue;
    }
    let opacity = 1;
    for (let n: Element | null = e; n && n !== root; n = n.parentElement) opacity *= Number(style(n).opacity);
    const under = background(e);
    const [a, b] = [light(mix(color, under, color[3] * opacity)), light(under)];
    const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (contrast < 4.5) say(`contrast ${contrast.toFixed(2)}:1`, e);
  }
  return [...new Set(fails)];
}

/* ── What the routes answer ─────────────────────────────────────────────── */

/** One set of answers. A test may replace a part while the page is open. */
interface Answers {
  title: string;
  label: string;
  email: string;
  /** The account is the first of a stack in Agetor's own list of accounts (the window's header says so). */
  stacked: boolean;
  overview: Overview;
  servers: ServersResponse;
  signIn: SignInStartResponse;
  plugins: PluginsResponse;
  details: PluginDetailsResponse;
  options: PluginOptionsResponse;
  skills: SkillsResponse;
  preview: SkillImportPreview;
  rules: RulesResponse;
  hooks: HooksResponse;
  account: AccountResponse;
  accountSignIn: AccountSignInResponse;
  /** What a change is refused with, by the last part of its path; other changes succeed. */
  refuse: Record<string, ExtErrorBody>;
}

const HARNESS = "claude-code";
const FIXED_TIME = Date.UTC(2030, 4, 17, 9, 30);

const context = (over: Partial<ExtContext>): ExtContext => ({
  harnessId: HARNESS, harnessLabel: "Claude Code", email: "dana@example.invalid", taskId: "t", answeredBy: "live", project: "listed",
  scopes: ["user", "local", "project"], turnOpen: false, hasConversation: true, claudeVersion: "2.1.350", stack: null, ...over,
});
const server = (over: Partial<ServerRow> & Pick<ServerRow, "name">): ServerRow => ({
  source: "user", sourceLabel: "All my projects", scope: "user", status: "connected", config: { type: "http", url: "https://mcp.example.com/mcp" },
  toolCount: 12, actions: ["disable", "reconnect", "edit", "remove"], ...over,
});

const EVENTS: HooksResponse["events"] = HOOK_EVENT_CATALOG.map((e) => ({ ...e, summary: e.name === "PreToolUse" ? "Before Claude uses a tool. A hook can stop it." : `When ${e.name} happens in a session.` }));

/* Plausible content, as one person's setup looks. */

const docsEntry = { command: "npx", args: ["-y", "@acme/docs-mcp", "--root", "./docs"], env: { DOCS_INDEX: "./docs/.index" } };
const REALISTIC: Answers = {
  title: "Add invoice export to the billing page",
  label: "Claude Code",
  email: "dana@example.invalid",
  stacked: false,
  overview: {
    session: "live", supported: true, quiet: 1, waitingChanges: 1, restart: null, strict: null, holdOff: false, violations: [],
    pending: [{ name: "shop-docs", folder: "/Users/me/Projects/shop", entry: docsEntry, fingerprint: "f1", state: "new", liveConnect: true }],
    attention: [{ name: "issues", status: "needs-auth" }],
    asks: [],
  },
  servers: {
    context: context({}), strict: null, holdOff: false, censusAt: FIXED_TIME,
    servers: [
      server({ name: "issues", status: "needs-auth", toolCount: null, config: { type: "http", url: "https://issues.example.com/mcp" }, actions: ["sign-in", "disable", "reconnect", "edit", "remove"] }),
      server({ name: "browser", config: { type: "stdio", command: "npx", args: ["-y", "@acme/browser-mcp"] }, toolCount: 24, tools: ["open_page", "click", "screenshot"] }),
      server({ name: "warehouse-db", source: "local", sourceLabel: "Only me, this repository", scope: "local", status: "failed", toolCount: null, error: "spawn warehouse-mcp ENOENT", config: { type: "stdio", command: "warehouse-mcp", env: { DB_PASSWORD: "•••" } } }),
      server({ name: "shop-docs", source: "project", sourceLabel: "/Users/me/Projects/shop", scope: "project", status: "held-new", toolCount: null, config: docsEntry, project: { folder: "/Users/me/Projects/shop", fingerprint: "f1", state: "new", entry: docsEntry, liveConnect: true }, actions: ["approve", "reject", "edit", "remove"] }),
      server({ name: "shop-api", source: "project", sourceLabel: "/Users/me/Projects/shop", scope: "project", toolCount: 6, project: { folder: "/Users/me/Projects/shop", fingerprint: "f2", state: "approved", liveConnect: true }, actions: ["disable", "reconnect", "reject", "edit", "remove"] }),
      server({ name: "plugin:design-kit:figures", source: "plugin", sourceLabel: "design-kit", scope: null, toolCount: 9, actions: ["disable", "reconnect"] }),
      server({ name: "claude.ai Calendar", source: "claudeai", sourceLabel: "claude.ai", scope: null, config: null, toolCount: 5, actions: ["disable", "reconnect"] }),
      server({ name: "claude.ai Figures", source: "claudeai", sourceLabel: "claude.ai", scope: null, config: null, toolCount: null, status: "hidden", hidden: { plugin: "design-kit", server: "plugin:design-kit:figures", picked: false }, actions: [] }),
    ],
  },
  signIn: { authUrl: "https://issues.example.com/oauth/authorize?client_id=agent&state=abc", callbackExpected: true, requiresUserAction: true, expiresAt: Date.now() + 600_000 },
  plugins: {
    context: context({}),
    installed: [
      { id: "design-kit@acme-tools", name: "design-kit", marketplace: "acme-tools", version: "1.4.2", scope: "user", enabled: true, description: "Reads design files and writes matching components.", actions: ["update", "disable", "uninstall", "options"] },
      { id: "release-helper@acme-tools", name: "release-helper", marketplace: "acme-tools", version: "0.9.0", scope: "project", enabled: false, description: "Prepares release notes and tags.", actions: ["update", "enable", "uninstall"] },
    ],
    available: [
      { id: "test-runner@acme-tools", name: "test-runner", marketplace: "acme-tools", description: "Runs the tests of the files that changed.", version: "2.0.1", category: "testing" },
      { id: "db-inspector@acme-tools", name: "db-inspector", marketplace: "acme-tools", description: "Looks at a database schema without changing it.", version: "1.1.0", category: "database" },
      { id: "diagram-maker@acme-tools", name: "diagram-maker", marketplace: "acme-tools", description: "Draws diagrams from a description.", category: "design" },
    ],
    elsewhere: [],
    marketplaces: [{ name: "acme-tools", source: "acme/claude-plugins", updatedAt: FIXED_TIME, actions: ["update", "remove"] }],
  },
  details: { id: "test-runner@acme-tools", source: "https://github.example.com/acme/claude-plugins", text: "test-runner 2.0.1\n\nSkills:\n  run-changed-tests\nHooks:\n  PostToolUse (Edit)\nMCP servers:\n  none" },
  options: { id: "design-kit@acme-tools", options: [
    { key: "apiKey", label: "API key", description: "From your design tool’s settings.", type: "string", required: true, sensitive: true, configured: true },
    { key: "theme", label: "Theme", type: "string", required: false, sensitive: false, configured: true, choices: ["light", "dark"], value: "dark" },
    { key: "strict", label: "Strict mode", type: "boolean", required: false, sensitive: false, configured: false, default: false },
  ] },
  skills: {
    context: context({}), problems: [],
    skills: [
      { name: "release-notes", displayName: "release-notes", description: "Writes release notes from the commits since the last tag.", source: "user", sourceLabel: "All my projects", state: "on", tokens: 42, path: "/Users/me/.claude/skills/release-notes", stateScope: "local", actions: ["set-state", "open"] },
      { name: "shop-style", displayName: "shop-style", description: "The shop’s rules for components and names.", source: "project", sourceLabel: "This repository", state: "user-invocable-only", tokens: 36, path: "/Users/me/Projects/shop/.claude/skills/shop-style", stateScope: "local", actions: ["set-state", "open"] },
      { name: "design-kit:figures", displayName: "Figures", description: "Turns a design file into components.", source: "plugin", sourceLabel: "Plugin design-kit", state: "on", tokens: 58, path: null, stateScope: "user", actions: [] },
      { name: "code-review", displayName: "code-review", description: "Reviews the current change.", source: "builtin", sourceLabel: "Built in", state: "on", tokens: 120, path: null, stateScope: "user", actions: ["set-state"] },
    ],
  },
  preview: {
    previewId: "p1", source: "https://git.example.com/acme/skills.git", expiresAt: Date.now() + 600_000,
    skills: [{ name: "release-notes", description: "Writes release notes from the commits since the last tag.", folder: "release-notes", text: "---\nname: release-notes\n---\nWrite release notes.\n", turnsOn: [] }],
    files: [{ path: "release-notes/SKILL.md", size: 2_310, executable: false, script: false }, { path: "release-notes/scripts/collect.sh", size: 640, executable: true, script: true }],
    skipped: [],
  },
  rules: {
    context: context({}), managedOnly: false, problems: [],
    rules: [
      { behavior: "allow", rule: "Bash(npm test *)", description: "Runs commands that start with npm test", source: "user", sourceLabel: "All my projects", path: "/Users/me/.claude/settings.json", actions: ["remove"] },
      { behavior: "allow", rule: "WebFetch(domain:docs.example.com)", source: "local", sourceLabel: "Only me, this repository", path: "/Users/me/Projects/shop/.claude/settings.local.json", actions: ["remove"] },
      { behavior: "deny", rule: "Read(./.env)", source: "project", sourceLabel: "Shared with the project", path: "/Users/me/Projects/shop/.claude/settings.json", actions: ["remove"] },
    ],
    folders: [{ folder: "/Users/me/Projects/shared-assets", source: "local", sourceLabel: "Only me, this repository", path: "/Users/me/Projects/shop/.claude/settings.local.json", actions: ["remove"] }],
  },
  hooks: {
    context: context({}), events: EVENTS, allDisabled: false, policyOnly: null, problems: [], managedStillRun: null,
    hooks: [
      { event: "PostToolUse", matcher: "Edit|Write", type: "command", text: "npx prettier --write \"$FILE\"", config: { type: "command", command: "npx prettier --write \"$FILE\"" }, source: "project", sourceLabel: "Shared with the project", path: "/Users/me/Projects/shop/.claude/settings.json", actions: ["edit", "remove"] },
      { event: "Stop", matcher: "", type: "command", text: "say done", config: { type: "command", command: "say done" }, source: "user", sourceLabel: "All my projects", path: "/Users/me/.claude/settings.json", actions: ["edit", "remove"] },
      { event: "PostToolUse", matcher: "Edit", type: "command", text: "run-changed-tests", config: { type: "command", command: "run-changed-tests" }, source: "plugin", sourceLabel: "Plugin test-runner", path: null, actions: [] },
    ],
  },
  account: {
    harnessId: HARNESS, label: "Claude Code", claudeVersion: "2.1.350", signIn: "none",
    account: { email: "dana@example.invalid", organization: "Acme", subscriptionType: "Claude Max" },
    sections: [
      { title: "Session", rows: [{ label: "Version", value: "2.1.350" }, { label: "Folder", value: "/Users/me/Projects/shop" }, { label: "Model", value: "Default (opus)" }] },
      { title: "Settings", rows: [{ label: "Setting sources", value: "User settings, project local settings" }, { label: "MCP servers", value: "browser, issues, warehouse-db" }] },
    ],
    stack: { writeAccount: HARNESS, members: [HARNESS, "claude-second"], mirrorsSettings: true, accounts: [
      { harnessId: HARNESS, label: "Claude Code", isWriteAccount: true, neverConnected: [] },
      { harnessId: "claude-second", label: "Second account", isWriteAccount: false, neverConnected: ["issues"] },
    ] },
  },
  accountSignIn: { automaticUrl: "https://claude.example.com/oauth/authorize?state=a", manualUrl: "https://claude.example.com/oauth/authorize?code=true&state=abc" },
  refuse: {},
};

/* The worst: names without a space, addresses without an end, every state at once. */

const WORD = "enterprise_inventory_synchronization_gateway_for_the_northern_warehouse_region_with_an_unreasonably_long_identifier_0042";
const PLUGIN = "continuous-integration-and-deployment-orchestration-toolkit-for-large-monorepositories";
const MARKET = "internal-platform-engineering-marketplace-of-the-northern-region";
const FOLDER = `/Users/me/Projects/a-very-long-client-folder-name/packages/${WORD}/services/inventory`;
const ADDRESS = `https://mcp.${"subdomain-".repeat(5)}example.com/v1/${WORD}/stream?region=northern-warehouse&token=•••&trace=${"0123456789abcdef".repeat(6)}`;
const SENTENCE = "The connection was closed before the server answered, so its tools are missing from this session, and the next message will not have them either.";
const FAILURE = `${SENTENCE} See ${ADDRESS}\n  at ${FOLDER}/node_modules/@acme/${WORD}/dist/index.js:1042:17\n${SENTENCE}`;
const COMMAND = `if [ "$CLAUDE_TOOL_NAME" = "Edit" ]; then npx --yes @acme/${PLUGIN} --config "${FOLDER}/.config/${WORD}.json" --format=${"abcdefgh".repeat(20)} && echo done; fi`;
const EMAIL = "a.mailbox.name.that.goes.on.for.much.longer.than.anybody.would.type@accounts.of.a.long.subdomain.example.invalid";
const LABEL = "Second work account for the northern region, kept only for long refactorings";
const longEntry = { command: FOLDER, args: ["--config", `${FOLDER}/config.json`, COMMAND], env: { [WORD.toUpperCase()]: ADDRESS } };

const worstProject = (name: string, over: Partial<ServerRow>, info: Partial<NonNullable<ServerRow["project"]>>): ServerRow => server({
  name, source: "project", sourceLabel: FOLDER, scope: "project", toolCount: null, config: longEntry,
  project: { folder: FOLDER, fingerprint: name, state: "new", entry: longEntry, liveConnect: true, ...info }, actions: ["approve", "reject", "edit", "remove"], ...over,
});
const everyAction: ServerRow["actions"] = ["sign-in", "approve", "reject", "reconnect", "edit", "sign-out", "remove", "disable"];
const worstServers: ServerRow[] = [
  worstProject(`new_${WORD}`, { status: "held-new", violation: true }, {}),
  worstProject(`changed_${WORD}`, { status: "held-changed" }, { state: "changed", liveConnect: false }),
  worstProject(`noentry_${WORD}`, { status: "held-new", actions: ["reject"] }, { entry: undefined }),
  worstProject(`waiting_${WORD}`, { status: "approved-waiting", actions: ["reject", "edit", "remove"] }, { state: "approved", connects: "restart" }),
  worstProject(`rejected_${WORD}`, { status: "rejected", actions: ["approve"] }, { state: "rejected" }),
  worstProject(`gone_${WORD}`, { status: "removed-from-file", toolCount: 1_204 }, { state: "approved" }),
  server({ name: `user_${WORD}`, status: "failed", toolCount: 1_204, error: `${FAILURE}\n${FAILURE}`, actions: everyAction, config: longEntry, serverVersion: `2026.12.17-${WORD}`, tools: Array.from({ length: 60 }, (_, i) => `tool_${i}_${WORD}`) }),
  server({ name: `remote_${WORD}`, status: "needs-auth", actions: everyAction, config: { type: "http", url: ADDRESS, headers: { [WORD]: "•••" }, headersHelper: COMMAND, oauth: { clientId: WORD, callbackPort: 54_321 } } }),
  server({ name: "asjson", status: "connected", config: { type: "stdio", command: "run", args: [COMMAND, ""], env: { [WORD]: "•••" } } }),
  server({ name: `local_${WORD}`, source: "local", sourceLabel: "Only me, this repository", scope: "local", status: "disabled", actions: ["enable", "edit", "remove"] }),
  server({ name: `plugin:${PLUGIN}:${WORD}`, source: "plugin", sourceLabel: PLUGIN, scope: null, status: "unidentified", toolCount: null, candidates: [`claude.ai ${WORD}`, "claude.ai Calendar"], actions: ["pick-connector"] }),
  server({ name: `claude.ai ${LABEL} ${LABEL}`, source: "claudeai", sourceLabel: "claude.ai", scope: null, config: null, toolCount: null, status: "hidden", hidden: { plugin: PLUGIN, server: `plugin:${PLUGIN}:${WORD}`, picked: true }, actions: [] }),
  server({ name: `managed_${WORD}`, source: "managed", sourceLabel: "Your organization", scope: null, actions: [] }),
  server({ name: WORD, displayName: "Pipeline step tools", source: "pipeline", sourceLabel: "This pipeline step", scope: null, actions: [] }),
];
while (worstServers.length < 60) {
  const n = worstServers.length;
  worstServers.push(server({ name: `plugin:${PLUGIN}:server-${n}`, source: "plugin", sourceLabel: PLUGIN, scope: null, status: n % 3 === 0 ? "pending" : "connected", toolCount: n * 37, actions: ["disable", "reconnect", "sign-out"] }));
}
const worstContext = context({ harnessLabel: LABEL, email: EMAIL, turnOpen: true });
const worstProblems: RulesResponse["problems"] = [{ path: `${FOLDER}/.claude/settings.json`, code: "ext-settings-unparsable" }, { path: `${FOLDER}/.claude/settings.local.json`, code: "ext-settings-symlink" }];
const worstStack = { writeAccount: HARNESS, members: [HARNESS, "claude-second", "claude-third"], mirrorsSettings: false };

const WORST: Answers = {
  title: `Move ${WORD} to the new service, and keep every report that reads from the old one working while both are there`,
  label: LABEL,
  email: EMAIL,
  stacked: true,
  overview: {
    session: "live", supported: true, quiet: 14, waitingChanges: 12, restart: "duplicate-found", strict: "claude-too-old", holdOff: true,
    violations: [`new_${WORD}`, `other_${WORD}`],
    pending: worstServers.slice(0, 2).map((s) => ({ name: s.name, folder: FOLDER, entry: longEntry, fingerprint: s.name, state: s.project!.state as "new" | "changed", liveConnect: true })),
    attention: [{ name: `user_${WORD}`, status: "failed" }, { name: `remote_${WORD}`, status: "needs-auth" }],
    asks: [
      { id: "a1", server: WORD, url: ADDRESS, message: `${SENTENCE} ${WORD}\n${SENTENCE}` },
      { id: "a2", server: "forms", message: SENTENCE, requestedSchema: { type: "object", required: ["region"], properties: {
        region: { type: "string", title: `Region ${WORD}`, description: `${SENTENCE} ${WORD}`, enum: ["north", WORD] },
        many: { type: "array", title: "Which of these", items: { type: "string", enum: [WORD, "two", SENTENCE] } },
        note: { type: "string", title: "Note", default: COMMAND },
      } } },
    ],
  },
  servers: { context: worstContext, strict: "claude-too-old", holdOff: true, censusAt: FIXED_TIME, servers: worstServers },
  signIn: { authUrl: ADDRESS, callbackExpected: true, requiresUserAction: true, expiresAt: Date.now() + 600_000 },
  plugins: {
    context: worstContext,
    installed: [
      { id: `${PLUGIN}@${MARKET}`, name: PLUGIN, marketplace: MARKET, version: `2026.12.17-${WORD}`, scope: "user", enabled: true, description: `${SENTENCE} ${WORD} ${SENTENCE}`, error: FAILURE, actions: ["update", "disable", "uninstall", "options"] },
      { id: `managed-${PLUGIN}@${MARKET}`, name: `managed-${PLUGIN}`, marketplace: MARKET, version: "1", scope: "managed", enabled: true, actions: [] },
      { id: `shared-${PLUGIN}@${MARKET}`, name: `shared-${PLUGIN}`, marketplace: MARKET, version: null, scope: "project", enabled: false, actions: ["update", "enable", "uninstall", "options"] },
    ],
    available: Array.from({ length: 70 }, (_, i) => ({ id: `${PLUGIN}-${i}@${MARKET}`, name: `${PLUGIN}-${i}`, marketplace: MARKET, description: i % 2 ? `${SENTENCE} ${WORD}` : undefined, version: "10.20.30-beta.40", category: `category ${WORD}` })),
    // One plugin of the first page of Available installed for another repository, and one installed only there.
    elsewhere: [
      { id: `${PLUGIN}-1@${MARKET}`, marketplace: MARKET, scope: "local", folder: FOLDER },
      { id: `${WORD}@${WORD}`, marketplace: WORD, scope: "project", folder: FOLDER },
    ],
    marketplaces: [
      { name: MARKET, source: ADDRESS, updatedAt: FIXED_TIME, actions: ["update", "remove"] },
      { name: WORD, source: FOLDER, actions: ["update", "remove"] },
    ],
  },
  details: { id: `${PLUGIN}-0@${MARKET}`, source: ADDRESS, text: `${PLUGIN}\n${SENTENCE}\n\tHooks:\n\t\t${COMMAND}\n${Array.from({ length: 40 }, (_, i) => `  skill ${i} ${WORD}`).join("\n")}` },
  options: { id: `${PLUGIN}@${MARKET}`, options: [
    { key: "secret", label: `Key for ${WORD}`, description: `${SENTENCE} ${WORD}`, type: "string", required: true, sensitive: true, configured: false },
    { key: "region", label: "Region", description: SENTENCE, type: "string", required: true, sensitive: false, configured: true, choices: ["north", WORD], value: WORD },
    { key: "strict", label: `Strict ${WORD}`, type: "boolean", required: false, sensitive: false, configured: true, value: true, default: false },
    { key: "folder", label: "Folder", type: "directory", required: false, sensitive: false, configured: true, value: FOLDER, default: FOLDER },
  ] },
  skills: {
    context: worstContext, problems: worstProblems,
    skills: [
      { name: WORD, displayName: `A skill called ${WORD}`, description: `${SENTENCE} ${WORD} ${SENTENCE} ${SENTENCE}`, source: "user", sourceLabel: "All my projects", state: "name-only", tokens: 1_234_567, path: FOLDER, stateScope: "local", actions: ["set-state", "open"] },
      { name: `${PLUGIN}:${WORD}`, displayName: `${PLUGIN}:${WORD}`, description: SENTENCE, source: "plugin", sourceLabel: `Plugin ${PLUGIN}`, state: "on", tokens: 900, path: FOLDER, stateScope: "user", actions: ["open"] },
      { name: "managed-one", displayName: "managed-one", description: "", source: "managed", sourceLabel: "Your organization", state: "off", tokens: null, path: null, stateScope: "user", actions: [] },
      ...Array.from({ length: 12 }, (_, i): SkillsResponse["skills"][number] => ({ name: `skill-${i}`, displayName: `skill-${i}`, description: SENTENCE, source: "project", sourceLabel: FOLDER, state: i % 2 ? "off" : "user-invocable-only", tokens: 90, path: FOLDER, stateScope: "project", actions: ["set-state", "open"] })),
    ],
  },
  preview: {
    previewId: "p1", source: ADDRESS, expiresAt: Date.now() + 600_000,
    skills: [
      { name: WORD, description: `${SENTENCE} ${WORD}`, folder: `${WORD}/${WORD}`, text: `---\nname: ${WORD}\n---\n${SENTENCE.repeat(40)}\n`, turnsOn: [`hooks: PostToolUse runs ${COMMAND}`, `allowed-tools: Bash(${COMMAND})`] },
      { name: "second", description: "", folder: "second", text: "", turnsOn: [] },
    ],
    files: Array.from({ length: 30 }, (_, i) => ({ path: `${WORD}/scripts/${WORD}-${i}.sh`, size: 9_876_543, executable: true, script: i % 2 === 0 })),
    skipped: [
      { folder: `${WORD}/${WORD}-plugin`, reason: "This is a plugin, not a skill: it has a .claude-plugin folder, and Claude Code would load it with all its parts. Add it from the Plugins tab" },
      { folder: `${WORD}/oversized-${WORD}`, reason: `${SENTENCE} ${WORD}` },
      { folder: "linked", reason: "linked/LICENSE is a symbolic link. Agetor does not import links, because they can lead out of the skill." },
    ],
  },
  rules: {
    context: worstContext, managedOnly: true, problems: worstProblems,
    rules: (["allow", "ask", "deny"] as const).flatMap((behavior) => [
      { behavior, rule: `Bash(${COMMAND})`, description: `${SENTENCE} ${WORD}`, source: "local-worktree" as const, sourceLabel: "Only me, this task’s copy of the repository", path: `${FOLDER}/.claude/settings.local.json`, actions: ["remove" as const] },
      { behavior, rule: `mcp__${WORD}__*`, source: "managed" as const, sourceLabel: "Your organization", path: `/Library/Application Support/${WORD}/managed-settings.json`, actions: [] },
    ]),
    folders: [
      { folder: FOLDER, source: "project", sourceLabel: "Shared with the project", path: `${FOLDER}/.claude/settings.json`, actions: ["remove"] },
      { folder: `${FOLDER}/managed`, source: "session", sourceLabel: "This session", path: null, actions: [] },
    ],
  },
  hooks: {
    context: worstContext, events: EVENTS, allDisabled: true, policyOnly: "plugins", problems: worstProblems, managedStillRun: 2,
    hooks: [
      { event: "PreToolUse", matcher: `Edit|Write|mcp__${WORD}__.*`, type: "command", text: COMMAND, config: { type: "command", command: COMMAND, timeout: 600, statusMessage: SENTENCE }, source: "user", sourceLabel: "All my projects", path: `${FOLDER}/.claude/settings.json`, actions: ["edit", "remove"] },
      { event: "PostToolUse", matcher: "", type: "http", text: ADDRESS, config: { type: "http", url: ADDRESS, headers: { [WORD]: "•••" } }, source: "local", sourceLabel: "Only me, this repository", path: `${FOLDER}/.claude/settings.local.json`, actions: ["edit", "remove"] },
      { event: `${WORD}Event`, matcher: WORD, type: WORD, text: "", config: { type: WORD }, source: "plugin", sourceLabel: `Plugin ${PLUGIN}`, path: null, actions: [] },
    ],
  },
  account: {
    harnessId: HARNESS, label: LABEL, claudeVersion: "2.1.350", signIn: "failed", signInError: FAILURE,
    account: { email: EMAIL, organization: `${LABEL} ${WORD}`, subscriptionType: `Claude Enterprise ${WORD}` },
    sections: [
      { title: `Section ${WORD}`, rows: [{ label: WORD, value: FAILURE }, { label: "MCP servers", value: worstServers.map((s) => s.name).slice(0, 8).join(", ") }, { label: "Empty", value: "" }] },
      { title: "Settings", rows: Array.from({ length: 12 }, (_, i) => ({ label: `Setting ${i}`, value: i % 2 ? FOLDER : "on" })) },
    ],
    stack: { ...worstStack, accounts: [
      { harnessId: HARNESS, label: LABEL, isWriteAccount: true, neverConnected: [] },
      { harnessId: "claude-second", label: WORD, isWriteAccount: false, neverConnected: [WORD, "issues", `plugin:${PLUGIN}:${WORD}`, "calendar"] },
      { harnessId: "claude-third", label: "Third", isWriteAccount: false, neverConnected: [] },
    ] },
  },
  accountSignIn: { automaticUrl: ADDRESS, manualUrl: ADDRESS },
  refuse: {
    servers: { error: FAILURE, code: "ext-claude-failed" },
    connectors: { error: FAILURE, code: "ext-claude-failed", link: CLAUDE_CONNECTORS_URL },
    marketplaces: { error: FAILURE, code: "ext-claude-failed" },
    skills: { error: FAILURE, code: "invalid" },
    import: { error: FAILURE, code: "ext-changed" },
    rules: { error: `${FOLDER}/.claude/settings.json was changed by another program. ${SENTENCE}`, code: "ext-settings-conflict", path: `${FOLDER}/.claude/settings.json` },
    folders: { error: SENTENCE, code: "ext-settings-symlink", path: `${FOLDER}/.claude/settings.json` },
    hooks: { error: SENTENCE, code: "ext-settings-conflict", path: `${FOLDER}/.claude/settings.json` },
    code: { error: `${SENTENCE} ${WORD}`, code: "invalid" },
    remove: { error: SENTENCE, code: "ext-settings-unparsable", path: `${FOLDER}/.claude/settings.json` },
    options: { error: FAILURE, code: "ext-claude-failed" },
  },
};

/** The manager's routes, and the label, address and stack of the account in its header. */
async function answerRoutes(page: Page, backend: E2EBackend, answers: Answers): Promise<void> {
  const { port } = new URL(backend.apiBase);
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
  // Only the backend's own: Vite serves the source files of `components/claude-ext/` to the same page.
  await page.route((url) => url.port === port && url.pathname.includes("/claude-ext/"), async (route) => {
    const method = route.request().method();
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
    const parts = new URL(route.request().url()).pathname.split("/claude-ext/")[1]!.split("/");
    const last = parts.at(-1)!;
    const done = (json: unknown, status = 200) => route.fulfill({ status, headers, json });
    if (method === "GET") {
      const lists: Record<string, unknown> = { overview: answers.overview, servers: answers.servers, plugins: answers.plugins, skills: answers.skills, rules: answers.rules, hooks: answers.hooks, account: answers.account };
      if (parts.length === 1) return done(lists[last]);
      return done(last === "options" ? answers.options : answers.details);
    }
    if (parts[0] === "plugins" && last === "install") {
      const accepted = (route.request().postDataJSON() as PluginInstallRequest).acceptCommand !== undefined;
      const refusal: ExtErrorBody = accepted
        ? { error: FAILURE, code: "ext-claude-failed" }
        : { error: `${SENTENCE} ${WORD}`, code: "ext-confirm-command", command: `${COMMAND}\n${COMMAND}`, hash: "h1" };
      return done(refusal, extErrorStatus(refusal.code));
    }
    if (parts[0] === "servers" && last === "sign-in") return done(answers.signIn);
    if (parts[0] === "account" && last === "sign-in") {
      answers.account = { ...answers.account, signIn: "open" };
      return done(answers.accountSignIn);
    }
    if (last === "preview") return done(answers.preview);
    const refusal = answers.refuse[last];
    return refusal ? done(refusal, extErrorStatus(refusal.code)) : done({ ok: true, waiting: 0, held: false });
  });
  await page.route((url) => url.port === port && url.pathname === "/harnesses", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const body = (await response.json()) as HarnessesPayload;
    const member = (harnessId: string, position: number, label: string) => ({ harnessId, position, label, kind: "claude-code" as const, enabled: true });
    const json: HarnessesPayload = {
      ...body,
      harnesses: body.harnesses.map((h) => (h.id === HARNESS ? { ...h, label: answers.label } : h)),
      statuses: body.statuses.map((s) => (s.harnessId === HARNESS ? { ...s, account: { ...s.account, email: answers.email } as typeof s.account } : s)),
      stacks: answers.stacked
        ? [{ id: "stack-1", label: "Work", kind: "claude-code", mirrorMode: "safe", members: [member(HARNESS, 0, answers.label), member("claude-second", 1, WORD)], createdAt: 1, updatedAt: 1, warnings: [] }]
        : [],
    };
    await route.fulfill({ response, json });
  });
}

/* ── Driving it ─────────────────────────────────────────────────────────── */

type Theme = "light" | "dark";

/** Opens the manager and waits for its header, which grows when the account's answer comes. */
async function openManager(page: Page): Promise<Locator> {
  const manager = await openManagerFromTask(page);
  await expect(manager.getByTestId("claude-ext-scope-email")).toBeVisible();
  await expect(manager.getByTestId("claude-ext-scope-loading")).toHaveCount(0);
  return manager;
}

async function openPanel(page: Page, request: APIRequestContext, backend: E2EBackend, theme: Theme, answers: Answers): Promise<void> {
  await page.setViewportSize(NORMAL);
  await putPreference(request, backend, "theme", theme);
  const made = await request.post(`${backend.apiBase}/tasks`, {
    headers: { authorization: `Bearer ${backend.apiToken}` },
    data: { title: answers.title, prompt: "never started", agent: HARNESS, isolation: "none", workdir: tmpdir() },
  });
  expect(made.ok(), `POST /tasks -> ${made.status()}: ${await made.text()}`).toBeTruthy();
  const { id } = (await made.json()) as { id: string };
  await answerRoutes(page, backend, answers);
  await gotoApp(page, backend.bootBase);
  await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  // Nothing moves while it is measured.
  await page.addStyleTag({ content: "*{animation:none!important;transition:none!important;caret-color:transparent!important}" });
  await openTask(page, id);
  await expect(taskNotice(page)).toBeVisible();
}

/** The box of the dialog that is open above everything else. */
const topDialog = (page: Page): Locator => page.getByRole("dialog").last().locator("> div");
const tabContent = (page: Page, tab: ManagerTab): Locator => managerWindow(page).getByTestId(`claude-ext-${tab}`);

/** Opens a tab and waits until what it lists was read. */
async function openTab(page: Page, tab: ManagerTab): Promise<Locator> {
  await openManagerTab(page, tab);
  await expect(managerWindow(page).getByTestId(`claude-ext-${tab}-loading`)).toHaveCount(0);
  return tabContent(page, tab);
}

/** Looks at one thing in both windows, and gathers what is wrong with it. */
class Inspector {
  /** What is wrong, and everywhere it is: most of it is on screen in every look at a tab. */
  private readonly found = new Map<string, Set<string>>();
  private readonly seen: string[] = [];
  constructor(private readonly page: Page, private readonly picture: string) {}

  /**
   * `root` is asked again in each window. `fits`: it is a dialog's panel, which has to be whole inside the window.
   * `open` shows it again in each window, for a popover that a resize closes.
   */
  async look(what: string, root: Locator, { fits = true, open }: { fits?: boolean; open?: () => Promise<void> } = {}): Promise<void> {
    for (const size of SIZES) {
      await this.page.setViewportSize(size);
      await open?.();
      await expect(root).toBeVisible();
      const fails = await root.evaluate(checkLayout, { fits });
      for (const f of fails) this.found.set(f, (this.found.get(f) ?? new Set()).add(`${what} at ${size.width}px`));
      if (SHOTS) await this.shoot(`${what.replace(/[^a-z0-9]+/gi, "-")}-${size.width}`, root);
    }
    this.seen.push(what);
    await this.page.setViewportSize(NORMAL);
  }

  async shoot(name: string, root: Locator): Promise<void> {
    mkdirSync(SHOTS, { recursive: true });
    await root.screenshot({ path: path.join(SHOTS, `${name}-${this.picture}.png`) });
  }

  /** Fails with everything at once. `looked`: how many things there were to look at, so none was left out. */
  done(looked: number): void {
    expect(this.seen, "what was looked at").toHaveLength(looked);
    expect([...this.found].map(([f, where]) => `${f}\n    ${[...where].join(", ")}`).join("\n")).toBe("");
  }
}

/* ── The tests ──────────────────────────────────────────────────────────── */

// The checker itself, so a page it finds nothing on is a page with nothing to find.
test("E4.1 the checker finds each kind of broken layout, and nothing in a sound one", async ({ page }) => {
  const long = "x".repeat(200);
  const broken: [expected: string, html: string][] = [
    ["scrolls sideways", `<div style="overflow:auto"><pre style="margin:0">${long}</pre></div>`],
    ["cut off by", `<div style="overflow:hidden">${long}</div>`],
    ["cut off below", `<div style="overflow:hidden;height:20px">one<br>two<br>three</div>`],
    ["text spills", `<div style="width:120px">${long}</div>`],
    ["spills out of its row", `<div style="display:flex;width:120px"><button style="flex:none;width:160px;height:30px">Remove</button></div>`],
    ["outside the window", `<div style="margin-left:280px;width:120px;height:20px">far</div>`],
    ["overlaps", `<div style="display:flex"><span style="width:80px;flex:none">name</span><button style="margin-left:-40px;height:30px">Remove</button></div>`],
    ["cut to", `<div style="display:flex;width:100px"><span title="${long}" style="flex:0 0 20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${long}</span></div>`],
    ["no tooltip", `<div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${long}</div>`],
    ["squeezed into", `<p style="width:60px;line-height:16px">one after another all of these words stand below each other here</p>`],
    ["a target of 16x16", `<button aria-label="Close" style="width:16px;height:16px;padding:0"></button>`],
    ["text spills", `<div style="height:20px;overflow-y:auto"><div style="height:40px"></div><div style="width:100px;white-space:nowrap">${long}</div></div>`],
    ["without a name", `<button style="width:30px;height:30px"></button>`],
    ["contrast", `<p style="color:#999">pale</p>`],
  ];
  const sound = `<div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${long}">${long}</div><div style="overflow-y:auto;overflow-wrap:anywhere">${long}</div><button style="height:30px">Remove</button>`;
  const root = page.locator("#root");
  const check = async (html: string): Promise<string[]> => {
    await page.setContent(`<!doctype html><body style="margin:0;background:#fff;color:#111;font:12px/16px system-ui"><div id="root" style="width:300px">${html}</div>`);
    return root.evaluate(checkLayout, { fits: true });
  };
  for (const [expected, html] of broken) expect((await check(html)).join("\n"), html).toContain(expected);
  expect(await check(sound)).toEqual([]);
  await page.setViewportSize({ width: 200, height: 200 });
  expect((await check(sound)).join("\n")).toContain("does not fit the window");
});

for (const theme of ["light", "dark"] as const) {
  test.describe(theme, () => {
    test.setTimeout(240_000);

    test(`E4.1 every tab holds the worst names and 60 servers, ${theme}`, async ({ page, request, backend }) => {
      await openPanel(page, request, backend, theme, structuredClone(WORST));
      await openManager(page);
      const inspector = new Inspector(page, `${theme}-worst`);
      for (const tab of MANAGER_TABS) {
        const content = await openTab(page, tab);
        if (tab === "servers") {
          await expect(content.getByTestId("claude-ext-servers-row")).toHaveCount(60);
          await serverRow(page, `user_${WORD}`).getByTestId("claude-ext-servers-details").click();
        }
        // A folder that long is cut, with an ellipsis, in the text itself.
        if (tab === "plugins") await expect(content.getByTestId(`claude-ext-plugins-elsewhere-${PLUGIN}-1@${MARKET}`)).toContainText(`Installed for another repository: ${FOLDER.slice(0, 80)}`);
        await inspector.look(`tab ${tab}`, topDialog(page));
      }
      inspector.done(MANAGER_TABS.length);
    });

    test(`E4.1 the forms of every tab hold the worst text and errors, ${theme}`, async ({ page, request, backend }) => {
      await openPanel(page, request, backend, theme, structuredClone(WORST));
      const manager = await openManager(page);
      const inspector = new Inspector(page, `${theme}-worst`);
      const id = (testId: string) => manager.getByTestId(`claude-ext-${testId}`);
      const look = (what: string) => inspector.look(what, topDialog(page));

      // Servers: the three ways to add one, each with what is wrong with it, and the three ways to edit one.
      await openTab(page, "servers");
      await id("servers-add-open").click();
      await id("servers-add-submit").click();
      await expect(id("servers-add-form").getByRole("alert").first()).toBeVisible();
      await look("add a program, empty");
      await id("servers-add-type-http").click();
      await id("servers-add-name").fill("docs");
      await id("servers-add-url").fill(`https://example.com/${WORD}`);
      await id("servers-add-more").click();
      await id("servers-add-submit").click();
      await expect(id("servers-add-error")).toBeVisible();
      await look("add an address, refused");
      await id("servers-add-mode-paste").click();
      await id("servers-paste-text").fill(JSON.stringify({ mcpServers: { [WORD]: longEntry, second: { type: "http", url: `https://example.com/${WORD}`, oauth: { clientId: WORD } } } }));
      await expect(id("servers-paste-preview")).toBeVisible();
      await id("servers-paste-submit").click();
      await expect(id("servers-paste-error")).toBeVisible();
      await look("paste, refused");
      await id("servers-add-mode-connector").click();
      await id("servers-connector-name").fill(WORD);
      await id("servers-connector-url").fill(`https://example.com/${WORD}`);
      await id("servers-connector-submit").click();
      await expect(id("servers-connector-error")).toBeVisible();
      await look("add a connector, refused");
      await id("servers-connector-cancel").click();
      for (const [name, kind] of [[`user_${WORD}`, "program"], [`remote_${WORD}`, "address"], ["asjson", "JSON"]] as const) {
        await serverRow(page, name).getByTestId("claude-ext-servers-edit").click();
        await expect(id("servers-edit-form")).toBeVisible();
        await look(`edit a server as ${kind}`);
        await id("servers-edit-cancel").click();
      }
      const remote = serverRow(page, `remote_${WORD}`);
      await remote.getByTestId("claude-ext-servers-sign-in").click();
      await id("servers-sign-in-flow-paste").click();
      await look("sign in to a server");
      await id("servers-sign-in-flow-cancel").click();

      await openTab(page, "plugins");
      await id("plugins-marketplace-source").fill(ADDRESS);
      await id("plugins-marketplace-add").click();
      await confirmDialog(page).getByRole("button", { name: "Add marketplace" }).click();
      await expect(id("plugins-marketplaces").getByRole("alert")).toBeVisible();
      await look("add a marketplace, refused");

      await openTab(page, "skills");
      await id("skills-create").click();
      await id("skills-create-submit").click();
      await expect(id("skills-create-form").getByRole("alert").first()).toBeVisible();
      await look("new skill, empty");
      await id("skills-create-name").fill("a-skill");
      await id("skills-create-description").fill(SENTENCE);
      await id("skills-create-submit").click();
      await expect(id("skills-create-error")).toBeVisible();
      await look("new skill, refused");
      await id("skills-create-cancel").click();
      await id("skills-import").click();
      await look("import skills");
      await id("skills-import-kind-git").click();
      await id("skills-import-git").fill("https://git.example.com/skills.git");
      await id("skills-import-look").click();
      const review = id("skills-import-review");
      await expect(review).toBeVisible();
      // What a skill turns on, its whole SKILL.md, the folders left out and the way to the Plugins tab, all at once.
      await expect(id(`skills-import-turns-on-${WORD}`).getByRole("listitem")).toHaveCount(2);
      await id(`skills-import-read-${WORD}`).click();
      await expect(id(`skills-import-text-${WORD}`)).toContainText(SENTENCE);
      await expect(id("skills-import-skipped-row")).toHaveCount(3);
      await expect(id("skills-import-open-plugins")).toBeVisible();
      await id("skills-import-submit").click();
      await expect(id("skills-import-error")).toBeVisible();
      await look("files of an import, refused");
      for (const name of [WORD, "second"]) await id(`skills-import-choose-${name}`).click();
      await expect(id("skills-import-none")).toBeVisible();
      await look("files of an import, none chosen");
      await id("skills-import-cancel").click();

      await openTab(page, "permissions");
      await id("permissions-rule-remove").first().click();
      await expect(id("permissions-failure")).toBeVisible();
      await id("permissions-add-rule").click();
      await id("permissions-rule-text").fill(`Bash(${COMMAND})`);
      await id("permissions-rule-form-submit").click();
      await expect(id("permissions-form-failure")).toBeVisible();
      await look("add a rule, refused");
      await id("permissions-rule-form-cancel").click();
      await id("permissions-add-folder").click();
      await id("permissions-folder-form-submit").click();
      await look("add a folder, empty");
      await id("permissions-folder-form-cancel").click();

      await openTab(page, "hooks");
      await id("hooks-add").click();
      await id("hooks-form-submit").click();
      await expect(id("hooks-form").getByRole("alert").first()).toBeVisible();
      await look("add a hook, empty");
      await id("hooks-form-cancel").click();
      await id("hooks-row-edit").first().click();
      await look("edit a hook");
      await id("hooks-form-cancel").click();

      await openTab(page, "account");
      await id("account-check-claude-second").click();
      await id("account-sign-in").click();
      await expect(id("account-link")).toBeVisible();
      await expect(id("account-open-failed")).toBeVisible();
      await id("account-code").fill(WORD);
      await id("account-send-code").click();
      await expect(id("account-code-form").getByRole("alert")).toBeVisible();
      await look("sign in to the account");

      inspector.done(19);
    });

    test(`E4.1 the dialogs over the manager fit, scroll and keep their buttons, ${theme}`, async ({ page, request, backend }) => {
      const answers = structuredClone(WORST);
      answers.servers.context.turnOpen = false;
      await openPanel(page, request, backend, theme, answers);
      const manager = await openManager(page);
      const inspector = new Inspector(page, `${theme}-worst`);
      const id = (testId: string) => manager.getByTestId(`claude-ext-${testId}`);
      /** Its last button can be reached in the smallest window. */
      const look = async (what: string, button: string) => {
        await inspector.look(what, topDialog(page));
        await page.setViewportSize(NARROW);
        const last = topDialog(page).getByRole("button", { name: button, exact: true });
        await last.scrollIntoViewIfNeeded();
        await expect(last).toBeInViewport({ ratio: 1 });
        await page.setViewportSize(NORMAL);
      };
      const cancel = async () => {
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toHaveCount(1);
      };

      await openTab(page, "servers");
      await serverRow(page, `rejected_${WORD}`).getByTestId("claude-ext-servers-approve").click();
      await look("approve a server", "Approve");
      await cancel();
      await serverRow(page, `user_${WORD}`).getByTestId("claude-ext-servers-remove").click();
      await look("remove a server", "Remove");
      await cancel();

      await openTab(page, "plugins");
      await id(`plugins-install-${PLUGIN}-0@${MARKET}`).click();
      const install = page.getByTestId("claude-ext-plugins-confirm");
      await expect(install.getByTestId("claude-ext-plugins-contents")).toBeVisible();
      await look("install a plugin", "Install");
      await install.getByTestId("claude-ext-plugins-confirm-install").click();
      await expect(install).toHaveAttribute("data-step", "command");
      await look("confirm a plugin’s command", "Run it and install");
      await install.getByTestId("claude-ext-plugins-confirm-accept").click();
      await expect(install.getByTestId("claude-ext-plugins-confirm-error")).toBeVisible();
      await look("install a plugin, refused", "Run it and install");
      await cancel();
      await id(`plugins-options-${PLUGIN}@${MARKET}`).click();
      const options = page.getByTestId("claude-ext-plugins-options");
      await options.getByTestId("claude-ext-plugins-option-strict-off").click();
      await options.getByTestId("claude-ext-plugins-options-save").click();
      await expect(options.getByRole("alert").first()).toBeVisible();
      await look("options of a plugin", "Save options");
      await cancel();
      await id(`plugins-uninstall-${PLUGIN}@${MARKET}`).click();
      await look("uninstall a plugin", "Uninstall");
      await cancel();
      await id("plugins-marketplace-source").fill(ADDRESS);
      await id("plugins-marketplace-add").click();
      await look("confirm a marketplace", "Add marketplace");
      await cancel();
      // It names the plugin installed from it for another repository.
      await id(`plugins-marketplace-remove-${WORD}`).click();
      await expect(confirmDialog(page)).toContainText(`For other repositories: “${WORD.slice(0, 40)}`);
      await look("remove a marketplace", "Remove");
      await cancel();

      await openTab(page, "hooks");
      await id("hooks-row-edit").first().click();
      await id("hooks-form-submit").click();
      await look("confirm a hook", "Save hook");
      await cancel();
      await inspector.look("the events of a hook", page.getByTestId("claude-ext-hooks-form-event-popover"), {
        open: () => id("hooks-form-event-trigger").click(),
      });

      inspector.done(11);
    });

    test(`E4.1 the notice of a task holds every request and warning, ${theme}`, async ({ page, request, backend }) => {
      await openPanel(page, request, backend, theme, structuredClone(WORST));
      const inspector = new Inspector(page, `${theme}-worst`);
      const notice = taskNotice(page);
      await notice.getByTestId("claude-ext-notice-ask-send").click({ timeout: 15_000 });
      await expect(notice.getByRole("alert").filter({ hasText: "This is required." })).toBeVisible();
      await inspector.look("the notice of a task", notice, { fits: false });
      // It leaves room for the conversation and the message box, and does not become an empty strip itself.
      const panel = runPanel(page);
      const high = async (box: Locator): Promise<number> => (await box.boundingBox())!.height;
      const essentials = async (where: string): Promise<void> => {
        await expect.soft(panel.getByTestId("send-textarea"), `the message box ${where}`).toBeInViewport({ ratio: 1 });
        expect.soft(await high(notice), `the notice ${where}`).toBeGreaterThanOrEqual(55);
      };
      const roomFor = async (where: string, conversation: number): Promise<void> => {
        await essentials(where);
        expect.soft(await high(panel.getByTestId("transcript-log")), `the conversation ${where}`).toBeGreaterThanOrEqual(conversation);
        expect.soft(await high(panel.getByTestId("task-panel-tabs")), `the tabs ${where}`).toBeGreaterThanOrEqual(32);
        await expect.soft(panel.getByTestId("task-panel-waiting"), `the bar of what waits ${where}`).toBeInViewport({ ratio: 1 });
      };
      for (const size of SIZES) {
        await page.setViewportSize(size);
        expect.soft(await high(notice)).toBeLessThanOrEqual(size.height * 0.45 + 1);
        await roomFor(`at ${size.width}px`, 60);
      }
      // What a short window has left is shared, and the two that matter most come first.
      for (const height of [800, 760]) {
        await page.setViewportSize({ width: NORMAL.width, height });
        await roomFor(`in a window of ${height}px`, 30);
      }
      // On another tab the notice is not there: the count in the header and the bar say that something waits, and the bar leads back.
      await panel.getByTestId("task-panel-tab-terminal").click();
      await expect.poll(() => high(panel.getByTestId("terminals-section"))).toBeGreaterThan(100);
      await expect(notice).toBeHidden();
      await expect(panel.getByTestId("claude-ext-badge")).toBeInViewport({ ratio: 1 });
      await expect(panel.getByTestId("send-textarea")).toBeInViewport({ ratio: 1 });
      await panel.getByTestId("task-panel-waiting-jump").click();
      await expect(notice).toBeVisible();
      await expect(notice.getByTestId("claude-ext-notice-ask").first()).toBeInViewport();
      await essentials("after the way back from the terminal");
      inspector.done(1);
    });
  });
}

// Pictures for a person, each whole: the window is made as high as the tab's content.
if (SHOTS) {
  for (const theme of ["light", "dark"] as const) {
    for (const [content, answers] of [["realistic", REALISTIC], ["worst", WORST]] as const) {
      test(`E4.1 pictures of every tab, ${theme}, ${content}`, async ({ page, request, backend, browserName }) => {
        test.skip(browserName !== "chromium", "one engine is enough for a person to look at");
        test.setTimeout(180_000);
        await openPanel(page, request, backend, theme, structuredClone(answers));
        const inspector = new Inspector(page, `${theme}-${content}`);
        await inspector.shoot("notice", taskNotice(page));
        await openManager(page);
        for (const tab of MANAGER_TABS) {
          await openTab(page, tab);
          const content = (await tabContent(page, tab).boundingBox())!.height;
          const header = (await managerTab(page, tab).boundingBox())!.y - (await topDialog(page).boundingBox())!.y;
          await page.setViewportSize({ width: NORMAL.width, height: Math.max(NORMAL.height, Math.ceil((content + header + 60) / 0.85)) });
          // A tab that moved from under the pointer would keep its hover colour.
          await page.mouse.move(0, 0);
          await inspector.shoot(tab, topDialog(page));
          await page.setViewportSize(NORMAL);
        }
      });
    }
  }
}
