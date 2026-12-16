/**
 * Antigravity's ids and row bodies for the ACP driver (`antigravity-acp.ts`), in one place with no driver, no
 * database and no child process in it (docs/architecture/harness-antigravity.md,
 * docs/plans/agent-host-claude-sdk.md T50, F36, F37).
 *
 * A row's id is a pure function of the run and of the host log record the row came from, so replaying the same
 * log, or a prefix of it and then the rest, gives the rows a live run gives. A saved row is `INSERT OR IGNORE`d and
 * boot skips every id the task has already seen, so an id that repeats across turns would drop a later turn's
 * output:
 *
 *   `assistant:<run>:<record seq>:<index>`, `thinking:<run>:<record seq>:<index>`, `status:<run>:<record seq>:<index>`,
 *   `stderr:<run>:<record seq>:<index>`, `plan:<run>:<record seq>:<index>`
 *   `tool_call:<run>:<tool call id>:started|completed` (the run id is in it; agy's own tool call id is stable)
 *
 * The index counts the ids of one kind issued for one record. No shared counter, no clock, no random number.
 */

export type AntigravityRowKind = "assistant" | "thinking" | "status" | "stderr" | "plan";

/** `<kind>:<run>:<record seq>:<index>`, and `<kind>:<run>:h<n>:<record seq>:<index>` for the nth host of the run, n above 1: a second host's
 *  log numbers its records from 1 again, and the first host's rows already hold those ids. The first host's ids are unchanged. */
export function antigravityRowLineUuid(kind: AntigravityRowKind, runId: string, seq: number, index: number, hostOrdinal = 1): string {
  return `${kind}:${runId}:${Number.isInteger(hostOrdinal) && hostOrdinal > 1 ? `h${hostOrdinal}:` : ""}${seq}:${index}`;
}

/** `tool_call:<run>:<tool call id>:started|completed`. */
export function antigravityToolLineUuid(runId: string, toolCallId: string, phase: "started" | "completed"): string {
  return `tool_call:${runId}:${toolCallId}:${phase}`;
}

/**
 * Hands out the ids of one driver. The index is the number of ids of that kind this driver has issued for that
 * record, so it is a function of the log alone: the same records walked again give the same ids.
 */
export class AntigravityRowIds {
  private readonly issued = new Map<string, number>();

  constructor(private readonly runId: string, private readonly hostOrdinal = 1) {}

  next(kind: AntigravityRowKind, seq: number): string {
    const key = `${kind}:${seq}`;
    const index = this.issued.get(key) ?? 0;
    this.issued.set(key, index + 1);
    return antigravityRowLineUuid(kind, this.runId, seq, index, this.hostOrdinal);
  }

  tool(toolCallId: string, phase: "started" | "completed"): string {
    return antigravityToolLineUuid(this.runId, toolCallId, phase);
  }
}

/** The card of a `session/request_permission` or `elicitation/create` request, with the id every replay of the
 *  request derives again (agy's request ids are unique within one run: each run is its own child). */
export function antigravityCardId(runId: string, kind: "permission" | "question", rpcId: number | string): string {
  return `antigravity-${kind}:${runId}:${typeof rpcId}:${rpcId}`;
}

/** The `tool_use` body of a tool call. */
export function antigravityToolUseData(toolCallId: string, name: string, input: unknown): string {
  return JSON.stringify({ id: toolCallId, name, input, serverSide: false });
}

/** The `tool_result` body of a tool call. */
export function antigravityToolResultData(toolCallId: string, content: unknown, isError: boolean): string {
  return JSON.stringify({ toolUseId: toolCallId, content, isError });
}

/** The synthetic `TodoWrite` row of a `plan` update (the full list each time, so the last one wins). */
export function antigravityPlanToolData(id: string, todos: Array<{ content: string; status: string; activeForm: string }>): string {
  return JSON.stringify({ id, name: "TodoWrite", input: { todos }, serverSide: false });
}
