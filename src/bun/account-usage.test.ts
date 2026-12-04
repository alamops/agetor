import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Set AGETOR_DATA_DIR BEFORE importing account-usage.ts (it imports db.ts,
// which opens + migrates on module load).
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-usage-data-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

// Every fixture dir (some hold 11 MB files) is removed when the file ends.
const fixtureDirs: string[] = [];
afterAll(() => {
  for (const d of fixtureDirs) rmSync(d, { recursive: true, force: true });
});

let mod: typeof import("./account-usage.ts");
beforeAll(async () => {
  mod = await import("./account-usage.ts");
});

const TODAY = new Date().toISOString();
const NINE_DAYS_AGO = new Date(Date.now() - 9 * 86_400_000).toISOString();

/** A real-shape assistant JSONL line (verified against live transcripts:
 *  nested `cache_creation` object present alongside the flat token fields). */
function assistantLine(opts: {
  id: string; requestId?: string; ts?: string; model?: string;
  input?: number; output?: number; cacheWrite?: number; cacheRead?: number;
}): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: opts.ts ?? TODAY,
    requestId: opts.requestId ?? "req_1",
    message: {
      id: opts.id,
      role: "assistant",
      model: opts.model ?? "claude-opus-5",
      usage: {
        input_tokens: opts.input ?? 10,
        output_tokens: opts.output ?? 20,
        cache_creation_input_tokens: opts.cacheWrite ?? 5,
        cache_read_input_tokens: opts.cacheRead ?? 100,
        cache_creation: { ephemeral_5m_input_tokens: opts.cacheWrite ?? 5 },
        service_tier: "standard",
      },
    },
  }) + "\n";
}

function makeAccount(): { configDir: string; file: string } {
  const configDir = mkdtempSync(path.join(tmpdir(), "agetor-usage-acct-"));
  fixtureDirs.push(configDir);
  const proj = path.join(configDir, "projects", "-home-u-repo");
  mkdirSync(proj, { recursive: true });
  return { configDir, file: path.join(proj, "session-1.jsonl") };
}

// --- parseUsageLine (pure) -----------------------------------------------------

test("parseUsageLine extracts tokens, model, day, and the dedupe key", () => {
  const parsed = mod.parseUsageLine(assistantLine({ id: "msg_a", requestId: "req_9", ts: "2026-08-14T10:00:00.000Z" }));
  expect(parsed).toEqual({
    key: "msg_a:req_9",
    day: "2026-08-14",
    hour: "2026-08-14T10",
    model: "claude-opus-5",
    inputTokens: 10,
    outputTokens: 20,
    cacheWriteTokens: 5,
    cacheReadTokens: 100,
  });
});

test("parseUsageLine returns null for non-usage lines and blank lines", () => {
  expect(mod.parseUsageLine(JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }))).toBeNull();
  expect(mod.parseUsageLine("")).toBeNull();
  // Usage without a message id can't be deduped — skipped by design.
  expect(mod.parseUsageLine(JSON.stringify({ timestamp: TODAY, message: { usage: { input_tokens: 1 } } }))).toBeNull();
  // No parseable timestamp → no day bucket → skipped rather than invented.
  expect(mod.parseUsageLine(JSON.stringify({ message: { id: "m", usage: { input_tokens: 1 } } }))).toBeNull();
});

test("parseUsageLine flags malformed JSON as an error, not a throw", () => {
  expect(mod.parseUsageLine("{oops")).toEqual({ error: true });
});

// --- scan + rollups --------------------------------------------------------------

