# T01 verdicts: live `agy` 1.5.22 (2026-12-02)

Run on the owner's signed-in Google account (plan "Google AI Pro"), with consent (grill #28, #29), on macOS arm64. Prompt cases used `gemini-4-hydrogen-medium`.

**Prompts used: 11 of 15** (`prompt-count.json`).

**Permission rule.** Allow-once only for a read inside the scratch dir. No request met that, so every permission request in these runs was **rejected**.

Citations are `file:line` in this folder. Short names: `M+` = `transcript-M+-20261202T170345Z.jsonl`, `E` = `…E-…170521Z`, `E2` = `…E2-…170828Z`, `E3` = `…E3-…170838Z`, `S` = `…S-…170544Z`, `A` = `…A-…170614Z`, `A2` = `…A2-…170907Z`, `C` = `…C-…170720Z`, `C2` = `…C2-…170754Z`, `R` = `…R-…170820Z`, `P` = `…P-…170510Z`, `U` = `…U-…170340Z`, `L` = `…L-…170931Z`, `Q` = `transcript-Q-20261202T170412Z.jsonl` (before any prompt), `D` = `…D-…170421Z`.

## Verdict lines

| ID | Verdict | Finding | Proof |
| --- | --- | --- | --- |
| V1 `auto` offered | **yes** | `availableModes` = `default`, `accept-edits`, `auto`, `plan`; `set_mode auto` returns `{}` | `M+:5`, `M+:6-33`; `P:6` |
| V2 ids and effort form | **yes** | Effort is a model-id suffix: Neon `xhigh/high/medium/low`, Carbon `high/medium/low` (no `xhigh`), Hydrogen `xhigh/high/medium/low`. Base ids also accepted. Claude rows **do** reach a client named `agetor` | `M+:5`; `set_model` results in `summary-M+-…json` |
| V3 tier location | **yes** for location; **unknown** for the free value | `result._meta.antigravity.tier` of `session/new`, `resume` and `load` (an object). `initialize` has only the capability flag `tier: true`. This account is Pro (`g1-pro-tier`); no free account was available | `M+:3`, `M+:5`; `summary-L-…json` `meta` |
| V4 elicitation | **yes** | Capability `clientCapabilities.elicitation = {form: {}}`; method `elicitation/create`; `accept` and `cancel` both worked | `E:2`, `E:19-20`, `E:23`; `E2:19-20`; `E3:19-20`, `E3:23` |
| V5 steering | **yes** (accepted), with a shape the driver must handle | A second `session/prompt` makes agy answer the **first** one at once (`end_turn`, no `usage`) while output keeps streaming. The turn ends only when the **second** one is answered | `S:14`, `S:18`, `S:19`, `S:76`, `S:78` |
| V6 subagent shape | **yes**, limited | Launch is a `tool_call` named `invoke_subagent`. A child's permission-gated call arrives on the parent session with `toolCallId` `<childId>:call_…`. No child text, no child-done signal; an allowed child read produced no update at all | `A:20-21`; `A2:18-19`, `A2:23-24` |
| V7 `agy usage --json` | **yes** | Schema below. Signed out: exit 1, empty stdout, message on stderr. "Not supported" account: not observed | `Q` lines 2 (signed in), 3 (signed out); `usage-sample.json` |
| V8 `agy models` | **yes** | `id<TAB>label` lines on stdout, progress on stderr. The existing `parseAntigravityModelList` groups it into 8 rows unchanged | `D` lines 1-2; `models-sample.txt` |
| V9 HTTP MCP | **unknown** (2 of 3 legs proven) | Proven: the entry is accepted, agy connects with the header and lists tools, and the model invokes the tool. **Not proven:** `tools/call` on the wire, because `auto` mode asked permission and the spike's rule rejected it. `agentCapabilities` has **no `mcpCapabilities` key** | `M+:3`, `M+:44-45`; `mcp-C-…jsonl:2,6`; `C:19`, `C:21`, `C:23-25`; `C2:21-25` |
| V10 #321 S-facts | **yes**, except two not run | Not signed in = `-32000 Authentication required`; `set_mode`/`set_model` ids; resume/load; stream and permission shapes (below). **Not run:** `agy -p` id resume over ACP (S3); key `authenticate` (S4, no API key) | `U:5`; `M+:6-33`; `L`; `R:19-24` |
| V12 version | **yes** | `1.5.21` → `agy update` → `1.5.22`; `agy usage` exists | `agy-update.log` |

### V9: what the coordinator should decide

