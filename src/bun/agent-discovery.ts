import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Subprocess } from "bun";
import pkg from "../../package.json" with { type: "json" };
import type { AgentKind } from "../shared/types.ts";
import { coreSpawn } from "./core-spawn.ts";
import { disambiguateOpencodeLabels, opencodeMajor } from "../shared/opencode.ts";
import type { DiscoveredModel } from "../shared/model-options.ts";
import { parseAntigravityModelList } from "../shared/antigravity-catalog.ts";
import { parseCursorModelList } from "../shared/cursor-catalog.ts";
import { sanitizeCliDescription, sanitizeCliLabel } from "../shared/model-display.ts";
import { probeClaudeModels } from "./discovery/claude-probe.ts";
import { probeGeminiModels } from "./discovery/gemini-probe.ts";
import { copilotAcpProbeEnabled, probeCopilotAcp } from "./discovery/copilot-acp-probe.ts";
import { antigravityFallbackBin } from "./antigravity-bin.ts";

export type { DiscoveredModel } from "../shared/model-options.ts";

/*
 * A model id (and optional human label) surfaced by the agent CLI itself.
 * Discovery is best-effort — a missing or unparseable CLI just returns an
 * empty list and the UI falls back to the hardcoded AGENT_OPTIONS.
 *
 * `efforts`, when present, is the deduped list of bare reasoning-effort ids
 * (e.g. `"high"`, `"ultra"`) the CLI itself reported as supported for this
 * model — codex, sourced from `codex app-server`'s `model/list` response
 * (`supportedReasoningEfforts[].reasoningEffort`; see `parseCodexModelList`),
 * and fx ≥0.0.14, sourced from `fx models --json`'s `models[].efforts` plus
 * `auto` (see `parseFxModels`). For those two kinds it is omitted entirely when
 * the CLI reported no efforts (never an empty array), so a model with no
 * discovered effort data is byte-identical to the pre-`efforts` shape.
 * OpenCode is the exception (D-6): its `efforts` are the model's variant ids
 * (see `discoverOpencode`), and an empty array is meaningful — "reported with
 * no variants", no effort picker — while an absent key means the variant
 * probe didn't answer for the model. Consumed via `supportedEfforts`' third
 * argument (`src/shared/types.ts`), where a non-empty discovered set wins over
 * the curated `MODEL_EFFORT_SUPPORT` table.
 */
// `DiscoveredModel` (`src/shared/model-options.ts`) is the one shared shape; the
// webview and CLI API rows are the same type.

/**
 * Run an external command with a 3-second timeout. Designed for cheap CLI
 * probes where blocking the API boot is unacceptable — if the CLI hangs (e.g.
 * waiting for an auth flow) we give up rather than freezing app startup.
 *
 * `env`, when given, is merged over `process.env` for this one spawn — it
 * exists solely so `discoverFx` can probe an additional-account fx harness
 * (one with a `HOME` override) under *that* harness's own env instead of
 * agetor's process env, since fx's catalog is account-scoped (see
 * `discoverFx`'s comment below). Cursor is the only other user of this
 * helper today — it probes a built-in CLI's model-listing subcommand and
 * never passes `env`, since its catalog doesn't vary by account. Codex used
 * to as well (`codex prompt --models`), but that flag never actually existed
 * (binary-verified 0.147.0/0.153.0, 2026-09-03 — `error: unexpected
 * argument '--models'`; `discoverCodex` had always returned `[]`), so it's
 * moved off this helper entirely onto `codex app-server`'s own JSON-RPC
 * protocol (see `discoverCodex` below) rather than a `runProbe` call.
 * Keeping the override optional and purely additive is what lets this
 * module stay free of the database and process-spawning helper modules
 * (which would otherwise drag DB-open and process-signal-handler side
 * effects into a plain best-effort prober) — see the module-level note on
 * `discoverFx` below for the full "stay a leaf" constraint.
 */
