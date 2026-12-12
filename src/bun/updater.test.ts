// S25: Electrobun's `Updater.applyUpdate()` RESOLVES when it fails, so the force-quit flag armed for the update's quit must be
// taken back by what the call logged, not by a catch. Every effect is a fake.
import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-updater-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

// The native bridge is not there under `bun test` (same approach as notifications.test.ts).
void mock.module("electrobun/bun", () => ({
  Utils: { openExternal: () => true, openPath: () => true, openFileDialog: async () => [], showNotification: () => { /* noop */ } },
  BrowserWindow: class { /* unused */ },
  ApplicationMenu: { setApplicationMenu: () => { /* noop */ } },
  Updater: { getStatusHistory: () => [], applyUpdate: async () => { /* replaced by the fakes below */ } },
}));

const { rmTestDataDir } = await import("./test-data-dir.ts");
const { applyUpdate, getUpdateSnapshot } = await import("./updater.ts");
const guard = await import("./quit-guard.ts");

afterAll(() => {
  guard.consumeForceQuit();
  rmTestDataDir(DATA_DIR);
});

type Entry = { status: string; message?: string; details?: { errorMessage?: string } };

/** Fakes for one `applyUpdate`: `during` is what Electrobun logs while `apply()` runs, and `throws` makes it reject. */
function fakes(during: Entry[], opts: { throws?: Error; before?: Entry[] } = {}) {
  const log: Entry[] = [...(opts.before ?? [])];
  const calls: string[] = [];
  return {
    calls,
    deps: {
      apply: async () => {
        calls.push("apply");
        log.push(...during);
        if (opts.throws) throw opts.throws;
      },
      statusLog: () => [...log],
      prepareBackground: async () => { calls.push("prepare"); },
      restoreBackground: () => { calls.push("restore"); },
      armForceQuit: () => { calls.push("arm"); guard.armForceQuit({ completely: false, tasks: "keep" }); },
      consumeForceQuit: () => { calls.push("consume"); return guard.consumeForceQuit(); },
    },
  };
}

describe("applyUpdate keeps the force-quit bypass armed only for an update that quits", () => {
  test("a call that logs `complete` leaves the flag armed for the quit it made, and restores nothing", async () => {
    const f = fakes([{ status: "applying" }, { status: "replacing-app" }, { status: "launching-new-version" }, { status: "complete" }]);
    await applyUpdate(f.deps);
    expect(f.calls).toEqual(["prepare", "arm", "apply"]);
    // The `before-quit` of the update's own quit consumes it once.
    expect(guard.consumeForceQuit()).toEqual({ completely: false, tasks: "keep" });
    expect(guard.consumeForceQuit()).toBeNull();
  });

  test("a call that RESOLVES after an error entry disarms the flag, restores the background and reports the error", async () => {
    const f = fakes([
      { status: "applying" },
      { status: "replacing-app" },
      { status: "error", message: "Failed to replace app: EACCES", details: { errorMessage: "EACCES" } },
    ]);
    await applyUpdate(f.deps); // resolves: Electrobun does not throw
    expect(guard.consumeForceQuit()).toBeNull(); // the next ordinary quit asks as usual
    expect(f.calls).toEqual(["prepare", "arm", "apply", "consume", "restore"]);
    expect(getUpdateSnapshot()).toMatchObject({ status: "error", error: "EACCES" });
  });

  test("a call that stops part way, with no `complete` and no error entry (a tarball with no app in it), is a failure too", async () => {
    const f = fakes([{ status: "applying" }, { status: "extracting" }]);
    await applyUpdate(f.deps);
    expect(guard.consumeForceQuit()).toBeNull();
    expect(f.calls).toContain("restore");
    expect(getUpdateSnapshot().status).toBe("error");
  });

  test("a call that logs nothing (no update staged) is a failure", async () => {
    const f = fakes([]);
    await applyUpdate(f.deps);
    expect(guard.consumeForceQuit()).toBeNull();
    expect(getUpdateSnapshot().status).toBe("error");
  });

  test("an `error` or `complete` from an EARLIER call is not read as this call's end", async () => {
    const earlier: Entry[] = [{ status: "complete" }];
    const f = fakes([{ status: "applying" }], { before: earlier });
    await applyUpdate(f.deps);
    expect(guard.consumeForceQuit()).toBeNull();
    expect(getUpdateSnapshot().status).toBe("error");
  });

  test("a call that throws disarms the flag, restores the background and still throws", async () => {
    const f = fakes([{ status: "applying" }], { throws: new Error("boom") });
    await expect(applyUpdate(f.deps)).rejects.toThrow("boom");
    expect(guard.consumeForceQuit()).toBeNull();
    expect(f.calls).toEqual(["prepare", "arm", "apply", "consume", "restore"]);
  });

  test("a failure to restore the background does not leave the flag armed or hide the failure", async () => {
    const f = fakes([{ status: "error", details: { errorMessage: "bad archive" } }]);
    f.deps.restoreBackground = () => { throw new Error("no supervisor"); };
    await applyUpdate(f.deps);
    expect(guard.consumeForceQuit()).toBeNull();
    expect(getUpdateSnapshot()).toMatchObject({ status: "error", error: "bad archive" });
  });
});
