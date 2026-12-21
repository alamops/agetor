/**
 * Duplicate connectors of an account (docs/plans/claude-mcp-plugins-parity.md §3.8). When a plugin's server and a claude.ai
 * connector have one address, an SDK session keeps the connector and drops the plugin's (F1); the terminal does the opposite.
 * This finds such connectors, so a launch can hide them, and remembers them per account.
 */

import { normalizeMcpUrl, type CapabilitiesResult, type CensusHidden, type CensusRecord, type McpStatusRow } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { claudeExtCensusKey } from "../db-core/ops/claude-ext.ts";
import { ExtError, type Census, type ConfigRead, type ExtSession, type ExtSessions } from "./types.ts";

/** Connectors arrive after the session starts and only then push a plugin's server out, so an early status shows no duplicate. */
const SETTLE_MS = 3_000;
const SETTLE_POLL_MS = 250;
/** Several changes in a row (a marketplace, a plugin, its options) end in one check. */
const REFRESH_DELAY_MS = 2_000;
/** Live sessions whose last answer is remembered. */
const MAX_NOTED = 64;
/** A plugin added from a terminal is announced by nobody. */
const NOTED_MS = 10 * 60_000;

export interface CensusDeps {
  /** A getter, because a child session needs a launch hold, which needs this module. */
  sessions(): Pick<ExtSessions, "census" | "close">;
  config: Pick<ConfigRead, "readPluginServersOnDisk">;
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** `preferences` of `db-async.ts`. */
  preferences: { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<unknown> };
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  settleMs?: number;
  refreshDelayMs?: number;
  log?: (line: string) => void;
  /** `notices.changed`: a check nobody asked for found something else, and the windows that show it read again. */
  changed?: (harnessId: string) => void;
}

type PluginServer = { plugin: string; server: string; url?: string };

const isConnector = (r: McpStatusRow): boolean => r.scope === "claudeai" && r.name !== "";

/** Whether an entry still speaks for a plugin server as it is now: one that moved away from the connector's address has lost its duplicate. */
export function stillDuplicate(h: CensusHidden, now: PluginServer): boolean {
  return h.server === now.server && (h.address === undefined || (now.url !== undefined && normalizeMcpUrl(now.url) === h.address));
}

function addressOf(row: McpStatusRow): string | null {
  return typeof row.config?.url === "string" ? normalizeMcpUrl(row.config.url) : null;
}

