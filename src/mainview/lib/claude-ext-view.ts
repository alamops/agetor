/**
 * What the Claude extensions manager says about the state it is given: words, tones and counts, with no state and no request of
 * its own (docs/plans/claude-mcp-plugins-parity.md §3.15, §7.5). What may be done with a row is not decided here: the core sends
 * it (`actions`, `ExtContext.scopes`).
 */
import type { ApprovedConnects, ExtConfigScope, ExtContext, ExtProjectAccess, Overview, ServerRow, ServerRowStatus } from "../../shared/claude-ext.ts";
import { escapeControlChars } from "../../shared/terminal-text.ts";
import type { ClaudeExtIntent } from "./claude-ext-store.ts";

export type ExtTone = "success" | "warning" | "danger" | "muted";

/** A small status badge in each tone. */
export const EXT_TONE_CLASS: Record<ExtTone, string> = {
  success: "border border-success/40 text-success",
  warning: "border border-warning/40 text-warning",
  danger: "border border-danger/40 text-danger",
  muted: "border border-border text-muted-foreground",
};

/* ── Sentences used in more than one place ──────────────────────────────── */

/** Under "Restart session", everywhere it is offered. */
export const RESTART_SESSION_NOTE =
  "This ends the running Claude process and its background commands. The conversation continues with your next message.";

/** Before a change of the tool list, in a session with a conversation (`ExtContext.hasConversation`). */
export const CONVERSATION_COST_NOTE =
  "This changes the tools of a conversation that has already started, so its next message reads the whole conversation again at full price.";

/** On the on/off switch of a server. */
export const SERVER_SWITCH_NOTE = "This applies to this repository on this account, in every task and in the terminal.";

/** Why nothing of the repository is listed, and only "All my projects" is offered. Null: it is listed. */
export const PROJECT_ACCESS_NOTE: Record<ExtProjectAccess, string | null> = {
  listed: null,
  account: "Open this from a task to see what its repository adds.",
  "not-started": "Start the task once to see what this repository adds.",
  untrusted: "Trust this folder first to see what it adds.",
  "multi-repository": "This task has several repositories, so only “All my projects” can be changed from here.",
};

/* ── Servers ────────────────────────────────────────────────────────────── */

export interface ExtStatusView {
  tone: ExtTone;
  label: string;
}

const STATUS_VIEW: Record<Exclude<ServerRowStatus, "approved-waiting">, ExtStatusView> = {
  connected: { tone: "success", label: "Connected" },
  "needs-auth": { tone: "warning", label: "Needs sign-in" },
  failed: { tone: "danger", label: "Failed" },
  pending: { tone: "muted", label: "Connecting" },
  disabled: { tone: "muted", label: "Off" },
  "held-new": { tone: "warning", label: "Needs approval" },
  "held-changed": { tone: "warning", label: "Changed, needs approval" },
  rejected: { tone: "muted", label: "Rejected" },
  hidden: { tone: "muted", label: "Hidden" },
  unidentified: { tone: "warning", label: "Choose a connector to hide" },
  "removed-from-file": { tone: "warning", label: "Removed from the file, still running" },
  "not-loaded": { tone: "muted", label: "Not loaded in this session" },
};

/** Waiting for nobody is muted; waiting for the user is a warning. */
const APPROVED_VIEW: Record<ApprovedConnects, ExtStatusView> = {
  now: { tone: "muted", label: "Approved, connecting" },
  "turn-end": { tone: "muted", label: "Connects when this turn ends" },
  apply: { tone: "warning", label: "Approved, waits for “Apply now”" },
  restart: { tone: "warning", label: "Approved, loads after “Restart session”" },
  // The account's own arguments make its sessions strict: a restart would start it the same way, so none is offered.
  "not-in-session": { tone: "muted", label: "Approved, not loaded in this account’s sessions" },
};

export function serverStatusView(row: Pick<ServerRow, "status" | "project" | "violation">): ExtStatusView {
  if (row.violation) return { tone: "danger", label: "Running without approval" };
  if (row.status === "approved-waiting") return APPROVED_VIEW[row.project?.connects ?? "restart"];
  return STATUS_VIEW[row.status];
}

/* ── The signs of what waits for the user ───────────────────────────────── */

/** On the manager's button, for a session of an older host. */
export const RESTART_TO_MANAGE = "Restart session to manage";

export interface ManagerSigns {
  /** How many things need the user. Above 0: the notice shows, and so does the dot on the Conversation tab seen from another one. */
  waiting: number;
  /** On the manager's button: what waits, as a warning; else the servers that are just not connected, muted; else none. The two are never added up. */
  badge: { count: number; tone: "warning" | "muted" } | null;
  /** The button's tooltip. Its accessible name is fixed text, not this. */
  title: string;
}

