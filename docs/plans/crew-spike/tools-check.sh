#!/bin/bash
# Does each harness show Agetor's tool to its model, on the first turn and after a resume, with the shell and writes off?
#
#   docs/plans/crew-spike/tools-check.sh <empty dir>
#
# <empty dir> must not be under a folder others can write to, such as /tmp: Gemini then ignores its settings file.
# Needs stand-in-model.ts on port 7805, ../pipeline-subagents-v2-spike/mcp_stub.py on port 7802 with
# MCP_STUB_TOKEN=sekret, and the command-line apps on PATH. The answers say what the tool returned ("Tool said: pong").
# Nothing of this shell reaches an agent: no sign-in, no home folder. Not product code.
set -u
dir=$(realpath "$1"); mkdir -p "$dir"/{home,codex,claude,copilot,work}; cd "$dir/work" || exit 1
model=http://127.0.0.1:7805 mcp=http://127.0.0.1:7802/mcp
clean() { env -i PATH="$PATH" HOME="$dir/home" "$@"; }
said() { grep -o 'I can see [0-9][^"]*Tool said: [a-zA-Z ]*' | tail -1 || true; }

echo "== Claude Code"
echo '{"mcpServers":{"agetor":{"type":"http","url":"'$mcp'","headers":{"Authorization":"Bearer sekret"}}}}' > "$dir/mcp.json"
id=$(cat /proc/sys/kernel/random/uuid)
claude_() { clean CLAUDE_CONFIG_DIR="$dir/claude" ANTHROPIC_BASE_URL=$model ANTHROPIC_API_KEY=x CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
  claude -p --tools Read,Grep,Glob --strict-mcp-config --mcp-config "$dir/mcp.json" --allowedTools mcp__agetor "$@" < /dev/null 2>&1 | said; }
claude_ --session-id "$id" "C-1 ASK-PING"; claude_ --resume "$id" "C-2 ASK-PING"

echo "== Codex"
cat > "$dir/codex/config.toml" <<C
model_provider = "standin"
sandbox_mode = "read-only"
approval_policy = "never"
[model_providers.standin]
name = "standin"
base_url = "$model/v1"
wire_api = "responses"
env_key = "STANDIN_KEY"
[features]
shell_tool = false
unified_exec = false
apps = false
plugins = false
multi_agent = false
[mcp_servers.agetor]
url = "$mcp"
bearer_token_env_var = "AGETOR_TOKEN"
default_tools_approval_mode = "approve"
C
codex_() { clean CODEX_HOME="$dir/codex" STANDIN_KEY=x AGETOR_TOKEN=sekret codex exec "$@" --json --skip-git-repo-check -m gpt-5.5 2>&1; }
echo "C-1 ASK-PING" | codex_ > "$dir/codex.out"; said < "$dir/codex.out"
thread=$(grep -o '"thread_id":"[^"]*' "$dir/codex.out" | cut -d'"' -f4)
echo "C-2 ASK-PING" | codex_ resume "$thread" | said
echo "C-3 ASK-PATCH" | codex_ resume "$thread" | said; [ -e written.txt ] && echo "IT WROTE A FILE"

echo "== Copilot"
copilot_() { clean COPILOT_HOME="$dir/copilot" COPILOT_OFFLINE=true COPILOT_PROVIDER_BASE_URL=$model/v1 COPILOT_MODEL=fake COPILOT_PROVIDER_API_KEY=x \
  copilot --output-format json --additional-mcp-config "@$dir/mcp.json" --allow-tool agetor --available-tools agetor-ping view grep glob "$@" 2>&1 | said; }
id=$(cat /proc/sys/kernel/random/uuid)
echo "C-1 ASK-PING" | copilot_ --session-id "$id"; echo "C-2 ASK-PING" | copilot_ --resume "$id"

echo "== Gemini"
echo '{"security":{"auth":{"selectedType":"gemini-api-key"}},"tools":{"core":["read_file","glob","grep_search","mcp_agetor_ping"]},"mcpServers":{"agetor":{"httpUrl":"'$mcp'","headers":{"Authorization":"Bearer sekret"},"trust":true}}}' > "$dir/gemini.json"
gemini_() { clean GEMINI_API_KEY=x GOOGLE_GEMINI_BASE_URL=$model GEMINI_CLI_SYSTEM_SETTINGS_PATH="$dir/gemini.json" \
  gemini -m gemini-3.1-pro-preview --skip-trust --output-format stream-json "$@" 2>&1 | said; }
id=$(cat /proc/sys/kernel/random/uuid)
echo "C-1 ASK-PING" | gemini_ --session-id "$id"; echo "C-2 ASK-PING" | gemini_ --resume "$id"

echo "== OpenCode 1"
config='{"provider":{"standin":{"npm":"@ai-sdk/openai-compatible","options":{"baseURL":"'$model'/v1","apiKey":"x"},"models":{"fake":{"tool_call":true}}}},"mcp":{"agetor":{"type":"remote","url":"'$mcp'","headers":{"Authorization":"Bearer sekret"},"oauth":false}},"permission":{"*":"deny","read":"allow","grep":"allow","glob":"allow","agetor_*":"allow"}}'
opencode_() { clean OPENCODE_CONFIG_CONTENT="$config" OPENCODE_DISABLE_AUTOUPDATE=1 opencode run --format json -m standin/fake "$@" < /dev/null 2>&1; }
opencode_ "C-1 ASK-PING" > "$dir/opencode.out"; said < "$dir/opencode.out"
opencode_ -s "$(grep -o 'ses_[A-Za-z0-9]*' "$dir/opencode.out" | head -1)" "C-2 ASK-PING" | said