/** The plugin servers the session dropped, each with the connectors at its address. */
function dropped(servers: readonly PluginServer[], rows: readonly McpStatusRow[]): { plugin: string; server: string; hidden: CensusHidden[] }[] {
  const present = new Set(rows.map((r) => r.name));
  return servers.flatMap(({ plugin, server, url }) => {
    // A server that is a program has no address to share with a connector: something else keeps it out.
    if (url === undefined || present.has(server)) return [];
    // Null for an address with a `${…}` in it: it is nobody's, so the server ends up among the unidentified.
    const address = normalizeMcpUrl(url);
    const same = address === null ? [] : rows.filter((r) => addressOf(r) === address);
    const connectors = same.filter(isConnector).map((r) => r.name);
    // Dropped for a server of the user's own, which wins in the terminal too.
    if (connectors.length === 0 && same.length > 0) return [];
    return [{ plugin, server, hidden: address === null ? [] : connectors.map((connector) => ({ connector, plugin, server, picked: false, address })) }];
  });
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Null for anything but a record: the next launch then checks again. */
function parseRecord(text: string | null): CensusRecord | null {
  let v: unknown;
  try {
    v = JSON.parse(text ?? "null");
  } catch {
    return null;
  }
  if (!isObj(v) || typeof v.checkedAt !== "number" || !Array.isArray(v.hidden) || !Array.isArray(v.unidentified) || !Array.isArray(v.connectors)) return null;
  const names = (o: unknown, ...keys: string[]): boolean => isObj(o) && keys.every((k) => typeof o[k] === "string");
  return {
    checkedAt: v.checkedAt,
    hidden: v.hidden.filter((h) => names(h, "connector", "plugin", "server")).map((h: CensusHidden): CensusHidden => ({
      connector: h.connector, plugin: h.plugin, server: h.server, picked: h.picked === true, ...(typeof h.address === "string" ? { address: h.address } : {}),
    })),
    unidentified: v.unidentified.filter((u) => names(u, "plugin", "server")).map((u: PluginServer) => ({ plugin: u.plugin, server: u.server })),
    connectors: v.connectors.filter((c): c is string => typeof c === "string"),
  };
}

/** Two records say the same, whenever they were checked. */
function sameFindings(a: CensusRecord | null, b: CensusRecord): boolean {
  const findings = (r: CensusRecord | null): string => JSON.stringify(r && [
    r.hidden.map((h) => JSON.stringify([h.connector, h.plugin, h.server, h.picked, h.address ?? null])).sort(),
    r.unidentified.map((u) => JSON.stringify([u.plugin, u.server])).sort(),
    [...r.connectors].sort(),
  ]);
  return findings(a) === findings(b);
}

export function makeCensus(deps: CensusDeps): Census {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const settleMs = deps.settleMs ?? SETTLE_MS;
  const log = deps.log ?? ((line) => console.warn(line));

  const running = new Map<string, Promise<CensusRecord>>();
  const scheduled = new Set<string>();
  const edits = new Map<string, Promise<unknown>>();
  /** The last answer of `noteLiveStatus` per session, with the rows it came from. */
  const noted = new Map<string, { id: string; taskId: string | undefined; at: number; rows: string; duplicate: boolean }>();
  /** Counts `forget`, so an answer worked out across one is not remembered. */
  let forgotten = 0;

  function forgetWhere(of: (n: { id: string; taskId: string | undefined }) => boolean): void {
    forgotten += 1;
    for (const [key, n] of noted) if (of(n)) noted.delete(key);
  }
  /** The account's plugins or its record may have changed. */
  const forget = (id: string): void => forgetWhere((n) => n.id === id);

  const stored = async (id: string): Promise<CensusRecord | null> => parseRecord(await deps.preferences.get(claudeExtCensusKey(id)));

  /** Changes the record as it is now, one change at a time per account. `edit` gives null to leave it. */
  function update<R extends CensusRecord | null>(id: string, edit: (before: CensusRecord | null) => R): Promise<R> {
    const run = (edits.get(id) ?? Promise.resolve()).then(async () => {
      const after = edit(await stored(id));
      if (after === null) return after;
      // Gone while a check ran: its record was deleted with it.
      await harnessOf(id);
      await deps.preferences.set(claudeExtCensusKey(id), JSON.stringify(after));
      return after;
    });
    const tail = run.catch(() => {}).finally(() => {
      if (edits.get(id) === tail) edits.delete(id);
    });
    edits.set(id, tail);
    return run;
  }

  async function harnessOf(id: string): Promise<Harness> {
    const harness = await deps.getHarness(id);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    return harness;
  }

  /** The status once no server is still connecting and the connectors are in, or after `settleMs`. */
  async function settledStatus(session: ExtSession): Promise<McpStatusRow[]> {
    for (let waited = 0; ; waited += SETTLE_POLL_MS) {
      const rows = await session.call<McpStatusRow[]>("status");
      if (waited >= settleMs || (rows.some(isConnector) && !rows.some((r) => r.status === "pending"))) return rows;
      await sleep(SETTLE_POLL_MS);
    }
  }

  /**
   * What a check cannot judge: an entry for a plugin that is not enabled for the whole account, found on a live session of the
   * repository that enables it. A launch uses one only where its plugin is loaded, so one that is left over hides nothing.
   */
  const unjudged = (before: CensusRecord | null, servers: readonly PluginServer[]): CensusHidden[] =>
    (before?.hidden ?? []).filter((h) => !servers.some((s) => s.server === h.server));

  async function check(id: string): Promise<CensusRecord> {
    const servers = await deps.config.readPluginServersOnDisk(await harnessOf(id));
    // Nothing a connector could push out, so no session is started to look.
    if (servers.length === 0) return update(id, (before) => ({ checkedAt: now(), hidden: unjudged(before, servers), unidentified: [], connectors: [] }));

    const session = await deps.sessions().census(id);
    let rows: McpStatusRow[];
    try {
      // Started strict, it has no server at all, which would read as "every plugin's server was dropped".
      if ((await session.call<CapabilitiesResult>("capabilities")).launch.strict) {
        throw new ExtError("ext-no-session", "The check could not start Claude's servers, so it found nothing out");
      }
      rows = await settledStatus(session);
    } finally {
      // The child also ends by itself when it is idle.
      await deps.sessions().close(session).catch(() => {});
    }

    const connectors = [...new Set(rows.filter(isConnector).map((r) => r.name))];
    const found = dropped(servers, rows);
    return update(id, (before) => {
      const hidden = unjudged(before, servers);
      const unidentified: CensusRecord["unidentified"] = [];
      for (const { plugin, server, hidden: matches } of found) {
        // A pick stays while its server is dropped, also when its connector is not listed: a launch may have hidden it.
        const picks = (before?.hidden ?? []).filter((h) => h.picked && h.server === server);
        if (matches.length > 0) hidden.push(...matches);
        else if (picks.length > 0) hidden.push(...picks);
        // With no connector there is none it could have been dropped for.
        else if (connectors.length > 0) unidentified.push({ plugin, server });
      }
      // The picked ones stay in the list, so the picker can show them.
      const listed = [...new Set([...connectors, ...hidden.filter((h) => h.picked).map((h) => h.connector)])];
      return { checkedAt: now(), hidden, unidentified, connectors: listed };
    });
  }

  function run(id: string): Promise<CensusRecord> {
    const open = running.get(id);
    if (open) return open;
    forget(id);
    const started = check(id).finally(() => running.delete(id));
    running.set(id, started);
    return started;
  }

  return {
    stored,
    run,

    async noteLiveStatus(s, rows) {
      if (s.kind !== "live" || !rows.some(isConnector)) return false;
      // Asked at every end of a turn, and reading the plugins costs several child processes.
      const key = JSON.stringify([s.harnessId, s.taskId, s.cwd]);
      const seen = JSON.stringify(rows.map((r) => JSON.stringify([r.name, r.scope, addressOf(r)])).sort());
      const last = noted.get(key);
      const age = last ? now() - last.at : Infinity;
      if (last?.rows === seen && age >= 0 && age < NOTED_MS) return last.duplicate;
      const before = forgotten;
      const servers = await deps.config.readPluginServersOnDisk(await harnessOf(s.harnessId), s.cwd, s.taskId);
      const lost = dropped(servers, rows);
      const found = lost.flatMap((d) => d.hidden);
      if (found.length > 0) await update(s.harnessId, (before) => {
        const same = (h: CensusHidden, f: CensusHidden): boolean => h.server === f.server && h.connector === f.connector;
        const fresh = found.filter((f) => !before?.hidden.some((h: CensusHidden) => same(h, f) && (h.picked || h.address === f.address)));
        if (fresh.length === 0) return null;
        // `checkedAt` 0: no check has run, so the next launch still does one.
        const record = before ?? { checkedAt: 0, hidden: [], unidentified: [], connectors: [...new Set(rows.filter(isConnector).map((r) => r.name))] };
        return {
          ...record,
          // In place of one with an address from before, which a launch leaves out.
          hidden: [...record.hidden.filter((h) => !fresh.some((f) => same(h, f))), ...fresh],
          unidentified: record.unidentified.filter((u) => !fresh.some((f) => f.server === u.server)),
        };
      });
      // A server with no address of its own is hidden by the next launch only while the user's pick names a connector this
      // session runs: a pick taken back hides nothing, so a restart would not help.
      const picked = found.length > 0 ? [] : ((await stored(s.harnessId))?.hidden ?? []).filter((h) =>
        h.picked && lost.some((d) => d.server === h.server) && rows.some((r) => isConnector(r) && r.name === h.connector));
      const duplicate = found.length > 0 || picked.length > 0;
      if (forgotten === before) {
        noted.delete(key);
        noted.set(key, { id: s.harnessId, taskId: s.taskId, at: now(), rows: seen, duplicate });
        if (noted.size > MAX_NOTED) noted.delete(noted.keys().next().value!);
      }
      return duplicate;
    },

    forgetSession: (taskId) => forgetWhere((n) => n.taskId === taskId),

    async pick(id, server, connector) {
      forget(id);
      await update(id, (before) => {
        const entry = before?.unidentified.find((u) => u.server === server) ?? before?.hidden.find((h) => h.server === server && h.picked);
        if (!before || !entry) throw new ExtError("not-found", "No connector has to be chosen for that server. Check again.");
        // Only the user's own pick is theirs to change: what a check found by its address stays.
        const notPicked = before.hidden.filter((h) => !(h.server === server && h.picked));
        if (connector === null) {
          // Taken back: the server is one Claude dropped for a connector nobody named, as before the pick, unless a check found
          // what it duplicates by its address.
          if (!before.hidden.some((h) => h.server === server && h.picked)) return null;
          const found = notPicked.some((h) => h.server === server);
          return {
            ...before,
            hidden: notPicked,
            unidentified: [...before.unidentified.filter((u) => u.server !== server), ...(found ? [] : [{ plugin: entry.plugin, server }])],
          };
        }
        if (!before.connectors.includes(connector)) throw new ExtError("invalid", "That is not one of the connectors the last check saw");
        return {
          ...before,
          hidden: [...notPicked, { connector, plugin: entry.plugin, server, picked: true }],
          unidentified: before.unidentified.filter((u) => u.server !== server),
        };
      });
    },

    scheduleRefresh(id) {
      forget(id);
      if (scheduled.has(id)) return;
      scheduled.add(id);
      const timer = setTimeout(() => {
        scheduled.delete(id);
        void (async () => {
          // One that is running may have read the plugins before the change.
          await running.get(id)?.catch(() => {});
          const before = await stored(id).catch(() => null);
          const after = await run(id);
          // Nobody waits for this one, so a window that shows duplicates learns of it only here: fewer of them too.
          if (deps.changed && !sameFindings(before, after)) deps.changed(id);
        })().catch((err: unknown) => {
          // What is stored stays, and the manager checks again when it is a day old.
          log(`[claude-ext] could not check an account for duplicate connectors: ${err instanceof Error ? err.name : "unknown error"}`);
        });
      }, deps.refreshDelayMs ?? REFRESH_DELAY_MS);
      timer.unref?.();
    },
  };
}
