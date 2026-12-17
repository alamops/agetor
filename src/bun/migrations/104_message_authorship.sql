-- Who wrote a message (docs/architecture/agent-host.md, "Who typed a message").
--
-- Claude Code's auto-mode safety check weighs what the person typed differently
-- from text it cannot attribute. In a terminal every prompt is typed; through the
-- Agent SDK a message is unattributed unless the host stamps it
-- `origin: {kind: "human"}`. Agetor stamps only text the person typed in the
-- desktop app or on the phone, never text one of the app's own buttons, a
-- pipeline, a helper, a harness-stack continuation, an issue thread or the CLI
-- (which any program can call) produced.
--
-- `queued_inputs.typed`: 1 when the message was typed by the person.
-- `tasks.prompt_typed`: 1 while the task's prompt is text the person typed in the
-- app or on the phone. Any other change of it or its references clears it (fail closed).
-- `tasks.created_by_cli`: 1 when a program asked for the task with the CLI token (`agetor add`, a script, an agent).
-- Nobody may be watching it, so Claude in Chrome is not connected for it, as for a pipeline's steps and helpers.
-- All default to 0: an existing prompt or message counts as not typed, and an existing task as not made by a program.
ALTER TABLE queued_inputs ADD COLUMN typed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN prompt_typed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN created_by_cli INTEGER NOT NULL DEFAULT 0;

-- A composer draft saved before the `inserted` flag existed (`TaskDraft.inserted`) may hold text a program or one of
-- the app's buttons wrote, and the composer reads a missing flag as "all typed". Mark every one that holds text or
-- references inserted (a draft of references alone is sent too, with the references in the message), so sending it
-- after the upgrade is unattributed (fail closed). Text and references are left as they are.
UPDATE tasks
   SET draft = json_set(draft, '$.inserted', json('true'))
 WHERE draft IS NOT NULL
   AND json_valid(draft)
   AND ((json_type(draft, '$.text') = 'text' AND json_extract(draft, '$.text') <> '')
        OR (json_type(draft, '$.references') = 'array' AND json_array_length(draft, '$.references') > 0))
   AND json_extract(draft, '$.inserted') IS NULL;
