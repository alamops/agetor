// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Task } from "../shared/types.ts";

// db.ts opens its sqlite connection at module-load time, and orchestrator.ts
// (transitively, via claude-tmux.ts / codex-tmux.ts / …) imports db.ts. Set
// AGETOR_DATA_DIR before any of that loads — same pattern as
// orchestrator.test.ts / agents.test.ts — and drive claude through the fake
// in-process driver rather than a real tmux + CLI so `createTask`/`startTask`
// never touch the filesystem outside this mkdtemp dir.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-local-setting-test-"));
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
process.env.AGETOR_TMUX_BIN = "/bin/echo";
process.env.AGETOR_CLAUDE_ARGS = "";

const { claudeModelIdFromArg } = await import("./agents.ts");
const {
  parseClaudeLocalSetting,
  describeLocalSettingSync,
  describeUnrepresentableLocalSetting,
  claudeModelIdFromDisplayName,
} = await import("./claude-local-setting.ts");
const { createTask, applyClaudeLocalSetting, __handlePasteWithheldForTest } = await import("./orchestrator.ts");
const { tasks, runs } = await import("./db.ts");
const { hasSessionState } = await import("./claude-tmux.ts");
const { DEFAULT_MODEL, AGENT_OPTIONS } = await import("../shared/types.ts");

