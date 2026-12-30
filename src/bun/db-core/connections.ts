import type { Database } from "bun:sqlite";
import type { Connection, ConnectionAuth, ConnectionState, ConnectionTool } from "../../shared/connections.ts";

/** A tool with what it takes, which only the core and the agents need. */
export interface SavedConnectionTool extends ConnectionTool {
  schema: Record<string, unknown>;
}
export type SavedConnection = Omit<Connection, "secrets" | "tools"> & { tools: SavedConnectionTool[] };

type Row = {
  id: string; name: string; service: string | null; url: string | null; command: string | null; auth: ConnectionAuth; client_id: string | null; scopes: string | null;
  state: ConnectionState; problem: string | null; tools: string; checked_at: number | null; created_at: number;
};

const toConnection = (r: Row): SavedConnection => ({
  id: r.id, name: r.name, service: r.service, url: r.url, command: r.command === null ? null : JSON.parse(r.command), auth: r.auth, clientId: r.client_id, scopes: r.scopes,
  state: r.state, problem: r.problem, tools: JSON.parse(r.tools), checkedAt: r.checked_at, createdAt: r.created_at,
});

/** The MCP servers the user connected. Every write is an op (`ops/connection-ops.ts`). */
export function makeConnections(conn: Database) {
  return {
    list(): SavedConnection[] {
      return conn.query<Row, []>(`SELECT * FROM connections ORDER BY name_key`).all().map(toConnection);
    },
    get(id: string): SavedConnection | null {
      const row = conn.query<Row, [string]>(`SELECT * FROM connections WHERE id = ?`).get(id);
      return row ? toConnection(row) : null;
    },
    /** The projects that use one. */
    crewsOf(id: string): string[] {
      return conn.query<{ id: string }, [string]>(`SELECT crew_id AS id FROM crew_connections WHERE connection_id = ?`).all(id).map((r) => r.id);
    },
  };
}
