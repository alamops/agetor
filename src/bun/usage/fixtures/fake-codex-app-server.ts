#!/usr/bin/env bun
// A tiny stand-in for `codex app-server`, for the usage tests: JSON-RPC over stdio, one object per line. It
// answers `initialize` and `account/rateLimits/read` with the shape codex 0.166 sends (measured live). Steered by
// FAKE_CODEX_MODE:
//   ok         the plan's windows and a credits balance (the default)
//   rpc-error  a JSON-RPC error for account/rateLimits/read (a signed-out account)
//   empty      a well-formed answer with no windows
//   hang       never answers account/rateLimits/read
//   exit       exits at once
// FAKE_CODEX_LOG receives the argv, CODEX_HOME and every request method it saw.
import { appendFileSync } from "node:fs";

const mode = process.env.FAKE_CODEX_MODE ?? "ok";
const log = process.env.FAKE_CODEX_LOG;
const note = (entry: unknown): void => {
  if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
};
note({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME ?? null });
if (mode === "exit") process.exit(0);

const SNAPSHOT = {
  limitId: "codex",
  limitName: null,
  primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_796_768_092 },
  secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1_797_306_520 },
  credits: { hasCredits: true, unlimited: false, balance: "1054.35" },
  planType: "team",
};
const send = (msg: unknown): void => {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
};

for await (const line of console) {
  if (!line.trim()) continue;
  let msg: { id?: number; method?: string };
  try {
    msg = JSON.parse(line);
  } catch {
    continue;
  }
  if (msg.method) note({ method: msg.method });
  if (msg.method === "initialize") send({ id: msg.id, result: { userAgent: "fake-codex", codexHome: process.env.CODEX_HOME ?? "" } });
  else if (msg.method === "account/rateLimits/read") {
    if (mode === "hang") continue;
    if (mode === "rpc-error") send({ id: msg.id, error: { code: -32600, message: "codex account authentication required to read rate limits" } });
    else if (mode === "empty") send({ id: msg.id, result: { rateLimits: { limitId: "codex", primary: null, secondary: null, credits: null }, rateLimitsByLimitId: null } });
    else
      send({
        id: msg.id,
        result: {
          rateLimits: SNAPSHOT,
          rateLimitsByLimitId: {
            codex: SNAPSHOT,
            codex_other: { limitId: "codex_other", limitName: "GPT-6 Sol", primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: 1_796_768_092 }, secondary: null, credits: { hasCredits: true, unlimited: false, balance: "9" } },
          },
        },
      });
  }
}
