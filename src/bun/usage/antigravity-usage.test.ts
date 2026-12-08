// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness } from "../../shared/types.ts";

// Top-level, before any db.ts-touching import: the reader reaches db-async
// through the status module it takes the CLI version from.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-agy-usage-"));

let usage: typeof import("./antigravity-usage.ts");
let dataDir: string;
let prevApiToken: string | undefined;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  usage = await import("./antigravity-usage.ts");
  ({ dataDir } = await import("../db-path.ts"));
  // So the "never reaches a child" assertion below has something to leak.
  prevApiToken = process.env.AGETOR_API_TOKEN;
  process.env.AGETOR_API_TOKEN = "synthetic-master-token";
});

if (!AGETOR_WINDOWS_SKIP) afterEach(() => usage.__testing.reset());

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  if (prevApiToken === undefined) delete process.env.AGETOR_API_TOKEN;
  else process.env.AGETOR_API_TOKEN = prevApiToken;
});

/** The `agy usage --json` reply shape agy 1.5.22 sends, with synthetic values. */
const REPLY = {
  conversation_id: "",
  status: "SUCCESS",
  response: "text copy of the groups",
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", name: "Weekly Limit Remaining", description: "…", window: "weekly", remaining_fraction: 0.75, reset_time: "2031-01-08T10:00:00Z" },
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0, reset_time: "2031-01-01T15:00:00Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
            { id: "3p-monthly", name: "Monthly Limit Remaining", window: "monthly", remaining_fraction: 0.5 },
          ],
        },
      ],
    },
  },
};

interface Stub {
  harness: Harness;
  dir: string;
  /** Every argv the stub was run with, one string per spawn. */
  calls(): string[];
  read(name: string): string;
}

let stubs = 0;

/** A harness whose `bin` is a shell script: `version` is its `--version` body,
 *  `body` its `usage` body (default: print `reply`). */
function plantStub(opts: { version?: string; body?: string; reply?: unknown } = {}): Stub {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-usage-stub-"));
  const home = path.join(dir, "home");
  const reply = opts.reply === undefined ? REPLY : opts.reply;
  writeFileSync(path.join(dir, "reply"), typeof reply === "string" ? reply : JSON.stringify(reply));
  const bin = path.join(dir, "agy");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `echo "$*" >> '${dir}/calls'`,
      `if [ "$1" = "--version" ]; then`,
      opts.version ?? "echo 1.5.22",
      "exit 0",
      "fi",
      `echo "$HOME" > '${dir}/home.txt'`,
      `pwd -P > '${dir}/cwd.txt'`,
      `echo "\${AGETOR_API_TOKEN-unset}" > '${dir}/token.txt'`,
      opts.body ?? `cat '${dir}/reply'`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  stubs += 1;
  const harness: Harness = {
    id: `agy-usage-${stubs}`,
    kind: "antigravity",
    label: "agy",
    home,
    bin,
    env: {},
    isBuiltin: false,
    enabled: true,
  };
  return {
    harness,
    dir,
    calls: () => (existsSync(path.join(dir, "calls")) ? readFileSync(path.join(dir, "calls"), "utf8").split("\n").filter(Boolean) : []),
    read: (name) => readFileSync(path.join(dir, name), "utf8").trim(),
  };
}

