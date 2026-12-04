# V11: per-launch MCP registration, per agent kind

Run on 2026-12-02, macOS arm64. Server: `../mcp_stub.py` (name `pipeline`, one tool `ping`, no tool annotations, bearer token required). How each probe was run: `../README.md`.

| Kind | Version | Verdict | Channel for D11 |
| --- | --- | --- | --- |
| claude-code | 2.1.334 | **proven** | MCP |
| codex | codex-cli 0.166.0 | **proven** (needs an approval override) | MCP |
| fx | 0.0.15 | **proven** in yolo mode | MCP |
| cursor | 2026.10.22-27dcf5f | **unknown**: registration proven, `tools/call` not reached | block (D-V fail-closed) until one more prompt proves it |
| gemini | not installed | **not proven** | block |
| copilot | not installed | **not proven** | block |
| opencode | 2.1.3 | **not per-session** (per directory only) | block |

Antigravity is V9, which T01 settles.

## claude-code: proven

**Argv** (added before the `--` that precedes the prompt):

```
--mcp-config <0600 json file> --allowedTools mcp__pipeline__*
```

File: `{"mcpServers":{"pipeline":{"type":"http","url":"<url>","headers":{"Authorization":"Bearer <token>"}}}}`

- Observed in the interactive REPL in tmux (agetor's launch shape), `--permission-mode default`, model `haiku` (resolved to `claude-haiku-5-5`): connect at startup, `tools/list`, then `tools/call` with the bearer header, and the reply quoted the stub's string.
- No server approval dialog appeared at startup. No tool permission prompt appeared with the allow flag.
- **Not observed:** what happens without `--allowedTools`. Claude Code's documented rule is that an MCP tool needs permission, so the flag is needed. No prompt was spent to show the dialog. `plan`, `acceptEdits`, `auto` and `bypass` with a tool call were not run.
- `--resume <session id>` with the same flags (interactive, `--permission-mode auto`, no prompt) connected and listed tools.
- **The user's own servers stay** without `--strict-mcp-config`: the SDK `mcp_status` request listed the same six servers with the same statuses, plus `pipeline` (scope `dynamic`). With `--strict-mcp-config`, only `pipeline` was listed. Those six are plugin and claude.ai connector servers: this account has no user-scope `mcpServers` entry, so that source was not exercised.
- `claude -p` and the REPL behaved the same for registration. No tool call was made under `-p`.
- **MCP tools can be deferred.** With many tools configured, the model first called `ToolSearch` (`select:mcp__pipeline__ping`), then `mcp__pipeline__ping`. A step prompt should name the server and tool so the model can find it.
- `--mcp-config` and `--allowedTools` both take several values. Keep them before another flag or the `--` terminator, or they swallow the prompt.
- No capability field and no version floor was determined.

## codex: proven

**Args** (all before `resume` and before the trailing `-`):

```
-c mcp_servers.pipeline.url="<url>"
-c mcp_servers.pipeline.bearer_token_env_var="PIPELINE_MCP_TOKEN"
-c mcp_servers.pipeline.default_tools_approval_mode="approve"
```

Environment: `PIPELINE_MCP_TOKEN=<token>`.

- `codex exec --json --sandbox workspace-write` (agetor `auto` outside a worktree), `gpt-6-luna`, effort low: `mcp_tool_call` completed, header matched.
- **The third `-c` pair is required.** From the source at tag `rust-v0.166.0` (not run without it): `codex-mcp/src/mcp/mod.rs` `mcp_permission_prompt_is_auto_approved` skips approval only when the server's mode is `approve`, or the approval policy is `never` AND the sandbox has full disk write. `core/src/mcp_tool_call.rs` then asks for approval for a tool without annotations, and denies it under policy `never` ("MCP tool call requires approval, but approval policy is never"). `codex exec` runs with policy `never`.

  | agetor launch | Without the pair (source reading) |
  | --- | --- |
  | `auto` in a worktree (`danger-full-access`, `approval_policy=never`) | auto-approved |
  | `auto` outside a worktree (`workspace-write`) | denied |
  | `ask` (`read-only`) | denied |

  With the pair, `workspace-write` was run. `read-only` and `danger-full-access` were not run.
- Another route, from the same source and not run: declare the tools with `destructiveHint:false` and `openWorldHint:false`.
- **Resume:** `codex exec <flags and -c pairs> resume <thread_id> -` resumed the thread, connected with the header and listed tools. That run had its model endpoint pointed at a closed port, so no prompt reached a model and no tool was called.
- Registration without a prompt: `codex app-server` with the same `-c` pairs, then `mcpServerStatus/list`: `authStatus: bearerToken`, tool `ping`.
- The user's configured servers stay listed beside `pipeline`.
- **Token delivery:** `codex-tmux.ts` passes env as `tmux new-session -e K=V`, which puts the value in argv. The token must come from a 0600 env file that the inner `sh -c` sources and deletes (D13, T43).
- No capability field. No version floor was determined.

## fx: proven (yolo)

**Params** on `session/new` (and `resume`, `load`):

```json
"mcpServers":[{"type":"http","name":"pipeline","url":"<url>","headers":[{"name":"Authorization","value":"Bearer <token>"}]}]
```

- Gate: `initialize.agentCapabilities.mcpCapabilities` = `{"http":true,"sse":false,"acp":false}`.
- `fx acp` with `FX_PERMISSION_MODE=yolo`, `deepseek/deepseek-v4-flash`: `tools/call` with the header, `stopReason: end_turn`.
- **fx connects at the first `session/prompt`, not at `session/new`.** `session/new` succeeding says nothing about the server being reachable or the token being right.
- `session/resume` and `session/load` in a new process accept the entry. No connection was seen there, and none was seen at `session/new` without a prompt either. **Connection after resume is not proven.** agetor sends no `mcpServers` on `session/resume` today (`fx-acp.ts`), so it must be added on all three calls.
- Approval: yolo approved by itself (`approval_source=yolo` in fx's log) and sent no `session/request_permission`. `ask` and `auto` were not run. fx runs a permission step for the tool, so expect a permission card there.
- Model-side tool name: `mcp_pipeline_ping`. The `tool_call` update carries `_meta.fx.toolCall.mcp {server, tool}`.
- `_meta.fx.profileMcpServers: true` was sent as agetor does. This account has none (`requested count=0`), so merging with profile servers was not exercised.

## cursor: unknown

- Gate: `mcpCapabilities` = `{"http":true,"sse":true}`.
- `cursor-agent acp --force`, `session/new` with the same entry shape as fx: connected at `session/new` (no prompt) with the header, and `tools/list` followed.
- The one prompt answered `Upgrade your plan to continue` (default model `composer-2.5[fast=true]`) with `stopReason: end_turn`. No model turn ran, so there is **no `tools/call` and nothing about approval**.
- `session/load` could not be tested: that session was not stored (`-32602 Session not found`).
- To settle it: one more prompt on a model the plan allows (for example `default[]`), with the owner's go-ahead.

## gemini: not proven

No `gemini` binary and no installed npm bundle was found, so nothing was checked.

## copilot: not proven

Not installed.

## opencode: not per-session

- `POST /api/session` takes `id, parentID, title, agent, model, location, metadata, permissions`. No session route takes an MCP server, and the spec has no `mcpServers`.
- There is a runtime route, `PUT /api/experimental/mcp/{server}?location[directory]=<dir>` with `{config:{type:"remote",url,headers,oauth:false}}`. It was run on an isolated server: `204`, connected with the header, `tools/list`. `GET /api/mcp` listed it for that directory and not for another one. No file holding the token appeared under the isolated HOME or the work directory.
- It is scoped to a directory, so every session in that directory would see one step's token. Steps and helpers share a worktree, so this does not meet D11. No prompt was sent.

## For the MCP server (T32)

- claude 2.1.334 and fx 0.0.15 send `server/discover` first (`MCP-Protocol-Version: 2026-07-28`). A JSON-RPC `-32601` reply on HTTP 200 makes them fall back to `initialize`.
- Requested versions: `2025-11-25` (claude, fx, cursor) and `2025-06-18` (codex). The stub echoed the requested one.
- `GET` answered `405`, and every client that tried it carried on. No `Mcp-Session-Id` was issued, and every client accepted that.
- codex also calls `resources/list` and `resources/templates/list`. `-32601` is accepted.
- Clients send `Accept: application/json, text/event-stream`. Plain JSON replies work.

## For the plan

- D13 (claude) needs `--allowedTools mcp__pipeline__*` beside `--mcp-config`.
- D13 (codex) needs the `default_tools_approval_mode="approve"` pair.
- D11 expected cursor to get MCP. It is unproven here.
