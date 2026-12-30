-- The MCP servers of v2 projects (docs/architecture/connections.md). What is secret about one is in <dataDir>/connections.json, never here.
CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  service TEXT,
  url TEXT,
  command TEXT,
  auth TEXT NOT NULL,
  client_id TEXT,
  scopes TEXT,
  state TEXT NOT NULL DEFAULT 'new',
  problem TEXT,
  tools TEXT NOT NULL DEFAULT '[]',
  checked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE crew_connections (
  crew_id TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  read_level TEXT NOT NULL,
  change_level TEXT NOT NULL,
  tools TEXT NOT NULL DEFAULT '{}',
  trusted INTEGER NOT NULL DEFAULT 0,
  pos INTEGER NOT NULL,
  PRIMARY KEY (crew_id, connection_id)
);
CREATE INDEX idx_crew_connections_connection ON crew_connections(connection_id);