test("scan counts usage lines once, skips noise, and reports parse errors", async () => {
  const { configDir, file } = makeAccount();
  writeFileSync(
    file,
    assistantLine({ id: "m1", requestId: "r1" }) +
      JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n" +
      "{malformed\n" +
      // Streaming rewrite of m1: same id+requestId, higher counts — must NOT double-count.
      assistantLine({ id: "m1", requestId: "r1", output: 999 }) +
      assistantLine({ id: "m2", requestId: "r2", input: 7, output: 3 }),
  );
  const result = await mod.scanAccountUsage(configDir);
  expect(result.eventsCounted).toBe(2);
  expect(result.parseErrors).toBe(1);

  const summary = await mod.accountUsageSummary(configDir);
  expect(summary.configDir).toBe(configDir);
  expect(summary.today).toEqual({
    inputTokens: 17,
    outputTokens: 23,
    cacheWriteTokens: 10,
    cacheReadTokens: 200,
    messageCount: 2,
  });
});

test("re-scanning is idempotent (cursor) and a full re-read is idempotent too (usage_seen)", async () => {
  const { configDir, file } = makeAccount();
  writeFileSync(file, assistantLine({ id: "m1" }));
  expect((await mod.scanAccountUsage(configDir)).eventsCounted).toBe(1);
  expect((await mod.scanAccountUsage(configDir)).eventsCounted).toBe(0);
  // Truncate/rewrite: size < offset resets the cursor to 0; recounting the
  // same message is absorbed by the dedupe table.
  writeFileSync(file, assistantLine({ id: "m1" }));
  expect((await mod.scanAccountUsage(configDir)).eventsCounted).toBe(0);
  expect((await mod.accountUsageSummary(configDir)).today.messageCount).toBe(1);
});

test("a partially-flushed line is not consumed until its newline arrives", async () => {
  const { configDir, file } = makeAccount();
  const full = assistantLine({ id: "m1" });
  writeFileSync(file, full.slice(0, 40)); // no trailing newline
  expect((await mod.scanAccountUsage(configDir)).eventsCounted).toBe(0);
  appendFileSync(file, full.slice(40));
  expect((await mod.scanAccountUsage(configDir)).eventsCounted).toBe(1);
});

test("appended lines are picked up incrementally", async () => {
  const { configDir, file } = makeAccount();
  writeFileSync(file, assistantLine({ id: "m1" }));
  await mod.scanAccountUsage(configDir);
  appendFileSync(file, assistantLine({ id: "m2" }));
  expect((await mod.scanAccountUsage(configDir)).eventsCounted).toBe(1);
});

test("rollups survive the raw transcript being deleted (retention)", async () => {
  const { configDir, file } = makeAccount();
  writeFileSync(file, assistantLine({ id: "m1", input: 42 }));
  await mod.scanAccountUsage(configDir);
  rmSync(file);
  const summary = await mod.accountUsageSummary(configDir);
  expect(summary.today.inputTokens).toBe(42);
});

test("time windows: an old event lands in neither today nor last7d; per-day rows keep it", async () => {
  const { configDir, file } = makeAccount();
  writeFileSync(
    file,
    assistantLine({ id: "old", ts: NINE_DAYS_AGO, input: 1000, model: "claude-sonnet-5" }) +
      assistantLine({ id: "new", input: 1 }),
  );
  await mod.scanAccountUsage(configDir);
  const summary = await mod.accountUsageSummary(configDir);
  expect(summary.today.inputTokens).toBe(1);
  expect(summary.last7d.inputTokens).toBe(1);
  const days = await mod.accountUsageDays(configDir, 30);
  expect(days.some((d) => d.model === "claude-sonnet-5" && d.inputTokens === 1000)).toBe(true);
});

test("unknown model ids aggregate under 'unknown' instead of being dropped", async () => {
  const { configDir, file } = makeAccount();
  const line = JSON.parse(assistantLine({ id: "m1" }));
  delete line.message.model;
  writeFileSync(file, JSON.stringify(line) + "\n");
  await mod.scanAccountUsage(configDir);
  expect((await mod.accountUsageDays(configDir)).some((d) => d.model === "unknown")).toBe(true);
});

