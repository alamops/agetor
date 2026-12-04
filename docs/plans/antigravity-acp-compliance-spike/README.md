# Antigravity ACP spike kit

One script, `agy_acp_spike.py`, and one local MCP server, `mcp_stub.py` (both Python 3, standard library only), that record what a **real** `agy` answers. The Antigravity driver (`src/bun/antigravity-acp.ts`) was first written against shapes nobody had observed; these transcripts replace the guesses.

The first version of the kit was for the owner to run by hand (`docs/plans/antigravity-acp-compliance.md` T22). It now runs unattended for task T01 of `docs/plans/antigravity-tos-update.md`, so its prompts are fixed and its permission answers follow a fixed rule. **It uses the signed-in account of whoever runs it: run it only with that person's consent.**

**Results of the 2026-12-02 live run (agy 1.5.22): [`results/VERDICTS.md`](results/VERDICTS.md).**

## What the kit will and will not do

- It **never calls `authenticate` with `oauth-personal`** (case K uses the key methods only).
- It passes **no Google-internal flag** and no `--dangerously-skip-permissions`; it calls no Google endpoint itself and reads no credential file.
- Over ACP it sends only `initialize`, `authenticate` (case K), `session/new`, `session/resume`, `session/load`, `session/set_mode`, `session/set_model`, `session/prompt` and `session/cancel`. Outside ACP it runs only `agy --version`, `agy usage` and `agy models`.
- Every prompt is a fixed string in the script, runs in a fresh scratch directory, needs a `gemini-…` model, and is counted in `<out>/prompt-count.json`. At **15** it refuses to send. The count is per `--out` directory, so keep one directory for one budget.
- A permission request is allowed once **only** for a read of a path inside the scratch directory. Everything else, and anything it can't classify, is rejected.
- It answers an elicitation only if it is the colour question it asked for.
- Output is masked: values under key/token/secret/account keys, bearer headers, long opaque strings, email addresses, the home and scratch paths, user and host names (also when split across message chunks), and the slash-command list (it names your own skills). Read the files before committing them anyway.
- Each child runs in its own process group and is killed when the case ends or hits `--deadline`.

## Run

```sh
K=docs/plans/antigravity-acp-compliance-spike
python3 -I $K/agy_acp_spike.py --case U  --scratch-root <dir>
python3 -I $K/agy_acp_spike.py --case M+ --scratch-root <dir>
python3 -I $K/agy_acp_spike.py --case E  --scratch-root <dir> --model gemini-4-hydrogen-medium
python3 -I $K/agy_acp_spike.py --case L  --scratch-root <dir> --resume-id <id> --resume-cwd <scratch_name>
```

`--scratch-root` should be outside any repository. `AGY_BIN` (or `--agy`) picks the binary, default `~/.local/bin/agy`. `--out` defaults to `results/` next to the script. `session_id_saved_for_L` and `scratch_name` in a summary feed case L.

| Case | Prompts | What it does | What we learn |
| --- | --- | --- | --- |
| **U** | 0 | Empty `HOME` (with a fake `open`, so no browser): `initialize`, `session/new` | The "not signed in" error |
| **M** | 0 | `session/new`, `set_mode` ×4, `set_model gemini-4-neon-high` | Mode ids, model call |
| **M+** | 0 | M plus every model id and `_meta`, extra `set_model` ids, and a second session with an HTTP `mcpServers` entry | V1, V2, V3, V9 (connect) |
| **L** | 0 | `session/resume` and `session/load` of a new session, of `--resume-id`, and of an unknown id, each in a fresh process | Resume, replay, error shapes |
| **Q** | 0 | `agy usage` help, `--json`, text, `stream-json`; signed in and out | V7 |
| **D** | 0 | `agy models`, `--help`; signed in and out | V8 |
| **P** | 1 | "Reply with the single word READY." in `auto` | Stream shape |
| **E** / **E2** / **E3** | 1 each | Form elicitation: one choice; multi-select plus a second question; answered `cancel` | V4 |
| **S** | 2 | A long count, then a second prompt after the first chunk | V5 |
| **A** | 1 | A subagent reads a file in the scratch directory (`auto`) | V6 |
| **A2** | 1 | A subagent runs a command (`default`; rejected) | Whether child calls are tagged |
| **C** / **C2** | 1 each | Call `ping` on the `pipeline` MCP server (`auto`); C2 declares it `readOnlyHint` | V9 (call) |
| **R** | 1 | A shell command in `default` (rejected) | Permission request shape |
| **K** | 0 | Optional, needs `GEMINI_API_KEY`: `authenticate gemini-api-key`, then a bogus key | Key sign-in (not run) |

## Files

- `transcript-<case>-<utc>.jsonl`: every line sent and received (`dir`: `send`, `recv`, `stderr`, `label`, `cli`), masked.
- `summary-<case>-<utc>.json`: the facts pulled out of it.
- `mcp-<case>-<utc>.jsonl`: the requests `mcp_stub.py` received, with `auth_ok`. The token is never written.
- `usage-sample.json`, `models-sample.txt`: a masked `agy usage --json` and `agy models`.
- `prompt-count.json`: every prompt sent.

`python3 -I agy_acp_spike.py --rescrub <transcript>…` re-runs the cross-chunk masking on written transcripts.

## `mcp_stub.py`

A streamable-HTTP MCP server on `127.0.0.1` with one tool, `ping`. It rejects any request without the expected bearer token (401) and logs `initialize`, `tools/list`, `tools/call` and the rest. The kit imports it; by hand: `MCP_STUB_TOKEN=<value> python3 -I mcp_stub.py --log <file> [--read-only]`.

## What the planning probe already proved (agy 1.5.18, 2026-11-28)

An unauthenticated `agy acp --disable-telemetry` with an empty `HOME` and one `initialize` line, run by an agent under the owner's permission, with no account involved: it replied in 0.45 s, wrote nothing but a three-line log under `$HOME/.gemini/antigravity-cli/log/`, and exited 0 once stdin closed. `agentCapabilities` advertised `loadSession`, `sessionCapabilities { resume, close, load, list, additionalDirectories }` and `promptCapabilities { image, embeddedContext }`. `authMethods` were `oauth-personal`, `oauth-business`, `gemini-api-key` and `agent-platform` (no `terminal-login`). `initialize` does **not** say whether you are signed in, so that signal comes from `session/new` (case U/M).

## Dry run

Run the script against the repo's stub (`src/bun/fixtures/antigravity/agy-acp-stub.ts`) with a two-line wrapper, and give it its own `--out` so it doesn't spend the live prompt budget:

```sh
printf '#!/bin/sh\nexec bun "%s" "$@"\n' "$PWD/src/bun/fixtures/antigravity/agy-acp-stub.ts" > <dir>/agy-stub && chmod +x <dir>/agy-stub
python3 -I docs/plans/antigravity-acp-compliance-spike/agy_acp_spike.py --case M+ --agy <dir>/agy-stub --out <dir>/out --scratch-root <dir>/scratch
```

The stub has no elicitation, prompt queue, MCP client, `usage` or `models`, so those cases only prove the script runs.
