/**
 * A change to one account's Claude configuration (docs/plans/claude-mcp-plugins-parity.md §3.11, §7.2). In a stack it is made on
 * the first account, whichever one was asked, because the mirror copies that one over the others; the copy follows as soon as the
 * change is done. Sign-ins do not come here: they belong to one account and are never copied.
 */

import type { ExtStackView } from "../../shared/claude-ext.ts";
import type { Harness, HarnessStack } from "../../shared/types.ts";
import { harnesses } from "../db-async.ts";
import { mirrorStack, withAccountConfigLock, type MirrorResult } from "../harness-mirror.ts";
import { harnessStacks } from "../harness-stacks.ts";
import { ExtError, type AccountWrite } from "./types.ts";

export interface AccountWriteDeps {
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** `harnessStacks.getByMember`, by the account's own id. */
  stackOf(harnessId: string): Promise<HarnessStack | null>;
  /** The queue of one account that every mirror write and Restore of it also runs in. It cannot be re-entered. */
  withLock: typeof withAccountConfigLock;
  /** Copies the first account over every other one. Takes the lock of each account it writes. */
  mirror(stack: HarnessStack): Promise<MirrorResult>;
}

const realDeps: AccountWriteDeps = {
  getHarness: (id) => harnesses.getByIdOrKind(id),
  stackOf: (harnessId) => harnessStacks.getByMember(harnessId),
  withLock: withAccountConfigLock,
  mirror: (stack) => mirrorStack(stack, {}),
};

function viewOf(stack: HarnessStack | null): ExtStackView | null {
  const first = stack?.members[0];
  if (!stack || !first) return null;
  return {
    writeAccount: first.harnessId,
    members: stack.members.map((m) => m.harnessId),
    // Safe mode promises to leave the other accounts' rules and hooks alone (docs/architecture/harness-stacks.md).
    mirrorsSettings: stack.mirrorMode !== "safe",
  };
}

/** An account's place in a stack, or null when it is in none. `harnessId` may be a kind, as `Task.agent` can. */
export type StackView = (harnessId: string) => Promise<ExtStackView | null>;

export function makeStackView(overrides: Partial<Pick<AccountWriteDeps, "getHarness" | "stackOf">> = {}): StackView {
  const deps = { ...realDeps, ...overrides };
  return async (harnessId) => viewOf(await deps.stackOf((await deps.getHarness(harnessId))?.id ?? harnessId));
}

export function makeAccountWrite(overrides: Partial<AccountWriteDeps> = {}): AccountWrite {
  const deps: AccountWriteDeps = { ...realDeps, ...overrides };

  async function copyToStack(writeAccount: string): Promise<void> {
    // Read again: the stack can have been edited or removed while the change ran, and its mode says what may be copied.
    const stack = await deps.stackOf(writeAccount);
    if (!stack || stack.members[0]?.harnessId !== writeAccount) return;
    const { warnings } = await deps.mirror(stack);
    if (warnings.length > 0) console.warn(`[agetor:claude-ext] copying a change to the other accounts of a stack: ${warnings.join("; ")}`);
  }

  /** `fn` must not write to the account through this function again: the lock would wait for itself. */
  return async function withAccountWrite<T>(
    harnessId: string,
    fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>,
  ): Promise<T> {
    const harness = await deps.getHarness(harnessId);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    const place = async (): Promise<ExtStackView> =>
      viewOf(await deps.stackOf(harness.id)) ?? { writeAccount: harness.id, members: [harness.id], mirrorsSettings: true };

    for (let here = await place(); ; ) {
      const { writeAccount } = here;
      const done = await deps.withLock(writeAccount, async () => {
        // A change or a mirror can have been in front of this one for minutes, and the stack edited meanwhile.
        here = await place();
        return here.writeAccount === writeAccount ? { result: await fn(here) } : null;
      });
      if (!done) continue;
      // The change is stored. A copy that fails is repaired by the next one, so it never turns into "your change failed".
      await copyToStack(writeAccount).catch((e: unknown) => {
        console.warn(`[agetor:claude-ext] copying a change to the other accounts of a stack failed: ${e instanceof Error ? e.message : String(e)}`);
      });
      return done.result;
    }
  };
}
