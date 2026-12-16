#!/usr/bin/env bun
// A tiny stand-in for `claude` that answers only what `host/claude-usage.ts` asks: the SDK's `initialize` and
// `get_usage` control requests over stream-json. Written for the usage tests (the shared Claude stub answers
// `get_usage` with an empty success, so it cannot return plan limits). Steered by FAKE_CLAUDE_USAGE_MODE:
//   ok         plan limits for a Max account (the default)
//   no-plan    rate_limits_available:false (an API-key account)
//   error      a control_response error for get_usage
//   silent     never answers get_usage (the caller's timeout must end it)
// FAKE_CLAUDE_USAGE_LOG, when set, receives one JSON line per event: argv, every received line, and the pid.
import { appendFileSync } from "node:fs";

const mode = process.env.FAKE_CLAUDE_USAGE_MODE ?? "ok";
const log = process.env.FAKE_CLAUDE_USAGE_LOG;
const note = (entry: unknown): void => {
  if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
};
const send = (msg: unknown): void => {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
};
note({ dir: "argv", argv: process.argv.slice(2), pid: process.pid, cwd: process.cwd() });

const RATE_LIMITS = {
  five_hour: { utilization: 12, resets_at: "2026-12-08T17:00:00+00:00" },
  seven_day: { utilization: 51, utilization_precise: 50.5, resets_at: "2026-12-12T12:00:00+00:00" },
  limits: [
    { kind: "session", group: "session", percent: 12, severity: "normal", resets_at: "2026-12-08T17:00:00+00:00", scope: null, is_active: false },
    { kind: "weekly_all", group: "weekly", percent: 51, severity: "normal", resets_at: "2026-12-12T12:00:00+00:00", scope: null, is_active: true },
  ],
};

for await (const line of console) {
  if (!line.trim()) continue;
  note({ dir: "in", line });
  let msg: { type?: string; request_id?: string; request?: { subtype?: string } };
  try {
    msg = JSON.parse(line);
  } catch {
    continue;
  }
  if (msg.type !== "control_request" || !msg.request_id) continue;
  const id = msg.request_id;
  const ok = (response: unknown): void => send({ type: "control_response", response: { subtype: "success", request_id: id, response } });
  switch (msg.request?.subtype) {
    case "initialize":
      ok({ commands: [], models: [], output_style: "default", available_output_styles: ["default"] });
      break;
    case "get_usage":
      if (mode === "silent") break;
      if (mode === "error") send({ type: "control_response", response: { subtype: "error", request_id: id, error: "Unsupported control request subtype: get_usage" } });
      else if (mode === "no-plan") ok({ session: {}, subscription_type: null, rate_limits_available: false, rate_limits: null });
      else ok({ session: {}, subscription_type: "max", rate_limits_available: true, rate_limits: RATE_LIMITS, behaviors: null });
      break;
    default:
      ok({});
  }
}