- By the strict wording of D-V, V9 is unproven, so antigravity would take the block channel. The missing leg is only the wire `tools/call`; one allow-once on the local `ping` stub (needs the owner's consent to widen the permission rule) would settle it.
- **Whatever the verdict, D13's gate is wrong.** "Send `mcpServers` only when `agentCapabilities.mcpCapabilities.http === true`" would never send: agy 1.5.22 omits `mcpCapabilities` and still honors the entry.
- **`auto` mode asks a person before every MCP tool call**, even for a tool annotated `readOnlyHint: true`. `delegate` and `helper_status` would each raise a permission card, so unattended delegation from an Antigravity step in `auto` blocks on a card.

## Surprises the plan did not anticipate

1. **Steering ends the first prompt early** (V5). Today the driver settles on the first prompt's reply and kills the child (`antigravity-acp.ts`, the turn block). With a steer outstanding it must ignore that reply and settle on the last prompt's.
2. **Steering does not interrupt the running generation.** The count ran to 400 before "STEERED" (`S:20-76`). The new text is taken at the next model step.
3. **A rejected permission ends the turn silently**: `stopReason: end_turn`, no assistant text (`R:24`, `C:26`, `A2:29`). The driver would report success.
4. **A rejected subagent permission ends the parent turn** while the parent has only said it is waiting (`A2:21`, `A2:29`).
5. **Elicitation uses `oneOf`/`anyOf` of `{const,title}`, not `enum`**, and adds a `<q>_other` string per question. D4's "string `enum` becomes options" would miss it, and "more than 8 fields → decline" allows only 4 questions.
6. **No `mcpCapabilities`** (see V9).
7. **`agy usage --json` carries no plan or account field.** `planType` can only come from the ACP tier (D7).
8. **The prompt reply carries `result.usage`** token counts, besides `usage_update`.
9. **`usage_update` also arrives right after `session/new`** (`used: 0`), before any prompt (`P:14`).
10. **agy's own request ids are strings** (`"1"`), in permission and elicitation requests (`A2:26`).
11. **agy splits strings across message chunks** (seen with a file path, `A`). Anything matching text must match the joined message.
12. The permission options are only `allow` (`allow_once`) and `deny` (`reject_once`): no "always" option was offered.
13. agy speaks MCP `2026-07-28` first: `server/discover` (header `mcp-method`), then falls back to `initialize` on a `-32601`. It also sends unauthenticated `GET /.well-known/oauth-protected-resource[/mcp]` and `notifications/roots/list_changed` (`mcp-C-…jsonl`).

## Shapes

All values are as observed; paths are masked.

### `initialize` reply (`M+:3`)

`agentInfo` is `{"name": "Antigravity ACP Server", "version": "1.5.22"}`. `agentCapabilities`:

```json
{"loadSession": true, "load_session": true,
 "promptCapabilities": {"image": true, "audio": false, "embeddedContext": true},
 "sessionCapabilities": {"resume": {}, "close": {}, "load": {}, "list": {}, "additionalDirectories": {}},
 "session_capabilities": {"resume": {}, "close": {}, "load": {}, "list": {}, "additionalDirectories": {}},
 "auth": {"logout": {}},
 "_meta": {"antigravity": {"tier": true, "systemPrompt": {"append": true}}}}
```

`authMethods` ids: `oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`.

### Tier (`M+:5`)

At `result._meta` of `session/new`, `session/resume`, `session/load`:

```json
{"antigravity": {"tier": {"name": "Google AI Pro", "id": "g1-pro-tier", "upgradeUri": "https://antigravity.google/g1-upgrade"}}}
```

Detect by `tier.id`. The free id is unobserved.

### Modes, models, config options (`M+:5`)

- `modes.currentModeId`: `default`. `availableModes`: `default` "Default", `accept-edits` "Accept edits", `auto` "Auto" (description "Approve edits and safe commands; ask before irreversible actions."), `plan` "Plan".
- `models.currentModelId`: `gemini-4-neon-high`. `availableModels[].modelId`, in order:
  `gemini-4-neon-{high,xhigh,medium,low}`, `gemini-4-carbon-{medium,high,low}`, `gemini-4-hydrogen-{high,xhigh,medium,low}`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, `gemini-pro-orchestrator-argon`, `claude-opus-5-5-{low,medium,high}`, `claude-sonnet-5-5-{low,medium,high}`.
- `configOptions`: `model` (category `model`, base ids: `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, the three orchestrators, `claude-opus-5-5`, `claude-sonnet-5-5`; `currentValue` `gemini-4-neon`), `thought_level` (category `thought_level`: `low`, `medium`, `high`, `xhigh`), `mode` (category `mode`, the four mode ids).
- `set_model` accepts a suffixed or a base id; unknown → `{"code": -32602, "message": "Unknown model ID: not-a-model-id"}` (`M+:33`).
- `set_mode` / `set_model` return `{}` and also emit `current_mode_update` / `config_option_update`.

### Not signed in (`U:5`)

```json
{"code": -32000, "message": "Authentication required"}
```

`initialize` succeeds; the error comes from `session/new`. No browser was opened.

### Resume and load (`L`)

- Both return `{sessionId?, models, modes, configOptions, _meta}`; about 1 s.
- `session/load` replays `user_message_chunk`, `agent_thought_chunk`, `tool_call`, `agent_message_chunk` **before** the result (`L:35-41`). `session/resume` replays nothing.
- Unknown id: resume → `-32603 "Failed to read session <id>; retry, or load it with session/load"`; load → `-32002 "Session not found: <id>"`.

### Stream (`P`, `S`, `A`)

- Updates seen: `agent_message_chunk` and `agent_thought_chunk` (`content: {type: "text", text}`), deltas of about 25-80 chars; `tool_call`, `tool_call_update`; `usage_update`; `session_info_update` (`title`); `current_mode_update`, `config_option_update`, `available_commands_update`.
- `params` holds only `sessionId` and `update`. No `_meta` appeared on any update.
- `usage_update`: `{"sessionUpdate": "usage_update", "used": 14716, "size": 1048576}`.
- Prompt reply: `{"stopReason": "end_turn", "usage": {"inputTokens": 14696, "outputTokens": 20, "cachedReadTokens": 0, "cachedWriteTokens": 0, "thoughtTokens": 18, "totalTokens": 14716}}`.
- Tool calls carry two non-ACP keys, `name` and `args` (`args` equals `rawInput`). `title` is `Run <name>`, except `run_command`, whose title is the command line.

### Permission request (`R:19`, `C:21`)

```json
{"jsonrpc": "2.0", "id": "1", "method": "session/request_permission",
 "params": {"sessionId": "…",
   "toolCall": {"sessionUpdate": "tool_call", "toolCallId": "call_…", "name": "run_command", "kind": "execute",
     "status": "pending", "title": "echo spike-permission-check",
     "args": {"CommandLine": "echo spike-permission-check", "WaitMsBeforeAsync": 5000, "toolSummary": "…"},
     "rawInput": {"CommandLine": "echo spike-permission-check", "WaitMsBeforeAsync": 5000, "toolSummary": "…"}},
   "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"},
               {"optionId": "deny", "name": "Deny", "kind": "reject_once"}]}}
