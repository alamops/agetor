-- Home chats (docs/architecture/home-page.md). A home chat is a task the Home
-- page uses as one conversation with the general agent: 1 marks it, 0 is every
-- other task. Server-managed: written only by `tasks.insert` (POST /tasks with
-- `homeChat: true`), skipped by the generic update, never patchable. Additive,
-- no backfill; 093's `tasks` revision triggers already fire on any column.
ALTER TABLE tasks ADD COLUMN home_chat INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_tasks_home_chat ON tasks(home_chat) WHERE home_chat = 1;
