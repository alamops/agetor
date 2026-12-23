# Spike: a project's orchestrator

Can one long-lived agent take a project's events and the person's messages, move between harnesses, and use Agetor's tools with no shell? The answers are in [`../crew-stage-1-findings.md`](../crew-stage-1-findings.md).

None of this is product code, and nothing in the app imports it.

| File | What it checks |
|---|---|
| `stand-in-model.ts` | Plays the model for every harness and answers with the messages it can see |
| `long-chat.ts`, `long-chat-core.ts` | One Claude Code session takes events and messages while the core is killed (finding 2) |
| `handover.ts` | One chat moves through five harnesses (finding 3) |
| `tools-check.sh` | Agetor's tool on the first turn and after a resume, with the shell off (finding 4) |

## Run it

No account is used. Give each run a new folder that is not under `/tmp`: Codex and Gemini both refuse part of their setup there. Never use a folder that holds a real Agetor or a real sign-in.

```bash
PORT=7805 bun docs/plans/crew-spike/stand-in-model.ts model.log &
MCP_STUB_TOKEN=sekret python3 docs/plans/pipeline-subagents-v2-spike/mcp_stub.py --port 7802 --port-file port --log mcp.log &

bun docs/plans/crew-spike/long-chat.ts ~/spike/chat 900 300 15
docs/plans/crew-spike/tools-check.sh ~/spike/tools
```

`handover.ts` runs the core in its own process, so its environment must be clean. Start it with `env -i` and set:

- `PATH`, and `HOME`, `AGETOR_DATA_DIR`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `COPILOT_HOME` inside the run's folder
- `AGETOR_DB_MODE=inprocess`, `AGETOR_HARNESS_AUTO_ENABLE=0`, `AGETOR_COPILOT_ACP_PROBE=0`, `AGETOR_SKIP_CLI_VERSION_FLOOR=1`
- the stand-in for each harness: `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY`; `GOOGLE_GEMINI_BASE_URL` and `GEMINI_API_KEY`; `COPILOT_OFFLINE=true`, `COPILOT_PROVIDER_BASE_URL`, `COPILOT_MODEL=fake` and `COPILOT_PROVIDER_API_KEY`
- a Codex `config.toml` and an OpenCode `opencode.json` with a provider named `standin`, as `tools-check.sh` writes them, and a Gemini `settings.json` that selects `gemini-api-key`

Then `bun docs/plans/crew-spike/handover.ts <folder> 200 1500`. `SPIKE_RETURN=all` sends the whole chat again on the way back, which is how the doubled history was found.