async function runProbe(
  cmd: string[],
  env?: Record<string, string>,
  timeoutMs = 3_000,
): Promise<{ ok: boolean; stdout: string }> {
  let proc: Subprocess<"ignore", "pipe", "ignore"> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    // coreSpawn: the probed CLI (or anything earlier on PATH) is
    // agent-plantable, so it must not inherit Agetor's macOS identity (P2/P3).
    proc = coreSpawn(cmd, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      ...(env ? { env: { ...process.env, ...env } } : {}),
    }) as Subprocess<"ignore", "pipe", "ignore">;
    reader = proc.stdout.getReader();
    const readStdout = async (): Promise<string> => {
      const decoder = new TextDecoder();
      let out = "";
      try {
        while (true) {
          const { done, value } = await reader!.read();
          if (done) break;
          if (value) out += decoder.decode(value, { stream: true });
        }
        out += decoder.decode();
        return out;
      } catch {
        return out;
      } finally {
        try { reader?.releaseLock(); } catch { /* already released */ }
      }
    };
    // Clear SIGKILL escalation only once the child actually exits (never in
    // `finally` on timeout, which would cancel escalation before it fires).
    void proc.exited.finally(() => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    });
    let timedOut = false;
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        try { proc?.kill(); } catch { /* already exited */ }
        // Escalate to SIGKILL if the child ignores SIGTERM so periodic
        // discovery never leaves hung Node/CLI processes behind.
        // Arm only while the child is still running: if it already exited
        // (a grandchild holding stdout kept the read open), `proc.exited`'s
        // cleanup has run and nothing would clear this timer.
        if (proc?.exitCode === null && proc.signalCode === null) {
          killTimer = setTimeout(() => {
            killTimer = undefined;
            try { proc?.kill("SIGKILL"); } catch { /* already exited */ }
          }, 500);
          killTimer.unref?.();
        }
        void reader?.cancel().catch(() => {});
        resolve(null);
      }, timeoutMs);
    });
    const completed = Promise.all([
      readStdout(),
      proc.exited,
    ]).then(([stdout, code]) => ({ stdout, code }));
    // Prevent an unhandled rejection if `completed` settles after timeout.
    void completed.catch(() => {});
    const res = await Promise.race([completed, timeoutPromise]);
    if (timedOut || res === null) return { ok: false, stdout: "" };
    return { ok: res.code === 0, stdout: res.stdout };
  } catch {
    void reader?.cancel().catch(() => {});
    try { reader?.releaseLock(); } catch { /* already released */ }
    return { ok: false, stdout: "" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Max concurrent CLI model-discovery probes in a single sweep so boot and
 *  periodic refreshes don't spike CPU by booting 8-12 Node CLIs at once. */
const DISCOVERY_CONCURRENCY = 2;

async function mapSettledWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      try {
        results[idx] = { status: "fulfilled", value: await fn(items[idx]!, idx) };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Parse a `codex app-server` `model/list` JSON-RPC result (the `result`
 * object shape, i.e. `{ data: [...], nextCursor }` — see `discoverCodex`
 * below for how the pages are collected and concatenated before this is
 * called). Pure, never throws: any malformed input (non-object, a missing or
 * non-array `data`, a non-object entry) degrades to `[]` rather than
 * throwing — discovery is best-effort, never a hard dependency.
 *
 * Per entry: `id` must be a non-empty string (else skipped); `hidden ===
 * true` entries are skipped defensively (the server already filters these,
 * per the spike, but a future account/build regression shouldn't leak a
 * hidden row into the picker); ids are deduped (same `seen`-Set convention
 * as `parseCursorModels`/`parseFxModels` below — first occurrence wins).
 * `label` is `displayName` when it's a non-empty string, else omitted.
 * `efforts` is the deduped list of `supportedReasoningEfforts[].reasoningEffort`
 * strings, in the order the CLI reported them, with the key omitted entirely
 * when that list is empty — so an entry with no reported efforts stays
 * `{ id }`-only, byte-identical to the pre-`efforts` shape.
 */
function parseCodexModelList(result: unknown): DiscoveredModel[] {
  if (!result || typeof result !== "object") return [];
  const data = (result as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const out: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const id = e.id;
    if (typeof id !== "string" || id.length === 0) continue;
    if (e.hidden === true) continue;
    if (seen.has(id)) continue;
    seen.add(id);

    const model: DiscoveredModel = { id };
    if (typeof e.displayName === "string" && e.displayName.length > 0) {
      model.label = sanitizeCliLabel(e.displayName) || e.displayName;
    }
    if (typeof e.description === "string") {
      const description = sanitizeCliDescription(e.description);
      if (description) model.description = description;
    }
    if (e.isDefault === true) model.cliDefault = true;
    if (typeof e.defaultReasoningEffort === "string" && e.defaultReasoningEffort.length > 0) {
      model.defaultEffort = e.defaultReasoningEffort;
    }
    // Speed: the Fast lane is requested by the id of the model's first
    // service tier (`priority`), described by its own text, so a model is
    // offered Fast only when it names one — a `fast` additional-speed entry
    // alone (no tier id) would offer a Speed control that passes nothing at
    // spawn. A non-null `defaultServiceTier` means the model already runs on
    // a fast tier by default.
    const tiers = Array.isArray(e.serviceTiers)
      ? e.serviceTiers.filter((t): t is Record<string, unknown> => !!t && typeof t === "object")
      : [];
    const tier = tiers.find((t) => typeof t.id === "string" && t.id.length > 0);
    if (tier && typeof tier.id === "string") {
      model.fast = true;
      model.fastTier = tier.id;
      if (typeof tier.description === "string") {
        const hint = sanitizeCliDescription(tier.description);
        if (hint) model.fastHint = hint;
      }
    }
    if (typeof e.defaultServiceTier === "string" && e.defaultServiceTier.length > 0) model.defaultFast = true;
    if (Array.isArray(e.supportedReasoningEfforts)) {
      const efforts: string[] = [];
      const effortsSeen = new Set<string>();
      for (const s of e.supportedReasoningEfforts) {
        if (!s || typeof s !== "object") continue;
        const reasoningEffort = (s as Record<string, unknown>).reasoningEffort;
        if (typeof reasoningEffort !== "string" || reasoningEffort.length === 0) continue;
        if (effortsSeen.has(reasoningEffort)) continue;
        effortsSeen.add(reasoningEffort);
        efforts.push(reasoningEffort);
      }
      if (efforts.length > 0) model.efforts = efforts;
    }
    out.push(model);
  }
  return out;
}

/**
 * Parse `cursor-agent --list-models` output (one `id - Label` line per flat
 * variant) into one row per base model with its effort ladder and Fast twin;
 * ids a curated `CURSOR_MODEL_SPECS` entry covers collapse to the spec's key.
 * See `src/shared/cursor-catalog.ts` for the grammar. Header rows and the
 * trailing tip line are dropped.
 */
function parseCursorModels(stdout: string): DiscoveredModel[] {
  return parseCursorModelList(stdout);
}

const CURSOR_PROBE_TIMEOUT_MS = 10_000;

async function discoverCursor(): Promise<DiscoveredModel[]> {
  // Resolve against the rehydrated PATH explicitly — see discoverCodex's
  // comment above (and agent-status.ts) for why Bun.spawn's implicit lookup
  // can't be trusted on a packaged .app.
  const fallback = process.env.AGETOR_CURSOR_BIN ?? "cursor-agent";
  const bin = Bun.which(fallback, { PATH: process.env.PATH }) ?? fallback;
  // Best-effort only: cursor-agent may not support --list-models at all, or
  // may not be installed. Either way we fall back to the hardcoded
  // AGENT_OPTIONS list — never throw, never block app boot.
  // `cursor-agent --list-models` prints ~280 lines and takes 1–3 s cold (more
  // under load): the generic 3 s budget timed it out and left the picker on the
  // curated list, so it gets a wider one (still bounded — never blocks boot).
  const probe = await runProbe([bin, "--list-models"], undefined, CURSOR_PROBE_TIMEOUT_MS);
  if (!probe.ok || !probe.stdout) return [];
  return parseCursorModels(probe.stdout);
}

/**
 * Default `codex app-server` probe budget, in ms — overridable only via the
 * test seam `__testing.setCodexProbeTimeoutMs` below (re-read at the start
 * of every `discoverCodex` call, so a test can drive the timeout path in
 * well under a second instead of eating the full 5s). Never exposed as a
 * real env var — discovery timing isn't something a shipped user needs to
 * tune.
 */
const DEFAULT_CODEX_PROBE_TIMEOUT_MS = 5_000;
let codexProbeTimeoutMs = DEFAULT_CODEX_PROBE_TIMEOUT_MS;

/**
 * Discover codex's model catalog by speaking to `codex app-server` directly
 * over JSON-RPC 2.0 (newline-delimited, one object per line each direction)
 * on its stdio pipes — NOT via a model-listing subcommand like
 * `parseCursorModels`/`parseFxModels`'s CLIs offer. `codex prompt --models`
 * was assumed to exist by a previous version of this function but never
 * did: binary-verified against codex-cli 0.147.0 and 0.153.0 (2026-09-03),
 * it fails with `error: unexpected argument '--models'` on both, so
 * `discoverCodex` had always silently returned `[]`.
 *
 * Protocol (spike-verified, both versions, 2026-09-03):
 *   1. `{jsonrpc:"2.0", id, method:"initialize", params:{clientInfo}}` →
 *      response in ~160ms. Unsolicited notifications with no `id` (e.g.
 *      `remoteControl/status/changed`) may arrive interleaved — ignored.
 *   2. `{jsonrpc:"2.0", method:"initialized", params:{}}` — a notification,
 *      no `id`, no response expected.
 *   3. `{jsonrpc:"2.0", id, method:"model/list", params:{}}` → response in
 *      0.8–1.8s: `{id, result:{data:[...], nextCursor}}`. An unknown method
 *      would answer `{id, error:{code:-32600, message}}`.
 *
 * The catalog is account-scoped and server-fetched (codex caches it at
 * `~/.codex/models_cache.json`), which is exactly why this can't be a
 * one-shot `runProbe` subcommand call the way cursor/fx's discoverers are —
 * it's a stateful handshake over a long-lived pipe, not a single argv probe.
 *
 * `env`, when given, is merged over `process.env` for this one spawn — same
 * convention (and same reason) as `runProbe`/`discoverFx`'s `env` parameter:
 * codex's catalog is account-scoped, so a second codex harness (its own
 * `home` → `CODEX_HOME` override via `harnessEnv`, see
 * `src/bun/agents.ts`; HOME is deliberately left alone) must be probed under
 * *its own* env to see *its own* account's catalog rather than the built-in
 * harness's. `bin`, when given,
 * is used verbatim in place of the `AGETOR_CODEX_BIN ?? "codex"` /
 * `Bun.which` resolution below — mirrors `discoverFx`'s `bin` parameter and
 * `resolveBin`'s harness.bin-first resolution in `agents.ts`. Both are
 * optional and additive: every pre-existing no-args caller keeps probing the
 * built-in harness under agetor's own process env, exactly as before these
 * parameters existed.
 *
 * Contract, matching every other discoverer in this module: never throws,
 * never hangs. Resolves `[]` when: the child exits before the `model/list`
 * result arrives (the `/bin/echo app-server` unit-test stub case — this
 * resolves promptly on exit, it does not wait out the timeout budget below);
 * a response carries a JSON-RPC `error`; the timeout budget elapses; or
 * anything throws (including a `stdin.write`/`flush` against an
 * already-closed pipe, guarded individually since that stub case closes its
 * pipe immediately). The child is always killed and the timer always
 * cleared in a `finally`. Pagination follows a non-empty string
 * `nextCursor` with a fresh `model/list` call (`{cursor}`), bounded to 5
 * pages total, concatenating each page's `data` before handing the whole
 * batch to `parseCodexModelList` — UNLESS the timeout fired at any point
 * during that pagination (`timedOut`, set only by the timer callback): in
 * that case this resolves `[]` outright, discarding whatever pages had
 * already landed, rather than returning (and letting the caller cache +
 * publish) a partial catalog that would just flip back to the full one on
 * the next sweep. This is distinct from a genuine JSON-RPC `error` on
 * `model/list`, which is unaffected by the timeout flag: an error on the
 * FIRST page still resolves `[]` (nothing was collected yet to keep), but an
 * error on a LATER page keeps whatever earlier pages already landed — both
 * halves of that behavior are unchanged from before this fix, just spelled
 * out precisely here.
 *
 * Leak-safety: the background stdout reader is hoisted to this function's
 * scope (`reader`, assigned inside the read loop's own try) so the outer
 * `finally` can `reader.cancel()` it after `kill()`ing the direct child —
 * without this, a grandchild that inherited the same stdout pipe (a real
 * `codex app-server` may spawn MCP/helper children) keeps that pipe's write
 * end open from its side, the reader's `read()` never resolves `done`, and
 * this process never releases its own reference to the pipe — which is
 * exactly what keeps a `Bun.spawn`'d child's stdout stream, and therefore
 * agetor's own event loop, from ever going idle. Cancelling the reader (not
 * just killing the direct child) releases *this process's* end of the pipe
 * regardless of what a grandchild still holds open on its side. The read
 * loop's `getReader()` call itself is inside its own try (previously it sat
 * outside — a throw there was an unhandled rejection); every `await` in that
 * loop is covered by the same try/catch, which degrades to a silent no-op
 * on any stream error rather than rejecting into the void (the `exited`
 * handler already settles any pending calls independently). On a clean
 * `done` (the child closed stdout normally), a non-empty residual `buf` —
 * the tail of a reply that never got its own trailing newline — is run
 * through the same dispatch path before the loop exits, instead of being
 * silently discarded.
 *
 * Stays a leaf like every other discoverer here: no import of db.ts,
 * agents.ts, or any other process-spawning helper module — see the
 * module-level "stay a leaf" note on `discoverFx` below.
 */
async function discoverCodex(env?: Record<string, string>, bin?: string): Promise<DiscoveredModel[]> {
  const timeoutMs = codexProbeTimeoutMs;

  // Resolve against the rehydrated PATH explicitly — Bun.spawn (and the
  // implicit lookup inside it) uses Bun's startup PATH cache, which on a
  // packaged .app is launchd's minimal set. See agent-status.ts for the
  // full story. An explicit `bin` (a harness's own resolved binary path)
  // wins outright, same as `discoverFx`.
  let resolvedBin: string;
  if (bin !== undefined) {
    resolvedBin = bin;
  } else {
    const fallback = process.env.AGETOR_CODEX_BIN ?? "codex";
    resolvedBin = Bun.which(fallback, { PATH: process.env.PATH }) ?? fallback;
  }

  let proc: Subprocess<"pipe", "pipe", "ignore">;
  try {
    proc = coreSpawn([resolvedBin, "app-server"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      ...(env ? { env: { ...process.env, ...env } } : {}),
    }) as Subprocess<"pipe", "pipe", "ignore">;
  } catch {
    return [];
  }

  // `settled` flips true the moment we know no further response is coming
  // (child exited, or our own timeout fired) — every pending/future `call()`
  // resolves to `undefined` from that point on instead of hanging.
  let settled = false;
  let killed = false;
  let timedOut = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const kill = (): void => {
    if (killed) return;
    killed = true;
    try { proc.kill(); } catch { /* already exited */ }
  };

  let nextId = 1;
  const pending = new Map<number, (msg: unknown) => void>();
  const settleAllPending = (): void => {
    settled = true;
    for (const resolve of pending.values()) resolve(undefined);
    pending.clear();
  };

  // The child dying before it answered a pending request must unblock that
  // request's promise rather than hang until the timeout fires — this is
  // what makes a stub like `/bin/echo app-server` (which prints "app-server"
  // and exits at once) resolve `[]` promptly.
  proc.exited.then(settleAllPending).catch(settleAllPending);

  const timer = setTimeout(() => {
    timedOut = true;
    settleAllPending();
    kill();
  }, timeoutMs);

  // Parse one already-newline-stripped line as a JSON-RPC message and
  // resolve whichever pending call's numeric `id` it matches. A message with
  // no numeric `id` — an unsolicited notification — or one whose `id`
  // doesn't match any pending call is silently ignored. An unparsable line
  // is skipped, not fatal. Shared by the read loop's newline-split path and
  // its end-of-stream residual-buffer flush (finding: a reply lacking a
  // trailing newline used to be discarded outright).
  const dispatchLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const id = (msg as { id?: unknown }).id;
    if (typeof id !== "number") return;
    const resolve = pending.get(id);
    if (resolve) {
      pending.delete(id);
      resolve(msg);
    }
  };

  // Background read loop: buffer stdout, split on newlines, dispatch each
  // complete line via `dispatchLine`. `reader` is assigned here (not
  // declared here) — see the enclosing function's leak-safety doc above for
  // why it's hoisted to that outer scope.
  void (async () => {
    try {
      reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          if (buf.trim().length > 0) dispatchLine(buf);
          break;
        }
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          dispatchLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
      }
    } catch {
      /* stream error — the `exited` handler above still settles any pending calls */
    }
  })();

  const send = (obj: unknown): void => {
    try {
      void proc.stdin.write(`${JSON.stringify(obj)}\n`);
      void proc.stdin.flush();
    } catch {
      // Child's stdin already closed (e.g. the `/bin/echo app-server` stub,
      // which exits immediately) — the caller learns "no response coming"
      // via the `exited`/timeout settlement above, not via this throwing.
    }
  };

  const call = (method: string, params: unknown): Promise<unknown> => {
    const id = nextId++;
    return new Promise((resolve) => {
      if (settled) {
        resolve(undefined);
        return;
      }
      pending.set(id, resolve);
      send({ jsonrpc: "2.0", id, method, params });
    });
  };

  const notify = (method: string, params: unknown): void => {
    send({ jsonrpc: "2.0", method, params });
  };

  try {
    const initMsg = (await call("initialize", {
      clientInfo: { name: "agetor", title: "Agetor", version: pkg.version },
    })) as { result?: unknown; error?: unknown } | undefined;
    if (!initMsg || initMsg.error) return [];

    notify("initialized", {});

    let allData: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const params: Record<string, unknown> = cursor !== undefined ? { cursor } : {};
      const listMsg = (await call("model/list", params)) as { result?: unknown; error?: unknown } | undefined;
      if (!listMsg || listMsg.error) break;
      const result = listMsg.result;
      if (!result || typeof result !== "object") break;
      const data = (result as { data?: unknown }).data;
      if (Array.isArray(data)) allData = allData.concat(data);
      const nextCursor = (result as { nextCursor?: unknown }).nextCursor;
      if (typeof nextCursor === "string" && nextCursor.length > 0) {
        cursor = nextCursor;
      } else {
        break;
      }
    }
    // Timeout trumps partial data — see the doc comment above.
    if (timedOut) return [];
    return parseCodexModelList({ data: allData });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    kill();
    try { void reader?.cancel(); } catch { /* already released/cancelled */ }
  }
}

