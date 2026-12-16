// @ts-nocheck -- the 770-line body is the plain-JS script moved unchanged out of fx-acp.test.ts; a fake that is never imported for its types.
// A stand-in for `fx acp`: newline-delimited JSON-RPC 2.0 over stdio, a REAL child process
// (`bun acp-stub.ts`), scenario-controlled. Extracted unchanged from fx-acp.test.ts (T24).
//
// Handshake (fx 0.0.14 shape; F34: the driver's handshake is an `await` chain, so the order the stub
// RECEIVES the requests in is observable in the capture file):
//   initialize -> session/new | session/resume | session/load -> session/set_mode / set_config_option
//   -> session/prompt -> (session/request_permission round trip) -> session/cancel
// Every reply carries the request's own id. The stub writes nothing until it is spoken to, and a
// reply for an id it never sent is recorded (`reply`) and answered with nothing.
//
// Environment:
//   FX_FAKE_SCENARIO            the scenario (default `happy`)
//   FX_FAKE_CAPTURE_FILE        one `{label, msg}` line per inbound message, labelled by method
//                               (`initialize`, `session/new`, `session/prompt`, `session/cancel`,
//                               `session/set_mode`, `session/set_config_option`, `steer`) or `reply`
//                               for a client reply to a stub request, `sigterm`, `malformed-inbound`
//   FX_FAKE_SPEED_OPTS          JSON object of the speed lanes the model offers, e.g.
//                               {"fast":"false","ultrafast":"true"}; unset = no lanes
//   FX_FAKE_SPEED_ERROR         a lane id whose session/set_config_option fails
//   FX_FAKE_MCP_HTTP            "1" / "0": initialize advertises mcpCapabilities.http
//   FX_FAKE_ECHO_PARAMS_ERROR   session/new fails with an error that echoes its params
//   FX_FAKE_EOF_LINGER_MS       how long the stub lives after its stdin closes (default 0: it leaves as soon as nothing
//                               else keeps it). An agent whose host was killed outlives its pipes; a test of the step
//                               that ends such a leftover sets this high. When set, how the stub left is captured:
//                               `{label: "exit", msg: {reason: "EOF" | "SIGTERM"}}`
//
// Scenarios (an unknown one behaves like `happy` where a prompt only needs to end):
//   happy, resume, resume-fallback, resume-replays-paused   streamed updates then end_turn
//   unauth, unauth-die-race, initialize-error-mimics-timeout   initialize errors
//   steer-*              steering (absorbed, dropped, cancel, die, handshake, ...)
//   permission, permission-empty, permission-stop, permission-die, cancel-permission-race
//                        session/request_permission round trips (ids `perm-1`, `perm-empty`, `perm-race`)
//   kill-cancel          the prompt is answered `cancelled` 10 ms after session/cancel
//   effort-*, provider, session-title, usage-update*, prompt-usage*, stopreason-*, recovery,
//   plan-update, tool-*, die-mid-turn*, malformed-line, message-id-*, context-diagnostic, ...
//                        the one-off shapes fx-acp.test.ts exercises (grep the body for each name)
import { appendFileSync, readFileSync } from "node:fs";

/** argv that runs the stub: `[bun, <this file>]`. */
export function fxAcpStubArgv(): string[] {
  return [process.execPath, import.meta.path];
}

export interface FxAcpStubOptions {
  scenario?: string;
  /** Where the stub appends every inbound message. */
  capture?: string;
  /** Extra stub variables: FX_FAKE_SPEED_OPTS, FX_FAKE_SPEED_ERROR, FX_FAKE_MCP_HTTP, FX_FAKE_ECHO_PARAMS_ERROR. */
  extra?: Record<string, string>;
}

/** The environment variables the stub reads, for the options given. */
export function fxAcpStubEnv(opts: FxAcpStubOptions = {}): Record<string, string> {
  const env: Record<string, string> = {};
  if (opts.scenario !== undefined) env.FX_FAKE_SCENARIO = opts.scenario;
  if (opts.capture !== undefined) env.FX_FAKE_CAPTURE_FILE = opts.capture;
  return { ...env, ...(opts.extra ?? {}) };
}

/** One line of the capture file. */
export interface FxAcpCaptured { label: string; msg: unknown }

/** Reads a capture file; a missing file is an empty capture. */
export function readFxAcpCapture(file: string): FxAcpCaptured[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as FxAcpCaptured);
}

