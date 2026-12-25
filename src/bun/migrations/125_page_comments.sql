-- What an agent pinned on a page for the agent that works on it next
-- (docs/architecture/browser.md#pinned-comments). Additive only.

CREATE TABLE page_comments (
  id         TEXT PRIMARY KEY,
  -- The task the user sees: that of the pipeline.
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  -- The step or helper whose agent wrote it, and what it is called.
  by_task_id TEXT NOT NULL,
  by_name    TEXT NOT NULL,
  -- JSON: a PageCommentPlace.
  place      TEXT NOT NULL,
  -- Finds the element again. NULL: it is about the whole page.
  selector   TEXT,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- The step it was handed to. NULL: none yet.
  taken_by   TEXT
);
CREATE INDEX idx_page_comments_task ON page_comments(task_id);