/**
 * Where and how a kind-level probe runs: the harness's own env and binary, an
 * empty working directory for probes that start a session-like context
 * (claude, copilot ACP), and `skip` for "do not probe at all" (a logged-out
 * claude account; a copilot catalog a sweep has no reason to re-open a session
 * for). Built by `model-discovery.ts` from a harness row (the built-in one;
 * for antigravity, an account that is On) — this module never reads the
 * database.
 */
export interface KindProbeTarget {
  env: Record<string, string>;
  bin?: string;
  cwd?: string;
  skip?: boolean;
}

/**
 * Claude Code lists its own models through the SDK `initialize` control
 * request (`discovery/claude-probe.ts`: no prompt, no quota, no session, user
 * hooks and MCP servers disabled). Probed only when `model-discovery.ts`
 * hands over a target — the built-in claude harness — so the bare no-target
 * call stays `[]`, which keeps the curated table in charge for an old CLI, a
 * logged-out account or a unit test.
 */
async function discoverClaude(target?: KindProbeTarget): Promise<DiscoveredModel[]> {
  if (!target || target.skip) return [];
  try {
    const fallback = process.env.AGETOR_CLAUDE_BIN ?? "claude";
    const bin = target.bin ?? (Bun.which(fallback, { PATH: process.env.PATH }) ?? fallback);
    return await probeClaudeModels({ bin, env: target.env, ...(target.cwd ? { cwd: target.cwd } : {}) });
  } catch {
    return [];
  }
}

/**
 * Gemini CLI ≥ 0.67.0 lists its models with `gemini models -o json`
 * (`discovery/gemini-probe.ts`); an older CLI has no list and answers `[]`,
 * so the curated `AGENT_OPTIONS.gemini` stays in charge there.
 */
async function discoverGemini(): Promise<DiscoveredModel[]> {
  try {
    const fallback = process.env.AGETOR_GEMINI_BIN ?? "gemini";
    const bin = Bun.which(fallback, { PATH: process.env.PATH }) ?? fallback;
    return await probeGeminiModels({ bin });
  } catch {
    return [];
  }
}

/**
 * Parse `agy models` output (one `<id>  <Label>` line per flat variant) into
 * one row per base model with its effort ladder and variant map
 * (`src/shared/antigravity-catalog.ts`). Effort-less rows (such as
 * `gemini-pro-orchestrator*`) stay plain rows.
 */
function parseAntigravityModels(stdout: string): DiscoveredModel[] {
  return parseAntigravityModelList(stdout);
}

/**
 * `agy models`, run by every sweep like the other kinds' listings: the
 * catalog is asked of the unmodified `agy` binary only
 * (docs/architecture/harness-antigravity.md), signed in as the target's
 * account. A signed-out `agy` exits 1 with
 * no list, which answers [] and so leaves a held catalog in place.
 */
async function discoverAntigravity(target?: KindProbeTarget): Promise<DiscoveredModel[]> {
  if (target?.skip) return [];
  const fallback = process.env.AGETOR_ANTIGRAVITY_BIN ?? antigravityFallbackBin();
  const bin = target?.bin ?? Bun.which(fallback, { PATH: process.env.PATH }) ?? fallback;
  const probe = await runProbe([bin, "models"], target?.env);
  if (!probe.ok || !probe.stdout) return [];
  return parseAntigravityModels(probe.stdout);
}


/**
 * Parse `fx models --json` output. Unlike codex/cursor (whose CLI output
 * format isn't formally specified, hence the loose line-heuristic parsers
 * above), fx's shape here IS known precisely — spike-verified against the
 * real 0.0.6 binary: exactly one JSON object on stdout,
 * `{kind:"models", count, shown_count, more_count, private_models_hidden,
 * ids: string[]}`. `ids` is the complete catalog *for whatever account the
 * probe's env resolves to* (`shown_count === count`; no pagination flag
 * exists, `--all` is rejected) — the count itself is account-scoped, not a
 * fixed Gateway-wide number: an empty `HOME` sees 230 ids
 * (`private_models_hidden: true`, every flagship present); a reference
 * `fx login` account sees 158 ids (`private_models_hidden: false`), a strict
 * subset missing exactly the premium tiers — measured against fx 0.0.6,
 * 2026-08-27. We only trust `ids`; any other shape (non-JSON,
 * missing/malformed `ids`, non-string entries) yields an empty list rather
 * than throwing — discovery is best-effort, never a hard dependency for the
 * picker. Ids are deduped (same `seen`-Set convention as
 * `parseCodexModelList`/`parseCursorModels` above) — a repeated id in the
 * catalog would otherwise surface as a duplicate React key in the model
 * picker.
 *
 * Re-measured against fx 0.0.7 (build cef08aa0f178, full 0.0.6→0.0.7 source
 * diff, 2026-08-31): the `models --json` shape is unchanged. The
 * unauthenticated (empty-`HOME`) catalog grew from 230 to 234 ids, still
 * `private_models_hidden: true`; the reference signed-in (158-id) account's
 * view could not be re-measured this pass — the local `fx login` token had
 * expired, so there was no live authenticated account to probe.
 *
 * Re-verified against fx 0.0.8 (binary probe + full 0.0.7→0.0.8 source diff,
 * 2026-09-08): the `models --json` shape is byte-identical. The
 * unauthenticated (empty-`HOME`) catalog read 244 ids TODAY on **both** the
 * 0.0.7 and 0.0.8 binaries (`private_models_hidden: true`) — i.e. the count
 * that grew from 230→234→244 over these measurements is a property of the
 * Gateway's catalog on the day measured, not of the binary version being
 * probed. All 22 curated ids (16 standard + 6 `catalogOnly`) are present in
 * that unauth catalog; the 158-id signed-in reference still couldn't be
 * re-measured (no valid local login at measurement time).
 *
 * Re-verified through fx 0.0.10 (binary probes of the 0.0.9 and 0.0.10
 * release builds + a full v0.0.8→v0.0.10 source diff, 2026-09-14): the
 * `models --json` shape is still unchanged. The unauthenticated catalog
 * read 247 ids on 2026-09-14 — byte-identical id sets across the 0.0.8,
 * 0.0.9, AND 0.0.10 binaries — confirming (as the prior
 * 244-on-0.0.7-and-0.0.8 measurement already suggested) that this count is
 * a Gateway-side (server) property, not a property of the binary doing the
 * probing; the 244 recorded on 2026-09-08 was simply that day's catalog.
 * All 28 then-curated `AGENT_OPTIONS.fx.models` ids (16 standard + 12
 * `catalogOnly`; spacexai/grok-4.7 (curated since 2026-09-21),
 * anthropic/claude-opus-5.5, openai/gpt-6-sol and openai/gpt-6-luna (all
 * curated since 2026-09-22), anthropic/claude-sonnet-5.5 (curated since
 * 2026-09-28), openai/gpt-6.1-sol (curated since 2026-09-30),
 * anthropic/claude-haiku-5.5 (curated since 2026-10-07),
 * google/gemini-4-argon (curated since 2026-10-14) and the nine ids curated
 * 2026-10-26 (openai/gpt-6.1-terra, minimax/minimax-m3.1-flash,
 * meta/muse-spark-open, inception/mercury-3, moonshotai/kimi-k3.1-pro,
 * deepseek/deepseek-v4.1-flash-1017, meta/muse-wonder-1.0,
 * mistral/mistral-large-4, reflection/beam) and
 * anthropic/claude-fable-5.2 (curated 2026-11-09) postdate
 * this measurement) are present in the unauth catalog; the signed-in
 * reference account still couldn't be re-measured (no valid local login at
 * measurement time).
 *
 * fx 0.0.14 (binary probe of the release build 1a070af32cdf + source,
 * 2026-10-22) ADDS a `models` array beside `ids`: one
 * `{id, name, efforts: string[], fast: boolean, ultrafast: boolean}` object
 * per id, same ids in the same order. The unauthenticated catalog read 264
 * ids that day; the owner's signed-in account reads 145 (2026-10-22). Of
 * the 264, 72 report no efforts, 33 are `fast` and 2 `ultrafast`
 * (openai/gpt-6.1-sol, openai/gpt-6-astra). `efforts` is listed weakest
 * first (`["none","low","medium","high"]`), and the ACP `effort` option fx
 * builds per session equals it plus `auto`. `fast`/`ultrafast` say whether
 * the session offers the ACP `fast`/`ultrafast` options (Ultrafast wins
 * when both are set). So when `models` is present this parser reads it
 * (see `parseFxModelEntry`): discovered efforts then win over the curated
 * `MODEL_EFFORT_SUPPORT.fx` table through `supportedEfforts`, discovered
 * names become labels, and the speed flags feed `supportedSpeeds`. With
 * no `models` (fx ≤0.0.13) it reads `ids` exactly as before — no efforts,
 * no labels, no speed flags — and the curated table stays the source.
 */
