// The MCP servers the user connected for the projects (docs/architecture/connections.md).

import { randomUUID } from "node:crypto";
import { CONNECTION_LIMITS, type ConnectionInput, type ConnectionLevel, type ConnectionState } from "../../../shared/connections.ts";
import { digestOf, saysOf, type SavedConnection, type SavedConnectionTool } from "../connections.ts";
import { defineOp, type OpCtx } from "./define.ts";

export type ConnectionResult = { ok: true; connection: SavedConnection } | { ok: false; code: "not-found" | "name-taken" | "full"; error: string };
export type ConnectionFields = Required<Pick<ConnectionInput, "name" | "service" | "url" | "command" | "auth" | "clientId" | "scopes">>;

function taken({ conn }: OpCtx, name: string, id: string | null): ConnectionResult | null {
  const holder = conn.query<{ id: string }, [string]>(`SELECT id FROM connections WHERE name_key = ?`).get(name.toLowerCase());
  return holder && holder.id !== id ? { ok: false, code: "name-taken", error: `there is an MCP server called "${name}" already` } : null;
}

const columns = (c: ConnectionFields) => [c.name, c.name.toLowerCase(), c.service, c.url, c.command && JSON.stringify(c.command), c.auth, c.clientId, c.scopes];

export const connectionOps = {
  "connection.add": defineOp({
    tx: true,
    run: (ctx, fields: ConnectionFields): ConnectionResult => {
      const refused = taken(ctx, fields.name, null);
      if (refused) return refused;
      if (ctx.modules.connections.list().length >= CONNECTION_LIMITS.all) return { ok: false, code: "full", error: `there can be ${CONNECTION_LIMITS.all} MCP servers` };
      const id = randomUUID();
      ctx.conn.run(`INSERT INTO connections (id, name, name_key, service, url, command, auth, client_id, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, ...columns(fields), Date.now()]);
      return { ok: true, connection: ctx.modules.connections.get(id)! };
    },
  }),

  /** `fresh`: it has to be reached again. `other`: it is another server, so what the projects allowed for the old one no longer holds. */
  "connection.update": defineOp({
    tx: true,
    run: (ctx, id: string, fields: ConnectionFields, fresh: boolean, other: boolean): ConnectionResult => {
      if (!ctx.modules.connections.get(id)) return { ok: false, code: "not-found", error: "not found" };
      const refused = taken(ctx, fields.name, id);
      if (refused) return refused;
      ctx.conn.run(`UPDATE connections SET name = ?, name_key = ?, service = ?, url = ?, command = ?, auth = ?, client_id = ?, scopes = ? WHERE id = ?`, [...columns(fields), id]);
      if (fresh) ctx.conn.run(`UPDATE connections SET state = 'new', problem = NULL WHERE id = ?`, [id]);
      if (other) {
        ctx.conn.run(`UPDATE connections SET tools = '[]', checked_at = NULL WHERE id = ?`, [id]);
        ctx.conn.run(`UPDATE crew_connections SET trusted = 0, tools = '{}', change_level = CASE change_level WHEN 'allowed' THEN 'ask' ELSE change_level END WHERE connection_id = ?`, [id]);
        ctx.conn.run(`DELETE FROM crew_outside WHERE digest = ? AND trusted_at IS NOT NULL`, [digestOf(saysOf(id))]);
      }
      return { ok: true, connection: ctx.modules.connections.get(id)! };
    },
  }),

  /** How reaching it went. Its last known tools stay when it could not be asked. Answers whether anything the app shows changed. */
  "connection.saw": defineOp({
    tx: true,
    run: ({ conn, modules }, id: string, state: ConnectionState, problem: string | null, tools?: SavedConnectionTool[]): boolean => {
      const before = modules.connections.get(id);
      if (!before) return false;
      const list = tools ? JSON.stringify(tools) : null;
      conn.run(`UPDATE connections SET state = ?, problem = ?, tools = COALESCE(?, tools), checked_at = CASE WHEN ? THEN ? ELSE checked_at END WHERE id = ?`, [state, problem, list, tools ? 1 : 0, Date.now(), id]);
      return before.state !== state || before.problem !== problem || (list !== null && list !== JSON.stringify(before.tools));
    },
  }),

  /** Gives the projects that used it, or null when there is no such one. */
  "connection.remove": defineOp({
    tx: true,
    run: ({ conn, modules }, id: string): string[] | null => {
      const used = modules.connections.crewsOf(id);
      return conn.run(`DELETE FROM connections WHERE id = ?`, [id]).changes > 0 ? used : null;
    },
  }),

  /** The texts of services a project trusts that still wait for the user there: they turned that on after it was read. */
  "connection.settled": defineOp({
    tx: false,
    run: ({ conn, modules }, crewId: string): string[] =>
      (modules.crews.get(crewId)?.connections ?? []).filter((c) => c.trusted).flatMap((c) =>
        conn.query<{ id: string }, [string, string]>(`SELECT id FROM crew_outside WHERE crew_id = ? AND digest = ? AND trusted_at IS NULL`).all(crewId, digestOf(saysOf(c.connectionId))).map((r) => r.id)),
  }),

  /** The level of one tool in one project. False when the project no longer uses the connection. */
  "connection.setTool": defineOp({
    tx: true,
    run: ({ conn, modules }, crewId: string, connectionId: string, tool: string, level: ConnectionLevel): boolean => {
      const at = modules.crews.get(crewId)?.connections.find((c) => c.connectionId === connectionId);
      if (!at) return false;
      conn.run(`UPDATE crew_connections SET tools = ? WHERE crew_id = ? AND connection_id = ?`, [JSON.stringify({ ...at.tools, [tool]: level }), crewId, connectionId]);
      conn.run(`UPDATE crews SET updated_at = ? WHERE id = ?`, [Date.now(), crewId]);
      return true;
    },
  }),
};
