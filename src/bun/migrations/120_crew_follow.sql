-- The tasks of a v2 project follow their pull requests and issues
-- (docs/architecture/crew-lead.md#following). Additive only.

ALTER TABLE crews ADD COLUMN follow TEXT NOT NULL DEFAULT 'act' CHECK (follow IN ('act', 'tell', 'off'));
-- 1: this task doesn't take part. Server-managed.
ALTER TABLE tasks ADD COLUMN crew_follow_off INTEGER NOT NULL DEFAULT 0;
-- How often in a row a task may work on what only bots wrote. NULL: no limit.
ALTER TABLE crews ADD COLUMN max_rounds INTEGER DEFAULT 5;
-- How often it did since a person last said something. Server-managed.
ALTER TABLE tasks ADD COLUMN crew_bot_rounds INTEGER NOT NULL DEFAULT 0;

-- What a task follows. The row goes when following ends, and stays, with no
-- next look, once a pull request is merged or anything is closed.
CREATE TABLE crew_follows (
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  url        TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('pull', 'issue')),
  number     INTEGER NOT NULL,
  -- The folder whose Git host is asked.
  dir        TEXT NOT NULL,
  -- What happened before this is not told.
  since      INTEGER NOT NULL,
  state      TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'merged', 'closed')),
  -- JSON: how it stood at the last look (FollowSeen).
  seen       TEXT NOT NULL DEFAULT '{}',
  -- How often in a row the task was sent to put its checks or a conflict right.
  tries      INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER,
  next_at    INTEGER,
  error      TEXT,
  PRIMARY KEY (task_id, url)
) WITHOUT ROWID;
CREATE INDEX idx_crew_follows_next ON crew_follows(next_at) WHERE next_at IS NOT NULL;

-- What happened there, once for each `key`. Waiting while done_at is NULL.
CREATE TABLE crew_heard (
  id         INTEGER PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  url        TEXT NOT NULL,
  key        TEXT NOT NULL,
  kind       TEXT NOT NULL,
  payload    TEXT NOT NULL,
  -- The user has not said yes. 1: by somebody who can't write to the repository. 2: by a bot the task answered often enough.
  held       INTEGER NOT NULL DEFAULT 0,
  -- The message it went out in.
  batch      TEXT,
  created_at INTEGER NOT NULL,
  done_at    INTEGER,
  UNIQUE (task_id, key)
);
CREATE INDEX idx_crew_heard_open ON crew_heard(task_id) WHERE done_at IS NULL;

-- What the agents of a project posted on a Git host, so that they don't answer themselves.
CREATE TABLE crew_posted (
  crew_id TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  digest  TEXT NOT NULL,
  PRIMARY KEY (crew_id, digest)
) WITHOUT ROWID;