function parseFxModels(stdout: string): DiscoveredModel[] {
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const envelope = parsed as { ids?: unknown; models?: unknown };
    const hasModels = Array.isArray(envelope.models);
    if (!hasModels && !Array.isArray(envelope.ids)) return [];
    const out: DiscoveredModel[] = [];
    const seen = new Set<string>();
    if (hasModels) {
      for (const entry of envelope.models as unknown[]) {
        const model = parseFxModelEntry(entry);
        if (!model || seen.has(model.id)) continue;
        seen.add(model.id);
        out.push(model);
      }
    }
    // `ids` is the whole catalog on every version (0.0.14 lists the same
    // ids, in the same order, in both arrays). Appending any id `models[]`
    // didn't cover keeps a malformed or partial `models[]` from shrinking
    // the catalog — such an id just carries no efforts/label/speed flags.
    if (Array.isArray(envelope.ids)) {
      for (const id of envelope.ids) {
        if (typeof id !== "string" || id.length === 0) continue;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({ id });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * One fx ≥0.0.14 `models[]` entry, `{id, name, efforts, fast, ultrafast}`,
 * mapped to a {@link DiscoveredModel}; `null` when `id` isn't a non-empty
 * string. Every other field is optional and validated on its own, and a
 * key is attached only when it carries information: `label` for a
 * non-empty string `name`, `efforts` for a non-empty list of non-empty
 * strings (deduped, fx's reported order kept — the same convention as
 * `parseCodexModelList`; `supportedEfforts` reorders by `EFFORT_OPTIONS`
 * anyway) with `auto` appended, and `fast`/`ultrafast` only when exactly
 * `true`. The appended `auto` mirrors fx's ACP `effort` session option,
 * which is always `models[].efforts` plus `auto` ("default") — spike S3,
 * 0.0.14 — and is what lets an fx task keep `DEFAULT_EFFORT.fx = "auto"`
 * when discovery wins over the curated table.
 */
function parseFxModelEntry(entry: unknown): DiscoveredModel | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const rec = entry as { id?: unknown; name?: unknown; efforts?: unknown; fast?: unknown; ultrafast?: unknown };
  if (typeof rec.id !== "string" || rec.id.length === 0) return null;
  const model: DiscoveredModel = { id: rec.id };
  if (typeof rec.name === "string" && rec.name.trim().length > 0) model.label = rec.name;
  if (Array.isArray(rec.efforts)) {
    const efforts: string[] = [];
    const seen = new Set<string>();
    for (const effort of rec.efforts) {
      if (typeof effort !== "string" || effort.length === 0 || seen.has(effort)) continue;
      seen.add(effort);
      efforts.push(effort);
    }
    if (efforts.length > 0) {
      if (!seen.has("auto")) efforts.push("auto");
      model.efforts = efforts;
    }
  }
  if (rec.fast === true) model.fast = true;
  if (rec.ultrafast === true) model.ultrafast = true;
  return model;
}

/**
 * `fx models --json` is spike-verified (binary v0.0.6, measured 2026-08-27)
 * to run with zero filesystem writes regardless of auth state — an empty
 * `HOME` stays empty after the probe, so discovery itself never needs
 * `fx login` and never writes anything, unauth or auth. But it DOES *read*
 * `$HOME`'s credentials, and the catalog it returns back is account-scoped,
 * not Gateway-wide: an empty `HOME` sees 230 ids (every flagship, including
 * the premium tiers); a reference logged-in account sees 158 — a strict
 * subset missing exactly the premium tiers. Latency is 0.3–0.9 s either way,
 * well inside `runProbe`'s 3 s timeout.
 *
 * Re-measured against fx 0.0.7 (build cef08aa0f178, 2026-08-31): still zero
 * filesystem writes either way, and the unauth catalog grew to 234 ids
 * (still every flagship present); the 158-id signed-in reference could not
 * be re-checked this pass (expired local login token). New in 0.0.7 and
 * load-bearing for this account-scoping story: on an account whose login has
 * expired (`auth_expired: true`), a passive probe like this one does NOT
 * refresh the token — it silently falls back to the UNAUTHENTICATED catalog
 * rather than erroring or blocking, so a discovered list can quietly
 * over-show premium `catalogOnly` ids for a user whose session lapsed, until
 * they re-run `fx login`. There is no probe-side way to distinguish that
 * from a genuinely unauthenticated account; both read identically. The
 * pickers compensate for this at the merge layer: `mergeModelOptions`
 * (src/shared/model-options.ts) treats a harness whose `HarnessStatus.loggedIn
 * === false` as having no trustworthy discovered catalog, so `catalogOnly`
 * rows can't over-show from that degraded view.
 *
 * Re-verified against fx 0.0.8 (2026-09-08): still zero filesystem writes,
 * and the unauth catalog reads 244 ids TODAY on both the 0.0.7 and 0.0.8
 * binaries — confirming (per the `parseFxModels` doc comment above) that
 * this count tracks the Gateway's catalog on the day probed, not which
 * binary version is doing the probing. The expired-login degradation
 * (silent fallback to the unauthenticated catalog, indistinguishable from a
 * genuinely logged-out probe) still applies unchanged on 0.0.8; the
 * `mergeModelOptions` compensation described above is unaffected.
 *
 * Re-verified through fx 0.0.10 (2026-09-14): still zero filesystem writes,
 * and the unauth catalog reads 247 ids on 2026-09-14 — identical across the
 * 0.0.8, 0.0.9, and 0.0.10 binaries — reconfirming (per the `parseFxModels`
 * doc comment above) that this count tracks the Gateway's catalog on the
 * day probed, not which binary version is doing the probing. The
 * expired-login degradation (silent fallback to the unauthenticated
 * catalog, indistinguishable from a genuinely logged-out probe) still
 * applies unchanged on 0.0.9 and 0.0.10; the `mergeModelOptions`
 * compensation described above is unaffected.
 *
 * That account-scoping is exactly why `env` exists as a parameter here (and
 * threads through to `runProbe`): a harness with its own `HOME` override —
 * an additional-account fx harness — must be probed under *its own* env to
 * get *its own* account's catalog, not agetor's process env / the built-in
 * harness's account. Callers that omit `env` (the built-in fx harness, and
 * any caller that predates per-harness discovery) get exactly the prior
 * behavior: probed under agetor's own process env.
 *
 * The hardcoded `AGENT_OPTIONS.fx.models` stays the labeled/hinted curated
 * subset shown first in the picker; this discovered list merges with it the
 * same way the codex/cursor discovered lists merge with their own curated
 * arrays (nothing fx-specific to change on the UI side). Before 0.0.14 no
 * labels came back from fx's CLI, so every discovered entry was `{id}` only
 * and the picker rendered the bare id, same as codex; 0.0.14's `models[]`
 * carries a display `name` (used as the label), efforts and speed flags.
 *
 * Re-verified against fx 0.0.14 (2026-10-22): still zero filesystem writes
 * under an empty `HOME`; the unauth catalog reads 264 ids and the owner's
 * signed-in account 145 — a catalog that lacks zai/glm-5.3-flash and
 * spacexai/grok-4.7.
 */
/**
 * The default fx binary resolution — `AGETOR_FX_BIN ?? "fx"`, rehydrated
 * against `process.env.PATH` — used whenever a caller doesn't hand in an
 * explicit `bin` (see `discoverFx` below). Factored out so the "is this
 * target indistinguishable from the built-in/kind-level probe" checks in
 * `runRefresh`/`runRefreshHarnessTarget` can compare a target's `bin`
 * against this same computation instead of re-deriving it inline.
 */
function defaultFxBin(): string {
  const fallback = process.env.AGETOR_FX_BIN ?? "fx";
  return Bun.which(fallback, { PATH: process.env.PATH }) ?? fallback;
}

/**
 * The default codex binary resolution — `AGETOR_CODEX_BIN ?? "codex"`,
 * rehydrated against `process.env.PATH` — the codex sibling of `defaultFxBin`
 * above, used by the same "is this target indistinguishable from the
 * built-in/kind-level probe" checks now that codex has joined the
 * per-harness discovery path (code-review finding #4).
 */
function defaultCodexBin(): string {
  const fallback = process.env.AGETOR_CODEX_BIN ?? "codex";
  return Bun.which(fallback, { PATH: process.env.PATH }) ?? fallback;
}

async function discoverFx(env?: Record<string, string>, bin?: string): Promise<DiscoveredModel[]> {
  // Resolve exactly the way discoverCodex/discoverCursor do above:
  // rehydrated-PATH lookup only — no import of the sqlite-backed database
  // module (which opens+migrates the DB as an import-time side effect) and
  // no import of the process-spawning agents/harness-env module (whose
  // module chain registers fx's process signal handlers) — neither belongs
  // in a module whose whole contract is "best-effort, never a hard
  // dependency, never throws". The optional `env`/`bin` parameters are not
  // an exception to that: they're plain values the *caller* builds one
  // layer up (`env` from `harnessEnv(harness)`, `bin` from
  // `resolveBin(harness)` — both in `agents.ts`) and hands in, never a
  // harness object or a DB read performed here — this module stays a leaf,
  // callers pass resolved values in.
  //
  // `bin`, when given, is preferred outright over the `AGETOR_FX_BIN ?? "fx"`
  // fallback below — a harness's own configured `bin` (set by the user when
  // adding an alias, e.g. a second fx install) must win over agetor's
  // process-wide default, the same way every other harness kind's spawn
  // already resolves `harness.bin` first (see `resolveBin` in `agents.ts`).
  // Before this parameter existed, discovery silently ignored a harness's
  // `bin` and always probed the process-wide default binary regardless of
  // which harness was actually being refreshed.
  //
  // The whole body is wrapped below (try/catch → []) as a backstop: even a
  // future change here that starts throwing synchronously must still
  // degrade to an empty list, since `refreshDiscoveredModels` fans this out
  // alongside the other four discoverers and one throw must never strand
  // them all.
  try {
    const resolved = bin ?? defaultFxBin();
    // Confirm the binary actually resolves before spending a probe on it —
    // an unresolvable name (fx not installed) would otherwise just make
    // Bun.spawn throw inside runProbe, which is caught there too, but
    // bailing here skips the spawn attempt entirely and reads clearer as
    // "skipped". Same absolute-path/bare-name split for an explicit `bin` as
    // for the fallback: an absolute path (the only shape `harness.bin` can
    // ever hold — server.ts validates it) is checked with `existsSync`; a
    // bare name is resolved against PATH.
    const resolvable = isAbsolute(resolved)
      ? existsSync(resolved)
      : Bun.which(resolved, { PATH: process.env.PATH }) !== null;
    if (!resolvable) return [];
    const probe = await runProbe([resolved, "models", "--json"], env);
    if (!probe.ok || !probe.stdout) return [];
    return parseFxModels(probe.stdout);
  } catch {
    return [];
  }
}

/**
 * The default opencode binary resolution — `AGETOR_OPENCODE_BIN ??
 * "opencode"`, rehydrated against `process.env.PATH` — the opencode sibling
 * of `defaultFxBin`/`defaultCodexBin`, mirroring `resolveBin`'s opencode
 * case in `agents.ts` (plan W1-D).
 */
function defaultOpencodeBin(): string {
  const fallback = process.env.AGETOR_OPENCODE_BIN ?? "opencode";
  return Bun.which(fallback, { PATH: process.env.PATH }) ?? fallback;
}

/** Whole-discovery wall-clock budget for one `discoverOpencode` call (D-7). */
const DEFAULT_OPENCODE_DISCOVERY_BUDGET_MS = 8_000;
/** The `--version` probe's own cap inside that budget — the same 2 s
 *  `checkHarness` gives it (`agent-status.ts`). */
const DEFAULT_OPENCODE_VERSION_TIMEOUT_MS = 2_000;
let opencodeDiscoveryBudgetMs = DEFAULT_OPENCODE_DISCOVERY_BUDGET_MS;
let opencodeVersionTimeoutMs = DEFAULT_OPENCODE_VERSION_TIMEOUT_MS;

// eslint-disable-next-line no-control-regex
const OPENCODE_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** One `provider/model` id line, as `opencode models` prints it (spike Q7).
 *  The first character can't be whitespace or `{`, so a JSON line of the
 *  `--verbose` block never reads as an id (spike §2e). */
const OPENCODE_MODEL_ID_LINE_RE = /^[^\s{][^\s]*\/\S+$/;

/** How long a probe's stdout may keep draining after the child exited
 *  before the reader is cancelled — covers a grandchild still holding the
 *  pipe (see `runOpencodeProbe`). */
const OPENCODE_EXIT_DRAIN_MS = 250;

/**
 * Runs one opencode probe with its own deadline and returns its stdout.
 * Unlike `runProbe` above, the stdout reader is cancelled in `finally`
 * (KB `52d77b03`): `opencode api --standalone` starts a private server, and a
 * grandchild that inherited the pipe would otherwise keep `read()` pending —
 * and this process's end of the pipe open — after the direct child was
 * killed or had exited. Once the child exits, its output gets
 * `OPENCODE_EXIT_DRAIN_MS` to drain, then the reader is cancelled, so a
 * lingering grandchild can't turn a finished probe into a timeout. A timeout
 * is a failure (`ok: false`) even if some bytes landed, so a half-written
 * JSON answer is never parsed. Never throws.
 */
async function runOpencodeProbe(
  cmd: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string }> {
  if (timeoutMs <= 0) return { ok: false, stdout: "" };
  let proc: Subprocess<"ignore", "pipe", "ignore">;
  try {
    // coreSpawn: the opencode binary (or anything earlier on PATH) is
    // agent-plantable, so it must not inherit Agetor's macOS identity.
    proc = coreSpawn(cmd, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, ...env },
    }) as Subprocess<"ignore", "pipe", "ignore">;
  } catch {
    return { ok: false, stdout: "" };
  }
  let timedOut = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const cancelReader = (): void => {
    try { void reader?.cancel().catch(() => {}); } catch { /* already released/cancelled */ }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill(); } catch { /* already exited */ }
    cancelReader();
  }, timeoutMs);
  proc.exited
    .then(() => { if (!finished) drainTimer = setTimeout(cancelReader, OPENCODE_EXIT_DRAIN_MS); })
    .catch(() => { /* spawn-level failure — the read loop below sees it */ });
  try {
    reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let stdout = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done || timedOut) break;
      stdout += decoder.decode(value, { stream: true });
    }
    stdout += decoder.decode();
    if (timedOut) return { ok: false, stdout: "" };
    const code = await proc.exited;
    if (timedOut) return { ok: false, stdout: "" };
    return { ok: code === 0, stdout };
  } catch {
    return { ok: false, stdout: "" };
  } finally {
    finished = true;
    clearTimeout(timer);
    if (drainTimer) clearTimeout(drainTimer);
    if (proc.exitCode === null) {
      try { proc.kill(); } catch { /* already exited */ }
    }
    cancelReader();
  }
}

