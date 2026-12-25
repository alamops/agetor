/**
 * Whether the harness of a project's orchestrator loaded Agetor's tools
 * (docs/architecture/crew-lead.md#without-the-tools). Every harness connects
 * to them by the end of its first turn. One that did not has none, and nothing
 * else says so. After a restart of the core nothing is known, and none is
 * taken to be missing.
 */
const connected = new Map<string, boolean>();

/** Its harness was started with the tools. */
export const leadLaunched = (leadTaskId: string): void => void connected.set(leadTaskId, false);

/** Its harness spoke to them. */
export const leadConnected = (leadTaskId: string): void => void connected.set(leadTaskId, true);

export const leadHasNoTools = (leadTaskId: string): boolean => connected.get(leadTaskId) === false;