```

MCP tool: `name` and `title` `mcp_pipeline_ping` / `Run mcp_pipeline_ping`, `kind` `other`, `rawInput` `{"toolSummary": "…"}`. After a deny the tool update is `failed` with `rawOutput` `permission check failed for mcp "pipeline/ping": user denied permission for mcp(pipeline/ping)\n…`.

### Elicitation (`E:19-20`, `E2:19-20`, `E3:19-20`)

Request (single choice):

```json
{"jsonrpc": "2.0", "id": "1", "method": "elicitation/create",
 "params": {"sessionId": "…", "toolCallId": "call_…", "mode": "form", "message": "The agent has a question.",
   "requestedSchema": {"type": "object", "properties": {
     "q1": {"type": "string", "title": "Which color should I use?",
            "oneOf": [{"const": "1", "title": "Red"}, {"const": "2", "title": "Blue"}]},
     "q1_other": {"type": "string", "title": "Other",
                  "description": "Optional free-form answer to: Which color should I use?"}}}}}
```

Two questions with a multi-select (`message` "The agent has 2 questions."):

```json
{"q1": {"type": "array", "title": "Which colors do you like?",
        "items": {"anyOf": [{"const": "1", "title": "Red"}, {"const": "2", "title": "Blue"}]}},
 "q1_other": {"type": "string", "title": "Other", "description": "…"},
 "q2": {"type": "string", "title": "Which size?",
        "oneOf": [{"const": "1", "title": "Small"}, {"const": "2", "title": "Large"}]},
 "q2_other": {"type": "string", "title": "Other", "description": "…"}}
