import { afterEach, describe, expect, test } from "bun:test";
import {
  KeepAwakeController,
  applyKeepAwakePreferenceWrite,
  buildKeepAwakeCommand,
  initKeepAwake,
  stopKeepAwake,
  type KeepAwakeHelper,
  type KeepAwakeSpawn,
} from "./keep-awake.ts";
import { parseKeepAwakePreference } from "../shared/keep-awake.ts";

// Unit coverage for the cross-platform keep-awake feature. Nothing here
// spawns a real process: the command builders are pure, and the controller
// gets a fake spawn. `watchdogMs: 0` keeps the timers out of the test process.

interface FakeHelper extends KeepAwakeHelper {
  killed: boolean;
  ended: boolean;
}

function makeFakeHelper(): FakeHelper {
  const helper: FakeHelper = {
    pid: 4242,
    exited: new Promise<number>(() => {}),
    stdin: {
      end: () => {
        helper.ended = true;
        return 0;
      },
      unref: () => {},
    },
    kill: () => {
      helper.killed = true;
    },
    unref: () => {},
    killed: false,
    ended: false,
  };
  return helper;
}

function recordingSpawn() {
  const calls: string[][] = [];
  const helpers: FakeHelper[] = [];
  const spawn: KeepAwakeSpawn = (argv) => {
    calls.push(argv);
    const helper = makeFakeHelper();
    helpers.push(helper);
    return helper;
  };
  return { spawn, calls, helpers };
}

/** A `which` that resolves only the given commands to a fake absolute path. */
function whichOnly(...names: string[]) {
  return (name: string) => (names.includes(name) ? `/usr/bin/${name}` : null);
}

afterEach(() => {
  stopKeepAwake();
});

describe("parseKeepAwakePreference", () => {
  test("missing and unknown values default to app", () => {
    expect(parseKeepAwakePreference(null)).toBe("app");
    expect(parseKeepAwakePreference(undefined)).toBe("app");
    expect(parseKeepAwakePreference("")).toBe("app");
    expect(parseKeepAwakePreference("garbage")).toBe("app");
  });

  test("the three stored values round-trip, including the old boolean spellings", () => {
    expect(parseKeepAwakePreference("app")).toBe("app");
    expect(parseKeepAwakePreference("tasks")).toBe("tasks");
    expect(parseKeepAwakePreference("off")).toBe("off");
    expect(parseKeepAwakePreference("true")).toBe("app");
    expect(parseKeepAwakePreference("false")).toBe("off");
    expect(parseKeepAwakePreference(" OFF ")).toBe("off");
  });
});

describe("buildKeepAwakeCommand", () => {
  test("macOS waits on the core pid with caffeinate", () => {
    expect(buildKeepAwakeCommand("darwin", whichOnly(), 4242)).toEqual([
      "/usr/bin/caffeinate",
      "-i",
      "-s",
      "-w",
      "4242",
    ]);
  });

  test("Windows runs in-box PowerShell with an encoded SetThreadExecutionState script", () => {
    // No PATH lookup: PowerShell comes from SystemRoot at its fixed path.
    const argv = buildKeepAwakeCommand("win32", whichOnly(), 4242);
    expect(argv).not.toBeNull();
    expect(argv![0]!.toLowerCase()).toMatch(/\\system32\\windowspowershell\\v1\.0\\powershell\.exe$/);
    expect(argv).toContain("-WindowStyle");
    expect(argv).toContain("-ExecutionPolicy");
    expect(argv).toContain("-EncodedCommand");
    const script = Buffer.from(argv!.at(-1)!, "base64").toString("utf16le");
    expect(script).toContain("SetThreadExecutionState");
    expect(script).toContain("2147483649");
    expect(script).toContain("Get-Process -Id 4242");
  });

  test("Linux blocks idle and sleep through systemd-inhibit, tied to stdin EOF", () => {
    const argv = buildKeepAwakeCommand("linux", whichOnly("systemd-inhibit"), 4242);
    expect(argv).not.toBeNull();
    expect(argv![0]).toBe("/usr/bin/systemd-inhibit");
    expect(argv).toContain("--what=idle:sleep");
    expect(argv).toContain("--mode=block");
    expect(argv!.slice(-3)).toEqual(["sh", "-c", "read -r _"]);
  });

  test("a non-systemd unix falls back to caffeinate, then gives up", () => {
    expect(buildKeepAwakeCommand("freebsd", whichOnly("caffeinate"), 4242)).toEqual([
      "/usr/bin/caffeinate",
      "-i",
      "-w",
      "4242",
    ]);
    expect(buildKeepAwakeCommand("freebsd", whichOnly(), 4242)).toBeNull();
  });
});