test.skipIf(AGETOR_WINDOWS_SKIP)("1.5.22: `usage --json` runs with the harness HOME from the data dir, without the API token, and each bucket is a meter", async () => {
  const stub = plantStub();
  const quota = await usage.fetchAntigravityQuota(stub.harness);

  expect(stub.calls()).toEqual(["--version", "usage --json"]);
  expect(stub.read("home.txt")).toBe(stub.harness.home!);
  expect(stub.read("cwd.txt")).toBe(realpathSync(dataDir));
  expect(stub.read("token.txt")).toBe("unset");

  expect(quota).toMatchObject({
    harnessId: stub.harness.id,
    kind: "antigravity",
    status: "ok",
    reason: null,
    planType: null,
    source: "api",
  });
  expect(quota.meters).toEqual([
    { id: "gemini-weekly", label: "Weekly", scope: "Gemini Models", usedPercent: 25, resetsAtMs: Date.parse("2031-01-08T10:00:00Z") },
    { id: "gemini-5h", label: "Session (5h)", scope: "Gemini Models", usedPercent: 100, resetsAtMs: Date.parse("2031-01-01T15:00:00Z") },
    // The epoch means "no reset".
    { id: "3p-weekly", label: "Weekly", scope: "Claude and GPT models", usedPercent: 0, resetsAtMs: null },
    // An unknown window falls back to agy's name, without "Remaining".
    { id: "3p-monthly", label: "Monthly Limit", scope: "Claude and GPT models", usedPercent: 50, resetsAtMs: null },
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("below 1.5.22: unavailable with the update reason, and `usage` is never spawned", async () => {
  const stub = plantStub({ version: "echo 1.5.21" });
  const quota = await usage.fetchAntigravityQuota(stub.harness);
  expect(quota.status).toBe("unavailable");
  expect(quota.reason).toBe("Update agy to 1.5.22 or newer to see usage.");
  expect(quota.meters).toEqual([]);
  expect(stub.calls()).toEqual(["--version"]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("an unknown version is probed once through the status cache and never guessed", async () => {
  for (const version of ["exit 1", "echo not-a-version"]) {
    const stub = plantStub({ version });
    const quota = await usage.fetchAntigravityQuota(stub.harness);
    expect(quota.status).toBe("error");
    expect(quota.reason).toBe("Couldn't read the agy version.");
    expect(stub.calls()).toEqual(["--version"]);
  }
  // A version that was read is cached: the next read spawns `usage` only.
  const stub = plantStub();
  await usage.fetchAntigravityQuota(stub.harness);
  await usage.fetchAntigravityQuota(stub.harness);
  expect(stub.calls()).toEqual(["--version", "usage --json", "usage --json"]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a binary that cannot be found or run resolves to an error, never a throw", async () => {
  const missing = plantStub();
  const gone = await usage.fetchAntigravityQuota({ ...missing.harness, id: "agy-usage-gone", bin: path.join(missing.dir, "nope") });
  expect(gone.status).toBe("error");
  expect(gone.reason).toBe("Couldn't read the agy version.");

  const noExec = path.join(missing.dir, "not-executable");
  writeFileSync(noExec, "#!/bin/sh\n", { mode: 0o644 });
  const refused = await usage.fetchAntigravityQuota({ ...missing.harness, id: "agy-usage-noexec", bin: noExec });
  expect(refused.status).toBe("error");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a non-zero exit is an error with a fixed reason: no stderr, and no partial stdout", async () => {
  const stub = plantStub({
    body: `echo '${JSON.stringify(REPLY)}'; echo 'Error: someone@example.invalid is signed out' >&2; exit 1`,
  });
  const quota = await usage.fetchAntigravityQuota(stub.harness);
  expect(quota.status).toBe("error");
  expect(quota.reason).toBe("`agy usage` failed. Check that agy is signed in.");
  expect(quota.meters).toEqual([]);
  expect(JSON.stringify(quota)).not.toContain("example.invalid");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a reply of any other shape is an error", async () => {
  const replies: unknown[] = [
    "Please visit https://example.invalid to continue",
    "",
    "null",
    { status: "SUCCESS" },
    { status: "ERROR", command: REPLY.command },
    { status: "SUCCESS", command: { data: { groups: "none" } } },
    // Buckets, none of them readable.
    { status: "SUCCESS", command: { data: { groups: [{ name: "G", buckets: [{ id: "a" }, { remaining_fraction: 1 }, 7] }] } } },
  ];
  for (const reply of replies) {
    const stub = plantStub({ reply });
    const quota = await usage.fetchAntigravityQuota(stub.harness);
    expect({ reply, status: quota.status, reason: quota.reason }).toEqual({
      reply,
      status: "error",
      reason: "`agy usage` returned a reply that couldn't be read.",
    });
  }
  // Seven child processes in one test: longer than the default under load.
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("no buckets at all is unavailable; one unreadable bucket among good ones is left out", async () => {
  const none = plantStub({ reply: { status: "SUCCESS", command: { data: { groups: [] } } } });
  const empty = await usage.fetchAntigravityQuota(none.harness);
  expect(empty.status).toBe("unavailable");
  expect(empty.reason).toBe("agy reported no usage limits for this account.");

  const mixed = plantStub({
    reply: {
      status: "SUCCESS",
      command: { data: { groups: [{ buckets: [{ id: "no-fraction" }, { id: "ok", remaining_fraction: 0.5 }, { id: "ok", remaining_fraction: 0 }] }] } },
    },
  });
  const quota = await usage.fetchAntigravityQuota(mixed.harness);
  expect(quota.status).toBe("ok");
  expect(quota.meters).toEqual([{ id: "ok", label: "ok", usedPercent: 50, resetsAtMs: null }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a hung `usage` is killed at the budget and reported as an error", async () => {
  // `exec`, so the recorded pid is the process that hangs.
  const stub = plantStub({ body: `echo $$ > "$(dirname "$0")/pid"; exec sleep 30` });
  usage.__testing.setTimeoutMs(1_000);
  const started = Date.now();
  const quota = await usage.fetchAntigravityQuota(stub.harness);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(quota.status).toBe("error");
  expect(quota.reason).toBe("`agy usage` failed. Check that agy is signed in.");
  const pid = Number(stub.read("pid"));
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow();
}, 20_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a grandchild holding stdout open does not outlast the budget", async () => {
  const stub = plantStub({ body: `sleep 30 & echo $! > "$(dirname "$0")/grandchild"; exit 0` });
  usage.__testing.setTimeoutMs(1_000);
  try {
    const started = Date.now();
    const quota = await usage.fetchAntigravityQuota(stub.harness);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(quota.status).toBe("error");
    // The budget kills the whole group, not just the direct child.
    const grandchild = Number(stub.read("grandchild"));
    expect(grandchild).toBeGreaterThan(0);
    const deadline = Date.now() + 5_000;
    const alive = () => {
      try { process.kill(grandchild, 0); return true; } catch { return false; }
    };
    while (alive() && Date.now() < deadline) await Bun.sleep(20);
    expect(alive()).toBe(false);
  } finally {
    try { process.kill(Number(stub.read("grandchild"))); } catch { /* already gone */ }
  }
}, 20_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a reply past 256 KB is an error even when it parses", async () => {
  const stub = plantStub({ reply: { ...REPLY, response: "x".repeat(300 * 1024) } });
  const quota = await usage.fetchAntigravityQuota(stub.harness);
  expect(quota.status).toBe("error");
  expect(quota.meters).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("reads that overlap share one child", async () => {
  const stub = plantStub({ body: `sleep 0.3; cat "$(dirname "$0")/reply"` });
  const [a, b] = await Promise.all([
    usage.fetchAntigravityQuota(stub.harness),
    usage.fetchAntigravityQuota(stub.harness),
  ]);
  expect(a.status).toBe("ok");
  expect(b).toBe(a);
  expect(stub.calls().filter((c) => c === "usage --json")).toHaveLength(1);
  // Once it settled, the next read is a new one.
  await usage.fetchAntigravityQuota(stub.harness);
  expect(stub.calls().filter((c) => c === "usage --json")).toHaveLength(2);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteAntigravityTier: the plan name reaches that harness's snapshots, including failed reads", async () => {
  const stub = plantStub();
  const other = plantStub();
  usage.noteAntigravityTier(stub.harness.id, "Google AI\u0007 Pro");
  expect((await usage.fetchAntigravityQuota(stub.harness)).planType).toBe("Google AI Pro");
  expect((await usage.fetchAntigravityQuota(other.harness)).planType).toBeNull();

  // A blank name is no news; the last one stays.
  usage.noteAntigravityTier(stub.harness.id, "   ");
  expect((await usage.fetchAntigravityQuota(stub.harness)).planType).toBe("Google AI Pro");

  const old = plantStub({ version: "echo 1.5.21" });
  usage.noteAntigravityTier(old.harness.id, "Free");
  expect(await usage.fetchAntigravityQuota(old.harness)).toMatchObject({ status: "unavailable", planType: "Free" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a plan name noted while a read is running is in that read's snapshot", async () => {
  const stub = plantStub({ body: `sleep 0.5; cat "$(dirname "$0")/reply"` });
  const read = usage.fetchAntigravityQuota(stub.harness);
  usage.noteAntigravityTier(stub.harness.id, "Free");
  expect((await read).planType).toBe("Free");
});
