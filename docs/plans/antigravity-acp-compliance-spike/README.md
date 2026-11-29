# Antigravity ACP spike kit (owner, by hand)

One script, `agy_acp_spike.py` (Python 3, standard library only), that records what a **real** `agy acp` answers. The Antigravity driver (`src/bun/antigravity-acp.ts`) discovers several protocol shapes at run time and fails closed; these transcripts let task T22 of `docs/plans/antigravity-acp-compliance.md` replace the guesses with the observed shapes before the change merges.

You run it yourself, on your own login. It is built so it can't do anything the compliance rules forbid:

- it **never calls `authenticate` with `oauth-personal`** (case K uses the key methods only);
- it **never sends text you didn't type** and **never answers a permission for you**;
- it passes **no Google-internal flag**;
- it sends only `initialize`, `authenticate` (case K), `session/new`, `session/resume`, `session/load`, `session/set_mode`, `session/set_model`, `session/prompt` (case P, your text) and `session/cancel`. No tier, quota or usage call;
- every transcript line is written with any value whose key matches `/key|token|secret/i` masked.

## Run

```sh
cd docs/plans/antigravity-acp-compliance-spike
python3 -I agy_acp_spike.py --case U     # not signed in
python3 -I agy_acp_spike.py --case M     # modes and models of your real login
python3 -I agy_acp_spike.py --case L --resume-id <id of an older agy -p conversation>
python3 -I agy_acp_spike.py --case P     # one prompt YOU type, mode `default`
GEMINI_API_KEY=… python3 -I agy_acp_spike.py --case K   # optional
```

`AGY_BIN=/path/to/agy` (or `--agy`) picks the binary. `--out DIR` (default `./spike-out`) is where the files land.

| Case | What it does | What we learn (the plan's open fact) |
| --- | --- | --- |
| **U** | An **empty `HOME`**: `initialize`, then `session/new`. | The "not signed in" error shape (S-U): its code and message, so the driver's matcher is exact. |
| **M** | Your real login: `session/new` in a scratch directory, then `session/set_mode` for each of `default`, `accept-edits`, `plan`, `auto`, and `session/set_model` `gemini-4-neon-high`. No prompt. | The mode ids (S2), the model-selection call and id form (S1), and `session/new` latency (A4). |
| **L** | `session/resume`, then `session/load`, of the session it just made, and of the `agy -p` id you pass. | Whether an `agy -p` conversation id resumes over ACP (S3), and what a load replays. |
| **P** | Mode `default`. **You type one prompt.** Each permission request is shown, and **you** answer it (a number, or `n` to reject). | The stream shape, chunk sizes, permission option kinds and shapes, `stopReason` and any `usage_update` (S5). |
| **K** | Optional. `GEMINI_API_KEY` in the environment: `authenticate gemini-api-key`, `session/new`; then the same with a bogus key. | Whether an explicit `authenticate` is enough on an API-key account, or `settings.json` `modelProvider` is also required (S4), and the failure shape of a wrong key. |

## What to send back

For each case you ran, the two files it wrote (`transcript-<case>-<utc>.jsonl` and `summary-<case>-<utc>.json`). Drop them next to this README (in a `results/` folder) and say so in the task; T22 calibrates the stub and the driver to them. `summary` carries the timings (spawn to `initialize`, to `session/new`, to the first chunk) and the update-kind counts.

## What the planning probe already proved (agy 1.5.18, 2026-11-28)

An unauthenticated `agy acp --disable-telemetry` with an empty `HOME` and one `initialize` line, run by an agent under the owner's permission, with no account involved: it replied in 0.45 s, wrote nothing but a three-line log under `$HOME/.gemini/antigravity-cli/log/`, and exited 0 once stdin closed. `agentCapabilities` advertised `loadSession`, `sessionCapabilities { resume, close, load, list, additionalDirectories }` and `promptCapabilities { image, embeddedContext }`. `authMethods` were `oauth-personal`, `oauth-business`, `gemini-api-key` and `agent-platform` (no `terminal-login`). `initialize` does **not** say whether you are signed in, so that signal comes from `session/new` (case U/M).

## Dry run

The script is exercised against the repo's stub (`src/bun/fixtures/antigravity/agy-acp-stub.ts`) with a one-line wrapper: `AGY_BIN=<wrapper> python3 -I agy_acp_spike.py --case M`.
