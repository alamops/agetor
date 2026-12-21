// What a host mode is (docs/plans/agent-host-claude-sdk.md §3.1). `main.ts` keeps a table of
// `HostModeFactory` by `HostMode`; `acp`, `oneshot` and `server` are in it, and `claude-sdk`
// is added by `host/claude-sdk-mode.ts`. A mode owns its agent: it starts it, records what it
// does, and says when it is busy and when it is done.

import type { ClaudeExtOp, ClaudeExtOpError } from "../../shared/claude-ext.ts";
import type { HostConfig } from "./host-config.ts";
import type { HostLog } from "./log.ts";
import type { HostCommand, HostLaunch } from "./protocol.ts";

export interface HostModeContext {
  launch: HostLaunch;
  /** The log: a mode records with `log.append`, and never writes anywhere else. */
  log: HostLog;
  config: HostConfig;
  /** Is a core connected right now? */
  connected(): boolean;
  /** Be told when a core connects (true) or the connected one goes (false). */
  onConnectionChange(cb: (connected: boolean) => void): void;
}

/** Why a `request` was not done. The host sends `code` and `message` to the core as they are, so a mode puts no secret in
 *  the message. The core's `HostClient.request` rejects with the same class. */
export class ExtOpError extends Error {
  readonly code: ClaudeExtOpError;
  constructor(code: ClaudeExtOpError, message: string) {
    super(message);
    this.name = "ExtOpError";
    this.code = code;
  }
}

export interface HostModeHandle {
  /** Run a command from the core, after it was logged and acked. Called one at a time, in order.
   *  `stop` is not passed here: the host calls `stop()`. */
  command(cmd: HostCommand): void | Promise<void>;
  /** Answer a question of the core about the live session, or change its servers. Not a command: it is not logged, and it runs
   *  beside the command queue, so several may be open at once and a slow one delays no message. Throws `ExtOpError`; any other
   *  error reaches the core as `failed` with its message. Absent: every request is answered `unsupported`. */
  request?(op: ClaudeExtOp, args: unknown): Promise<unknown>;
  /** True while the agent is working or something waits on the user: a running turn, an open
   *  question, a listed background task, a scheduled wake-up, an unread message. The host's
   *  idle exit (`launch.idleMs`) counts only while this is false. */
  isBusy(): boolean;
  /** Whether a `stop` with `ifIdle` (the core ending an idle session: past the idle-session cap, or a quit that keeps tasks)
   *  may end this agent now. Stricter than `!isBusy()` where the mode can say more (Claude: an ambient background task the
   *  SDK lists counts too). Absent: `!isBusy()`. */
  idleForRelease?(): boolean;
  /** End the agent, gracefully where its mode knows how, and resolve when it has gone. `leaderOnly` (a one-shot agent
   *  that lingers after its turn): signal the agent's own process only and leave what it started running (nothing of Agetor's ends it once the host has left). */
  stop(opts?: { leaderOnly?: boolean }): Promise<void>;
  /** Resolves once the agent has exited and its `exit` record is written, or after a `fail`
   *  record when it never started. */
  done: Promise<void>;
}

export type HostModeFactory = (ctx: HostModeContext) => HostModeHandle | Promise<HostModeHandle>;