// ---------------------------------------------------------------------------
// claudeModelIdFromArg (src/bun/agents.ts)
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromArg resolves CLAUDE_MODEL_FLAG values back to their agetor ids", () => {
  expect(claudeModelIdFromArg("claude-opus-5")).toBe("opus-5");
  expect(claudeModelIdFromArg("claude-sonnet-4-6")).toBe("sonnet-4.6");
  expect(claudeModelIdFromArg("claude-haiku-4-5")).toBe("haiku-4.5");
  expect(claudeModelIdFromArg("claude-haiku-5-5")).toBe("haiku-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromArg resolves the Fable 5.1 / Mythos 5.1 CLAUDE_MODEL_FLAG values back to their agetor ids", () => {
  expect(claudeModelIdFromArg("claude-fable-5-1")).toBe("fable-5.1");
  expect(claudeModelIdFromArg("claude-mythos-5-1")).toBe("mythos-5.1");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromArg resolves the Fable 5.2 / Mythos 5.2 CLAUDE_MODEL_FLAG values back to their agetor ids", () => {
  expect(claudeModelIdFromArg("claude-fable-5-2")).toBe("fable-5.2");
  expect(claudeModelIdFromArg("claude-mythos-5-2")).toBe("mythos-5.2");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromArg resolves the Opus 5.5 CLAUDE_MODEL_FLAG value back to its agetor id", () => {
  expect(claudeModelIdFromArg("claude-opus-5-5")).toBe("opus-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromArg resolves the Sonnet 5.5 CLAUDE_MODEL_FLAG value back to its agetor id", () => {
  expect(claudeModelIdFromArg("claude-sonnet-5-5")).toBe("sonnet-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromArg derives the friendly id of a raw claude-* id the table never listed (the rule), dated ids included", () => {
  expect(claudeModelIdFromArg("claude-opus-6")).toBe("opus-6");
  expect(claudeModelIdFromArg("claude-haiku-4-5-20251001")).toBe("haiku-4.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromArg passes a raw claude-* id the rule cannot shape through verbatim", () => {
  expect(claudeModelIdFromArg("claude-3-5-sonnet-20241022")).toBe("claude-3-5-sonnet-20241022");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromArg returns null for claude's own aliases and the empty string", () => {
  // "sonnet" / "opus" / "default" map many-to-one onto a model family and
  // can't be inverted losslessly from the arg alone (see the doc comment on
  // claudeModelIdFromArg) — callers must fall back to the stdout display
  // name instead (claudeModelIdFromDisplayName / parseClaudeLocalSetting).
  expect(claudeModelIdFromArg("sonnet")).toBeNull();
  expect(claudeModelIdFromArg("opus")).toBeNull();
  expect(claudeModelIdFromArg("default")).toBeNull();
  expect(claudeModelIdFromArg("")).toBeNull();
});

// ---------------------------------------------------------------------------
// parseClaudeLocalSetting — model (src/bun/claude-local-setting.ts)
// ---------------------------------------------------------------------------

// 2.1.246-era fixture: on claude 2.1.284 the `sonnet` alias resolves to Sonnet
// 5.5, but the parser follows the stdout display name, not the alias, so the
// "Sonnet 5" stdout below still (correctly) reads as sonnet-5.
test.skipIf(AGETOR_WINDOWS_SKIP)("model: an arg-less stdout display name resolves via AGENT_OPTIONS labels (ANSI bold stripped)", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "sonnet",
    stdout: "Set model to \x1b[1mSonnet 5\x1b[22m and saved as your default for new sessions",
    viaMirror: false,
  });
  // args="sonnet" doesn't resolve via claudeModelIdFromArg (it's an alias,
  // not a CLAUDE_MODEL_FLAG value), so this exercises the stdout fallback.
  expect(result).toEqual({ kind: "model", id: "sonnet-5" });
});

// 2.1.246-era fixture: on claude 2.1.280 the `opus` alias resolves to Opus 5.5,
// but the parser follows the stdout display name, not the alias, so the
// "Opus 5" stdout below still (correctly) reads as opus-5.
test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'opus' arg + ANSI-wrapped stdout display name resolves to opus-5", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "opus",
    stdout: "Set model to \x1b[1mOpus 5\x1b[22m and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "opus-5" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: qualifiers like '(1M context)' and '(default)' are stripped before label matching", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Opus 5 (1M context) (default) and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "opus-5" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: an arg matching CLAUDE_MODEL_FLAG wins over the stdout display name", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "claude-opus-4-8",
    stdout: "Set model to Opus 4.8 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "opus-4.8" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: only the FIRST LINE of stdout is matched against 'Set model to …'", () => {
  // `.` doesn't match `\n`, so matching the full multi-line stdout against
  // `/^Set model to (.+?)(?: and saved\b|$)/` would fail to capture anything
  // once a second line (a note, a caveat) follows the "Set model to" line —
  // this pins the fix (splitting on "\n" first) rather than the bug.
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Opus 5\nNote: this session was already using a compatible context window",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "opus-5" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Kept model as …' is a real outcome, not a no-op — it's synced like any other", () => {
  // This is the drift-correction case: e.g. the Task Details dropdown wrote
  // a new model onto the task row, claude popped "Switch model?", and the
  // user answered "No, go back" — claude's own record of what it actually
  // kept must win, not the row's already-written (and now wrong) value.
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Kept model as Opus 4.8",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "opus-4.8", kept: true });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: a display name absent from AGENT_OPTIONS resolves to 'unrepresentable', not null", () => {
  // "Opus 6" isn't a curated AGENT_OPTIONS["claude-code"].models[].label
  // (today's list tops out at Opus 5.5) and doesn't start with "claude-", so
  // claudeModelIdFromDisplayName has nothing to match against. This is a
  // REAL value claude landed on that agetor simply can't store — it must be
  // surfaced (kind: "unrepresentable"), not silently dropped as if nothing
  // happened.
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Opus 6 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "unrepresentable", setting: "model", raw: "Opus 6" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: a raw claude-<id> stdout display name resolves by the id rule, and one the rule cannot shape passes through verbatim", () => {
  const rule = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to claude-opus-6 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(rule).toEqual({ kind: "model", id: "opus-6" });
  const verbatim = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to claude-3-5-sonnet-20241022 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(verbatim).toEqual({ kind: "model", id: "claude-3-5-sonnet-20241022" });
});

// --- dynamic model catalog: names and efforts only the CLI knows ---

test.skipIf(AGETOR_WINDOWS_SKIP)("model: a display name the CLI itself reports resolves to its agetor id (longest word-boundary match), curated labels first", async () => {
  const discovery = await import("./agent-discovery.ts");
  discovery.__testing.resetForTests();
  discovery.seedDiscoveryCache({ scope: "kind", kind: "claude-code" }, [
    { id: "opus-6", label: "Opus 6" },
    { id: "opus-6.1", label: "Opus 6.1 Preview" },
  ]);
  try {
    const set = (name: string) =>
      parseClaudeLocalSetting({ setting: "model", args: "", stdout: `Set model to ${name} and saved as your default for new sessions`, viaMirror: false });
    expect(set("Opus 6")).toEqual({ kind: "model", id: "opus-6" });
    expect(set("Opus 6.1 Preview (1M context)")).toEqual({ kind: "model", id: "opus-6.1" });
    expect(set("Opus 5.5")).toEqual({ kind: "model", id: "opus-5.5" });
    expect(set("Opus 7")).toEqual({ kind: "unrepresentable", setting: "model", raw: "Opus 7" });
  } finally {
    discovery.__testing.resetForTests();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("effort: a level the CLI lists for some model is accepted when it passes the charset; others stay unrepresentable", async () => {
  const discovery = await import("./agent-discovery.ts");
  const effort = (level: string) =>
    parseClaudeLocalSetting({ setting: "effort", args: "", stdout: `Set effort level to ${level}: something`, viaMirror: false });
  discovery.__testing.resetForTests();
  expect(effort("turbo")).toEqual({ kind: "unrepresentable", setting: "effort", raw: "turbo" });
  discovery.seedDiscoveryCache({ scope: "kind", kind: "claude-code" }, [{ id: "opus-6", efforts: ["low", "turbo"] }]);
  try {
    expect(effort("turbo")).toEqual({ kind: "effort", id: "turbo" });
    expect(effort("ultracode")).toEqual({ kind: "unrepresentable", setting: "effort", raw: "ultracode" });
  } finally {
    discovery.__testing.resetForTests();
  }
});

// ---------------------------------------------------------------------------
// parseClaudeLocalSetting — Fable 5.1 / Mythos 5.1 (commit 6429d9e). Mirrors
// the opus-5/sonnet-5 "Set model to"/"Kept model as" cases above.
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Set model to Fable 5.1' resolves to fable-5.1", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Fable 5.1 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "fable-5.1" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Set model to Fable 5.1' with appended qualifiers still resolves to fable-5.1", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Fable 5.1 (1M context) and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "fable-5.1" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Set model to Mythos 5.1' resolves to mythos-5.1", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Mythos 5.1 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "mythos-5.1" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Kept model as Fable 5.1' parses as the kept/no-change outcome with id fable-5.1", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Kept model as Fable 5.1",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "fable-5.1", kept: true });
});

// ---------------------------------------------------------------------------
// parseClaudeLocalSetting — Fable 5.2 / Mythos 5.2
// (docs/plans/add-fable-5-2.md). Mirrors the Fable 5.1 / Mythos 5.1 cases
// above: claude 2.1.321 made claude-fable-5-2 its default Fable model.
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Set model to Fable 5.2' resolves to fable-5.2", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Fable 5.2 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "fable-5.2" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Set model to Fable 5.2' with appended qualifiers still resolves to fable-5.2", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Fable 5.2 (1M context) and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "fable-5.2" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Set model to Mythos 5.2' resolves to mythos-5.2", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Mythos 5.2 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "mythos-5.2" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Kept model as Fable 5.2' parses as the kept/no-change outcome with id fable-5.2", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Kept model as Fable 5.2",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "fable-5.2", kept: true });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: the 5.2 rows do not steal the 5.1 / 5 display names — 'Fable 5.1' and 'Fable 5' still resolve to themselves", () => {
  // Guards the prefix matcher against rounding 5.1 / 5 up to 5.2 (or 5.1
  // down to 5). Same word-boundary rule the 5.1 label needed.
  for (const [stdout, id] of [
    ["Set model to Fable 5.1 and saved as your default for new sessions", "fable-5.1"],
    ["Set model to Fable 5 and saved as your default for new sessions", "fable-5"],
    ["Kept model as Fable 5.1", "fable-5.1"],
    ["Kept model as Fable 5", "fable-5"],
  ] as const) {
    const result = parseClaudeLocalSetting({ setting: "model", args: "", stdout, viaMirror: false });
    expect(result, stdout).toEqual({ kind: "model", id, ...(stdout.startsWith("Kept") ? { kept: true } : {}) });
  }
});

// ---------------------------------------------------------------------------
// parseClaudeLocalSetting — Opus 5.5 (docs/plans/add-claude-opus-5-5.md).
// Mirrors the Fable 5.1 "Set model to"/"Kept model as" cases above: claude
// 2.1.280 makes claude-opus-5-5 the default Opus model, so opus-5.5 now owns
// the "Opus" row the same way fable-5.1 owns the "Fable" row.
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Set model to Opus 5.5' resolves to opus-5.5", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Opus 5.5 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "opus-5.5" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Set model to Opus 5.5' with appended qualifiers still resolves to opus-5.5", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Opus 5.5 (1M context) and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "opus-5.5" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Kept model as Opus 5.5' parses as the kept/no-change outcome with id opus-5.5", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Kept model as Opus 5.5",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "opus-5.5", kept: true });
});

// ---------------------------------------------------------------------------
// parseClaudeLocalSetting — Sonnet 5.5 (docs/plans/add-claude-sonnet-5-5.md).
// Mirrors the Opus 5.5 "Set model to"/"Kept model as" cases above: claude
// 2.1.284 makes claude-sonnet-5-5 the default Sonnet model, so sonnet-5.5 now
// owns the "Sonnet" row the same way opus-5.5 owns the "Opus" row.
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Set model to Sonnet 5.5' resolves to sonnet-5.5", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Sonnet 5.5 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "sonnet-5.5" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Set model to Sonnet 5.5' with appended qualifiers still resolves to sonnet-5.5", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Sonnet 5.5 (1M context) and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "sonnet-5.5" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Kept model as Sonnet 5.5' parses as the kept/no-change outcome with id sonnet-5.5", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Kept model as Sonnet 5.5",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "sonnet-5.5", kept: true });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Set model to Haiku 5.5' resolves to haiku-5.5", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Haiku 5.5 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "haiku-5.5" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Kept model as Haiku 5.5' parses as the kept/no-change outcome with id haiku-5.5", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Kept model as Haiku 5.5",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "haiku-5.5", kept: true });
});

