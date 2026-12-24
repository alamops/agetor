# Agetor v2, stage 2: build plan

"Projects without an orchestrator". It turns stage 2 of the v2 plan into pull requests against the `v2` branch. In code a project is a **crew** (`src/shared/crew.ts`, `src/bun/crew/`), because `projects` is already the table of saved folders.

**Done when** three tasks started from the form and the command line show in the panel, and a restart keeps the queue in order.

## The pull requests

Each one leaves `v2` working. The board stays until the new screen can do its job.

### 1. Projects in the core

- A migration with `crews`, `crew_folders`, `crew_skills`, `crew_pipelines` and `crew_agents`. Every other table and column comes in the pull request that first uses it, with a migration of its own, so nothing unused ships.
- `db-core/crews.ts` for reads, and `db-core/ops/crew-ops.ts` for writes. Saving a project writes its row and its four lists in one op.
- Routes under `/crews`: list, read, create, change, archive and delete. The app and the CLI may call them.
- A project named "Earlier tasks" is refused, because the upgrade needs the name.

### 2. "What it's for"

- The `purpose` column on `pipelines` and `agent_profiles`.
- A text area on the pipeline editor and the Agent form, `--purpose` on the matching commands, and the field in the export file. It is optional there, so a file without it still imports, and a file that has none stays as it is today.

### 3. Starting tasks in a project

- `crew_id` and `crew_queued_at` on `tasks`, and `max_parallel` on `crews`. The two task columns are server-managed: not in `ALLOWED_PATCH_FIELDS`, written by their own statements.
- Only the app can set the limit. From the CLI token it is refused with `desktop-only`.
- Deleting a project clears `crew_id` on its tasks in the same op. No task is deleted with it. Archiving one is refused while something in it runs.
- `createTask` takes a `crewId`. Repositories must be in the project's selection. A folder without Git joins as a reference.
- `agetor add --project <name>`. Without it the task goes to the only project that has the folder. With none, or more than one, it has no project.
- The queue. `max_parallel` is empty by default, and then nothing waits. With a limit, a start over it stamps `crew_queued_at` and leaves the task in Ready.

### 4. The new screen

- Projects on the left, the project in the middle, and its tasks on the right, grouped by the six statuses with the same task cards.
- Until stage 3 the middle shows Setup, and the place of the chat says that the orchestrator is not there yet.
- A task opens in the right side, on the same `RunPanel` instance. A pipeline task keeps its run view.
- Search and filters move to the top of the tasks panel.
- The attach dialog: title, description and purpose of what is being attached. The text can be changed for this project only.
- The New task form offers the project's repositories, pipelines and Agents, and lists its skills first. A task that waits shows its place in line.
- The "stops for you" check: a pipeline with a human step says so, and names the steps, before it is attached.

### 5. The board goes

- Remove the columns, drag and drop, and the code only they use. Move their end-to-end tests to the panel.
- Rewrite `task-card.md`, `run-panel.md` and `app-bar.md`, and add `crews.md`.

## Decisions made here

| Question | Choice | Why |
|---|---|---|
| Tasks without a project | Shown under "Earlier tasks", which is only a view until the 2.0 upgrade makes it a real project | Nothing has to be converted while 1.x and v2 both move |
| What a queued task looks like | Ready, with a "Waiting" chip and its place in line | The six statuses stay as they are |
| Order of the queue | By `crew_queued_at`, then id. Stop takes a task out of the line | It survives a restart with no extra state |
| What counts against the limit | One per task that has a live run or is starting, and one per pipeline whatever its number of steps | It is what the user sees as running |
| Changing a project while tasks run | Running tasks keep what they started with | The plan promises it |

## The command line

`agetor projects` lists saved folders today, and v2 needs the word.

- `agetor folders ls | add | rm | branches` takes over what `agetor projects` does now.
- `agetor projects` lists, shows, creates, changes, archives and deletes v2 projects.
- `agetor projects add <path>` and `branches <path>` keep working through 2.0 and print where they moved. `rm <path>` is refused with the new command, because it could be read as deleting a project.

## The queue, in detail

- A start goes through one function per project, under one lock: count what runs, then either claim the start or stamp the task. `startTask`'s own claim stays the last word on one task.
- When a run ends, the project's next task starts. The trigger is the same internal event the pipeline runner listens to.
- At boot the queue is looked at only after `reconcileOrphans`, so a run that is still alive counts.
- If a start fails, the task leaves the line with its error and the next one goes. A broken task never holds the others.
- Raising or removing the limit starts what now fits, in order.

## Tests that decide

1. Limit of one, three tasks: they run one after another in the order they were started.
2. The core is killed with one running and two waiting. After a restart the running one is picked up again, and the two start in the same order.
3. A queued task that is stopped, deleted or archived is not started, and the ones behind it move up.
4. Two starts at the same moment do not pass a limit of one.
5. The CLI token can't change a limit. A deleted project leaves all its tasks.
6. The task card bounds test passes in the panel's width, in light and dark.

## Still open from stage 1

One prompt each on Antigravity, Cursor, Rovo CLI and fx, and Claude pushing in auto mode. The owner tests them by hand later. Nothing in this stage depends on them. Stage 3 does. See [the findings](crew-stage-1-findings.md).
