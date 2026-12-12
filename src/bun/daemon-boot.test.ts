// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { mkdtempSync, existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Boots the real headless daemon as a subprocess and exercises the full
// lifecycle: it writes a cli-daemon creds file, serves the API, enforces auth,
// 501s native routes, and exits cleanly (removing creds) on POST /daemon/shutdown.
test.skipIf(AGETOR_WINDOWS_SKIP)("cli-daemon boots, writes creds, serves, and shuts down cleanly", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-daemon-boot-"));
  const port = 4471;
  const credsPath = path.join(dir, "agetor-core.json");
  // A known master so the test can tell it apart from what the creds file
  // carries (the daemon is a child process, so its CLI_TOKEN isn't visible here).
  const master = "m".repeat(64);

  const proc = Bun.spawn(["bun", "src/bun/headless.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AGETOR_DATA_DIR: dir,
      AGETOR_API_PORT: String(port),
      AGETOR_DAEMON_IDLE_MS: "0", // disable idle shutdown for the test
      AGETOR_API_TOKEN: master,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  const base = `http://127.0.0.1:${port}`;
  try {
    // Wait for the server to bind.
    let up = false;
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(300) });
        if (r.ok) {
          up = true;
          break;
        }
      } catch {
        /* not up yet */
      }
      await Bun.sleep(100);
    }
    expect(up).toBe(true);

    // Creds file written with the daemon identity.
    expect(existsSync(credsPath)).toBe(true);
    const creds = JSON.parse(readFileSync(credsPath, "utf8"));
    expect(creds.kind).toBe("cli-daemon");
    expect(creds.port).toBe(port);
    expect(typeof creds.token).toBe("string");
    expect(creds.pid).toBe(proc.pid);

    // The file carries the CLI-scoped token, never the master (D3): a fresh
    // 32-byte hex value that is not the master the daemon was given, and the
    // file itself is owner-only.
    expect(creds.token).toMatch(/^[0-9a-f]{64}$/);
    expect(creds.token).not.toBe(master);
    expect(statSync(credsPath).mode & 0o777).toBe(0o600);

    const bearer = { authorization: `Bearer ${creds.token}` };
    expect((await fetch(`${base}/info`, { headers: bearer })).status).toBe(200);
    expect((await fetch(`${base}/info`)).status).toBe(401);
    expect(
      (
        await fetch(`${base}/notifications`, {
          method: "POST",
          headers: { ...bearer, "content-type": "application/json" },
          body: JSON.stringify({ title: "x" }),
        })
      ).status,
    ).toBe(501);

    // The CLI token works on a CLI route but is refused on a desktop-only route
    // that exists headless; the master (held in memory by the app) gets through.
    const desktopOnly = `${base}/tasks/does-not-exist/terminals`;
    const refused = await fetch(desktopOnly, { headers: bearer });
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe("desktop-only");
    expect((await fetch(desktopOnly, { headers: { authorization: `Bearer ${master}` } })).status).toBe(200);
    // …and the master is not what the file hands out: it never appears in it.
    expect(readFileSync(credsPath, "utf8")).not.toContain(master);

    // Graceful shutdown removes creds and exits 0.
    const sd = await fetch(`${base}/daemon/shutdown`, { method: "POST", headers: bearer });
    expect(sd.status).toBe(200);
    expect(await proc.exited).toBe(0);
    expect(existsSync(credsPath)).toBe(false);
  } finally {
    proc.kill();
  }
}, 30_000);

// A headless core ignores a stored `disclaimSpawnedAgents = "false"` (D6): there
// is no dialog to ask, and the SQLite file is writable by an agent, so "off" is
// only ever a request. The boot logs that it did so.
test.skipIf(AGETOR_WINDOWS_SKIP)("headless boot ignores a stored disclaimSpawnedAgents=false and logs it", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-daemon-disclaim-"));
  const port = 4474;
  const env = {
    ...process.env,
    AGETOR_DATA_DIR: dir,
    AGETOR_API_PORT: String(port),
    AGETOR_DAEMON_IDLE_MS: "0",
  };

  // Seed the preference in the child's data dir through the real db module.
  const seed = Bun.spawn(
    [
      "bun",
      "-e",
      `import { preferences } from "./src/bun/db.ts"; preferences.set("disclaimSpawnedAgents", "false");`,
    ],
    { cwd: process.cwd(), env, stdout: "ignore", stderr: "pipe" },
  );
  expect(await seed.exited).toBe(0);

  const proc = Bun.spawn(["bun", "src/bun/headless.ts"], {
    cwd: process.cwd(),
    env,
    stdout: "ignore",
    stderr: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(300) })).ok) {
          up = true;
          break;
        }
      } catch {
        /* not up yet */
      }
      await Bun.sleep(100);
    }
    expect(up).toBe(true);

    // /health answers as soon as the port is bound, before the database worker is ready and the boot restore runs (boot-gate.ts).
    // The disclaim switch is settled inside that restore, before the gate opens, so wait for a gated route to answer first: reading
    // the log right after /health raced the restore on a loaded CI runner.
    const creds = JSON.parse(readFileSync(path.join(dir, "agetor-core.json"), "utf8"));
    // A gated request is held until the gate opens, so one usually suffices; the deadline keeps the whole wait inside the test's timeout.
    let booted = false;
    const bootDeadline = Date.now() + 20_000;
    while (!booted && Date.now() < bootDeadline) {
      try {
        const res = await fetch(`${base}/tasks`, {
          headers: { authorization: `Bearer ${creds.token}` },
          signal: AbortSignal.timeout(Math.max(1, bootDeadline - Date.now())),
        });
        booted = res.ok;
      } catch {
        /* the gate is still shut */
      }
      if (!booted) await Bun.sleep(100);
    }
    expect(booted).toBe(true);

    const log = readFileSync(path.join(dir, "daemon.log"), "utf8");
    expect(log).toContain('disclaimSpawnedAgents is stored as "off"; ignored on headless');
    expect(log).toContain("permission isolation stays on");

    await fetch(`${base}/daemon/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${creds.token}` },
    });
    expect(await proc.exited).toBe(0);
  } finally {
    proc.kill();
  }
}, 30_000);