// ---------------------------------------------------------------------------
// claudeModelIdFromDisplayName — word boundary after the label (finding #4,
// docs/plans/model-effort-local-command-turns.md §10 re-review): a bare
// `startsWith` would let a longer real model name that merely shares a
// shorter label's leading characters resolve to the WRONG (shorter) model —
// "Opus 5.1" reading as "opus-5", "Haiku 4.5.1" reading as "haiku-4.5". The
// match must be either the whole (trimmed, qualifier-stripped) string or the
// label followed by a space.
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Opus 5.1' does not word-boundary-match the 'Opus 5' label — null", () => {
  expect(
    claudeModelIdFromDisplayName("Opus 5.1 (1M context) and saved as your default for new sessions"),
  ).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Haiku 4.5.1' does not word-boundary-match the 'Haiku 4.5' label — null", () => {
  expect(claudeModelIdFromDisplayName("Haiku 4.5.1")).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Opus 5 and saved …' matches via the space word boundary", () => {
  expect(claudeModelIdFromDisplayName("Opus 5 and saved as your default for new sessions")).toBe("opus-5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Sonnet 5 for this session only' matches via the space word boundary", () => {
  expect(claudeModelIdFromDisplayName("Sonnet 5 for this session only")).toBe("sonnet-5");
});

// ---------------------------------------------------------------------------
// claudeModelIdFromDisplayName — Fable 5.1 / Mythos 5.1 (commit 6429d9e):
// the same word-boundary guard now has to keep the NEW "Fable 5.1" label from
// conflating with the EXISTING "Fable 5" label in both directions — a longer
// real name must not fall back to the shorter superseded label, and the
// shorter real name must not spuriously match the longer one either.
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Fable 5.1' resolves to fable-5.1", () => {
  expect(claudeModelIdFromDisplayName("Fable 5.1")).toBe("fable-5.1");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Mythos 5.1' resolves to mythos-5.1", () => {
  expect(claudeModelIdFromDisplayName("Mythos 5.1")).toBe("mythos-5.1");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Fable 5.1 (1M context)' strips the qualifier and resolves to fable-5.1", () => {
  expect(claudeModelIdFromDisplayName("Fable 5.1 (1M context)")).toBe("fable-5.1");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Fable 5' still resolves to fable-5, not fable-5.1", () => {
  // Word-boundary guard, forward direction: "fable 5" must match the "Fable
  // 5" label exactly, not get pulled onto the newer "Fable 5.1" label just
  // because it shares a leading prefix.
  expect(claudeModelIdFromDisplayName("Fable 5")).toBe("fable-5");
  expect(claudeModelIdFromDisplayName("Fable 5 and saved as your default for new sessions")).toBe("fable-5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Fable 5.1' does not word-boundary-match the 'Fable 5' label", () => {
  // Word-boundary guard, reverse direction (the actual regression this
  // guard exists for): "fable 5.1" does not start with "fable 5 " (the
  // character after the shared "fable 5" prefix is "." not " "), so it must
  // fall through to the "Fable 5.1" label instead of mismatching onto the
  // shorter, superseded "Fable 5" label.
  expect(claudeModelIdFromDisplayName("Fable 5.1")).not.toBe("fable-5");
  expect(claudeModelIdFromDisplayName("Fable 5.1 and saved as your default for new sessions")).toBe("fable-5.1");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Fable 5.2' resolves to fable-5.2", () => {
  expect(claudeModelIdFromDisplayName("Fable 5.2")).toBe("fable-5.2");
  expect(claudeModelIdFromDisplayName("Fable 5.2 and saved as your default for new sessions")).toBe("fable-5.2");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Fable 5.2 (1M context)' strips the qualifier and resolves to fable-5.2", () => {
  expect(claudeModelIdFromDisplayName("Fable 5.2 (1M context)")).toBe("fable-5.2");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Mythos 5.2' resolves to mythos-5.2", () => {
  expect(claudeModelIdFromDisplayName("Mythos 5.2")).toBe("mythos-5.2");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 5.2 never conflates with the 5.1 / 5 labels in either direction", () => {
  // The label set now has three Fable rows and three Mythos rows; the
  // longest-label word-boundary rule must keep every point release distinct.
  expect(claudeModelIdFromDisplayName("Fable 5.2")).not.toBe("fable-5.1");
  expect(claudeModelIdFromDisplayName("Fable 5.2")).not.toBe("fable-5");
  expect(claudeModelIdFromDisplayName("Fable 5.1")).not.toBe("fable-5.2");
  expect(claudeModelIdFromDisplayName("Fable 5")).not.toBe("fable-5.2");
  expect(claudeModelIdFromDisplayName("Mythos 5.2")).not.toBe("mythos-5.1");
  expect(claudeModelIdFromDisplayName("Mythos 5.1")).not.toBe("mythos-5.2");
  expect(claudeModelIdFromDisplayName("Mythos 5")).not.toBe("mythos-5.2");
});

