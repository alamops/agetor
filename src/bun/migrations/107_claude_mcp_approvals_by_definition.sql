-- An answer about a project MCP server is about one definition
-- (docs/architecture/claude-extensions.md, docs/plans/claude-mcp-plugins-parity.md 3.12).
--
-- 106 kept one row per file and name, so an answer about a new definition
-- replaced the answer about the old one. Two worktrees of one repository share
-- the key: approving v1 in one and rejecting v2 in the other took v1 away from
-- the first, which still runs v1. The key now holds the fingerprint too: an
-- answer replaces only an answer about the same definition, and every other
-- answer for the name stays.
--
-- Growth: a row is written only when a person answers, or once from Claude's
-- own record when no row exists for the name. There is no cap and no pruning:
-- dropping a row would drop a person's consent, and each row is about a hundred
-- bytes.
--
-- Every row is copied; the rows keep their decision, source and time.
CREATE TABLE claude_mcp_approvals_new (
  file_key    TEXT NOT NULL,
  server_name TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  decision    TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  source      TEXT NOT NULL CHECK (source IN ('agetor', 'terminal')),
  decided_at  INTEGER NOT NULL,
  PRIMARY KEY (file_key, server_name, fingerprint)
);

INSERT INTO claude_mcp_approvals_new (file_key, server_name, fingerprint, decision, source, decided_at)
SELECT file_key, server_name, fingerprint, decision, source, decided_at FROM claude_mcp_approvals;

DROP TABLE claude_mcp_approvals;
ALTER TABLE claude_mcp_approvals_new RENAME TO claude_mcp_approvals;