describe("KeepAwakeController", () => {
  test("the app role holds for its whole lifetime and releases on stop", () => {
    const { spawn, calls, helpers } = recordingSpawn();
    const controller = new KeepAwakeController({
      role: "app",
      pref: null, // default: app
      platform: "darwin",
      which: whichOnly(),
      spawn,
      parentPid: 4242,
      watchdogMs: 0,
    });
    controller.start();
    expect(controller.isHolding()).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(["/usr/bin/caffeinate", "-i", "-s", "-w", "4242"]);

    // Reconciles are idempotent: no second helper while one is held.
    controller.setPreference("app");
    controller.start();
    expect(calls).toHaveLength(1);

    controller.stop();
    expect(controller.isHolding()).toBe(false);
    expect(helpers[0]!.killed).toBe(true);
    expect(helpers[0]!.ended).toBe(true);
  });

  test("off releases immediately and app re-arms", () => {
    const { spawn, calls, helpers } = recordingSpawn();
    const controller = new KeepAwakeController({
      role: "app",
      pref: "app",
      platform: "darwin",
      which: whichOnly(),
      spawn,
      parentPid: 1,
      watchdogMs: 0,
    });
    controller.start();
    controller.setPreference("off");
    expect(controller.isHolding()).toBe(false);
    expect(helpers[0]!.killed).toBe(true);

    controller.setPreference("app");
    expect(controller.isHolding()).toBe(true);
    expect(calls).toHaveLength(2);
    controller.stop();
  });

  test("the headless role holds only while agent work is active", () => {
    const { spawn, calls, helpers } = recordingSpawn();
    const controller = new KeepAwakeController({
      role: "headless",
      pref: "app",
      platform: "linux",
      which: whichOnly("systemd-inhibit"),
      spawn,
      parentPid: 1,
      watchdogMs: 0,
    });
    controller.start();
    expect(calls).toHaveLength(0);

    controller.setActive(true);
    expect(calls).toHaveLength(1);
    expect(controller.isHolding()).toBe(true);

    controller.setActive(false);
    expect(controller.isHolding()).toBe(false);
    expect(helpers[0]!.killed).toBe(true);
    controller.stop();
  });

  test("tasks mode does not hold the app while it is idle", () => {
    const { spawn, calls } = recordingSpawn();
    const controller = new KeepAwakeController({
      role: "app",
      pref: "tasks",
      platform: "darwin",
      which: whichOnly(),
      spawn,
      parentPid: 1,
      watchdogMs: 0,
    });
    controller.start();
    expect(calls).toHaveLength(0);
    controller.setActive(true);
    expect(calls).toHaveLength(1);
    controller.stop();
  });

  test("an async activity probe holds while it reports work and releases when it ends", async () => {
    const { spawn, calls, helpers } = recordingSpawn();
    let active = false;
    const controller = new KeepAwakeController({
      role: "headless",
      pref: "tasks",
      isActive: () => Promise.resolve(active),
      platform: "darwin",
      which: whichOnly(),
      spawn,
      parentPid: 1,
      watchdogMs: 0,
    });
    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };
    controller.start();
    await flush();
    expect(calls).toHaveLength(0);
    expect(controller.isHolding()).toBe(false);

    active = true;
    controller.refresh();
    await flush();
    expect(calls).toHaveLength(1);
    expect(controller.isHolding()).toBe(true);

    active = false;
    controller.refresh();
    await flush();
    expect(controller.isHolding()).toBe(false);
    expect(helpers[0]!.killed).toBe(true);
    controller.stop();
  });

  test("a platform with no tool logs once and degrades to nothing", () => {
    const logs: string[] = [];
    const { spawn, calls } = recordingSpawn();
    const controller = new KeepAwakeController({
      role: "app",
      pref: "app",
      platform: "freebsd",
      which: whichOnly(),
      spawn,
      log: (m) => logs.push(m),
      watchdogMs: 0,
    });
    controller.start();
    controller.setPreference("app");
    expect(calls).toHaveLength(0);
    expect(controller.isHolding()).toBe(false);
    expect(logs.filter((m) => m.includes("can't keep this computer awake"))).toHaveLength(1);
    controller.stop();
  });

  test("a throwing spawn never escapes and is reported once", () => {
    const logs: string[] = [];
    const controller = new KeepAwakeController({
      role: "app",
      pref: "app",
      platform: "darwin",
      which: whichOnly(),
      spawn: () => {
        throw new Error("boom");
      },
      log: (m) => logs.push(m),
      watchdogMs: 0,
    });
    expect(() => controller.start()).not.toThrow();
    expect(controller.isHolding()).toBe(false);
    expect(logs.some((m) => m.includes("could not start"))).toBe(true);
    controller.stop();
  });
});

describe("initKeepAwake / applyKeepAwakePreferenceWrite", () => {
  test("subscribes to lifecycle changes and applies preference writes live", () => {
    const { spawn, calls } = recordingSpawn();
    let active = false;
    let fire: (() => void) | null = null;
    let unsubscribed = false;
    const controller = initKeepAwake({
      role: "headless",
      pref: "tasks",
      isActive: () => active,
      subscribe: (onChange) => {
        fire = onChange;
        return () => {
          unsubscribed = true;
        };
      },
      platform: "linux",
      which: whichOnly("systemd-inhibit"),
      spawn,
      parentPid: 1,
      watchdogMs: 0,
    });

    expect(calls).toHaveLength(0);
    active = true;
    fire!();
    expect(calls).toHaveLength(1);
    expect(controller.isHolding()).toBe(true);

    applyKeepAwakePreferenceWrite("off");
    expect(controller.isHolding()).toBe(false);

    active = false;
    applyKeepAwakePreferenceWrite("tasks");
    fire!();
    expect(calls).toHaveLength(1);

    stopKeepAwake();
    expect(unsubscribed).toBe(true);
  });
});
