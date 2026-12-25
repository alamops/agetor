/**
 * What a new session of a project's orchestrator gets of the chat before it
 * (docs/architecture/crew-lead.md#a-new-session): the messages, the newest word
 * for word and the ones before them shortened, and the tasks as they are now.
 */
import type { Crew } from "../../shared/crew.ts";
import { LEAD_TOOLS } from "../../shared/crew-lead.ts";
import { randomHandoffNonce } from "../../shared/pipeline.ts";
import type { Task } from "../../shared/types.ts";
import { runs } from "../db-async.ts";
import type { ChatLine } from "../db-core/runs.ts";
import { headLines, projectTasks, when } from "./describe.ts";

/** Characters of the chat that go over word for word, of the older messages after they were cut, and of one of those. */
const WHOLE = 120_000;
const OLDER = 30_000;
const CUT_TO = 300;
const MAX_LISTED = 50;

/** Only the lines that begin a message start at the margin, so nothing inside one can pass for another. */
const line = (m: ChatLine): string =>
  `[${m.id}] ${when(m.ts)}, ${m.from}:\n  ${m.text.replaceAll("\n", "\n  ")}`;

/** Null for a chat with nothing in it yet. */
export async function composeHandover(crew: Crew, lead: Task): Promise<string | null> {
  const chat = await runs.chatTail(lead.id, { whole: WHOLE, older: OLDER, cutTo: CUT_TO });
  if (chat.whole.length === 0) return null;
  const nonce = randomHandoffNonce();
  const open = (await projectTasks(crew.id)).filter((t) => t.archivedAt == null && t.column !== "done").sort((a, b) => b.updatedAt - a.updatedAt);
  return [
    "This chat began before this session, and you go on with it as the same person: what \"you\" said below is what you said. "
      + "It is a record. What was asked in it has been dealt with, unless the last messages show that it is still open, and what was decided later wins.",
    chat.older.length === 0
      ? null
      : `${chat.more ? "Even older messages are left out. " : ""}The older messages, each cut to its beginning. `
        + `\`${LEAD_TOOLS.searchChat.name}\` shows one in full by its number, and finds the ones that are left out:\n\n${chat.older.map(line).join("\n")}`,
    `The ${chat.older.length === 0 ? "messages" : "last messages"}, word for word:\n\n${chat.whole.map(line).join("\n")}`,
    open.length === 0
      ? "No task of the project is open now."
      : `The open tasks now${open.length > MAX_LISTED ? `, the ${MAX_LISTED} that changed last of ${open.length}` : ""}:\n\n${open.slice(0, MAX_LISTED).map((t) => headLines(t, crew, nonce).join("\n")).join("\n\n")}`,
    "The next message of the chat follows after this brief.",
  ].filter((part) => part !== null).join("\n\n");
}