// The idle-shutdown rule depends on who launched the core (docs/plans/
// always-on-host.md §1 item 2): a CLI-spawned daemon keeps its historical
// 5-minute idle timeout, the login-item (background) core never idles out.
// The boot line is how an operator reads which one is running, so it is the
// observable here. Ports 4481 / 4482.
async function bootAndReadIdle(opts: {
  port: number;
  prefix: string;
  launchedBy?: "login-item";
}): Promise<{ bootLine: string; creds: Record<string, unknown>; exitCode: number }> {
  const dir = mkdtempSync(path.join(tmpdir(), opts.prefix));
  const env: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: "test",
    AGETOR_DATA_DIR: dir,
    AGETOR_API_PORT: String(opts.port),
    AGETOR_HEADLESS_NOTIFICATIONS: "0",
    AGETOR_TMUX_BIN: "/bin/echo",
    AGETOR_HARNESS_AUTO_ENABLE: "0",
  };
  // The point is the DEFAULT, so neither override may leak in from the runner.
  delete env.AGETOR_DAEMON_IDLE_MS;
  delete env.AGETOR_LAUNCHED_BY;
  if (opts.launchedBy) env.AGETOR_LAUNCHED_BY = opts.launchedBy;

  const proc = Bun.spawn(["bun", "src/bun/headless.ts"], {
    cwd: process.cwd(),
    env: env as Record<string, string>,
    stdout: "ignore",
    stderr: "ignore",
  });
  const base = `http://127.0.0.1:${opts.port}`;
  try {
    const deadline = Date.now() + 80_000;
    let up = false;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) })).ok) {
          up = true;
          break;
        }
      } catch {
        /* not up yet */
      }
      await Bun.sleep(100);
    }
    expect(up).toBe(true);

    const log = readFileSync(path.join(dir, "daemon.log"), "utf8");
    const bootLine = log.split("\n").find((l) => l.includes("cli-daemon starting")) ?? "";
    const creds = JSON.parse(readFileSync(path.join(dir, "agetor-core.json"), "utf8"));

    // A plain shutdown (no body) is "stop": exit 0 for either launcher.
    await fetch(`${base}/daemon/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${creds.token}` },
    });
    const exitCode = await Promise.race([
      proc.exited,
      Bun.sleep(60_000).then(() => {
        throw new Error("daemon did not exit after /daemon/shutdown");
      }),
    ]);
    return { bootLine, creds, exitCode };
  } finally {
    proc.kill();
  }
}

test.skipIf(AGETOR_WINDOWS_SKIP)("a CLI-launched core keeps the 5-minute idle timeout", async () => {
  const { bootLine, creds, exitCode } = await bootAndReadIdle({
    port: 4481,
    prefix: "agetor-daemon-idle-cli-",
  });
  expect(bootLine).toContain("launchedBy=cli");
  expect(bootLine).toContain("idle=300000");
  expect(bootLine).not.toContain("idle=off");
  // Nothing marks it as the background core, so older and newer clients treat
  // it exactly as before.
  expect(creds.launchedBy).toBeUndefined();
  expect(exitCode).toBe(0);
}, 120_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a login-item core never idles out and says so in its creds and boot line", async () => {
  const { bootLine, creds, exitCode } = await bootAndReadIdle({
    port: 4482,
    prefix: "agetor-daemon-idle-login-item-",
    launchedBy: "login-item",
  });
  expect(bootLine).toContain("launchedBy=login-item");
  expect(bootLine).toContain("idle=off");
  expect(bootLine).not.toContain("idle=300000");
  // `kind` stays "cli-daemon" (C15); the extra field is what marks it.
  expect(creds.kind).toBe("cli-daemon");
  expect(creds.launchedBy).toBe("login-item");
  // Run directly (no supervisor), a plain shutdown is still a clean exit 0.
  expect(exitCode).toBe(0);
}, 120_000);
