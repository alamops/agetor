-- Claude's MCP servers managed from Agetor (docs/plans/claude-mcp-plugins-parity.md,
-- 3.7, 3.12 and 3.16).
--
-- `claude_mcp_approvals`: the user's answer about one server of one `.mcp.json`
-- file. One row per file and name, so a new answer replaces the old one.
-- `file_key` is the folder of the file, named by its repository's main checkout
-- when it has one, so the answer holds in every task's worktree. `fingerprint`
-- is the SHA-256 of the definition the user answered about: a changed definition
-- no longer matches and is asked about again. `source` is 'agetor' for an answer
-- given here and 'terminal' for one read from Claude's own record. Rows belong
-- to the file, not to an account or a task, and are never deleted with either.
--
-- `claude_ext_seen_servers`: which servers have connected on an account, so only
-- one that worked before and now fails is worth a warning. `scope_key` is the
-- repository of the session that saw it, or '' outside any repository.
-- `harness_id` has no foreign key: the rows go with `claudeExt.forgetHarness`.
--
-- No existing data is migrated.
CREATE TABLE claude_mcp_approvals (
  file_key    TEXT NOT NULL,
  server_name TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  decision    TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  source      TEXT NOT NULL CHECK (source IN ('agetor', 'terminal')),
  decided_at  INTEGER NOT NULL,
  PRIMARY KEY (file_key, server_name)
);

CREATE TABLE claude_ext_seen_servers (
  harness_id        TEXT NOT NULL,
  scope_key         TEXT NOT NULL,
  server_name       TEXT NOT NULL,
  last_connected_at INTEGER NOT NULL,
  PRIMARY KEY (harness_id, scope_key, server_name)
);
