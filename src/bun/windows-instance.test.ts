import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  INSTANCE_CLAIM_TIMEOUT_MS,
  answerShowRequests,
  claimInstance,
  instanceName,
  openInstanceChannel,
  type InstanceChannel,
} from "./windows-instance.ts";

/** Two processes' views of one set of named objects. */
function fakeObjects() {
  const state = { owner: null as string | null, show: false, shown: false, requests: 0 };
  const channel = (who: string): InstanceChannel => ({
    tryOwn: () => (state.owner ??= who) === who,
    requestShow: () => {
      state.requests++;
      state.show = true;
    },
    takeShowRequest: () => {
      const was = state.show;
      state.show = false;
      return was;
    },
    confirmShown: () => void (state.shown = true),
    takeShown: () => {
      const was = state.shown;
      state.shown = false;
      return was;
    },
  });
  return { state, channel };
}

function virtualTime(onSleep: (t: number) => void = () => {}) {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
      onSleep(t);
    },
  };
}

describe("claimInstance", () => {
  test("the first launch owns the instance and asks nobody", async () => {
    const { state, channel } = fakeObjects();
    expect(await claimInstance(channel("a"), virtualTime())).toBe("first");
    expect(state.requests).toBe(0);
  });

  test("a second launch asks the running app and leaves once it has answered", async () => {
    const { state, channel } = fakeObjects();
    const app = channel("a");
    app.tryOwn();
    const time = virtualTime((t) => {
      if (t >= 500 && app.takeShowRequest()) app.confirmShown();
    });
    expect(await claimInstance(channel("b"), time)).toBe("shown");
    expect(state.owner).toBe("a");
  });

  test("an old answer is not taken for this launch's", async () => {
    const { state, channel } = fakeObjects();
    channel("a").tryOwn();
    state.shown = true;
    expect(await claimInstance(channel("b"), virtualTime())).toBe("no-answer");
  });

  test("a launch while the app is quitting becomes the app", async () => {
    const { state, channel } = fakeObjects();
    channel("a").tryOwn();
    const time = virtualTime((t) => {
      if (t === 3_000) state.owner = null;
    });
    expect(await claimInstance(channel("b"), time)).toBe("first");
    expect(time.now()).toBe(3_000);
  });

  test("gives up on an app that never answers", async () => {
    const { channel } = fakeObjects();
    channel("a").tryOwn();
    const time = virtualTime();
    expect(await claimInstance(channel("b"), time)).toBe("no-answer");
    expect(time.now()).toBe(INSTANCE_CLAIM_TIMEOUT_MS);
  });
});

test("answerShowRequests shows the window once per request and stops when told", async () => {
  const { state, channel } = fakeObjects();
  let shows = 0;
  const stop = answerShowRequests(channel("a"), () => void shows++);
  channel("b").requestShow();
  await Bun.sleep(600);
  expect(shows).toBe(1);
  expect(state.shown).toBe(true);
  stop();
  channel("b").requestShow();
  await Bun.sleep(400);
  expect(shows).toBe(1);
});

test("answerShowRequests answers only once the window is up, and not after a failure", async () => {
  const { state, channel } = fakeObjects();
  const pending: Array<PromiseWithResolvers<void>> = [];
  const stop = answerShowRequests(channel("a"), () => {
    const p = Promise.withResolvers<void>();
    pending.push(p);
    return p.promise;
  });
  try {
    channel("b").requestShow();
    await Bun.sleep(400);
    expect(pending).toHaveLength(1);
    channel("b").requestShow(); // the launch asks again while the window is being built
    await Bun.sleep(400);
    expect(pending).toHaveLength(1);
    expect(state.shown).toBe(false);

    pending[0]!.reject(new Error("no window"));
    await Bun.sleep(400);
    expect(state.shown).toBe(false);
    expect(pending).toHaveLength(2);
    pending[1]!.resolve();
    await Bun.sleep(50);
    expect(state.shown).toBe(true);
  } finally {
    stop();
  }
});

test("the name depends on the data folder, not on its case", () => {
  expect(instanceName("/data/Agetor")).toBe(instanceName("/data/agetor"));
  expect(instanceName("/data/agetor")).not.toBe(instanceName("/data/agetor-dev"));
});

describe.skipIf(process.platform !== "win32")("the real Windows objects", () => {
  test("a second process is refused, reaches the first, and takes over once the first has ended", async () => {
    const name = `Local\\AgetorTest-${randomUUID()}`;
    const module = path.join(import.meta.dir, "windows-instance.ts");
    // The "app": owns the instance, answers requests, and leaves when its stdin closes.
    const app = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const m = await import(${JSON.stringify(module)});
         const c = m.openInstanceChannel(${JSON.stringify(name)});
         console.log(await m.claimInstance(c));
         m.answerShowRequests(c, () => console.log("show"));
         await Bun.stdin.text();
         process.exit(0);`,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    );
    try {
      const reader = app.stdout.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      expect(first.trim()).toBe("first");

      const channel = openInstanceChannel(name)!;
      expect(channel).not.toBeNull();
      expect(channel.tryOwn()).toBe(false);
      expect(await claimInstance(channel)).toBe("shown");
      expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe("show");

      void app.stdin.end();
      await app.exited;
      expect(await claimInstance(channel)).toBe("first");
    } finally {
      app.kill();
    }
  }, 30_000);
});
