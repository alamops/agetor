/**
 * A task's `agent` is a HARNESS ID, not a kind: the built-in rows use their kind as the id ("claude-code"), but a second account of the
 * same kind has an id of its own. The autonomy table and the route class rules are keyed by KIND, so every live read resolves it here first
 * (`harnesses.getByIdOrKind`, the same lookup the plan-approval guard uses). An id with no row falls back to itself, which for the
 * autonomy table is an unknown kind and so counts as running without asking (fail closed).
 */

export async function resolveHarnessKind(agent: string): Promise<string> {
  const { harnesses } = await import("../db-async.ts");
  return (await harnesses.getByIdOrKind(agent))?.kind ?? agent;
}
