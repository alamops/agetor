# Projects of v2 ("crews" in code)

A v2 project is a saved selection of folders, skills, pipelines and Agents, with a name and standing instructions. On screen it is a **project**. In code it is a **crew**, because `Project` and the `projects` table are the saved folders, `orchestrator.ts` is the core's run engine, and a workspace is the root of a multi-repository task. The plan is [crew-stage-2-build.md](../plans/crew-stage-2-build.md).

**What exists so far:** the selection, its storage and its routes. No task belongs to a project yet, and no screen or command shows one.

| File | What it holds |
|---|---|
| `src/shared/crew.ts` | the types, the limits, `parseCrewInput` / `parseCrewPatch`, `matchCrewRef`, `EARLIER_TASKS_NAME` |
| `src/bun/db-core/crews.ts` | the reads and the delete |
| `src/bun/db-core/ops/crew-ops.ts` | `crew.create` and `crew.update` |
| `src/bun/migrations/108_crews.sql` | `crews`, `crew_folders`, `crew_skills`, `crew_pipelines`, `crew_agents` |
| `src/bun/server.ts` | `/crews` and `/crews/:id` |

## The data

| Field | Notes |
|---|---|
| `name` | Trimmed, at most 80 characters, unique in any case. "Earlier tasks" is refused: it names the view of tasks without a project, and the project that takes the 1.x tasks at the upgrade |
| `instructions` | At most 20,000 characters |
| `folders` | A saved folder's path, and an optional `base` branch. Null means the repository's default branch |
| `skills` | Bare names, normalized as an Agent's skills are |
| `pipelines`, `agents` | An id, and an optional `purpose` for this project only. Null means its own text, and empty text is stored as null |

Each list holds at most 50 entries, in the user's order. An entry that is there twice is refused, because the two could carry different texts.

## The rules

- **A write is one op.** The row and its four lists change together or not at all, and what a body names is checked in the same transaction. `shared/crew.ts` checks only the shape.
- **A list in a `PATCH` replaces the whole list.** A key that is absent changes nothing.
- **A new folder must be a saved one.** The route compares paths as text and never opens them, so it needs no path gate for the command line. A folder that later leaves the saved list stays in the projects that had it, and sending that selection back still works.
- **Deleting a pipeline or an Agent is never blocked**, and takes it off every project (`ON DELETE CASCADE`).
- **Archiving** sets `archivedAt` through `PATCH {archived}`. Archiving twice keeps the first date. `GET /crews` returns archived projects too.

## "What it's for"

A pipeline and an Agent each have a `purpose`: up to 2,000 characters on when to use it and when not, stored trimmed, empty when nobody wrote one. It is there for the person who picks one for a project, and for the orchestrator, which will choose from it. It is never put in an agent's prompt, and a task's frozen Agent snapshot does not hold it.

- **Written** in the Agent form and in the pipeline editor's "What it's for" strip, with `agetor profile add|edit --purpose <text>` and `agetor pipeline edit <ref> --purpose <text>` (an empty text clears it), and through the same `POST` and `PATCH` routes as the other fields. `parsePurpose` in `server.ts` checks it for both.
- **Copied** when a pipeline or an Agent is duplicated.
- **Exported** only when there is one, so a file without any is what it was before. Import shows it before anything is created, because it is text from someone else ([bundle.md](bundle.md)).

## Routes

`GET` and `POST /crews`, and `GET`, `PATCH` and `DELETE /crews/:id`, for the app and the command line. No phone may call them.

| Answer | When |
|---|---|
| 400 | A body of the wrong shape, or `unknown-item`: a folder that isn't saved, a pipeline or an Agent that doesn't exist |
| 404 `not-found` | No such project |
| 409 `name-taken` | Another project has the name |

Tests: `src/shared/crew.test.ts` for the shape, `src/bun/crews-endpoint.test.ts` for the rest.
