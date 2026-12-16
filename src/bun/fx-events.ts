/**
 * The ids of the rows the fx ACP driver saves (`fx-acp.ts`, docs/architecture/harness-fx.md,
 * docs/plans/agent-host-claude-sdk.md T51, F36). An ACP row's id is a pure function of the run and of the
 * host log record the row came from, so replaying the same log, or a prefix of it and then the rest, yields the
 * ids a live run yields, and a full replay is safe (`INSERT OR IGNORE`; boot skips ids the task already saw):
 *
 *   `assistant:<run>:<record seq>:<index>`, `thinking:<run>:<record seq>:<index>`,
 *   `status:<run>:<record seq>:<index>`, `tool_use:<run>:<record seq>:<index>`
 *
 * and, for a tool row, `fx:tool:<run>:<tool call id>:use|result|sent-files:use|sent-files:result`: the run id is
 * in it, because the agent's own tool call id repeats from turn to turn and boot skips an id the task has seen
 * in an earlier run. The index counts the rows of one kind issued for one record. No shared counter, no clock,
 * no randomness.
 */

export type FxRowKind = "assistant" | "thinking" | "status" | "tool_use";

export type FxToolPhase = "use" | "result" | "sent-files:use" | "sent-files:result";

/** `<kind>:<run>:<record seq>:<index>`, and `<kind>:<run>:h<n>:<record seq>:<index>` for the nth host of the run, n above 1: a second host's
 *  log numbers its records from 1 again, and the first host's rows already hold those ids. The first host's ids are unchanged. */
export function fxRowLineUuid(kind: FxRowKind, runId: string, seq: number, index: number, hostOrdinal = 1): string {
  return `${kind}:${runId}:${Number.isInteger(hostOrdinal) && hostOrdinal > 1 ? `h${hostOrdinal}:` : ""}${seq}:${index}`;
}

/** `fx:tool:<run>:<tool call id>:<phase>`. */
export function fxToolLineUuid(runId: string, toolCallId: string, phase: FxToolPhase): string {
  return `fx:tool:${runId}:${toolCallId}:${phase}`;
}

/**
 * Hands out the ids of one driver. The index is the number of ids of that kind this driver has issued for that
 * record, so it is a function of the log alone: the same records walked again give the same ids.
 */
export class FxRowIds {
  private readonly issued = new Map<string, number>();

  constructor(readonly runId: string, readonly hostOrdinal = 1) {}

  next(kind: FxRowKind, seq: number): string {
    const key = `${kind}:${seq}`;
    const index = this.issued.get(key) ?? 0;
    this.issued.set(key, index + 1);
    return fxRowLineUuid(kind, this.runId, seq, index, this.hostOrdinal);
  }

  tool(toolCallId: string, phase: FxToolPhase): string {
    return fxToolLineUuid(this.runId, toolCallId, phase);
  }
}
