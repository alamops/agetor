// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setupOpencodeServerSuite } from "./opencode-server-test-util.ts";

// Split from direct-host tests (opencode-server-direct.test.ts) so CI runs both
// host suites in parallel (~35 s + ~29 s instead of ~64 s serial).
const { STUB_ROOT, useRealTmux, setEnv, waitFor, __forTest } = await setupOpencodeServerSuite("tmux");

describe.skipIf(AGETOR_WINDOWS_SKIP)("bounded external calls (S8)", () => {
  const dir = mkdtempSync(path.join(STUB_ROOT, "bounded-"));
  const alivePid = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  afterEach(() => {
    useRealTmux();
    __forTest.restoreDefaults();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a wedged tmux has-session is 'unknown' (never proof of death) and the client is killed", async () => {
    const pidFile = path.join(dir, "has-session.pid");
    const wrapper = path.join(dir, "tmux-hang");
    writeFileSync(wrapper, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
    chmodSync(wrapper, 0o755);
    setEnv("AGETOR_TMUX_BIN", wrapper);
    __forTest.setTmuxTimeoutMs(1_000);
    const t0 = Date.now();
    expect(await __forTest.tmuxHasSession("agetor-ocsrv-anything")).toBe("unknown");
    expect(Date.now() - t0).toBeLessThan(5_000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await waitFor(() => !alivePid(pid));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a wedged ps yields an empty table, so nothing is signalled", async () => {
    const pidFile = path.join(dir, "ps.pid");
    const wrapper = path.join(dir, "ps-hang");
    writeFileSync(wrapper, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
    chmodSync(wrapper, 0o755);
    __forTest.setPsBin(wrapper);
    __forTest.setTmuxTimeoutMs(1_000); // room for the wrapper to start on a loaded machine
    const t0 = Date.now();
    expect((await __forTest.processTable()).size).toBe(0);
    expect(Date.now() - t0).toBeLessThan(5_000);
    await waitFor(() => !alivePid(Number(readFileSync(pidFile, "utf8"))));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a healthy ps still lists processes", async () => {
    const table = await __forTest.processTable();
    expect(table.get(process.pid)).toBe(process.ppid);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the health probe reads a capped body (S13)", () => {
  afterEach(() => {
    __forTest.restoreDefaults();
  });
  const handle = { harnessId: "cap", url: "http://127.0.0.1:9", password: "pw", tmuxSession: null, startedAt: 1 };
  /** A 200 whose body streams `chunks` chunks of 1 KiB, counting what was pulled. */
  function streaming(chunks: number): { fetch: typeof fetch; pulled: () => number } {
    let pulled = 0;
    const f = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            pulled++;
            if (pulled === 1) c.enqueue(new TextEncoder().encode(`{"version":"2.1.3","pad":"`));
            else if (pulled <= chunks) c.enqueue(new Uint8Array(1024).fill(0x61));
            else {
              c.enqueue(new TextEncoder().encode(`"}`));
              c.close();
            }
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    return { fetch: f, pulled: () => pulled };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a body past the cap fails the probe, and is not read to the end", async () => {
    __forTest.setProbeMaxBytes(16 * 1024);
    const s = streaming(1_000); // ~1 MiB
    __forTest.setFetchImpl(s.fetch);
    expect(await __forTest.checkHealth(handle)).toBe(false);
    expect(s.pulled()).toBeLessThan(100);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a body within the cap passes", async () => {
    __forTest.setProbeMaxBytes(16 * 1024);
    __forTest.setFetchImpl(streaming(4).fetch);
    expect(await __forTest.checkHealth(handle)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a declared content-length past the cap fails before any body is read", async () => {
    __forTest.setProbeMaxBytes(100);
    __forTest.setFetchImpl((async () => new Response("{}", { status: 200, headers: { "content-length": "101" } })) as unknown as typeof fetch);
    expect(await __forTest.checkHealth(handle)).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the direct test host is gated (N1)", () => {
  const withEnv = (vars: Record<string, string | undefined>, fn: () => void): void => {
    const keys = Object.keys(vars);
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) {
        if (vars[k] === undefined) delete process.env[k];
        else process.env[k] = vars[k];
      }
      fn();
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  };

  test.skipIf(AGETOR_WINDOWS_SKIP)("honored under NODE_ENV=test", () => {
    withEnv({ AGETOR_OPENCODE_SERVER_HOST: "direct", NODE_ENV: "test", AGETOR_E2E_OPENCODE_DIRECT_HOST: undefined }, () => {
      expect(__forTest.hostIsDirect()).toBe(true);
    });
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("honored with the e2e flag outside NODE_ENV=test", () => {
    withEnv({ AGETOR_OPENCODE_SERVER_HOST: "direct", NODE_ENV: undefined, AGETOR_E2E_OPENCODE_DIRECT_HOST: "1" }, () => {
      expect(__forTest.hostIsDirect()).toBe(true);
    });
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("ignored in a packaged-build-like environment", () => {
    for (const nodeEnv of [undefined, "production"]) {
      withEnv({ AGETOR_OPENCODE_SERVER_HOST: "direct", NODE_ENV: nodeEnv, AGETOR_E2E_OPENCODE_DIRECT_HOST: undefined }, () => {
        expect(__forTest.hostIsDirect()).toBe(false);
      });
    }
    withEnv({ AGETOR_OPENCODE_SERVER_HOST: "direct", NODE_ENV: "production", AGETOR_E2E_OPENCODE_DIRECT_HOST: "0" }, () => {
      expect(__forTest.hostIsDirect()).toBe(false);
    });
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("never on without the host variable", () => {
    withEnv({ AGETOR_OPENCODE_SERVER_HOST: undefined, NODE_ENV: "test", AGETOR_E2E_OPENCODE_DIRECT_HOST: "1" }, () => {
      expect(__forTest.hostIsDirect()).toBe(false);
    });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("id handling", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("filenames and session names only ever contain [A-Za-z0-9_-]", () => {
    expect(__forTest.safeId("opencode")).toBe("opencode");
    for (const raw of ["../../etc/passwd", "a b", "x/y", "ünï", "", "a".repeat(200)]) {
      expect(__forTest.safeId(raw)).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
    }
    expect(__forTest.safeId("a.b")).not.toBe(__forTest.safeId("a_b"));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("redact removes the password and password-looking text", () => {
    const out = __forTest.redact("server password: abc123 OPENCODE_PASSWORD=zzz Authorization: Basic Zm9v hi sekret!", "sekret!");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("zzz");
    expect(out).not.toContain("Zm9v");
    expect(out).not.toContain("sekret!");
    expect(__forTest.redact('{"password":"q1","OPENCODE_PASSWORD": "q2"}')).toBe('{"password":"[redacted]","OPENCODE_PASSWORD": "[redacted]"}');
  });
});