/**
 * Everything that tells the user something waits in the extensions, from one reading of the overview: the notice on the
 * Conversation tab, the dot on that tab, and the count and the tooltip of the button. They are decided together so that none of
 * them can be quiet about what another one shows.
 */
export function managerSigns(o: Overview | null): ManagerSigns {
  const title = o && !o.supported ? RESTART_TO_MANAGE : "MCP servers, plugins and skills";
  if (!o) return { waiting: 0, badge: null, title };
  // Servers that run without approval, a session without servers and a useful restart are one box of the notice: often one is why the other is there.
  const trouble = Math.max(o.violations.length, o.strict !== null || (o.restart !== null && o.session === "live") ? 1 : 0);
  const waiting = trouble + o.attention.length + o.pending.length + o.asks.length + o.waitingChanges;
  const quiet = o.supported ? o.quiet : 0;
  const badge = waiting > 0 ? { count: waiting, tone: "warning" as const } : quiet > 0 ? { count: quiet, tone: "muted" as const } : null;
  if (!o.supported || !badge) return { waiting, badge, title };
  return { waiting, badge, title: `${title}: ${badge.count} ${
    waiting > 0 ? (waiting === 1 ? "thing needs you" : "things need you") : quiet === 1 ? "server is not connected" : "servers are not connected"
  }` };
}

export const managerButtonTitle = (overview: Overview | null): string => managerSigns(overview).title;

/* ── Where a change can be kept ─────────────────────────────────────────── */

/**
 * The scopes to offer, for `ScopePicker`'s `allowed`. The core decides them; until it answered only the account's own is safe to
 * offer. `kinds` leaves out those a form cannot use (a skill is never `local`).
 */
export function allowedScopes(
  context: Pick<ExtContext, "scopes"> | null,
  kinds: readonly ExtConfigScope[] = ["user", "local", "project"],
): ExtConfigScope[] {
  const offered = context?.scopes ?? ["user"];
  return kinds.filter((k) => offered.includes(k));
}

/* ── Confirming what a slash command asked for ──────────────────────────── */

export interface IntentConfirm {
  title: string;
  description: string;
  confirmLabel: string;
}

/** Typed text, shown whole: a character that hides or reorders text is written out. */
const typed = (text: string | undefined): string => `“${escapeControlChars(text ?? "")}”`;

/**
 * The confirmation an intent pre-fills. Null for `focus`, which only scrolls, and for one that names nothing to act on.
 * `context` is the open list's, null until it was read.
 */
export function intentConfirm(
  intent: ClaudeExtIntent,
  context: Pick<ExtContext, "turnOpen" | "hasConversation" | "harnessLabel" | "email"> | null,
): IntentConfirm | null {
  const name = intent.focus?.trim();
  const argument = intent.argument?.trim();
  switch (intent.kind) {
    case "focus":
      return null;
    case "reconnect":
      return name
        ? { title: `Reconnect ${typed(name)}?`, description: "Its connection is closed and opened again.", confirmLabel: "Reconnect" }
        : null;
    case "enable":
      return name ? { title: `Switch on ${typed(name)}?`, description: SERVER_SWITCH_NOTE, confirmLabel: "Switch on" } : null;
    case "disable":
      return name ? { title: `Switch off ${typed(name)}?`, description: SERVER_SWITCH_NOTE, confirmLabel: "Switch off" } : null;
    case "install":
      return argument
        ? {
            title: `Install ${typed(argument)}?`,
            description: "A plugin can add MCP servers, hooks and skills, which run on this computer with your permissions.",
            confirmLabel: "Install",
          }
        : null;
    case "marketplace-add":
      return argument
        ? {
            title: "Add this marketplace?",
            description: `Plugins from ${typed(argument)} can then be installed. Adding it installs nothing.`,
            confirmLabel: "Add marketplace",
          }
        : null;
    case "login": {
      const account = context ? `${escapeControlChars(context.harnessLabel)}${context.email ? ` (now ${escapeControlChars(context.email)})` : ""}` : "this account";
      return {
        title: "Sign in to Claude?",
        description: `This opens Claude’s sign-in page in your browser for ${account}. Sessions that are running keep the old sign-in until they are restarted.`,
        confirmLabel: "Open in browser",
      };
    }
    case "reload":
      return {
        title: "Reload plugins, skills and MCP servers?",
        description: context?.turnOpen
          ? "Claude is working, and a reload is only possible between turns. Wait until this turn ends."
          : context?.hasConversation
            ? "If that changes this conversation’s tools, you are asked first: its next message would read the whole conversation again at full price."
            : "Changes made outside this session are picked up.",
        confirmLabel: "Reload",
      };
  }
}
