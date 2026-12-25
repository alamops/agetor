import { type StoredChoice, storedChoice } from "./stored-choice.ts";

/**
 * What Enter and the send button of a reply box do: keep the reply above the message box ("add"), or send it to the agent at
 * once ("send"). Cmd/Ctrl+Enter does the other one. Picked in the box's own menu.
 */
export type ReplyAction = "add" | "send";
export type ReplyDefault = StoredChoice<ReplyAction>;

const ACTIONS = ["add", "send"] as const;

/** A reply to a selected part of the conversation. */
export const quoteDefault = storedChoice<ReplyAction>("selectionReplyDefault", ACTIONS, "add");
/** A comment on a page in the browser: there, the agent changing it at once is what one waits for. */
export const pageCommentDefault = storedChoice<ReplyAction>("pageCommentDefault", ACTIONS, "send");
