import { expect, test } from "bun:test";
import { isTurnBookkeepingStatus } from "./turn-bookkeeping.ts";

test("the lines about Agetor's own handling of a turn", () => {
  for (const line of [
    "turn complete",
    "exit:0",
    "resuming claude session 1234abcd…",
    "resuming codex thread 1234abcd…",
    "resuming antigravity conversation 1234abcd…",
    "reconnecting to the agent host",
    "reconnected to the agent host",
    "reconnected to the agent host after agetor restart",
    "reconnected to live session after agetor restart",
    "the agent host is still starting — reconnecting",
    "the agent host ended before it read the message — starting it again",
    "the agent host ended before it took the message — starting it again",
    "reading what the agent host logged while agetor was away",
    "no continuation followed the background task; settling",
    "auto-continued after background task",
    "Claude continued on its own",
  ]) expect(isTurnBookkeepingStatus(line), line).toBe(true);
});

test("what went wrong, what the user can act on and what the agent did are not among them", () => {
  for (const line of [
    "exit:1",
    "resuming paused fx response in session 1234abcd…",
    "started — isolation: none — agent=claude-code",
    "no prior claude session — starting fresh",
    "session ended: agent host ab12 ended unexpectedly — task blocked",
    "The agent host is gone but the agent it started could not be checked: it may still be working.",
    "the agent host of the previous turn has not left yet — the agent starts when it has",
    "a message may not have been delivered — send it again from the queue or dismiss it",
    "background task: tests passed",
    "turn duration: 2m",
    "context compacted · 450k → 8.6k tokens",
  ]) expect(isTurnBookkeepingStatus(line), line).toBe(false);
});