test("subdirectories (subagent transcripts) are included in the scan", async () => {
  const { configDir } = makeAccount();
  const sub = path.join(configDir, "projects", "-home-u-repo", "session-1", "subagents");
  mkdirSync(sub, { recursive: true });
  writeFileSync(path.join(sub, "agent-1.jsonl"), assistantLine({ id: "sub1" }));
  expect((await mod.scanAccountUsage(configDir)).eventsCounted).toBe(1);
});

test("a missing projects dir is a clean no-op", async () => {
  const configDir = mkdtempSync(path.join(tmpdir(), "agetor-usage-empty-"));
  fixtureDirs.push(configDir);
  const result = await mod.scanAccountUsage(configDir);
  expect(result).toEqual({ filesScanned: 0, eventsCounted: 0, parseErrors: 0, budgetExhausted: false });
});

test("the byte budget truncates a pass and the next pass resumes from the cursor", async () => {
  const { configDir, file } = makeAccount();
  const lineA = assistantLine({ id: "b1" });
  const lineB = assistantLine({ id: "b2" });
  writeFileSync(file, lineA + lineB);
  // Budget covers line A but cuts into line B: only A is counted, the pass
  // reports exhaustion, and the cursor stops at A's newline.
  const first = await mod.scanAccountUsage(configDir, lineA.length + 10);
  expect(first.eventsCounted).toBe(1);
  expect(first.budgetExhausted).toBe(true);
  // Unbudgeted follow-up picks up line B exactly once.
  const second = await mod.scanAccountUsage(configDir);
  expect(second.eventsCounted).toBe(1);
  expect(second.budgetExhausted).toBe(false);
  expect((await mod.scanAccountUsage(configDir)).eventsCounted).toBe(0);
  expect((await mod.accountUsageSummary(configDir)).today.messageCount).toBe(2);
});

test("a transcript larger than one 8 MB read is folded in fully, exactly once, across several reads", async () => {
  const { configDir, file } = makeAccount();
  // ~11 MB of distinct usage lines: more than one MAX_READ_BYTES slice, so a
  // line straddles the slice boundary and must be carried, not split or lost.
  const lines: string[] = [];
  let bytes = 0;
  for (let i = 0; bytes < 11 * 1024 * 1024; i++) {
    const line = assistantLine({ id: `big-${i}`, requestId: `req-${i}`, input: 1, output: 2, cacheWrite: 3, cacheRead: 4 });
    lines.push(line);
    bytes += line.length;
  }
  writeFileSync(file, lines.join(""));
  const first = await mod.scanAccountUsage(configDir);
  expect(first.parseErrors).toBe(0);
  expect(first.budgetExhausted).toBe(false);
  expect(first.eventsCounted).toBe(lines.length);
  const summary = await mod.accountUsageSummary(configDir);
  expect(summary.today.messageCount).toBe(lines.length);
  expect(summary.today.inputTokens).toBe(lines.length);
  expect(summary.today.cacheReadTokens).toBe(lines.length * 4);
  // Nothing is re-counted by a second pass or by a forced full re-read.
  expect((await mod.scanAccountUsage(configDir)).eventsCounted).toBe(0);
});

test("a budget smaller than a big file resumes across passes without gaps or double counts", async () => {
  const { configDir, file } = makeAccount();
  const lines = Array.from({ length: 200 }, (_, i) => assistantLine({ id: `bud-${i}`, requestId: `r-${i}` }));
  writeFileSync(file, lines.join(""));
  const budget = Math.floor(lines.join("").length / 3);
  let counted = 0;
  for (let pass = 0; pass < 10; pass++) {
    const r = await mod.scanAccountUsage(configDir, budget);
    counted += r.eventsCounted;
    if (!r.budgetExhausted) break;
  }
  expect(counted).toBe(200);
});