/** Order-preserving, deduped, non-empty variant ids. */
function cleanVariantIds(ids: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Parse `opencode models` (v2 `models --standalone`, v1 `models`): one
 * `provider/model` id per line, sorted (spike Q7). Any other line (a blank, a
 * warning, a stray ANSI-colored notice) is skipped. Ids are deduped, first
 * occurrence wins. Pure, never throws.
 */
function parseOpencodeModels(stdout: string): DiscoveredModel[] {
  const out: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const raw of stdout.replace(OPENCODE_ANSI_RE, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!OPENCODE_MODEL_ID_LINE_RE.test(line) || seen.has(line)) continue;
    seen.add(line);
    out.push({ id: line });
  }
  return out;
}

/**
 * Parse v2 `opencode api --standalone model.list` (spike Q8/§2e,
 * `v2-api-model-list.json`): `{location, data:[{providerID, id, name,
 * variants:[{id, settings}], enabled, …}]}`. The id is `providerID/id`, the
 * label `name`, and `efforts` the variant ids in reported order — `[]` when
 * the model has none (an explicit "no variants", which hides the effort
 * picker, D-6), never omitted here, since the API answered for that model.
 * An entry with `enabled === false` is skipped. Malformed input → `[]`.
 */
function parseOpencodeApiModelList(stdout: string): DiscoveredModel[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const data = (parsed as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const out: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as { providerID?: unknown; id?: unknown; name?: unknown; variants?: unknown; enabled?: unknown };
    if (typeof e.providerID !== "string" || e.providerID === "") continue;
    if (typeof e.id !== "string" || e.id === "") continue;
    if (e.enabled === false) continue;
    const id = `${e.providerID}/${e.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const variants = Array.isArray(e.variants)
      ? e.variants.map((v) => (v && typeof v === "object" ? (v as { id?: unknown }).id : undefined))
      : [];
    const model: DiscoveredModel = { id };
    if (typeof e.name === "string" && e.name.trim() !== "") model.label = e.name;
    model.efforts = cleanVariantIds(variants);
    out.push(model);
  }
  return out;
}

/**
 * Parse v1 `opencode models --verbose` (spike §2e, `v1-models-verbose.txt`):
 * each `provider/model` id line is followed by a pretty JSON object running
 * from a `{` line to the next `}` line at column 0. `efforts` is
 * `Object.keys(variants)` in order — `[]` for `"variants": {}` or no
 * `variants` key; `label` is the block's `name`. An id whose block is missing
 * or doesn't parse keeps no `efforts` key (unknown, `[auto]` in the picker).
 * Pure, never throws.
 */
function parseOpencodeVerboseModels(stdout: string): DiscoveredModel[] {
  const lines = stdout.replace(OPENCODE_ANSI_RE, "").split(/\r?\n/);
  const out: DiscoveredModel[] = [];
  const seen = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!.trimEnd();
    i++;
    if (!OPENCODE_MODEL_ID_LINE_RE.test(line)) continue;
    const id = line;
    const model: DiscoveredModel = { id };
    if (i < lines.length && lines[i]!.trimEnd() === "{") {
      const start = i;
      let end = -1;
      for (let j = start + 1; j < lines.length; j++) {
        if (lines[j]!.trimEnd() === "}") { end = j; break; }
      }
      if (end >= 0) {
        i = end + 1;
        try {
          const block: unknown = JSON.parse(lines.slice(start, end + 1).join("\n"));
          if (block && typeof block === "object" && !Array.isArray(block)) {
            const b = block as { name?: unknown; variants?: unknown };
            if (typeof b.name === "string" && b.name.trim() !== "") model.label = b.name;
            model.efforts = b.variants && typeof b.variants === "object" && !Array.isArray(b.variants)
              ? cleanVariantIds(Object.keys(b.variants))
              : [];
          }
        } catch {
          /* unparsable block — the id stays, efforts unknown */
        }
      }
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(model);
  }
  return out;
}

/**
 * v2 merge: ids (and their order) come from `models --standalone`; label and
 * `efforts` from `api --standalone model.list` when it answered. A listed id
 * the API didn't report keeps no `efforts` (unknown). With no usable
 * `models` answer the API's own list stands in; with neither, `[]`.
 */
function mergeOpencodeV2(ids: DiscoveredModel[], api: DiscoveredModel[] | null): DiscoveredModel[] {
  if (ids.length === 0) return api ?? [];
  if (!api) return ids;
  const byId = new Map(api.map((m) => [m.id, m] as const));
  return ids.map((m) => byId.get(m.id) ?? m);
}

/**
 * Discover an OpenCode harness's model catalog and per-model variants (D-7 as
 * amended by spike A3 — no `serve`, no port, no password):
 *   1. `opencode --version` → `opencodeMajor` (v2 prints `opencode v2.1.3`,
 *      v1 `1.19.4`; unparseable reads as 2). A failed probe means `[]`.
 *   2. v2: `models --standalone` (ids) and `api --standalone model.list`
 *      (labels + variants), run together. `--standalone` is required on
 *      both: without it v2 starts — and reads — the shared background
 *      service instead of this env's providers (spike Q7).
 *      A probe that exits non-zero is retried once, sequentially (the
 *      cold-home `opencode.db` race between the two).
 *      v1: `models --verbose` (ids + variants in one call); when it yields
 *      nothing, plain `models` (ids only).
 * Every result carries the semantics `supportedEfforts` reads (D-6):
 * `efforts: [...]` — the variants, reported order; `efforts: []` — reported
 * with no variants; no `efforts` key — variants unknown (the variant probe
 * failed or didn't mention the model).
 *
 * Budget: ≤ `opencodeDiscoveryBudgetMs` (8 s) wall clock for the whole call,
 * the `--version` probe capped at 2 s inside it, each child killed and its
 * stdout reader cancelled when its share runs out (`runOpencodeProbe`).
 * `OPENCODE_DISABLE_AUTOUPDATE` defaults to `1` for these probes, like every
 * run (D-3), so a background discovery never self-updates the binary.
 * `env`/`bin` follow `discoverFx`'s convention: plain values the caller built
 * from `harnessEnv(harness)`/`resolveBin(harness)`, so this stays a leaf.
 * Never throws.
 */
async function discoverOpencode(env?: Record<string, string>, bin?: string): Promise<DiscoveredModel[]> {
  try {
    const resolved = bin ?? defaultOpencodeBin();
    const resolvable = isAbsolute(resolved)
      ? existsSync(resolved)
      : Bun.which(resolved, { PATH: process.env.PATH }) !== null;
    if (!resolvable) return [];
    const probeEnv: Record<string, string> = { ...(env ?? {}) };
    probeEnv.OPENCODE_DISABLE_AUTOUPDATE ??= "1";
    const deadline = Date.now() + opencodeDiscoveryBudgetMs;
    const remaining = (): number => deadline - Date.now();

    const version = await runOpencodeProbe(
      [resolved, "--version"],
      probeEnv,
      Math.min(opencodeVersionTimeoutMs, remaining()),
    );
    if (!version.ok) return [];
    const major = opencodeMajor(version.stdout.trim());

    if (major === 2) {
      const idsCmd = [resolved, "models", "--standalone"];
      const apiCmd = [resolved, "api", "--standalone", "model.list"];
      let [ids, api] = await Promise.all([
        runOpencodeProbe(idsCmd, probeEnv, remaining()),
        runOpencodeProbe(apiCmd, probeEnv, remaining()),
      ]);
      // In a home OpenCode has never run in, two concurrent `--standalone`
      // calls race to create `opencode.db` and the loser exits 1 with
      // "Standalone server exited before reporting readiness" (live W4
      // smoke) — so a fresh install's first sweep lost every variant. One
      // sequential retry of each failed probe, inside the same budget.
      if (!ids.ok) ids = await runOpencodeProbe(idsCmd, probeEnv, remaining());
      if (!api.ok) api = await runOpencodeProbe(apiCmd, probeEnv, remaining());
      const idList = ids.ok ? parseOpencodeModels(ids.stdout) : [];
      const apiList = api.ok ? parseOpencodeApiModelList(api.stdout) : [];
      return disambiguateOpencodeLabels(mergeOpencodeV2(idList, apiList.length > 0 ? apiList : null));
    }

    const verbose = await runOpencodeProbe([resolved, "models", "--verbose"], probeEnv, remaining());
    const fromVerbose = verbose.ok ? parseOpencodeVerboseModels(verbose.stdout) : [];
    if (fromVerbose.length > 0) return disambiguateOpencodeLabels(fromVerbose);
    const plain = await runOpencodeProbe([resolved, "models"], probeEnv, remaining());
    return plain.ok ? parseOpencodeModels(plain.stdout) : [];
  } catch {
    return [];
  }
}

/**
 * True when `target` is indistinguishable from the kind-level built-in probe
 * (`discoverFx()`/`discoverCodex()` with no args, per `target.kind`) — no env
 * override AND either no `bin` at all or a `bin` that resolves to exactly the
 * same binary the no-args call for that kind would pick. Used to decide
 * whether a per-harness probe can (a) reuse the kind-level result instead of
 * spawning the CLI a second time for an identical probe, and (b)
 * drift-correct the kind-level cache. A target with a *different* `bin` —
 * even with an empty `env` — is a different binary (and possibly a different
 * account), so it must never share either shortcut.
 *
 * Generalized from the fx-only `isBuiltinLikeFxTarget` when codex joined the
 * per-harness discovery path (code-review finding #4 on the GPT-6 Astra /
 * codex app-server discovery landing). It was never exported, so there's no
 * external caller/test to keep an alias for (grep confirms nothing else in
 * the repo references the old name) — renamed outright rather than aliased.
 */
function isBuiltinLikeTarget(target: HarnessTarget): boolean {
  if (Object.keys(target.env).length !== 0) return false;
  const kind = target.kind ?? "fx";
  const defaultBin = kind === "codex" ? defaultCodexBin() : kind === "opencode" ? defaultOpencodeBin() : defaultFxBin();
  return target.bin === undefined || target.bin === defaultBin;
}

/**
 * The discoverer for one per-harness target kind, probed under `env`/`bin`
 * — or with no args at all (the kind-level built-in probe) when both are
 * omitted. One switch, so `runRefresh`'s target fan-out and
 * `runRefreshHarnessTarget` can't disagree about which kinds probe how.
 */
function discoverHarnessKind(
  kind: NonNullable<HarnessTarget["kind"]>,
  env?: Record<string, string>,
  bin?: string,
): Promise<DiscoveredModel[]> {
  switch (kind) {
    case "codex":
      return env === undefined && bin === undefined ? discoverCodex() : discoverCodex(env, bin);
    case "opencode":
      return env === undefined && bin === undefined ? discoverOpencode() : discoverOpencode(env, bin);
    case "fx":
      return env === undefined && bin === undefined ? discoverFx() : discoverFx(env, bin);
  }
}

/**
 * One harness to probe for its own account-scoped catalog — fx, codex and
 * opencode are the kinds whose catalog varies per harness (an OpenCode
 * harness's providers are whatever its own `HOME`/XDG config and env keys
 * credential, spike Q7) (`kind` defaults to `"fx"`
 * when omitted, so every caller/test written before codex joined this path —
 * `{ harnessId, env, bin }` with no `kind` field — keeps compiling and
 * behaving unchanged). `env` is the harness's spawn-env overrides (typically
 * a `HOME` override for an additional-account fx/cursor-style harness, or
 * `CODEX_HOME` for codex — mirroring `harnessEnv(harness)` one layer up in
 * `agents.ts`, where codex's HOME stays the user's real home) — an empty
 * object means "the built-in harness of this kind, probe under agetor's own
 * process env, same account as the kind-level cache". `bin`, when given, is the harness's own resolved binary path
 * (mirroring `resolveBin(harness)` in `agents.ts` — the same resolver every
 * real spawn of that kind uses) — omitted, discovery falls back to that
 * kind's own `AGETOR_*_BIN ?? "<kind>"` default, same as before this field
 * existed.
 */
export interface HarnessTarget {
  harnessId: string;
  /** Defaults to `"fx"` when omitted — see the interface doc above. */
  kind?: "fx" | "codex" | "opencode";
  env: Record<string, string>;
  bin?: string;
}

/**
 * Pre-codex name for `HarnessTarget`, kept as a type alias (not renamed
 * outright) because it IS exported and imported by name elsewhere — e.g.
 * `agent-discovery.test.ts`'s `import { type FxHarnessTarget }` — so
 * dropping it would be a breaking rename for no behavior gain. Prefer
 * `HarnessTarget` in new code; both names describe the exact same shape.
 */
export type FxHarnessTarget = HarnessTarget;

const cache = new Map<AgentKind, DiscoveredModel[]>();
const harnessCache = new Map<string, DiscoveredModel[]>();
let ready = false;

/** A cache slot: the kind-level entry or one harness's own entry. */
export type DiscoveryCacheKey =
  | { scope: "kind"; kind: AgentKind }
  | { scope: "harness"; kind: AgentKind; harnessId: string };

/**
 * Called with every freshly probed list before it lands in the cache; returns
 * what to cache. `model-discovery.ts` installs it to persist non-empty lists
 * and keep the previous catalog across a transient empty probe. `null` (the
 * default) is the original "fresh replaces" behavior.
 */
export type DiscoverySettleHook = (
  key: DiscoveryCacheKey,
  fresh: DiscoveredModel[],
  previous: DiscoveredModel[] | undefined,
) => DiscoveredModel[];

let settleHook: DiscoverySettleHook | null = null;

/** Install (or clear) the settle hook. A hook that throws is ignored for that write. */
export function setDiscoverySettleHook(hook: DiscoverySettleHook | null): void {
  settleHook = hook;
}

/** Slots a probe has settled; `seedDiscoveryCache` never overwrites one. */
const settledKeys = new Set<string>();

function cacheKeyId(key: DiscoveryCacheKey): string {
  return key.scope === "kind" ? `kind:${key.kind}` : `harness:${key.harnessId}`;
}

/** Every cache write goes through here: the settle hook, then the slot. */
function commitDiscovery(key: DiscoveryCacheKey, fresh: DiscoveredModel[]): DiscoveredModel[] {
  const previous = key.scope === "kind" ? cache.get(key.kind) : harnessCache.get(key.harnessId);
  let result = fresh;
  if (settleHook) {
    try {
      result = settleHook(key, fresh, previous);
    } catch {
      result = fresh;
    }
  }
  if (key.scope === "kind") cache.set(key.kind, result);
  else harnessCache.set(key.harnessId, result);
  settledKeys.add(cacheKeyId(key));
  return result;
}

/**
 * Pre-fill a slot (the catalog persisted by an earlier run) so the first
 * `GET /agent-models` after a restart already has rows. Ignored once a probe
 * has settled that slot, so a late seed can never overwrite fresh data.
 */
export function seedDiscoveryCache(key: DiscoveryCacheKey, models: DiscoveredModel[]): void {
  if (settledKeys.has(cacheKeyId(key))) return;
  if (key.scope === "kind") cache.set(key.kind, models);
  else harnessCache.set(key.harnessId, models);
}

/**
 * Serializes every `refreshDiscoveredModels` / `refreshFxHarnessModels` call
 * into a single FIFO queue. This replaces a previous `inflight` short-circuit
 * that handed a second concurrent caller the *first* call's already-in-flight
 * promise — silently dropping that second call's (possibly different)
 * `fxHarnesses` target list on the floor instead of ever probing it.
 *
 * `chain.then(run, run)` passes the same `run` function as both the
 * fulfilled- and rejected-path handler: a rejected prior run doesn't poison
 * the chain (the next enqueued run still fires — `run` ignores whatever
 * value/reason it's invoked with, since it takes no arguments), and each
 * caller's own returned promise is exactly `chain` at the moment of that
 * call, so it still resolves/rejects with *its own* run's outcome.
 */
let chain: Promise<unknown> = Promise.resolve();

function enqueue<T>(run: () => Promise<T>): Promise<T> {
  const next = chain.then(run, run);
  chain = next;
  return next;
}

/**
 * Snapshot of discovered models per agent *kind*. Cached in-memory so
 * repeated API calls don't re-probe the CLI on every request. For fx
 * specifically this is the built-in harness's catalog only — an
 * additional-account fx harness (its own `HOME` override) has its own entry
 * in the harness-keyed cache instead, see `getHarnessDiscoveredModels`.
 */
export function getDiscoveredModels(agent: AgentKind): DiscoveredModel[] {
  return cache.get(agent) ?? [];
}

/**
 * The CLI catalog a harness's pre-flight and failover judge a model by: a
 * codex harness's own account-scoped list (never another account's, so one
 * with no list yet judges nothing), the kind-level list for every other kind.
 */
export function getPreflightCatalog(harness: { id: string; kind: AgentKind }): DiscoveredModel[] {
  return harness.kind === "codex" ? getHarnessDiscoveredModels(harness.id) : getDiscoveredModels(harness.kind);
}

/**
 * Discovered models for one harness, keyed by harness id rather than kind.
 * `[]` for a harness that hasn't been probed yet — this includes every
 * non-fx/non-codex harness, since this cache only ever gets entries for the
 * two kinds whose catalog varies per-harness (fx always did; codex joined
 * via code-review finding #4).
 */
export function getHarnessDiscoveredModels(harnessId: string): DiscoveredModel[] {
  return harnessCache.get(harnessId) ?? [];
}

/**
 * A fresh snapshot object of every known harness's discovered models.
 * Callers get their own plain object each call, *and* their own copy of
 * each harness's array — `Object.fromEntries(harnessCache)` alone would
 * still hand out the same array *references* stored in the Map, so a caller
 * mutating a returned array would silently corrupt the live cache. Test-only
 * in practice (production reads go through `getHarnessDiscoveredModels`/
 * `getHarnessModelMap`), but the "never a live view" contract should hold
 * regardless of caller.
 */
export function getAllHarnessDiscoveredModels(): Record<string, DiscoveredModel[]> {
  const out: Record<string, DiscoveredModel[]> = {};
  for (const [harnessId, models] of harnessCache) {
    out[harnessId] = [...models];
  }
  return out;
}

/**
 * The bun-side twin of `discoveredEffortsFor` in `src/shared/model-options.ts`
 * (which serves the webview/CLI from the model lists those callers already
 * fetched over the API) — this one reads straight from this module's own
 * in-memory caches instead, for callers that live on this side of the
 * process (the orchestrator, `server.ts`'s PATCH guard). Looks in
 * `harnessCache.get(harnessId)` first when `harnessId` is given (fx and
 * codex are the only kinds whose catalog varies per harness — a `harnessId`
 * for any other kind simply won't have an entry there, so this is a
 * harmless miss), then falls back to `cache.get(kind)`. Returns the
 * matching model's `efforts` whenever the entry carries the key — an empty
 * array included, which is OpenCode's explicit "reported with no variants"
 * (D-6: no effort picker) — else `null` (no model arg, no matching entry, or
 * an entry whose efforts are unknown). No other kind ever stores `[]`
 * (`parseCodexModelList`/`parseFxModels` omit the key instead), and
 * `supportedEfforts` reads `[]` exactly like `null` for every kind but
 * opencode, so passing it through changes nothing elsewhere. Callers pass
 * this straight through as `supportedEfforts`'s third argument.
 */
export function getDiscoveredEfforts(
  kind: AgentKind,
  model: string | null,
  harnessId?: string | null,
): string[] | null {
  if (!model) return null;
  const fromHarness = harnessId ? harnessCache.get(harnessId)?.find((m) => m.id === model) : undefined;
  const entry = fromHarness ?? cache.get(kind)?.find((m) => m.id === model);
  if (Array.isArray(entry?.efforts)) return entry.efforts;
  return null;
}
/**
 * Parse the `model` block out of `copilot help config` (GitHub Copilot CLI
 * 1.0.104, offline, no auth). The command prints one block per config key:
 * an indented header line (`` `model`: <description> `` — the key may or may
 * not be backtick/quote wrapped), optionally followed by wrapped description
 * lines, then one `- "<id>"` line per allowed value. Other keys (`theme`,
 * `effortLevel`, …) have their own `- "x"` value lists, so only the `model`
 * block counts: it starts at the header whose key is exactly `model` and ends
 * at the next non-empty line that sits at the header's indent or shallower
 * and isn't one of its own `- "<id>"` items (the next key's header). Lines
 * indented deeper than the header that aren't items (wrapped description
 * text) are skipped, never treated as a boundary. Ids are deduped, ANSI is
 * stripped and anything that doesn't look like a model id is dropped.
 * Pure, never throws; unparseable input yields `[]`.
 *
 * `auto` is not in the printed list (it is a separate accepted value) and is
 * therefore never produced here — the curated `AGENT_OPTIONS.copilot` row
 * covers it. No labels: the picker's merge layer applies the curated label
 * to a known id and falls back to the bare id otherwise, same as antigravity.
 */
function parseCopilotModels(stdout: string): DiscoveredModel[] {
  const out: DiscoveredModel[] = [];
  const seen = new Set<string>();
  const clean = stdout.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "").replace(/\r/g, "");
  const headerRe = /^[`"']?model[`"']?\s*:/;
  const itemRe = /^-\s+["'`]?([^"'`\s]+)["'`]?\s*$/;
  let headerIndent = -1;
  for (const raw of clean.split("\n")) {
    if (raw.trim().length === 0) continue;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (headerIndent < 0) {
      if (headerRe.test(line)) headerIndent = indent;
      continue;
    }
    const item = itemRe.exec(line);
    if (item) {
      const id = item[1]!;
      if (/^[a-z0-9][a-z0-9._-]*$/i.test(id) && !seen.has(id)) {
        seen.add(id);
        out.push({ id });
      }
      continue;
    }
    if (indent <= headerIndent) break;
  }
  return out;
}

/**
 * The default copilot binary resolution — `AGETOR_COPILOT_BIN ?? "copilot"`,
 * rehydrated against `process.env.PATH`. Same shape as `defaultFxBin`.
 */
function defaultCopilotBin(): string {
  const fallback = process.env.AGETOR_COPILOT_BIN ?? "copilot";
  return Bun.which(fallback, { PATH: process.env.PATH }) ?? fallback;
}

/** Copilot's `help config` is a local print (~100 ms); 4 s is generous for a cold node-loader start. */
const COPILOT_PROBE_TIMEOUT_MS = 4_000;

/**
 * `copilot help config` lists the model ids the installed CLI knows about,
 * offline and without auth (spike-verified, 1.0.104: 31 ids). The list is
 * static per CLI version — it tracks the binary, NOT the account's
 * entitlements or org policy — so it is a kind-level catalog and copilot is
 * deliberately not in `CATALOG_SCOPED_KINDS`: discovered ids are appended
 * after the curated rows. (It is in `CLI_AUTHORITATIVE_CATALOG_KINDS`, so a
 * trusted catalog hides the curated rows it lacks: `withoutRefusedCuratedRows`.)
 * `COPILOT_OFFLINE=true` keeps the probe from reaching for the network.
 * The refresh paths call it with no arguments — a per-harness env could not
 * change a list that depends only on the binary — so `env` (merged under
 * `COPILOT_OFFLINE`) and `bin` are test seams.
 * Never throws; an unresolvable binary, non-zero exit or empty output is `[]`.
 */
async function discoverCopilot(
  env?: Record<string, string>,
  bin?: string,
  cwd?: string,
  skip?: boolean,
): Promise<DiscoveredModel[]> {
  if (skip) return [];
  try {
    const resolved = bin ?? defaultCopilotBin();
    const resolvable = isAbsolute(resolved)
      ? existsSync(resolved)
      : Bun.which(resolved, { PATH: process.env.PATH }) !== null;
    if (!resolvable) return [];
    // ACP first (models plus the current model's efforts), when enabled and
    // given an empty working directory to open its throwaway session in; an
    // empty or failed answer falls through to `help config`.
    if (cwd && copilotAcpProbeEnabled()) {
      const viaAcp = await probeCopilotAcp({ bin: resolved, ...(env ? { env } : {}), cwd });
      if (viaAcp.length > 0) return viaAcp;
    }
    const probe = await runProbe(
      [resolved, "help", "config"],
      { ...(env ?? {}), COPILOT_OFFLINE: "true" },
      COPILOT_PROBE_TIMEOUT_MS,
    );
    if (!probe.ok || !probe.stdout) return [];
    return parseCopilotModels(probe.stdout);
  } catch {
    return [];
  }
}

/**
 * False until the first `refreshDiscoveredModels` call has fully settled
 * (success or failure), true forever after. Callers — e.g. a webview
 * boot-race retry — use this to tell "discovery hasn't run yet" apart from
 * "discovery ran and genuinely found nothing".
 */
export function isDiscoveryReady(): boolean {
  return ready;
}

/**
 * `opts.fxHarnesses` may be given as a plain array, or as a thunk returning
 * one — see `refreshDiscoveredModels`'s doc comment for why the thunk form
 * exists. The option key and type name both predate codex joining the
 * per-harness discovery path (code-review finding #4) and are kept as-is —
 * renaming them would churn every caller/test for no behavior gain — but the
 * targets they carry are `HarnessTarget`s now, so a target list built from
 * this option may include codex harnesses alongside fx ones.
 */
export type FxHarnessTargetsOption = HarnessTarget[] | (() => HarnessTarget[] | Promise<HarnessTarget[]>);

/** Per-kind probe targets, resolved inside the enqueued run (see `runRefresh`). */
export type KindTargetsOption = () => Promise<Partial<Record<AgentKind, KindProbeTarget>>>;

/** Options for one queued full refresh. */
export interface RefreshOptions {
  fxHarnesses?: FxHarnessTargetsOption;
  kindTargets?: KindTargetsOption;
}

// Starting Rovo ACP for discovery can initiate sign-in. Keep the CLI's own
// model setting and never create a session during a background refresh.
function discoverRovo(): Promise<DiscoveredModel[]> {
  return Promise.resolve([]);
}

async function runRefresh(opts?: RefreshOptions): Promise<void> {
  try {
    // Resolved late, like the fx thunk: the built-in claude/copilot harness
    // rows may change while a sweep waits in the queue.
    let kindTargets: Partial<Record<AgentKind, KindProbeTarget>> = {};
    if (opts?.kindTargets) {
      // Unresolved targets say nothing about which accounts are On, so `agy`
      // (which runs signed in) is left alone.
      try { kindTargets = await opts.kindTargets(); } catch { kindTargets = { antigravity: { env: {}, skip: true } }; }
    }
    // Promise.allSettled, not Promise.all: every discoverer above is already
    // internally best-effort (probe failures resolve to []), but this is the
    // backstop against one of them throwing anyway (a stray import-time or
    // synchronous bug) — index.ts/headless.ts call `refreshAllModels()`
    // (model-discovery.ts, which wraps this function) as a bare
    // `void refreshAllModels()` at boot, so an unhandled rejection here
    // surfaces as an unhandled-rejection crash risk, and with Promise.all a
    // single rejection would strand every OTHER kind's cache (they'd never
    // get set, staying whatever they were before — empty on first boot)
    // even though only one kind actually failed.
    // Index-aligned with the discoverer list below — append to both together.
    const kinds: AgentKind[] = ["codex", "claude-code", "cursor", "gemini", "fx", "antigravity", "opencode", "copilot", "rovo"];
    const kindTasks: Array<() => Promise<DiscoveredModel[]>> = [
      () => (kindTargets.codex?.skip ? Promise.resolve([]) : discoverCodex()),
      () => discoverClaude(kindTargets["claude-code"]),
      () => (kindTargets.cursor?.skip ? Promise.resolve([]) : discoverCursor()),
      () => (kindTargets.gemini?.skip ? Promise.resolve([]) : discoverGemini()),
      () => (kindTargets.fx?.skip ? Promise.resolve([]) : discoverFx()),
      () => discoverAntigravity(kindTargets.antigravity),
      () => (kindTargets.opencode?.skip ? Promise.resolve([]) : discoverOpencode()),
      () => discoverCopilot(kindTargets.copilot?.env, kindTargets.copilot?.bin, kindTargets.copilot?.cwd, kindTargets.copilot?.skip),
      discoverRovo,
    ];
    const results = await mapSettledWithConcurrency(kindTasks, DISCOVERY_CONCURRENCY, (run) => run());
    results.forEach((result, i) => {
      if (kindTargets[kinds[i]!]?.skip) return;
      commitDiscovery({ scope: "kind", kind: kinds[i]! }, result.status === "fulfilled" ? result.value : []);
    });

    // Resolve a thunk *here*, inside the enqueued run, not back at the
    // `refreshDiscoveredModels` call site — a caller (e.g. `refreshAllModels`,
    // which passes its `discoveryTargets` function directly) may enumerate a
    // harness list that changes between "this call was enqueued" and "this
    // call actually runs" (a concurrent create/delete while a sweep is
    // queued behind another in-flight run). Resolving late is what keeps a
    // queued sweep from pruning a harness that was created after the sweep
    // was enqueued but before it started running.
    const targetsOpt = opts?.fxHarnesses;
    const targets = typeof targetsOpt === "function" ? await targetsOpt() : targetsOpt;
    if (targets) {
      // Reuse the kind-level result computed just above for any target
      // that's indistinguishable from that probe (no env override, and
      // either no `bin` or a `bin` matching that kind's default resolution)
      // instead of spawning the CLI a second time for what would be an
      // identical probe. Both fx and codex apply now (code-review finding
      // #4) — dispatched by `target.kind` (defaults to `"fx"`).
      const targetResults = await mapSettledWithConcurrency(
        targets,
        DISCOVERY_CONCURRENCY,
        (target) => {
          const kind = target.kind ?? "fx";
          if (isBuiltinLikeTarget(target)) return Promise.resolve(cache.get(kind) ?? []);
          return discoverHarnessKind(kind, target.env, target.bin);
        },
      );
      const seen = new Set<string>();
      targets.forEach((target, i) => {
        const result = targetResults[i]!;
        commitDiscovery(
          { scope: "harness", kind: target.kind ?? "fx", harnessId: target.harnessId },
          result.status === "fulfilled" ? result.value : [],
        );
        seen.add(target.harnessId);
      });
      // Prune any harness that isn't in this call's target list — a deleted
      // harness must not linger forever. A call made with no `opts.fxHarnesses`
      // at all never reaches this branch, so it never touches — let alone
      // prunes — harnessCache.
      for (const harnessId of [...harnessCache.keys()]) {
        if (!seen.has(harnessId)) harnessCache.delete(harnessId);
      }
    }
  } finally {
    ready = true;
  }
}

/**
 * Refreshes the kind-level cache (all five agent kinds, as before) and, when
 * `opts.fxHarnesses` is given, the harness-level fx/codex cache too. Calls
 * are serialized through `enqueue` (see its comment) so two overlapping
 * calls with different `fxHarnesses` target lists can't drop either one's
 * targets.
 *
 * `opts.fxHarnesses` accepts a thunk (`() => HarnessTarget[]`) as well as
 * a plain array — `runRefresh` resolves it only once its turn in the queue
 * actually starts, so a target list built from a live DB read (as
 * `refreshAllModels`'s `discoveryTargets` is) reflects the harness set at
 * *run* time, not at the moment this function was called and possibly left
 * waiting behind another in-flight refresh.
 */
export function refreshDiscoveredModels(opts?: RefreshOptions): Promise<void> {
  return enqueue(() => runRefresh(opts));
}

/**
 * Probes one harness target (fx or codex, per `target.kind`) and updates
 * both the per-harness cache and — when the target is indistinguishable
 * from the kind-level built-in probe — the kind-level cache too. Kind-neutral
 * successor to the fx-only `runRefreshFxHarnessModels` (code-review finding
 * #4); the fx-named `refreshFxHarnessModels` export below simply forwards to
 * this.
 */
async function runRefreshHarnessTarget(target: HarnessTarget): Promise<DiscoveredModel[]> {
  const kind = target.kind ?? "fx";
  const builtinLike = isBuiltinLikeTarget(target);
  let models: DiscoveredModel[];
  try {
    models = builtinLike ? await discoverHarnessKind(kind) : await discoverHarnessKind(kind, target.env, target.bin);
  } catch {
    models = [];
  }
  models = commitDiscovery({ scope: "harness", kind, harnessId: target.harnessId }, models);
  // A target indistinguishable from the built-in kind-level probe (empty
  // env, no distinguishing bin — see `isBuiltinLikeTarget`) drift-corrects
  // the kind-level cache too — otherwise a manual refresh of just the
  // built-in harness would update harnessCache but leave
  // `getDiscoveredModels(kind)` (still read by every non-harness-aware
  // caller) stale until the next full sweep. A target with its own `bin`
  // (a distinct binary/account even with an empty env) must NOT drift-
  // correct the shared kind-level cache — that would blend a harness
  // alias's catalog into the built-in's.
  if (builtinLike) {
    commitDiscovery({ scope: "kind", kind }, models);
  }
  return models;
}

/**
 * Probes exactly one harness (fx or codex, per `target.kind`) — through the
 * same serialized queue as `refreshDiscoveredModels` — and returns its
 * discovered models. Never throws: a probe failure resolves to `[]`, the
 * same contract every other discoverer in this module already follows.
 * Kind-neutral name introduced alongside `HarnessTarget` (code-review
 * finding #4); `refreshFxHarnessModels` below is the pre-codex fx-only name,
 * kept as a thin forwarding export.
 */
export function refreshHarnessTarget(target: HarnessTarget): Promise<DiscoveredModel[]> {
  return enqueue(() => runRefreshHarnessTarget(target));
}

/**
 * Pre-codex name for `refreshHarnessTarget`, kept exported (per code-review
 * finding #4) because it's imported by name elsewhere — e.g.
 * `agent-discovery.test.ts`. Forwards verbatim; `target.kind` still defaults
 * to `"fx"` when omitted, so every existing call site behaves identically.
 * Prefer `refreshHarnessTarget` in new code — it works for both kinds.
 */
export function refreshFxHarnessModels(target: FxHarnessTarget): Promise<DiscoveredModel[]> {
  return refreshHarnessTarget(target);
}

async function runRefreshKind(kind: AgentKind, target?: KindProbeTarget): Promise<void> {
  let models: DiscoveredModel[];
  try {
    switch (kind) {
      case "codex":
        models = await discoverCodex();
        break;
      case "claude-code":
        models = await discoverClaude(target);
        break;
      case "cursor":
        models = await discoverCursor();
        break;
      case "gemini":
        models = await discoverGemini();
        break;
      case "fx":
        models = await discoverFx();
        break;
      case "antigravity":
        models = await discoverAntigravity(target);
        break;
      case "opencode":
        models = await discoverOpencode();
        break;
      case "copilot":
        models = await discoverCopilot(target?.env, target?.bin, target?.cwd, target?.skip);
        break;
      case "rovo":
        models = await discoverRovo();
        break;
    }
  } catch {
    models = [];
  }
  commitDiscovery({ scope: "kind", kind }, models);
}

/**
 * Refreshes exactly one agent kind's kind-level cache — cheaper than the
 * five-kind `refreshDiscoveredModels` sweep when only one harness's
 * availability/config changed (see model-discovery.ts's
 * `refreshHarnessModels`, which routes every non-fx/non-codex harness edit
 * here instead of a full sweep). Runs through the same serialized queue as
 * `refreshDiscoveredModels`/`refreshHarnessTarget` so it can't race a
 * concurrent full sweep or per-harness probe.
 *
 * `kind: "fx"` / `kind: "codex"` only refresh the kind-level entry for that
 * kind (the built-in account's catalog, as exposed by
 * `getDiscoveredModels(kind)` and the byte-compatible `GET /agent-models`
 * endpoint) — neither ever touches a per-harness cache entry. fx's and
 * codex's own harness-scoped catalogs are always refreshed through
 * `refreshHarnessTarget` instead (model-discovery.ts's
 * `refreshHarnessModels` routes every fx or codex harness, built-in or
 * alias, there rather than here), since those two kinds' catalogs vary per
 * harness while every other kind's is shared.
 */
export function refreshKindModels(kind: AgentKind, target?: KindProbeTarget): Promise<void> {
  return enqueue(() => runRefreshKind(kind, target));
}

/**
 * Drops one harness's entry from the per-harness discovered-models cache.
 * No probe, no queue hop — cheap and synchronous. Used when a harness is
 * deleted: there's nothing left to refresh, only stale cache state to clear
 * so it doesn't linger in `getAllHarnessDiscoveredModels()`/
 * `getHarnessDiscoveredModels()` forever (the alternative, a full
 * `refreshDiscoveredModels` sweep just to exercise its own pruning-by-
 * absence logic, would re-probe every other kind and every other fx harness
 * for no reason).
 */
export function pruneHarnessDiscovery(harnessId: string): void {
  harnessCache.delete(harnessId);
}

/**
 * Test seam for `discoverCodex`'s probe budget — `null` restores the 5s
 * default, any other value overrides it. Read fresh at the start of every
 * `discoverCodex` call (`codexProbeTimeoutMs`), so a test can drive the
 * timeout path (code-review finding #2) in well under a second instead of
 * eating the real 5s budget.
 */
function setCodexProbeTimeoutMs(ms: number | null): void {
  codexProbeTimeoutMs = ms ?? DEFAULT_CODEX_PROBE_TIMEOUT_MS;
}

/**
 * Test seam for `discoverOpencode`'s budgets — `null` restores the defaults
 * (8 s whole call, 2 s `--version`). Read fresh at the start of every call,
 * so a test can drive the timeout path in well under a second.
 */
function setOpencodeProbeTimeouts(t: { budgetMs?: number; versionMs?: number } | null): void {
  opencodeDiscoveryBudgetMs = t?.budgetMs ?? DEFAULT_OPENCODE_DISCOVERY_BUDGET_MS;
  opencodeVersionTimeoutMs = t?.versionMs ?? DEFAULT_OPENCODE_VERSION_TIMEOUT_MS;
}

/**
 * Clears both caches, the serialization chain, the `ready` flag, and the
 * codex/opencode probe-timeout overrides. Tests that assert on cache contents or
 * `isDiscoveryReady()` call this first so module-level state from an earlier
 * test in the same file can't leak in — including a `setCodexProbeTimeoutMs`
 * override a prior test forgot to restore.
 */
function resetForTests(): void {
  cache.clear();
  harnessCache.clear();
  settledKeys.clear();
  settleHook = null;
  chain = Promise.resolve();
  ready = false;
  codexProbeTimeoutMs = DEFAULT_CODEX_PROBE_TIMEOUT_MS;
  setOpencodeProbeTimeouts(null);
}

// Exposed for tests that want to feed in synthetic CLI output, drive the
// codex probe-timeout path, and reset module-level state between tests.
export const __testing = {
  parseCodexModelList,
  parseCursorModels,
  parseFxModels,
  parseAntigravityModels,
  parseOpencodeModels,
  parseOpencodeApiModelList,
  parseOpencodeVerboseModels,
  discoverOpencode,
  parseCopilotModels,
  discoverCopilot,
  discoverRovo,
  discoverClaude,
  discoverGemini,
  discoverCursor,
  discoverCodex,
  resetForTests,
  setCodexProbeTimeoutMs,
  setOpencodeProbeTimeouts,
};
