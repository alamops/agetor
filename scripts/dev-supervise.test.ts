import { describe, expect, test } from "bun:test";
import { superviseDev, type DevChild } from "./dev-supervise.ts";

/** A child whose exit the test triggers; records whether it was killed. */
function child(): DevChild & { exit(code: number | null): void; killed: number } {
  let resolve!: (code: number | null) => void;
  const exited = new Promise<number | null>((r) => { resolve = r; });
  const c = {
    exited,
    killed: 0,
    kill() { c.killed++; },
    exit(code: number | null) { resolve(code); },
  };
  return c;
}

describe("dev:hmr supervision", () => {
  test("when the app exits (Cmd+Q) Vite is ended and the launcher returns the app's code at once", async () => {
    const vite = child();
    const app = child();
    const done = superviseDev(vite, app);
    app.exit(0); // Vite is still running: the launcher must not wait for it
    expect(await done).toBe(0);
    expect(vite.killed).toBe(1);
  });

  test("the app's own failure code is kept, and a signal-ended app reads as 0", async () => {
    const a = child();
    const b = child();
    const run1 = superviseDev(a, b);
    b.exit(3);
    expect(await run1).toBe(3);
    const c = child();
    const d = child();
    const run2 = superviseDev(c, d);
    d.exit(null);
    expect(await run2).toBe(0);
  });

  test("when Vite dies first the app is ended and the launcher fails", async () => {
    const vite = child();
    const app = child();
    const done = superviseDev(vite, app);
    vite.exit(0);
    expect(await done).toBe(1);
    expect(app.killed).toBe(1);
    const v2 = child();
    const a2 = child();
    const done2 = superviseDev(v2, a2);
    v2.exit(7);
    expect(await done2).toBe(7);
  });

  test("a child that is already gone when it is killed does not stop the launcher", async () => {
    const vite = child();
    vite.kill = () => { throw new Error("ESRCH"); };
    const app = child();
    const done = superviseDev(vite, app);
    app.exit(0);
    expect(await done).toBe(0);
  });
});