// ---------------------------------------------------------------------------
// claudeModelIdFromDisplayName — Opus 5.5 (docs/plans/add-claude-opus-5-5.md):
// the same word-boundary guard now has to keep the NEW "Opus 5.5" label from
// conflating with the EXISTING "Opus 5" label in both directions.
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Opus 5.5' resolves to opus-5.5", () => {
  expect(claudeModelIdFromDisplayName("Opus 5.5")).toBe("opus-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Opus 5.5 (1M context)' strips the qualifier and resolves to opus-5.5", () => {
  expect(claudeModelIdFromDisplayName("Opus 5.5 (1M context)")).toBe("opus-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Opus 5.5 and saved …' matches via the space word boundary and resolves to opus-5.5", () => {
  expect(claudeModelIdFromDisplayName("Opus 5.5 and saved as your default for new sessions")).toBe("opus-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Opus 5 and saved …' still resolves to opus-5, not opus-5.5", () => {
  // Word-boundary guard, forward direction: "opus 5" must match the "Opus 5"
  // label exactly, not get pulled onto the newer "Opus 5.5" label just
  // because it shares a leading prefix.
  expect(claudeModelIdFromDisplayName("Opus 5")).toBe("opus-5");
  expect(claudeModelIdFromDisplayName("Opus 5 and saved as your default for new sessions")).toBe("opus-5");
});

// ---------------------------------------------------------------------------
// claudeModelIdFromDisplayName — Sonnet 5.5 (docs/plans/add-claude-sonnet-5-5.md):
// the same word-boundary guard has to keep the NEW "Sonnet 5.5" label from
// conflating with the EXISTING "Sonnet 5" label in both directions.
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Sonnet 5.5' resolves to sonnet-5.5", () => {
  expect(claudeModelIdFromDisplayName("Sonnet 5.5")).toBe("sonnet-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Sonnet 5.5 (1M context)' strips the qualifier and resolves to sonnet-5.5", () => {
  expect(claudeModelIdFromDisplayName("Sonnet 5.5 (1M context)")).toBe("sonnet-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Sonnet 5.5 and saved …' matches via the space word boundary and resolves to sonnet-5.5", () => {
  expect(claudeModelIdFromDisplayName("Sonnet 5.5 and saved as your default for new sessions")).toBe("sonnet-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Haiku 5.5' resolves to haiku-5.5", () => {
  expect(claudeModelIdFromDisplayName("Haiku 5.5")).toBe("haiku-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Haiku 5.5 (1M context)' strips the qualifier and resolves to haiku-5.5", () => {
  expect(claudeModelIdFromDisplayName("Haiku 5.5 (1M context)")).toBe("haiku-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Haiku 5.5 and saved …' matches via the space word boundary and resolves to haiku-5.5", () => {
  expect(claudeModelIdFromDisplayName("Haiku 5.5 and saved as your default for new sessions")).toBe("haiku-5.5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("claudeModelIdFromDisplayName: 'Sonnet 5 and saved …' still resolves to sonnet-5, not sonnet-5.5", () => {
  // Word-boundary guard, forward direction: "sonnet 5" must match the "Sonnet 5"
  // label exactly, not get pulled onto the newer "Sonnet 5.5" label just
  // because it shares a leading prefix.
  expect(claudeModelIdFromDisplayName("Sonnet 5")).toBe("sonnet-5");
  expect(claudeModelIdFromDisplayName("Sonnet 5 and saved as your default for new sessions")).toBe("sonnet-5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Opus 5.1 (1M context) and saved …' resolves to 'unrepresentable' with a qualifier-stripped raw of 'Opus 5.1'", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Opus 5.1 (1M context) and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "unrepresentable", setting: "model", raw: "Opus 5.1" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Haiku 4.5.1' (no qualifiers, no 'and saved' suffix) resolves to 'unrepresentable' with the raw name untouched", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Haiku 4.5.1",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "unrepresentable", setting: "model", raw: "Haiku 4.5.1" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Kept model as Opus 6 (1M context)' strips the qualifier from 'raw' the same way the 'Set model to' branch does", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Kept model as Opus 6 (1M context)",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "unrepresentable", setting: "model", raw: "Opus 6" });
});

// ---------------------------------------------------------------------------
// parseClaudeLocalSetting — model, outcome-first (args is never consulted
// before a real "Set model to" / "Kept model as" outcome is confirmed)
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Cancelled' resolves to null even with a raw claude-* arg", () => {
  // Verified bug this fixes: today's args-first fast path resolves a raw
  // claude-* arg via claudeModelIdFromArg BEFORE ever checking whether
  // stdout confirms a change happened — so a declined "Switch model?"
  // confirm ("Cancelled") would still write the typed arg's id.
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "claude-opus-4-7",
    stdout: "Cancelled",
    viaMirror: false,
  });
  expect(result).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: a confirmed 'Set model to' outcome resolves via the matching claude-* arg", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "claude-opus-4-7",
    stdout: "Set model to Opus 4.7 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "opus-4.7" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: 'Kept model as' is still checked first — args is never consulted for that branch", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "claude-opus-5",
    stdout: "Kept model as Opus 4.8",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "opus-4.8", kept: true });
});

// ---------------------------------------------------------------------------
// parseClaudeLocalSetting — model, session-only `/model` suffix (the
// picker's `s` key omits "and saved as your default for new sessions"; exact
// wording unconfirmed, so matching is prefix-based against AGENT_OPTIONS
// labels rather than suffix-based)
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("model: a session-only suffix with no 'and saved' clause still resolves via label-prefix match", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Sonnet 5 for this session",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "sonnet-5" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: a session-only suffix AND a parenthesized qualifier both resolve via the longest label prefix", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Opus 5 (1M context) for this session only",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "model", id: "opus-5" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("model: an unrecognized name with the known 'and saved' suffix still reports a clean 'raw' (unrepresentable)", () => {
  const result = parseClaudeLocalSetting({
    setting: "model",
    args: "",
    stdout: "Set model to Opus 6 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "unrepresentable", setting: "model", raw: "Opus 6" });
});

// ---------------------------------------------------------------------------
// parseClaudeLocalSetting — effort (outcome-first)
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("effort: stdout governs even when args is differently-cased — 'HIGH' arg + 'high' stdout resolves to 'high'", () => {
  // Verified bug this fixes: today's args-first, args-uppercase-untouched
  // logic returns null here because `CLAUDE_EFFORT_IDS.has("HIGH")` is
  // false (the set only holds lowercase ids) — even though claude's own
  // stdout plainly reports a valid, supported change.
  const result = parseClaudeLocalSetting({
    setting: "effort",
    args: "HIGH",
    stdout: "Set effort level to high (saved as your default for new sessions): …",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "effort", id: "high" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("effort: a declined confirm ('Cancelled') resolves to null even though args carries the typed value", () => {
  // Verified bug this fixes: today's "args wins" behavior would write
  // `low` here even though the stdout says the change never happened
  // (e.g. the user answered "No, go back" on "Change effort level?").
  const result = parseClaudeLocalSetting({ setting: "effort", args: "low", stdout: "Cancelled", viaMirror: false });
  expect(result).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("effort: parses 'Set effort level to <id>' from stdout when args is empty", () => {
  const result = parseClaudeLocalSetting({
    setting: "effort",
    args: "",
    stdout: "Set effort level to xhigh (saved as your default for new sessions): …",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "effort", id: "xhigh" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("effort: 'ultracode' (a slider label claude offers but agetor doesn't track) resolves to 'unrepresentable'", () => {
  const result = parseClaudeLocalSetting({
    setting: "effort",
    args: "",
    stdout: "Set effort level to ultracode (saved as your default for new sessions): …",
    viaMirror: false,
  });
  expect(result).toEqual({ kind: "unrepresentable", setting: "effort", raw: "ultracode" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("effort: 'Cancelled' (Esc out of the slider) resolves to null", () => {
  const result = parseClaudeLocalSetting({ setting: "effort", args: "", stdout: "Cancelled", viaMirror: false });
  expect(result).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("effort: garbage stdout resolves to null EVEN WITH a valid arg — outcome-first, not args-first", () => {
  // Was "effort: a non-empty arg wins over unparsable stdout" (expected
  // `{ effort: "medium" }`). Behavior changed on purpose: `args` reflects
  // what was TYPED, not what claude landed on, and unparsable stdout can't
  // confirm any change happened (this is the same class of bug as the
  // declined-confirm case above — the guard now bails on stdout FIRST,
  // regardless of args).
  const result = parseClaudeLocalSetting({ setting: "effort", args: "medium", stdout: "garbage", viaMirror: false });
  expect(result).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("effort: an arg that isn't a claude id (minimal — Cursor/Codex-only) also resolves to null via garbage stdout", () => {
  const result = parseClaudeLocalSetting({ setting: "effort", args: "minimal", stdout: "garbage", viaMirror: false });
  expect(result).toBeNull();
});

// ---------------------------------------------------------------------------
// describeLocalSettingSync / describeUnrepresentableLocalSetting
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("describeLocalSettingSync formats the model breadcrumb", () => {
  expect(describeLocalSettingSync({ kind: "model", id: "opus-5" })).toBe("model synced from claude: opus-5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("describeLocalSettingSync formats the effort breadcrumb", () => {
  expect(describeLocalSettingSync({ kind: "effort", id: "high" })).toBe("effort synced from claude: high");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("describeUnrepresentableLocalSetting formats the 'can't store' breadcrumb, current value shown as-is", () => {
  expect(
    describeUnrepresentableLocalSetting({ kind: "unrepresentable", setting: "effort", raw: "ultracode" }, "xhigh"),
  ).toBe(`claude is now on "ultracode", which agetor can't store — task effort left as xhigh`);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("describeUnrepresentableLocalSetting shows 'unset' when the current value is null", () => {
  expect(
    describeUnrepresentableLocalSetting({ kind: "unrepresentable", setting: "model", raw: "Opus 6" }, null),
  ).toBe(`claude is now on "Opus 6", which agetor can't store — task model left as unset`);
});

// ---------------------------------------------------------------------------
// applyClaudeLocalSetting (src/bun/orchestrator.ts) — real temp db, isolation:
// "none" so no worktree/branch is ever created (see CLAUDE.md's worktree
// isolation warning).
// ---------------------------------------------------------------------------

async function makeClaudeTask(model: string, effort: string | null) {
  const created = await createTask({
    title: `local-setting sync ${crypto.randomUUID()}`,
    prompt: "noop",
    agent: "claude-code",
    workdir: process.cwd(),
    isolation: "none",
    model,
    effort,
  });
  if ("error" in created) throw new Error(created.error);
  return created.task;
}

/** Like `makeClaudeTask`, but also inserts a run row so `applyClaudeLocalSetting`
 *  has somewhere to attach its status breadcrumb — `runs.listForTask`
 *  otherwise comes back empty and `latestStatus` below finds nothing. */
async function makeClaudeTaskWithRun(model: string, effort: string | null) {
  const task = await makeClaudeTask(model, effort);
  runs.insert({
    id: crypto.randomUUID(),
    taskId: task.id,
    agent: "claude-code",
    status: "running",
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    tmuxSession: null,
    claudeSessionId: null,
    codexSessionId: null,
    cursorSessionId: null,
    geminiSessionId: null,
    fxSessionId: null,
  });
  return task;
}

function latestStatus(taskId: string): string[] {
  const task = tasks.get(taskId);
  if (!task) return [];
  const run = runs.listForTask(taskId)[0];
  if (!run) return [];
  return runs.events(run.id).filter((e) => e.stream === "status").map((e) => e.data);
}

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting syncs task.model from a typed alias and advances updatedAt", async () => {
  const task = await makeClaudeTask("opus-4.8", "xhigh");
  // Give Date.now() room to tick so "updatedAt advanced" is unambiguous.
  await new Promise((r) => setTimeout(r, 5));

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "sonnet",
    stdout: "Set model to Sonnet 5 and saved as your default for new sessions",
    viaMirror: false,
  });

  expect(changed).toBe(true);
  const after = tasks.get(task.id);
  expect(after?.model).toBe("sonnet-5");
  // sonnet-5 supports xhigh, so the effort is left untouched.
  expect(after?.effort).toBe("xhigh");
  expect(after?.updatedAt).toBeGreaterThan(task.updatedAt);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting is a no-op when the parsed model already matches the row", async () => {
  const task = await makeClaudeTask("sonnet-5", "xhigh");

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "sonnet",
    stdout: "Set model to Sonnet 5 and saved as your default for new sessions",
    viaMirror: false,
  });

  expect(changed).toBe(false);
  const after = tasks.get(task.id);
  expect(after?.model).toBe("sonnet-5");
  expect(after?.updatedAt).toBe(task.updatedAt); // no tasks.update call at all on the unchanged path
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting does not flip an already-equivalent model id reported via its claude arg", async () => {
  // NOTE: today's CLAUDE_MODEL_FLAG table is injective (no two agetor ids
  // map to the same claude flag), so the `toClaudeModelArg(next) ===
  // toClaudeModelArg(current)` half of the "unchanged" check in
  // applyClaudeLocalSetting is currently unreachable in practice — this case
  // is caught by the plain `next.model === task.model` branch instead. If a
  // future CLAUDE_MODEL_FLAG entry ever maps two agetor ids to one flag, the
  // alias check is what pins "the row keeps its original id" rather than
  // flipping to whichever id happened to round-trip through the flag.
  const task = await makeClaudeTask("opus-5", "xhigh");
  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "claude-opus-5",
    stdout: "Set model to Opus 5 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(changed).toBe(false);
  expect(tasks.get(task.id)?.model).toBe("opus-5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting 'Kept model as' corrects a row that already drifted to a different value", async () => {
  // Simulates: the dropdown mirror already wrote "sonnet-5.5" onto the row
  // (the PATCH that triggered `reconcileTaskSession`'s /model mirror), but
  // the user answered "No, go back" on claude's "Switch model?" confirm —
  // so the live session actually kept "Opus 4.8". The row must be corrected
  // back to what claude actually kept, not left pointing at what was asked
  // for.
  const task = await makeClaudeTaskWithRun("sonnet-5.5", "xhigh");
  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "",
    stdout: "Kept model as Opus 4.8",
    // agetor's own dropdown mirror is what provoked this "Switch model?" —
    // that's the ONLY condition under which a `kept: true` outcome is
    // allowed to correct the row (see the gate in `applyClaudeLocalSetting`).
    viaMirror: true,
  });
  expect(changed).toBe(true);
  expect(tasks.get(task.id)?.model).toBe("opus-4.8");
  expect(latestStatus(task.id).some((d) => d === "model synced from claude: opus-4.8")).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting 'Kept model as' with viaMirror: false leaves a drifted row alone and breadcrumbs the split", async () => {
  // Mirror image of the test above: no agetor-driven mirror provoked this
  // "Switch model?" — the user opened a bare `/model` themselves and pressed
  // Esc. Claude restates the live session's model ("Sonnet 5"), which
  // disagrees with the row's deliberately-chosen "opus-4.8" (typically a
  // model the installed picker can't even select) — that choice must survive
  // untouched, and the split is explained via `describeKeptModelNotSynced`.
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");
  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "",
    stdout: "Kept model as Sonnet 5",
    viaMirror: false,
  });
  expect(changed).toBe(false);
  expect(tasks.get(task.id)?.model).toBe("opus-4.8");
  expect(
    latestStatus(task.id).some(
      (d) => d === "claude kept sonnet-5 for this session — the task's model opus-4.8 still applies on the next run",
    ),
  ).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting 'Kept model as' with viaMirror: false is a silent no-op when it already agrees with the row", async () => {
  // Same bare `/model` + Esc scenario, but this time claude restates a model
  // that already matches the row — the `unchanged` early return fires before
  // the `viaMirror` gate is ever reached, so there is nothing to explain and
  // no breadcrumb should be emitted (a status line on every ordinary
  // open-and-dismiss would be pure noise).
  const task = await makeClaudeTaskWithRun("sonnet-5", "xhigh");
  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "",
    stdout: "Kept model as Sonnet 5",
    viaMirror: false,
  });
  expect(changed).toBe(false);
  expect(tasks.get(task.id)?.model).toBe("sonnet-5");
  expect(latestStatus(task.id)).toHaveLength(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting 'Set model to' with viaMirror: false still syncs — the gate only applies to 'Kept model as'", async () => {
  // Contrast with the two tests above: `info.viaMirror` only gates a `kept:
  // true` outcome. A real "Set model to" change (`kept` absent) is an
  // unconditional sync regardless of who or what provoked it — the user
  // could have typed `/model sonnet` directly in the terminal, with no
  // agetor mirror involved at all, and the row must still follow it.
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");
  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "",
    stdout: "Set model to Sonnet 5 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(changed).toBe(true);
  expect(tasks.get(task.id)?.model).toBe("sonnet-5");
  expect(latestStatus(task.id).some((d) => d === "model synced from claude: sonnet-5")).toBe(true);
});

// ---------------------------------------------------------------------------
// applyClaudeLocalSetting — null-model pinning: a task whose `model` column
// has never been explicitly set runs on DEFAULT_MODEL["claude-code"], so a
// bare `/model` + Esc ("Kept model as <the default>") must not pin an
// explicit id onto a row that never asked for one.
// ---------------------------------------------------------------------------

// `createTask` itself always materializes `input.model ?? DEFAULT_MODEL[kind]`
// onto a new row (see `createTask`'s `const model = input.model ?? …`), so a
// genuinely-null `model` column can't be produced through the public
// create path — it's a shape that predates migration 015 (default
// model/effort seeding) or comes from a direct DB write. Force it via
// `tasks.update` directly, same as a pre-migration row would read today.
async function makeNullModelClaudeTask(): Promise<Task> {
  const task = await makeClaudeTask(DEFAULT_MODEL["claude-code"], null);
  const updated = tasks.update(task.id, { model: null });
  if (!updated) throw new Error("tasks.update returned null");
  return updated;
}

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting: 'Kept model as <default>' on a null-model task is a no-op — the row stays null", async () => {
  const task = await makeNullModelClaudeTask();
  expect(task.model).toBeNull();

  const defaultLabel = AGENT_OPTIONS["claude-code"].models.find(
    (m) => m.id === DEFAULT_MODEL["claude-code"],
  )!.label;

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "",
    stdout: `Kept model as ${defaultLabel}`,
    viaMirror: false,
  });

  expect(changed).toBe(false);
  expect(tasks.get(task.id)?.model).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting: a genuine model change on a null-model task still pins the explicit id", async () => {
  const task = await makeNullModelClaudeTask();

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "",
    stdout: "Set model to Sonnet 5 and saved as your default for new sessions",
    viaMirror: false,
  });

  expect(changed).toBe(true);
  expect(tasks.get(task.id)?.model).toBe("sonnet-5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting syncs task.effort; an unsupported claude id and a cancel are no-ops", async () => {
  const task = await makeClaudeTaskWithRun("opus-4.8", "medium");

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "effort",
    args: "high",
    stdout: "Set effort level to high (saved as your default for new sessions): …",
    viaMirror: false,
  });
  expect(changed).toBe(true);
  expect(tasks.get(task.id)?.effort).toBe("high");

  const afterUnrepresentable = await applyClaudeLocalSetting(task.id, {
    setting: "effort",
    args: "",
    stdout: "Set effort level to ultracode (saved as your default for new sessions): …",
    viaMirror: false,
  });
  expect(afterUnrepresentable).toBe(false);
  expect(tasks.get(task.id)?.effort).toBe("high"); // untouched
  expect(
    latestStatus(task.id).some((d) => d === `claude is now on "ultracode", which agetor can't store — task effort left as high`),
  ).toBe(true);

  const afterCancel = await applyClaudeLocalSetting(task.id, {
    setting: "effort",
    args: "",
    stdout: "Cancelled",
    viaMirror: false,
  });
  expect(afterCancel).toBe(false);
  expect(tasks.get(task.id)?.effort).toBe("high"); // untouched
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting rejects an effort claude reports that isn't supported on the task's model", async () => {
  // sonnet-4.6 supports max/high/medium/low but NOT xhigh (MODEL_EFFORT_SUPPORT).
  // "xhigh" is a perfectly representable agetor id (unlike "ultracode"), but
  // this specific (model, effort) pair is one the RunPanel picker would
  // never allow — applyClaudeLocalSetting must reject it the same way
  // instead of silently widening the row past what the UI permits.
  const task = await makeClaudeTaskWithRun("sonnet-4.6", "medium");

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "effort",
    args: "",
    stdout: "Set effort level to xhigh (saved as your default for new sessions): …",
    viaMirror: false,
  });

  expect(changed).toBe(false);
  expect(tasks.get(task.id)?.effort).toBe("medium"); // untouched
  expect(
    latestStatus(task.id).some((d) => d === `effort "xhigh" isn't supported on sonnet-4.6 in agetor — left as medium`),
  ).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting adjusts an unsupported effort in the SAME update when the model sync causes it", async () => {
  // sonnet-5 supports xhigh; sonnet-4.6 does not (MODEL_EFFORT_SUPPORT).
  // Switching FROM a model that supports the saved effort TO one that
  // doesn't must land the effort fallback in the same tasks.update rather
  // than leaving an impossible (model, effort) pair on the row.
  const task = await makeClaudeTaskWithRun("sonnet-5", "xhigh");

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "",
    stdout: "Set model to Sonnet 4.6 and saved as your default for new sessions",
    viaMirror: false,
  });

  expect(changed).toBe(true);
  const after = tasks.get(task.id);
  expect(after?.model).toBe("sonnet-4.6");
  // DEFAULT_EFFORT["claude-code"] is "high", which sonnet-4.6 supports —
  // mirrors RunPanel's own effort-fallback effect exactly.
  expect(after?.effort).toBe("high");
  expect(
    latestStatus(task.id).some((d) => d === "model synced from claude: sonnet-4.6; effort adjusted to high for the next run (not supported on sonnet-4.6)"),
  ).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting clears the effort in the SAME update when the new model accepts none at all", async () => {
  // haiku-4.5 has an EMPTY MODEL_EFFORT_SUPPORT entry — no effort id is
  // valid for it, so the fallback is null (cleared), not a substitute id.
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "",
    stdout: "Set model to Haiku 4.5 and saved as your default for new sessions",
    viaMirror: false,
  });

  expect(changed).toBe(true);
  const after = tasks.get(task.id);
  expect(after?.model).toBe("haiku-4.5");
  expect(after?.effort).toBeNull();
  expect(
    latestStatus(task.id).some((d) => d === "model synced from claude: haiku-4.5; effort cleared for the next run (not supported on haiku-4.5)"),
  ).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting: an unrepresentable model (unknown display name) is false + breadcrumb, row untouched", async () => {
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "",
    stdout: "Set model to Opus 6 and saved as your default for new sessions",
    viaMirror: false,
  });

  expect(changed).toBe(false);
  const after = tasks.get(task.id);
  expect(after?.model).toBe("opus-4.8");
  expect(after?.effort).toBe("xhigh");
  expect(
    latestStatus(task.id).some((d) => d === `claude is now on "Opus 6", which agetor can't store — task model left as opus-4.8`),
  ).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting no-ops for a non-claude-code task and leaves the row untouched", async () => {
  const created = await createTask({
    title: `codex task ${crypto.randomUUID()}`,
    prompt: "noop",
    agent: "codex",
    workdir: process.cwd(),
    isolation: "none",
    model: "gpt-6.1-terra",
    effort: "medium",
  });
  if ("error" in created) throw new Error(created.error);
  const task = created.task;

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "sonnet",
    stdout: "Set model to Sonnet 5 and saved as your default for new sessions",
    viaMirror: false,
  });

  expect(changed).toBe(false);
  const after = tasks.get(task.id);
  expect(after?.model).toBe("gpt-6.1-terra");
  expect(after?.effort).toBe("medium");
  expect(after?.updatedAt).toBe(task.updatedAt);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting returns false for an unknown task id", async () => {
  const changed = await applyClaudeLocalSetting("no-such-task-id", {
    setting: "model",
    args: "sonnet",
    stdout: "Set model to Sonnet 5 and saved as your default for new sessions",
    viaMirror: false,
  });
  expect(changed).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting appends a 'synced from claude' status breadcrumb to the task's most recent run", async () => {
  const task = await makeClaudeTask("opus-4.8", "xhigh");

  // Insert a run row directly via the `runs` module rather than starting a
  // real turn — applyClaudeLocalSetting only needs `runs.listForTask` to
  // find a row to attach the breadcrumb to; it never spawns anything.
  const run = runs.insert({
    id: crypto.randomUUID(),
    taskId: task.id,
    agent: "claude-code",
    status: "running",
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    tmuxSession: null,
    claudeSessionId: null,
    codexSessionId: null,
    cursorSessionId: null,
    geminiSessionId: null,
    fxSessionId: null,
  });

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "sonnet",
    stdout: "Set model to Sonnet 5 and saved as your default for new sessions",
    viaMirror: false,
  });

  expect(changed).toBe(true);
  const events = runs.events(run.id);
  const statusEvents = events.filter((e) => e.stream === "status");
  expect(statusEvents.some((e) => e.data === "model synced from claude: sonnet-5")).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting still returns true and updates the row (without throwing) when the task has no run row", async () => {
  const task = await makeClaudeTask("opus-4.8", "xhigh");
  expect(runs.listForTask(task.id)).toHaveLength(0);

  const changed = await applyClaudeLocalSetting(task.id, {
    setting: "model",
    args: "sonnet",
    stdout: "Set model to Sonnet 5 and saved as your default for new sessions",
    viaMirror: false,
  });

  expect(changed).toBe(true);
  expect(tasks.get(task.id)?.model).toBe("sonnet-5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("applyClaudeLocalSetting never re-mirrors the change back into a live claude session", async () => {
  // Per the plan (docs/plans/model-effort-local-command-turns.md §10):
  // applyClaudeLocalSetting is the mirror image of reconcileTaskSession's
  // /model and /effort branch — that path pushes an agetor-side dropdown
  // change INTO a live tmux session via sendSlashCommand; this path pulls a
  // session-side change back ONTO the task row and must never call
  // sendSlashCommand / cycleToMode / reconcileTaskSession itself (that would
  // pop a spurious second "Switch model?"/"Change effort level?" confirm off
  // the very update being recorded). reconcileTaskSession is called from
  // exactly one place in this codebase: the PATCH /tasks/:id route
  // (server.ts), after the DB row is updated — never from
  // applyClaudeLocalSetting.
  //
  // applyClaudeLocalSetting is a plain function that only calls
  // tasks.get/tasks.update/runs.listForTask/runs.appendEvent/emit — reading
  // its body confirms there is no tmux call site to spy on. As a runtime
  // regression guard: no in-memory SessionState exists for this task (we
  // never started a real session), so if a future edit accidentally routed
  // through sendSlashCommand/cycleToMode it would either no-op (both bail
  // out immediately when `sessions.get(taskId)` is undefined) or throw —
  // either way hasSessionState must stay false and the call must not throw.
  const task = await makeClaudeTask("opus-4.8", "xhigh");
  expect(hasSessionState(task.id)).toBe(false);

  // Resolves (a rejection would fail the test here).
  await applyClaudeLocalSetting(task.id, {
    setting: "effort",
    args: "high",
    stdout: "Set effort level to high (saved as your default for new sessions): …",
    viaMirror: false,
  });

  expect(hasSessionState(task.id)).toBe(false);
});

// ---------------------------------------------------------------------------
// handlePasteWithheld (src/bun/orchestrator.ts) — exercised via
// __handlePasteWithheldForTest against a real temp-db task, per the T7 paste
// guard's phase-aware withhold handling (docs/plans/model-effort-local-
// command-turns.md §10).
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("handlePasteWithheld: 'pre-paste' re-stashes the text into the backlog with a status breadcrumb", async () => {
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");
  const run = runs.listForTask(task.id)[0]!;

  await __handlePasteWithheldForTest(task.id, run.id, "hello claude", {
    ok: false,
    op: "modal-guard",
    phase: "pre-paste",
    stderr: "",
  });

  const after = tasks.get(task.id);
  expect(after?.backlog).toHaveLength(1);
  expect(after?.backlog[0]?.text).toBe("hello claude");
  expect(
    latestStatus(task.id).some(
      (d) => d === "message saved to your backlog — claude is waiting on a prompt; answer it and send the message from the tray",
    ),
  ).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("handlePasteWithheld: two 'pre-paste' withholds with identical text dedupe to a single backlog item", async () => {
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");
  const run = runs.listForTask(task.id)[0]!;

  await __handlePasteWithheldForTest(task.id, run.id, "same text", {
    ok: false,
    op: "modal-guard",
    phase: "pre-paste",
    stderr: "",
  });
  await __handlePasteWithheldForTest(task.id, run.id, "same text", {
    ok: false,
    op: "modal-guard",
    phase: "pre-paste",
    stderr: "",
  });

  const after = tasks.get(task.id);
  expect(after?.backlog).toHaveLength(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("handlePasteWithheld: 'pre-enter' IS re-stashed too — the composer-clear flow wipes the leftover text before the next send", async () => {
  // Wave 2 change (finding #3, §10 re-review): the driver's composer-clear
  // flow now actively CLEARS a stranded pre-enter paste with "Escape Escape"
  // before the session's NEXT paste — so leaving this un-stashed here would
  // mean it's silently wiped with no record once that clear runs. Same
  // re-stash + dedupe as every other phase now, with its own status wording
  // that tells the user their input box will be cleared (not "answer the
  // prompt", which is "pre-paste"'s wording, and which no longer applies here
  // since the text already reached claude's composer, not a blocking modal).
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");
  const run = runs.listForTask(task.id)[0]!;

  await __handlePasteWithheldForTest(task.id, run.id, "hello claude", {
    ok: false,
    op: "modal-guard",
    phase: "pre-enter",
    stderr: "",
  });

  const after = tasks.get(task.id);
  expect(after?.backlog).toHaveLength(1);
  expect(after?.backlog[0]?.text).toBe("hello claude");
  expect(
    latestStatus(task.id).some(
      (d) =>
        d ===
        "paste withheld: claude opened a prompt before your message was sent — it's saved to your backlog (claude's input box will be cleared before your next send); resend from the tray",
    ),
  ).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("handlePasteWithheld: two 'pre-enter' withholds with identical text dedupe to a single backlog item", async () => {
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");
  const run = runs.listForTask(task.id)[0]!;

  await __handlePasteWithheldForTest(task.id, run.id, "same text", {
    ok: false,
    op: "modal-guard",
    phase: "pre-enter",
    stderr: "",
  });
  await __handlePasteWithheldForTest(task.id, run.id, "same text", {
    ok: false,
    op: "modal-guard",
    phase: "pre-enter",
    stderr: "",
  });

  const after = tasks.get(task.id);
  expect(after?.backlog).toHaveLength(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("handlePasteWithheld: a genuine tmux subprocess failure (op !== 'modal-guard', no phase) re-stashes with the driver's own stderr, not the modal wording", async () => {
  // finding #5, §10 re-review: load-buffer/paste-buffer/send-keys exiting
  // non-zero is a REAL tmux failure, not a modal withhold — it must be
  // checked BEFORE the phase-based branches, and its wording must not claim
  // "claude is waiting on a prompt" (that's the pre-paste/no-phase modal
  // wording) since no modal was ever involved. The status line prefers the
  // driver's own descriptive `outcome.stderr` (e.g. a dropped-op message)
  // over the generic fallback — see `handlePasteWithheld`'s doc.
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");
  const run = runs.listForTask(task.id)[0]!;

  await __handlePasteWithheldForTest(task.id, run.id, "hello claude", {
    ok: false,
    op: "send-keys",
    stderr: "no server running on socket",
  });

  const after = tasks.get(task.id);
  expect(after?.backlog).toHaveLength(1);
  expect(after?.backlog[0]?.text).toBe("hello claude");
  expect(
    latestStatus(task.id).some(
      (d) => d === "message saved to your backlog — no server running on socket; resend from the tray",
    ),
  ).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("handlePasteWithheld: tmux-failure outcomes with 'load-buffer' or 'paste-buffer' ops also thread the driver's stderr through", async () => {
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");
  const run = runs.listForTask(task.id)[0]!;

  await __handlePasteWithheldForTest(task.id, run.id, "load-buffer failure", {
    ok: false,
    op: "load-buffer",
    stderr: "boom",
  });
  await __handlePasteWithheldForTest(task.id, run.id, "paste-buffer failure", {
    ok: false,
    op: "paste-buffer",
    stderr: "boom",
  });

  const statuses = latestStatus(task.id);
  expect(
    statuses.filter((d) => d === "message saved to your backlog — boom; resend from the tray").length,
  ).toBe(2);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("handlePasteWithheld: a tmux-failure outcome with an EMPTY stderr falls back to the generic wording", async () => {
  // `outcome.stderr || "the paste to claude's session failed"` — an empty
  // string is falsy, so the generic fallback phrase is what actually reaches
  // the status line when the driver has nothing descriptive to report.
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");
  const run = runs.listForTask(task.id)[0]!;

  await __handlePasteWithheldForTest(task.id, run.id, "hello claude", {
    ok: false,
    op: "send-keys",
    stderr: "",
  });

  const after = tasks.get(task.id);
  expect(after?.backlog).toHaveLength(1);
  expect(
    latestStatus(task.id).some(
      (d) => d === "message saved to your backlog — the paste to claude's session failed; resend from the tray",
    ),
  ).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("handlePasteWithheld: 'composer-dirty' re-stashes the NEW text with its own status wording", async () => {
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");
  const run = runs.listForTask(task.id)[0]!;

  await __handlePasteWithheldForTest(task.id, run.id, "second message", {
    ok: false,
    op: "modal-guard",
    phase: "composer-dirty",
    stderr: "",
  });

  const after = tasks.get(task.id);
  expect(after?.backlog).toHaveLength(1);
  expect(after?.backlog[0]?.text).toBe("second message");
  expect(
    latestStatus(task.id).some(
      (d) => d === "paste withheld: claude's input box still holds an earlier message — saved this one to your backlog; resend from the tray once claude is idle",
    ),
  ).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("handlePasteWithheld: an archived task is never re-stashed", async () => {
  const task = await makeClaudeTaskWithRun("opus-4.8", "xhigh");
  const run = runs.listForTask(task.id)[0]!;
  tasks.update(task.id, { archivedAt: Date.now() });

  await __handlePasteWithheldForTest(task.id, run.id, "hello claude", {
    ok: false,
    op: "modal-guard",
    phase: "pre-paste",
    stderr: "",
  });

  const after = tasks.get(task.id);
  expect(after?.backlog).toHaveLength(0);
});