test("a line larger than the pass budget is skipped once, persisted across passes, and later files are still scanned", async () => {
  const { configDir, file } = makeAccount();
  const budget = 64 * 1024;
  const before = [assistantLine({ id: "ov-a" }), assistantLine({ id: "ov-b" })];
  const after = Array.from({ length: 5 }, (_, i) => assistantLine({ id: `ov-after-${i}` }));
  // One 300 KB line with no structure, several budgets long.
  const huge = "x".repeat(300 * 1024) + "\n";
  writeFileSync(file, before.join("") + huge + after.join(""));
  const second = path.join(path.dirname(file), "session-2.jsonl");
  writeFileSync(second, assistantLine({ id: "ov-second" }));

  let counted = 0;
  let parseErrors = 0;
  let passes = 0;
  for (; passes < 60; passes++) {
    const r = await mod.scanAccountUsage(configDir, budget);
    counted += r.eventsCounted;
    parseErrors += r.parseErrors;
    if (!r.budgetExhausted) break;
  }
  expect(passes).toBeLessThan(60);
  // 2 before + 5 after + the second file; the oversized line is one error.
  expect(counted).toBe(8);
  expect(parseErrors).toBe(1);
  // Converged: nothing is re-read or re-counted.
  expect(await mod.scanAccountUsage(configDir, budget)).toMatchObject({ eventsCounted: 0, parseErrors: 0 });
});

test("a projects/ folder swapped for a symlink is never listed", async () => {
  const configDir = mkdtempSync(path.join(tmpdir(), "agetor-usage-acct-"));
  const elsewhere = mkdtempSync(path.join(tmpdir(), "agetor-usage-target-"));
  fixtureDirs.push(configDir, elsewhere);
  const proj = path.join(elsewhere, "-home-u-repo");
  mkdirSync(proj, { recursive: true });
  writeFileSync(path.join(proj, "session-1.jsonl"), assistantLine({ id: "linked-m1" }));
  symlinkSync(elsewhere, path.join(configDir, "projects"));
  expect(await mod.scanAccountUsage(configDir)).toMatchObject({ filesScanned: 0, eventsCounted: 0 });
});

// --- hourly rollup (migration 102) ----------------------------------------------

test("utcHourOf buckets an ISO timestamp by its UTC hour, normalising offsets", () => {
  expect(mod.utcHourOf("2026-08-14T10:59:59.999Z")).toBe("2026-08-14T10");
  expect(mod.utcHourOf("2026-08-14T23:30:00+02:00")).toBe("2026-08-14T21");
});

test("a scan fills the hourly rollup once per response, and a rewound cursor (the 102 backfill) adds hours without recounting days", async () => {
  const { configDir, file } = makeAccount();
  const hourTs = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const hour = mod.utcHourOf(hourTs);
  writeFileSync(file, assistantLine({ id: "h1", ts: hourTs, input: 7, output: 3 }) + assistantLine({ id: "h2", ts: hourTs, input: 1, output: 1 }));
  await mod.scanAccountUsage(configDir);
  const mine = async () => {
    const { op } = await import("./db-async.ts");
    const rows = (await op("usage.hoursSince", [hour])) as { hour: string; inputTokens: number; messageCount: number }[];
    return rows.find((r) => r.hour === hour);
  };
  // Other tests' accounts share the db, so compare this account's delta.
  const before = await mine();
  expect(before?.messageCount).toBeGreaterThanOrEqual(2);
  // Rescan from offset 0 (what migration 102 does to recent files): nothing new.
  const { op } = await import("./db-async.ts");
  await op("usage.putCursor", [file, configDir, 0, 0, 0]);
  await mod.scanAccountUsage(configDir);
  const after = await mine();
  expect(after?.messageCount).toBe(before?.messageCount);
  expect(after?.inputTokens).toBe(before?.inputTokens);
  const heat = await mod.usageHeatmap(7);
  expect(heat.hours.some((h) => h.hour === hour)).toBe(true);
  expect(heat.accounts).toBeGreaterThanOrEqual(1);
});
