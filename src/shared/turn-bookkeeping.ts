import { CONTINUATION_STATUS_TEXT } from "./types.ts";

/**
 * The `status` lines in which Agetor tells how it keeps track of a turn: that one resumed or ended well, that it went on by
 * itself, that the connection to the agent host was lost and is back. They are saved (the logs and the drivers use them), and
 * no chat shows them: the state of the task says the same. Anything that went wrong, or that the user can act on, is not one.
 */
const TURN_BOOKKEEPING = [
  /^resuming (?!paused ).+ (?:session|thread|conversation) /,
  /^turn complete$/,
  /^exit:0$/,
  /^reconnecting to the agent host$/,
  /^reconnected to (?:the agent host|live session)(?: after agetor restart)?$/,
  /^the agent host is still starting — reconnecting$/,
  /^the agent host ended before it (?:read|took) the message — starting it again$/,
  /^reading what the agent host logged while agetor was away$/,
  /^no continuation followed the background task; settling$/,
];

const CONTINUATIONS = new Set<string>(Object.values(CONTINUATION_STATUS_TEXT));

export const isTurnBookkeepingStatus = (data: string): boolean => CONTINUATIONS.has(data) || TURN_BOOKKEEPING.some((line) => line.test(data));
