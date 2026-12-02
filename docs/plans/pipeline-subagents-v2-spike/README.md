# Spike: per-launch MCP registration (V11, task T02)

Question: can each harness register an MCP server for one launch, with no user config file written, over streamable HTTP with `Authorization: Bearer`, and call a tool on it?

Answers: [`results/VERDICTS.md`](results/VERDICTS.md).

## Server

`mcp_stub.py` is stdlib only. It binds `127.0.0.1`, answers `initialize`, `notifications/initialized` (202), `tools/list`, `tools/call` of `ping`, and `ping`; `GET` and `DELETE` get 405; a missing or wrong token gets 401. It logs each method and whether the token matched, never the token.

```bash
MCP_STUB_TOKEN="$(cat token-file)" python3 mcp_stub.py --port-file port --log log.jsonl --result pong-x
```

The token is read from the environment, not argv.

## Method

Each probe ran in a fresh scratch directory outside any repository. A registration-only step (no prompt) came first where the CLI allows one, then at most one fixed prompt per kind:

> Call the `ping` tool of the `pipeline` MCP server, then reply with its result.

| Kind | Registration only | The one prompt |
| --- | --- | --- |
| claude-code | `claude -p` stream-json control requests `initialize` and `mcp_status`; the interactive REPL with no prompt (also with `--resume`) | interactive REPL in tmux |
| codex | `codex app-server` `mcpServerStatus/list`; `exec ... resume` with a closed model endpoint | `codex exec --json` |
| fx | ACP `initialize` + `session/new` / `resume` / `load` | ACP `session/prompt` |
| cursor | ACP `initialize` + `session/new` | ACP `session/prompt` (refused by the account's plan) |
| opencode | isolated `opencode serve` (scratch `HOME`/`XDG_*`): `GET /openapi.json`, runtime MCP add | none |

The codex resume check sent the text `x` with `openai_base_url` and the proxy variables pointed at a closed port. Every model request failed with "connection refused". It is not counted as a prompt, and its output is in `results/codex-resume-no-model.jsonl`.

The `claude` probes ran with this session's own `CLAUDE*` variables removed from the environment.

## Config files

`results/config-mtimes.txt` has mtime, size and a hash prefix before and after.

- Unchanged: `~/.claude/settings.json`, `~/.codex/config.toml`, `~/.cursor/mcp.json`, `~/.gemini/settings.json`, `~/.fx/settings.json`, `~/.config/opencode/opencode.jsonc`.
- `~/.claude.json` changed. It is Claude Code's state file: it was already changing before the first probe (other Claude sessions write it), and the probes added a project entry for the scratch directory. It holds no `pipeline` server, no stub URL and no token.
- `~/.cursor/cli-config.json` changed during the cursor probes. It is cursor-agent's own state file; no probe wrote it directly. It holds no stub URL and no token.

The CLIs also kept their usual session records for the scratch directories (claude, codex, fx, cursor).

## Transcripts

`results/` holds sanitized copies: the token is `<token>`, the home directory `~`, the scratch directory `<scratch>`, the user's own MCP server names `<user-server-N>`. Model lists, account catalogs and command lists are left out (`_omitted`). Every process started by the spike was stopped.