function runFxAcpStub(): void {
  const scenario = process.env.FX_FAKE_SCENARIO || "happy";
  const captureFile = process.env.FX_FAKE_CAPTURE_FILE || "";

  function capture(label, msg) {
    if (!captureFile) return;
    try {
      appendFileSync(captureFile, JSON.stringify({ label: label, msg: msg }) + "\n");
    } catch (e) {
      // best effort
    }
  }

  function send(obj) {
    process.stdout.write(JSON.stringify(obj) + "\n");
  }

  function ok(id, result) {
    send({ jsonrpc: "2.0", id: id, result: result });
  }

  function fail(id, code, message) {
    send({ jsonrpc: "2.0", id: id, error: { code: code, message: message } });
  }

  function notify(method, params) {
    send({ jsonrpc: "2.0", method: method, params: params });
  }

  // Test hygiene: collapses the repeated
  // setTimeout(function () { ok(id, { stopReason: X }) }, N) shape that used
  // to be duplicated per scenario. `reason` defaults to "end_turn".
  function endTurn(id, ms, reason) {
    setTimeout(function () {
      ok(id, { stopReason: reason || "end_turn" });
    }, ms);
  }

  // Same shape as endTurn, but the session/prompt result also carries fx
  // >=0.0.8's `usage` object (0.0.7 responses never have this field).
  function endTurnWithUsage(id, ms, reason, usage) {
    setTimeout(function () {
      ok(id, { stopReason: reason || "end_turn", usage: usage });
    }, ms);
  }

  // fx >=0.0.9's `configOptions[{id:"effort"}]` shape (TT1) — a real
  // `session/new`/`resume`/`load` result carries this entry only when the
  // active model advertises efforts (see docs/plans/fx-0.0.10-compat.md §3,
  // the zai/glm-5.3-flash row: [max, high, low, auto]); the fake always
  // offers auto/low/high/max in that order (matching the plan's example
  // breadcrumb text 'offers: auto, low, high, max') so every TT1 scenario's
  // expected text is stable regardless of which currentValue it starts at.
  function effortOption(currentValue) {
    return {
      id: "effort",
      name: "Reasoning Effort",
      description: "Controls how much the model thinks before responding",
      category: "thought_level",
      type: "select",
      currentValue: currentValue,
      options: [
        { value: "auto", name: "default" },
        { value: "low", name: "low" },
        { value: "high", name: "high" },
        { value: "max", name: "max" }
      ]
    };
  }

  // fx >=0.0.13/0.0.14 speed lanes (`configOptions[{id:"fast"}]` /
  // `[{id:"ultrafast"}]`, currentValue "true"/"false"). FX_FAKE_SPEED_OPTS
  // is a JSON object naming which lanes the model offers and their starting
  // values, e.g. {"fast":"false","ultrafast":"true"}; unset = no lanes
  // (the 0.0.10 / no-fast-lane-model shape). FX_FAKE_SPEED_ERROR names a
  // configId whose set call fails with fx's own -32602 text.
  const speedState = process.env.FX_FAKE_SPEED_OPTS ? JSON.parse(process.env.FX_FAKE_SPEED_OPTS) : null;
  function speedEntries() {
    if (!speedState) return [];
    const out = [];
    ["fast", "ultrafast"].forEach(function (lane) {
      if (Object.prototype.hasOwnProperty.call(speedState, lane)) {
        out.push({ id: lane, name: lane, category: "model", type: "select", currentValue: speedState[lane], options: [{ value: "false", name: "off" }, { value: "true", name: "on" }] });
      }
    });
    return out;
  }
  function withSpeed(result) {
    const extra = speedEntries();
    if (extra.length === 0) return result;
    result.configOptions = (result.configOptions || []).concat(extra);
    return result;
  }

  // fx 0.0.14's mode block: auto/ask/full-access, currentModeId real.
  function modesBlock() {
    return { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }, { id: "ask", name: "Ask" }, { id: "full-access", name: "Full access" }] };
  }

  const eofLingerMs = Number(process.env.FX_FAKE_EOF_LINGER_MS || 0);
  process.on("SIGTERM", function () {
    capture("sigterm", {});
    if (eofLingerMs > 0) capture("exit", { reason: "SIGTERM" });
    process.exit(0);
  });
  if (eofLingerMs > 0) {
    process.stdin.on("end", function () {
      setTimeout(function () {
        capture("exit", { reason: "EOF" });
        process.exit(0);
      }, eofLingerMs);
    });
  }

  let buf = "";
  let promptId = null;
  let cancelPromptResponded = false;
  let sessionCounter = 0;

  function streamHappyUpdates() {
    notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } } });
    notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } } });
    notify("session/update", { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } } });
    notify("session/update", { update: { sessionUpdate: "tool_call", toolCallId: "tc-42", title: "Run ls", kind: "execute", rawInput: { cmd: "ls" } } });
    notify("session/update", { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-42", status: "completed", rawOutput: { stdout: "a.txt" } } });
  }

  function handleInitialize(id, params) {
    capture("initialize", params);
    if (scenario === "unauth") {
      fail(id, -32600, "Fx needs access to Vercel AI Gateway. Run fx login to authenticate.");
      return;
    }
    if (scenario === "unauth-die-race") {
      fail(id, -32600, "Fx needs access to Vercel AI Gateway. Run fx login to authenticate.");
      process.exit(1);
      return;
    }
    if (scenario === "initialize-error-mimics-timeout") {
      // A REAL fx protocol error whose message happens to start with the
      // exact wording our own RpcTimeoutError uses ("timed out waiting for").
      // Regression: this must be classified by error CLASS, not by matching
      // that text, or the driver would misreport this as a generic
      // session-died sentinel instead of surfacing fx's actual message.
      fail(id, -32000, "timed out waiting for gateway upstream");
      return;
    }
    // fx >=0.0.13 advertises steering here; every steer-* scenario but
    // steer-unsupported (the 0.0.10 shape: no _meta at all) gets it.
    if (scenario.indexOf("steer-") === 0 && scenario !== "steer-unsupported") {
      ok(id, { agentCapabilities: { _meta: { fx: { steering: true } } } });
      return;
    }
    // A pipeline step's launch (FxLaunchOptions.mcpServers): fx 0.0.15's gate.
    if (process.env.FX_FAKE_MCP_HTTP) {
      ok(id, { agentCapabilities: { mcpCapabilities: { http: process.env.FX_FAKE_MCP_HTTP === "1", sse: false } } });
      return;
    }
    ok(id, {});
  }

  // Steering (fx 0.0.14 server.zig handleSteeringPrompt /
  // publishSteeringOutcomes): a session/prompt carrying _meta.fx.steer while
  // the main prompt runs joins the turn and its reply is DEFERRED until the
  // turn ends, written right after the main prompt's response. In the steer-*
  // scenarios the main prompt holds until a steer arrives (then ends 30ms
  // later) or, if none does, for STEER_IDLE_MS; steer-cancel holds until
  // session/cancel.
  const STEER_IDLE_MS = 600;
  let steerIds = [];
  let steerTurnEnded = false;
  function steerScenarioPrompt(id) {
    if (scenario === "steer-cancel") return;
    setTimeout(function () { finishSteerTurn(id); }, STEER_IDLE_MS);
  }
  function finishSteerTurn(mainId) {
    if (steerTurnEnded) return;
    steerTurnEnded = true;
    const cancelled = scenario === "steer-cancel";
    ok(mainId, { stopReason: cancelled ? "cancelled" : "end_turn" });
    steerIds.forEach(function (sid) {
      if (scenario === "steer-absorbed") {
        // Late (but inside the driver's grace) so the test proves the driver
        // waits for the deferred reply instead of reading it as unanswered.
        setTimeout(function () {
          ok(sid, { stopReason: "end_turn", _meta: { fx: { steering: "absorbed" } } });
        }, 100);
      } else if (scenario === "steer-dropped") {
        fail(sid, -32600, "Steering prompt was not delivered because the turn ended first; send it as a new prompt");
      } else if (scenario === "steer-cancel") {
        ok(sid, { stopReason: "cancelled", _meta: { fx: { steering: "dropped" } } });
      }
      // steer-silent: never answered.
    });
  }
  function handleSteer(id, params) {
    capture("steer", params);
    steerIds.push(id);
    if (scenario === "steer-die") { process.exit(1); return; }
    if (scenario === "steer-cancel") return;
    const mainId = promptId;
    setTimeout(function () { finishSteerTurn(mainId); }, 30);
  }

  function handleSessionNew(id, params) {
    capture("session/new", params);
    // An fx that echoes what it was sent, headers included, in its error.
    if (process.env.FX_FAKE_ECHO_PARAMS_ERROR) {
      fail(id, -32602, "bad params: " + JSON.stringify(params));
      return;
    }
    sessionCounter = sessionCounter + 1;
    const sessionId = "sess-" + scenario + "-" + sessionCounter;
    const result = { sessionId: sessionId, modes: modesBlock() };
    if (scenario === "provider") {
      result.configOptions = [{ id: "provider", currentValue: "gateway", options: ["gateway", "codex", "grok"] }];
    }
    if (scenario === "effort-set" || scenario === "effort-auto-default" || scenario === "effort-not-offered" || scenario === "effort-set-error") {
      result.configOptions = [effortOption("auto")];
    }
    // "effort-option-absent" and everything else deliberately get no
    // configOptions field at all — the 0.0.8-shaped result parseFxEffortOption
    // must read as "no effort entry" (returns null).
    if (scenario === "effort-option-empty") {
      // Phase 5 review fix: a PRESENT effort entry with an empty options
      // list — genuinely-offered-but-nothing-to-offer — must be treated the
      // same as an absent entry by applyFxEffort, not routed into the
      // "isn't offered (offers: )" breadcrumb.
      result.configOptions = [{
        id: "effort",
        name: "Reasoning Effort",
        description: "Controls how much the model thinks before responding",
        category: "thought_level",
        type: "select",
        currentValue: "auto",
        options: []
      }];
    }
    ok(id, withSpeed(result));
  }

  function handleSessionResume(id, params) {
    capture("session/resume", params);
    if (scenario === "resume-fallback") {
      fail(id, -32601, "Method not found (fake, forcing fallback)");
      return;
    }
    if (scenario === "resume-fallback-32602") {
      fail(id, -32602, "Invalid params (fake, forcing fallback)");
      return;
    }
    // fx 0.0.15: a session whose first turn never began was never saved.
    if (scenario === "session-not-found") {
      fail(id, -32602, "Session not found");
      return;
    }
    if (scenario === "resume-auth-error" || scenario === "resume-auth-error-load-ok") {
      fail(id, -32600, "Fx needs a Codex subscription login to continue. Run fx login codex.");
      return;
    }
    if (scenario === "provider") {
      ok(id, { configOptions: [{ id: "provider", currentValue: "gateway", options: ["gateway", "codex", "grok"] }] });
      return;
    }
    if (scenario === "resume-replays-paused" || scenario === "resume-replays-paused-prompt-fails" || scenario === "resume-continue-repause") {
      // fx replays the session's prior history — including a still-paused
      // recovery checkpoint — onto the NEW run BEFORE the resume response
      // itself resolves (TT3 scenario 5; also shared by the finding #4
      // prompt-error variant and the finding #2 dedupe-reset scenario, both
      // of which need the identical replay to set up their own case).
      notify("session/update", { update: { sessionUpdate: "session_info_update", _meta: { fx: { modelResponseRecovery: { state: "paused", kind: "terminal_provider_error", cause: "rate_limited", action: "paused", requiredAction: "continue_later", attempt: 10, attemptLimit: 10, durable: true, message: "⚠ Rate limited · HTTP 429 · rate_limit_exceeded: too many requests · recovery paused after 10/10 attempts" } } } } });
      ok(id, {});
      return;
    }
    if (scenario === "effort-on-resume") {
      // Persisted currentValue from a prior turn — TT1 scenario 6 (and its
      // effort-auto-reset variant) reuse this one server-side shape.
      ok(id, { configOptions: [effortOption("high")] });
      return;
    }
    if (scenario === "effort-on-load") {
      // Force the session/load fallback so the effort option is applied
      // from the LOAD result instead of resume's (TT1 scenario 7).
      fail(id, -32602, "Invalid params (fake, forcing fallback for effort-on-load)");
      return;
    }
    if (scenario === "resume-same-chunk-update") {
      // Phase 5 review fix: pumpStdout drains a whole stdout chunk
      // synchronously (handleLine called for every complete line in it)
      // before the driver's `await sendRpc(..., "session/resume")` ever
      // resumes as a microtask — so a session/update that fx writes into
      // the SAME chunk as the resume response must be judged by the line
      // ORDER within that chunk, not by whether the awaiting code has run
      // yet. One raw process.stdout.write call, three newline-terminated
      // JSON lines: a replayed tool_call (still inside the replay window —
      // must be dropped), the session/resume response itself (closes the
      // window), then a live agent_message_chunk (must NOT be dropped).
      var sameChunkToolCall = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "same-chunk-hist-1", name: "shell", title: "Run ls (replayed)", kind: "execute", status: "pending", rawInput: { command: "ls" } } } });
      var sameChunkResponse = JSON.stringify({ jsonrpc: "2.0", id: id, result: {} });
      var sameChunkLiveUpdate = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", messageId: "same-chunk-msg", content: { type: "text", text: "same-chunk live text" } } } });
      process.stdout.write(sameChunkToolCall + "\n" + sameChunkResponse + "\n" + sameChunkLiveUpdate + "\n");
      return;
    }
    if (scenario === "resume-replay-structured") {
      // TT1 scenario 9: 0.0.9+ structured replay of a paused checkpoint —
      // real tool_call/tool_call_update frames plus assistant text and a
      // title update, all sent BEFORE the resume response itself, while
      // the driver's `state.replaying` window is open.
      notify("session/update", { update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "replayed user text" } } });
      notify("session/update", { update: { sessionUpdate: "tool_call", toolCallId: "hist-1", name: "shell", title: "Run ls", kind: "execute", status: "pending", rawInput: { command: "ls" } } });
      notify("session/update", { update: { sessionUpdate: "tool_call_update", toolCallId: "hist-1", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] } });
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", messageId: "hist-msg", content: { type: "text", text: "partial answer" } } });
      notify("session/update", { update: { sessionUpdate: "session_info_update", _meta: { fx: { modelResponseRecovery: { state: "paused", kind: "terminal_provider_error", cause: "rate_limited", action: "paused", requiredAction: "continue_later", attempt: 10, attemptLimit: 10, durable: true, message: "⚠ Rate limited" } } } } });
      notify("session/update", { update: { sessionUpdate: "session_info_update", title: "Replayed title" } });
      ok(id, {});
      return;
    }
    ok(id, withSpeed({ modes: modesBlock() }));
  }

  function handleSessionLoad(id, params) {
    capture("session/load", params);
    if (scenario === "session-not-found") {
      fail(id, -32602, "Session not found");
      return;
    }
    if (scenario === "resume-fallback") {
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAYED must be discarded" } } });
      setTimeout(function () { ok(id, withSpeed({})); }, 15);
      return;
    }
    if (scenario === "resume-auth-error") {
      // A DIFFERENT message than session/resume's, so a test asserting on
      // this text can prove it's session/load's response that decided the
      // outcome, not resume's.
      fail(id, -32600, "Fx still needs a Codex subscription login after session/load. Run fx login codex.");
      return;
    }
    if (scenario === "resume-auth-error-load-ok") {
      ok(id, {});
      return;
    }
    if (scenario === "effort-on-load") {
      // TT1 scenario 7: the effort option arrives on the LOAD result (not
      // resume's, which failed above), currentValue still at fx's default.
      ok(id, { configOptions: [effortOption("auto")] });
      return;
    }
    ok(id, {});
  }

  function handlePrompt(id, params) {
    if (params && params._meta && params._meta.fx && params._meta.fx.steer === true) {
      handleSteer(id, params);
      return;
    }
    promptId = id;
    capture("session/prompt", params);
    if (scenario.indexOf("steer-") === 0) {
      steerScenarioPrompt(id);
      return;
    }
    if (scenario === "happy" || scenario === "resume" || scenario === "resume-fallback" || scenario === "resume-replays-paused") {
      streamHappyUpdates();
      endTurn(id, 20, "end_turn");
      return;
    }
    if (scenario === "prompt-auth-error") {
      fail(id, -32600, "Fx needs access to Vercel AI Gateway. Run fx login to authenticate.");
      return;
    }
    if (scenario === "prompt-other-error") {
      fail(id, -32603, "Internal error (fake)");
      return;
    }
    if (scenario === "permission") {
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "need permission" } } });
      send({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-perm-1", title: "Run something", kind: "execute" },
          options: [
            { optionId: "allow-always", kind: "allow_always" },
            { optionId: "allow-once", kind: "allow_once" },
            { optionId: "reject-once", kind: "reject_once" }
          ]
        }
      });
      return;
    }
    if (scenario === "permission-stop") {
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "need permission" } } });
      send({
        jsonrpc: "2.0",
        id: "perm-stop",
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-perm-stop", title: "Run something", kind: "execute" },
          options: [
            { optionId: "allow-once", kind: "allow_once" },
            { optionId: "reject-once", kind: "reject_once" }
          ]
        }
      });
      return;
    }
    if (scenario === "permission-empty") {
      send({
        jsonrpc: "2.0",
        id: "perm-empty",
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-empty", title: "Run something", kind: "execute" },
          options: []
        }
      });
      return;
    }
    if (scenario === "permission-die") {
      send({
        jsonrpc: "2.0",
        id: "perm-die",
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-die", title: "Run something", kind: "execute" },
          options: [
            { optionId: "allow-once", kind: "allow_once" },
            { optionId: "reject-once", kind: "reject_once" }
          ]
        }
      });
      setTimeout(function () { process.exit(1); }, 20);
      return;
    }
    if (scenario === "plan-update") {
      notify("session/update", { update: { sessionUpdate: "plan", entries: [
        { content: "Write tests", status: "completed", priority: "high" },
        { content: "", status: "pending" },
        { content: "Fix bug", status: "bogus-status", priority: "low" },
        { content: "Ship it", status: "in_progress" }
      ] } });
      notify("session/update", { update: { sessionUpdate: "plan", entries: [] } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "usage-update") {
      notify("session/update", { update: { sessionUpdate: "usage_update", used: 100, size: 1000, cost: { amount: 0.05, currency: "USD" } } });
      notify("session/update", { update: { sessionUpdate: "usage_update", used: 200, size: 1000, cost: { amount: 0.1 } } });
      notify("session/update", { update: { sessionUpdate: "usage_update", used: "not-a-number", size: 1000 } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "stopreason-refusal") {
      endTurn(id, 10, "refusal");
      return;
    }
    if (scenario === "stopreason-cancelled") {
      endTurn(id, 10, "cancelled");
      return;
    }
    if (scenario === "stopreason-refused") {
      endTurn(id, 10, "refused");
      return;
    }
    if (scenario === "stopreason-max-output-tokens") {
      endTurn(id, 10, "max_output_tokens");
      return;
    }
    if (scenario === "stopreason-max-model-turns") {
      endTurn(id, 10, "max_model_turns");
      return;
    }
    if (scenario === "prompt-usage") {
      // Non-numeric cacheReadTokens and the unknown `bogus` key must be
      // dropped by the driver, keeping only inputTokens/outputTokens.
      endTurnWithUsage(id, 15, "end_turn", { inputTokens: 42, outputTokens: 7, cacheReadTokens: "x", bogus: 1 });
      return;
    }
    if (scenario === "prompt-usage-empty") {
      endTurnWithUsage(id, 15, "end_turn", {});
      return;
    }
    if (scenario === "usage-update-then-prompt-usage") {
      notify("session/update", { update: { sessionUpdate: "usage_update", used: 1234, size: 128000 } });
      endTurnWithUsage(id, 15, "end_turn", { inputTokens: 1, outputTokens: 2 });
      return;
    }
    if (scenario === "message-id-split") {
      // Two different messageIds, no intervening non-text chunk — the
      // coalescer must split these into two assistant events on messageId
      // change alone.
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "First message" } } });
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Second message" } } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "message-id-same") {
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Hello " } } });
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "world" } } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "message-id-none") {
      // Legacy (pre-0.0.8) shape: no messageId field at all on either delta.
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } } });
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "tool-call-name") {
      // First: fx >=0.0.8 shape (real name + rawInput + a title distinct
      // from the name). Second: legacy shape (title/kind only, no name).
      notify("session/update", { update: { sessionUpdate: "tool_call", toolCallId: "tc-name-1", name: "shell", title: "Run ls", kind: "execute", rawInput: { command: "ls" } } });
      notify("session/update", { update: { sessionUpdate: "tool_call", toolCallId: "tc-name-2", title: "Run ls", kind: "execute", rawInput: { command: "ls" } } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "session-title") {
      // Placeholder (skipped), a real title (emitted), a repeat of the same
      // title (deduped), then a pre-0.0.8-shaped update with no title at all
      // (ignored) — exactly one status chunk should result.
      notify("session/update", { update: { sessionUpdate: "session_info_update", title: "Untitled session", updatedAt: "2026-09-08T00:00:00Z" } });
      notify("session/update", { update: { sessionUpdate: "session_info_update", title: "Explain the repo", updatedAt: "2026-09-08T00:00:01Z" } });
      notify("session/update", { update: { sessionUpdate: "session_info_update", title: "Explain the repo", updatedAt: "2026-09-08T00:00:02Z" } });
      notify("session/update", { update: { sessionUpdate: "session_info_update", _meta: { fx: { modelResponseRecovery: true } } } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "tool-meta") {
      // fx >=0.0.14: a structured notice, an internal discovery call, an
      // MCP call (identity meta rides the tool_call only), and a steered
      // user echo, which the mapper must keep silent.
      notify("session/update", { update: { sessionUpdate: "notice", severity: "warning", title: "e2e notice" } });
      notify("session/update", { update: { sessionUpdate: "tool_call", toolCallId: "tc-internal", name: "capability_search", title: "Search capabilities", kind: "search", status: "pending", rawInput: { query: "x" }, _meta: { fx: { toolCall: { internal: true } } } } });
      notify("session/update", { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-internal", status: "completed", content: [{ type: "content", content: { type: "text", text: "found" } }] } });
      notify("session/update", { update: { sessionUpdate: "tool_call", toolCallId: "tc-mcp", name: "mcp_e2e-mcp_lookup", title: "Lookup", kind: "other", status: "pending", rawInput: { q: "y" }, _meta: { fx: { toolCall: { internal: false, mcp: { server: "e2e-mcp", tool: "lookup" } } } } } });
      notify("session/update", { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-mcp", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] } });
      notify("session/update", { update: { sessionUpdate: "user_message_chunk", messageId: "steer-1", content: { type: "text", text: "steered echo" }, _meta: { fx: { steering: "absorbed" } } } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "kill-cancel") {
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } } });
      return;
    }
    if (scenario === "cancel-permission-race") {
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } } });
      return;
    }
    if (scenario === "context-diagnostic") {
      // fx 0.0.7 ships its context-budget warnings as the turn's first
      // agent_message_chunk — one chunk, one [context] line per warning.
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[context] skill description \"appstore-review\" truncated: observed=1040 bytes effective=1024 bytes\n[context] skill catalog omitted 2 entries\n" } } });
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi " } } });
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "there" } } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "die-mid-turn-text") {
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial answer" } } });
      setTimeout(function () { process.exit(1); }, 20);
      return;
    }
    if (scenario === "die-mid-turn") {
      setTimeout(function () { process.exit(1); }, 20);
      return;
    }
    if (scenario === "malformed-line") {
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before" } } });
      process.stdout.write("not json at all, this line should be skipped\n");
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after" } } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "missing-tool-call-id") {
      notify("session/update", { update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Run", kind: "execute", rawInput: {} } });
      notify("session/update", { update: { sessionUpdate: "tool_call_update", status: "completed", rawOutput: {} } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "recovery") {
      // `FX_FAKE_GATE_FILE`: the whole storm waits until that file exists (a test that closes the core meanwhile).
      const gate = process.env.FX_FAKE_GATE_FILE;
      if (gate) {
        const waitForGate = function () {
          try {
            readFileSync(gate);
          } catch {
            setTimeout(waitForGate, 20);
            return;
          }
          pauseStorm(id);
        };
        waitForGate();
        return;
      }
      pauseStorm(id);
      return;
    }
    function pauseStorm(id) {
      // TT3 scenario 1: 429 storm — two updates for attempt 1 (with/without
      // delaySeconds, mirroring fx's real per-attempt double-send), attempt
      // 2, then a terminal paused update, then a refused stopReason with an
      // empty usage object (fx's real shape on a refused turn).
      notify("session/update", { update: { sessionUpdate: "session_info_update", _meta: { fx: { modelResponseRecovery: { state: "active", kind: "auto_retry", cause: "rate_limited", action: "retrying_request", attempt: 1, attemptLimit: 10, durable: true, message: "⚠ Rate limited · HTTP 429 · rate_limit_exceeded: too many requests · retrying request · attempt 1/10" } } } } });
      notify("session/update", { update: { sessionUpdate: "session_info_update", _meta: { fx: { modelResponseRecovery: { state: "active", kind: "auto_retry", cause: "rate_limited", action: "retrying_request", attempt: 1, attemptLimit: 10, delaySeconds: 1, durable: true, message: "⚠ Rate limited · HTTP 429 · rate_limit_exceeded: too many requests · retrying request in 1s · attempt 1/10" } } } } });
      notify("session/update", { update: { sessionUpdate: "session_info_update", _meta: { fx: { modelResponseRecovery: { state: "active", kind: "auto_retry", cause: "rate_limited", action: "retrying_request", attempt: 2, attemptLimit: 10, durable: true, message: "⚠ Rate limited · HTTP 429 · rate_limit_exceeded: too many requests · retrying request · attempt 2/10" } } } } });
      notify("session/update", { update: { sessionUpdate: "session_info_update", _meta: { fx: { modelResponseRecovery: { state: "paused", kind: "terminal_provider_error", cause: "rate_limited", action: "paused", requiredAction: "continue_later", attempt: 10, attemptLimit: 10, durable: true, message: "⚠ Rate limited · HTTP 429 · rate_limit_exceeded: too many requests · recovery paused after 10/10 attempts" } } } } });
      endTurnWithUsage(id, 15, "refused", {});
    }
    if (scenario === "continue") {
      // TT3 scenario 2: continueRecovery turn — fx resumes the paused
      // checkpoint and it succeeds on the first attempt.
      notify("session/update", { update: { sessionUpdate: "session_info_update", _meta: { fx: { modelResponseRecovery: { state: "recovered", kind: "auto_recovered", attempt: 1, attemptLimit: 10, durable: true, message: "✓ recovered · succeeded on attempt 1/10" } } } } });
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "continue-rejected") {
      // TT3 scenario 3: fx's own -32602 validation error for a second
      // continue against an already-consumed checkpoint.
      fail(id, -32602, "No paused model response to continue");
      return;
    }
    if (scenario === "prompt-invalid-params") {
      // TT3 scenario 6: a normal (non-continueRecovery) -32602 must NOT get
      // the continueRecovery-only verbatim treatment — still wrapped.
      fail(id, -32602, "Invalid params (fake, no continueRecovery carve-out)");
      return;
    }
    if (scenario === "resume-replays-paused-prompt-fails") {
      // Finding #4 regression: the NORMAL prompt that would otherwise
      // consume the replayed checkpoint fails at the transport level
      // instead of resolving — the cleared sentinel must NOT fire, since
      // fx never actually got to run the prompt that clears its checkpoint.
      fail(id, -32602, "Invalid params (fake, replayed-paused prompt error)");
      return;
    }
    if (scenario === "resume-continue-repause") {
      // Finding #2 regression: the continueRecovery turn immediately
      // re-pauses with a payload BYTE-IDENTICAL to the one just replayed
      // by session/resume above — without resetting the dedupe key at the
      // close of the replay window, this live update would be silently
      // swallowed as a duplicate of the replay.
      notify("session/update", { update: { sessionUpdate: "session_info_update", _meta: { fx: { modelResponseRecovery: { state: "paused", kind: "terminal_provider_error", cause: "rate_limited", action: "paused", requiredAction: "continue_later", attempt: 10, attemptLimit: 10, durable: true, message: "⚠ Rate limited · HTTP 429 · rate_limit_exceeded: too many requests · recovery paused after 10/10 attempts" } } } } });
      endTurnWithUsage(id, 15, "refused", {});
      return;
    }
    if (scenario === "stall-for-drop") {
      return;
    }
    if (scenario === "resume-same-chunk-update") {
      // Everything this scenario needs to prove was already sent, in one
      // stdout chunk, from handleSessionResume above — just end the turn so
      // the coalescer flushes and the run settles.
      endTurn(id, 15, "end_turn");
      return;
    }
    if (scenario === "resume-replay-structured") {
      // The LIVE half of TT1 scenario 9 — a real tool call/result pair and
      // assistant text sent AFTER session/resume resolved (state.replaying
      // is false by now), which must reach onChunk normally.
      notify("session/update", { update: { sessionUpdate: "tool_call", toolCallId: "live-1", name: "shell", title: "Run pwd", kind: "execute", status: "pending", rawInput: { command: "pwd" } } });
      notify("session/update", { update: { sessionUpdate: "tool_call_update", toolCallId: "live-1", status: "completed", content: [{ type: "content", content: { type: "text", text: "/tmp" } }] } });
      notify("session/update", { update: { sessionUpdate: "agent_message_chunk", messageId: "live-msg", content: { type: "text", text: "live answer" } } });
      endTurn(id, 15, "end_turn");
      return;
    }
    streamHappyUpdates();
    endTurn(id, 20, "end_turn");
  }

  function handleSetConfigOption(id, params) {
    capture("session/set_config_option", params);
    if (params.configId === "fast" || params.configId === "ultrafast") {
      if (process.env.FX_FAKE_SPEED_ERROR === params.configId) {
        fail(id, -32602, (params.configId === "fast" ? "Fast" : "Ultrafast") + " mode is not available for model \"fake/model\"");
        return;
      }
      // fx makes the lanes exclusive: turning one on turns the other off.
      speedState[params.configId] = params.value;
      const other = params.configId === "fast" ? "ultrafast" : "fast";
      if (params.value === "true" && Object.prototype.hasOwnProperty.call(speedState, other)) speedState[other] = "false";
      ok(id, { configOptions: speedEntries() });
      return;
    }
    if (scenario === "effort-set-error") {
      fail(id, -32602, "Reasoning effort is not available for the active model");
      return;
    }
    ok(id, { configOptions: [effortOption(params.value)] });
  }

  function handleCancel(params) {
    capture("session/cancel", params);
    if (scenario === "steer-cancel" && promptId !== null) {
      const respondId = promptId;
      setTimeout(function () { finishSteerTurn(respondId); }, 10);
    }
    if (scenario === "kill-cancel" && promptId !== null && !cancelPromptResponded) {
      cancelPromptResponded = true;
      const respondId = promptId;
      endTurn(respondId, 10, "cancelled");
    }
    if (scenario === "permission-stop" && promptId !== null && !cancelPromptResponded) {
      cancelPromptResponded = true;
      const respondId = promptId;
      endTurn(respondId, 15, "cancelled");
    }
    if (scenario === "cancel-permission-race") {
      // A permission request racing the client's cancel: sent AFTER the
      // client's session/cancel arrived, while the prompt is still pending.
      // The driver must answer it cancelled, never via the allow policy.
      send({
        jsonrpc: "2.0",
        id: "perm-race",
        method: "session/request_permission",
        params: {
          options: [
            { optionId: "allow-always", kind: "allow_always" },
            { optionId: "allow-once", kind: "allow_once" },
            { optionId: "reject-once", kind: "reject_once" }
          ]
        }
      });
    }
  }

  function handleReply(msg) {
    capture("reply", msg);
    if (msg.id === "perm-1" && promptId !== null) {
      endTurn(promptId, 10, "end_turn");
    }
    if (msg.id === "perm-empty" && promptId !== null) {
      endTurn(promptId, 10, "end_turn");
    }
    if (msg.id === "perm-race" && promptId !== null) {
      const respondId = promptId;
      endTurn(respondId, 10, "cancelled");
    }
  }

  function handleMethodMessage(msg) {
    const id = msg.id;
    const method = msg.method;
    const params = msg.params;
    if (method === "initialize") { handleInitialize(id, params); return; }
    // steer-handshake: a slow session/new, so a steer offered right after
    // spawn lands before the main prompt is in flight.
    if (method === "session/new" && scenario === "steer-handshake") {
      setTimeout(function () { handleSessionNew(id, params); }, 300);
      return;
    }
    if (method === "session/new") { handleSessionNew(id, params); return; }
    if (method === "session/resume") { handleSessionResume(id, params); return; }
    if (method === "session/load") { handleSessionLoad(id, params); return; }
    // fx 0.0.14: an unknown mode id is rejected; a known one would be saved
    // into the user's ~/.fx/settings.json. Captured so tests can assert the
    // driver never sends it.
    if (method === "session/set_mode") {
      capture("session/set_mode", params);
      if (["auto", "ask", "full-access"].indexOf(params && params.modeId) === -1) { fail(id, -32602, "Unknown mode"); return; }
      ok(id, {});
      return;
    }
    if (method === "session/set_config_option") { handleSetConfigOption(id, params); return; }
    if (method === "session/prompt") { handlePrompt(id, params); return; }
    if (method === "session/cancel") { handleCancel(params); return; }
    fail(id, -32601, "method not found (fake): " + method);
  }

  function onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      capture("malformed-inbound", line);
      return;
    }
    const isReply = msg.id !== undefined && (Object.prototype.hasOwnProperty.call(msg, "result") || Object.prototype.hasOwnProperty.call(msg, "error"));
    if (isReply) {
      handleReply(msg);
      return;
    }
    if (msg.method) {
      handleMethodMessage(msg);
    }
  }

  process.stdin.on("data", function (chunk) {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim().length > 0) onLine(line);
    }
  });
}

if (import.meta.main) runFxAcpStub();