```

- The question text is the property `title`, not `message`. There is no `required` list.
- Accept reply, by `const` (not title): `{"action": "accept", "content": {"q1": "1"}}`; multi: `{"action": "accept", "content": {"q1": ["1"], "q2": "1"}}`. The unused `_other` fields are left out.
- Cancel reply: `{"action": "cancel"}`. The turn continues and the agent sees no answer.
- Around it: a `tool_call` named `ask_question` (`rawInput.questions[] = {question, options[], is_multi_select}`), `completed` after the reply.
- Not tested: a free-text answer in `_other`, `decline`, and the no-capability chat fallback (the binary logs "asking in chat instead" when the request is rejected).

### Steering (`S`)

| Time (s) | Line | Event |
| --- | --- | --- |
| 2.209 | `S:14` | prompt 1 (id 5) sent |
| 4.604 | `S:18` | prompt 2 (id 6) sent after the first chunks |
| 4.607 | `S:19` | reply to id 5: `{"stopReason": "end_turn"}` (no `usage`) |
| 4.7-12.0 | `S:20-74` | the first generation keeps streaming to 400 |
| 14.084 | `S:76` | `STEERED` |
| 14.191 | `S:78` | reply to id 6: `end_turn` with `usage` for the whole turn |

Not tested: a steer during a tool call, two steers, and `session/cancel` after a steer.

### Subagents (`A`, `A2`)

```json
{"sessionUpdate": "tool_call", "toolCallId": "call_…", "name": "invoke_subagent", "kind": "other",
 "status": "in_progress", "title": "Run invoke_subagent",
 "rawInput": {"Prompt": "…", "Role": "File Reader", "TypeName": "research"}}
```

- `TypeName` seen: `research`, `self`. `Role` is a free label.
- The `completed` update comes about 1 s later with no output: it acknowledges the **launch**, not the child's result. The parent's later text reports the result, inside the same prompt (`A`).
- Child call needing permission (`A2:23-24`): same `sessionId`, `toolCallId` `"f2c1f33e-06da-416c-a5f6-8ce4b9f814fd:call_10554452036913624593"` (child id, colon, call id), in both the `tool_call` and the `session/request_permission`.

### HTTP MCP entry (`M+:44`, `mcp-*.jsonl`)

```json
{"type": "http", "name": "pipeline", "url": "http://127.0.0.1:<port>/mcp",
 "headers": [{"name": "Authorization", "value": "Bearer ***"}]}
```

On `session/new`, before any prompt: `server/discover` → `initialize` (`protocolVersion` `2025-11-25`, `clientInfo` `{"name": "antigravity-client", "version": "v1.0.0"}`, capabilities `elicitation: {form, url}`, `roots`) → `notifications/initialized` → `tools/list`. All JSON-RPC requests carried the header.

### `agy usage` (outside ACP)

- `agy usage --help`: `--json` ("Shorthand for --output-format json"), `--output-format text|json|stream-json`.
- Plain: tab-separated `group<TAB>bucket name<TAB>NN%<TAB>reset ISO time`. About 2-2.5 s.
- `--json`: see `usage-sample.json`. Read `command.data.groups[]`; `response` repeats it as text.

```json
{"conversation_id": "", "status": "SUCCESS", "response": "…", "duration_seconds": 0, "num_turns": 0,
 "usage": {"input_tokens": 0, "output_tokens": 0, "thinking_tokens": 0, "cache_read_tokens": 0, "total_tokens": 0},
 "command": {"name": "usage", "data": {"description": "…", "groups": [
   {"name": "Gemini Models", "description": "Models within this group: …", "buckets": [
     {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "description": "You have used some of your weekly limit, …",
      "window": "weekly", "remaining_fraction": 0.9857215285301208, "reset_time": "2026-12-09T17:05:13Z"}]}]}}}
```

- Bucket ids: `gemini-weekly`, `gemini-5h`, `3p-weekly`, `3p-5h`. `window`: `weekly`, `5h`.
- A bucket's `description` is present only once some of it is used.
- An unused third-party bucket reports `reset_time` `1970-01-01T00:00:00Z`: treat the epoch as "no reset".
- Not observed: an exhausted bucket (so whether a zero `remaining_fraction` is written or omitted is unknown), and a free-plan reply.
- `stream-json`: `{"event": "command_result", "command": …}` then `{"event": "result", "result": <the --json object>}`.
- Signed out (empty HOME): exit **1**, stdout empty, stderr `Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.`

### `agy models` (outside ACP)

stdout `gemini-4-neon-high<TAB>Gemini 4 Neon (High)` (20 rows, `models-sample.txt`); stderr `Fetching available models...`; exit 0 in about 1.2 s. No flags besides `--help`. Signed out: exit 1, `Error: Please sign in to view available models. …`.

### Elicitation and steering client params used

`initialize` params: `{"protocolVersion": 1, "clientCapabilities": {"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false, "elicitation": {"form": {}}}, "clientInfo": {"name": "agetor", "version": "1.2.2"}}`.

## Side effects on the account

The runs left a few short conversations in the account's local `agy` history, and used about 1-2% of the Gemini quota windows. `agy` was updated to 1.5.22. No setting, credential or config file was edited by the kit.
