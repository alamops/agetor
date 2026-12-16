// POSIX-only test suite (a real Bun.serve on a local port).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir, snapshotTestEnv } from "./test-data-dir.ts";

/* ────────────────────────────────────────────────────────────────────────── *
 * `POST /tmux-prompts/:id/answer` through the real `Bun.serve`, with the master and the CLI token: a closed
 * allow-list (exactly one of `key` / `reject`), a fixed sentence per refusal that never echoes the submitted value,
 * and the answer of a card no host holds. The answer of a card an agent host holds is pinned in
 * claude-sdk-driver.test.ts. `ROUTE_POLICY` is unchanged (route-policy.test.ts stays green).
 * ────────────────────────────────────────────────────────────────────────── */

const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR", "AGETOR_API_PORT"]);
const testDataDir = mkdtempSync(path.join(tmpdir(), "agetor-card-answer-route-"));
process.env.HOME = path.join(testDataDir, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(testDataDir, "claude");
process.env.CODEX_HOME = path.join(testDataDir, "codex");
process.env.AGETOR_DATA_DIR = testDataDir;
process.env.AGETOR_API_PORT = "4452";

const { startApiServer } = await import("./server.ts");
const { API_TOKEN, CLI_TOKEN } = await import("./api-config.ts");
const { registerTmuxPrompt, findTmuxPromptById } = await import("./interactions.ts");

const server = startApiServer() as unknown as { stop: () => void };
if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  server.stop();
  restoreEnv();
  rmTestDataDir(testDataDir);
});

function post(id: string, body: unknown, token = API_TOKEN): Promise<Response> {
  return fetch(`http://127.0.0.1:4452/tmux-prompts/${id}/answer`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function card() {
  const reg = registerTmuxPrompt({
    taskId: randomUUID(),
    runId: "run-route",
    paneText: "Do you want to proceed?",
    choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }],
    fingerprint: `fp-${randomUUID()}`,
  });
  return { id: reg.req.id, answer: reg.answer };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("body validation: a closed allow-list", () => {
  test("an empty body, or more than one member, is a 400 and the card stays", async () => {
    const c = card();
    for (const body of [{}, "not json", { key: "1", reject: true }]) {
      const res = await post(c.id, body);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("exactly one of key or reject");
    }
    expect(findTmuxPromptById(c.id)).not.toBeNull();
  });

  test("an Enter or a code answer is no longer a member: the old bodies are a 400", async () => {
    const c = card();
    for (const body of [{ enter: true }, { code: "abc" }]) {
      const res = await post(c.id, body);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("exactly one of key or reject");
    }
    expect(findTmuxPromptById(c.id)).not.toBeNull();
  });

  test("reject must be exactly true: anything else is a 400 that never echoes the value", async () => {
    const c = card();
    const secret = "super-secret-value";
    for (const value of [false, "true", 1, secret]) {
      const res = await post(c.id, { reject: value });
      const text = await res.text();
      expect(res.status).toBe(400);
      expect(JSON.parse(text).error).toBe("reject must be true");
      expect(text).not.toContain(secret);
    }
    expect(findTmuxPromptById(c.id)).not.toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("answers and tokens", () => {
  test("an unknown or already-resolved card answers { ok: false } (200), as before", async () => {
    const res = await post("no-such-card", { key: "1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false });
  });

  test("a card no host holds (its run ended) answers { ok: false } with both tokens, and stays for the next poll to drop", async () => {
    const c = card();
    for (const token of [API_TOKEN, CLI_TOKEN]) {
      const res = await post(c.id, { key: "1" }, token);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: false });
      const rej = await post(c.id, { reject: true }, token);
      expect(rej.status).toBe(200);
      expect(await rej.json()).toEqual({ ok: false });
    }
    expect(findTmuxPromptById(c.id)).not.toBeNull();
  });

  test("a request without a token is refused", async () => {
    const c = card();
    const res = await fetch(`http://127.0.0.1:4452/tmux-prompts/${c.id}/answer`, { method: "POST", body: JSON.stringify({ key: "1" }) });
    expect(res.status).toBe(401);
  });
});
