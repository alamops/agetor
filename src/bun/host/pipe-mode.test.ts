import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAX_RECORD_BYTES, RecordTooLargeError, openHostLog } from "./log.ts";
import { MAX_RECORD_LINE_CHARS, appendOutput, escalateStop, leaderOnlySteps, makeRedactor, makeStreamRedactor, ownGroupSteps, readLines, type GroupLeader, type StopSignal } from "./pipe-mode.ts";

const root = mkdtempSync(path.join(tmpdir(), "apm-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const open = () => openHostLog(path.join(root, `p${(n += 1)}.log`));

// These write up to 100 MB each and check what is written, not how fast: a machine with a slow disk may take its time.
const BIG_WRITE_MS = 60_000;

describe("appendOutput", () => {
  test("a line whose record fits is one record, however long (a 32M-character line)", () => {
    const log = open();
    appendOutput(log, "out", "y".repeat(32 * 1024 * 1024));
    expect(log.lastSeq).toBe(1);
    log.close();
  }, BIG_WRITE_MS);

  test("a line that would serialise past the record limit is cut into pieces that each fit, in order, lossless", () => {
    const log = open();
    const line = '"'.repeat(50 * 1024 * 1024); // 100 MB once escaped
    appendOutput(log, "err", line);
    expect(log.lastSeq).toBe(5); // 12M + 12M + 12M + 12M + 2M
    expect(log.size).toBeLessThan(MAX_RECORD_BYTES * 5);
    log.close();
  }, BIG_WRITE_MS);

  test("a surrogate pair is never split between two pieces", () => {
    const log = open();
    const got: string[] = [];
    const spy = Object.create(log, { append: { value: (r: { line: string }) => (got.push(r.line), log.append(r as never)) } });
    const line = `${"a".repeat(MAX_RECORD_LINE_CHARS - 1)}😀${'"'.repeat(60 * 1024 * 1024)}`;
    appendOutput(spy, "out", line);
    expect(got.length).toBeGreaterThan(1);
    expect(got[0]!.endsWith("a")).toBe(true); // the pair moved whole to the next piece
    expect(got[1]!.startsWith("😀")).toBe(true);
    expect(got.join("")).toBe(line);
    log.close();
  }, BIG_WRITE_MS);

  test("the log itself refuses a record over the limit with a distinct error instead of writing what a reader can't read", () => {
    const log = open();
    expect(() => log.append({ k: "out", line: "z".repeat(MAX_RECORD_BYTES + 10) })).toThrow(RecordTooLargeError);
    expect(log.lastSeq).toBe(0);
    expect(log.size).toBe(0);
    log.close();
  }, BIG_WRITE_MS);
});

describe("readLines and makeRedactor", () => {
  test("lines split across chunks, with CRLF and a last line with no newline", async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("ab"));
        c.enqueue(enc.encode("c\r\nde"));
        c.enqueue(enc.encode("f\n\nlast"));
        c.close();
      },
    });
    const lines: string[] = [];
    await readLines(stream, (l) => lines.push(l)).done;
    expect(lines).toEqual(["abc", "def", "", "last"]);
  });

  test("a multi-byte character split across chunks stays whole", async () => {
    const bytes = new TextEncoder().encode("é😀\n");
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const b of bytes) c.enqueue(new Uint8Array([b]));
        c.close();
      },
    });
    const lines: string[] = [];
    await readLines(stream, (l) => lines.push(l)).done;
    expect(lines).toEqual(["é😀"]);
  });

  test("redaction replaces every occurrence, longest first, plain and JSON-escaped, and ignores empty strings", () => {
    const r = makeRedactor(["", "abc", "abcdef", 'q"x']);
    expect(r("abcdef abc abc")).toBe("[redacted] [redacted] [redacted]");
    expect(r(JSON.stringify({ k: 'q"x' }))).toBe('{"k":"[redacted]"}');
    expect(makeRedactor([])("same")).toBe("same");
  });
});

describe("makeStreamRedactor: what it must leave alone", () => {
  const KEY = "AIzaSyTEST-key-0123456789abcdef";
  const msg = (kind: string, text: string) => JSON.stringify({ method: "session/update", params: { update: { sessionUpdate: kind, content: { text } } } });

  test("a beginning that turns out not to be the key: only that beginning is hidden, what follows is kept", () => {
    const r = makeStreamRedactor([KEY]);
    expect(r(`see ${KEY.slice(0, 9)}`)).toBe("see [redacted]");
    expect(r("ZZZ is another one")).toBe("ZZZ is another one");
  });

  test("a thought does not continue a reply: each kind of message is its own text", () => {
    const r = makeStreamRedactor([KEY]);
    r(msg("agent_message_chunk", `the key is ${KEY.slice(0, 12)}`));
    const thought = msg("agent_thought_chunk", KEY.slice(12));
    expect(r(thought)).toBe(thought);
    expect(r(msg("agent_message_chunk", KEY.slice(12)))).toBe(msg("agent_message_chunk", ""));
  });

  test("a URL, a path and a short value named like a secret are replaced whole, never guessed at from a beginning", () => {
    const values = ["https://auth.example.com/oauth/token", "/Users/someone/.keys/service.json", "hunter2"];
    const r = makeStreamRedactor(values);
    for (const line of ["read https://", "in /Users/someone/.keys/", "hunt", "er2 is gone"]) expect(r(line)).toBe(line);
    expect(r(`at ${values[0]} now`)).toBe("at [redacted] now");
    expect(r(`pw ${values[2]}`)).toBe("pw [redacted]");
  });
});

describe("makeStreamRedactor: which values are looked for in pieces (N27, N28)", () => {
  test("a weak password is replaced whole only, so ordinary words are left alone", () => {
    const r = makeStreamRedactor(["password123"]);
    expect(r("Enter your password")).toBe("Enter your password");
    expect(r("it is password123")).toBe("it is [redacted]");
  });

  test("a base64 secret that begins with a slash is no path: a beginning of it is hidden too", () => {
    const secret = "/9j4AAQSkZJRgABAQAAAQABAAD2wCEAAoH";
    const r = makeStreamRedactor([secret]);
    expect(r(`the key is ${secret.slice(0, 14)}`)).toBe("the key is [redacted]");
  });

  test("N39: a long password with a digit does not take its ordinary beginning with it", () => {
    const r = makeStreamRedactor(["password2026secure"]);
    expect(r("Enter your password")).toBe("Enter your password");
    expect(r("it is password2026secure")).toBe("it is [redacted]");
  });

  test("N39: a generated key with no digit is hidden in pieces too", () => {
    const key = "AIzaSyTeStKeYwItHoUtAnYdIgItSaTaLl";
    const r = makeStreamRedactor([key]);
    expect(r(`the key is ${key.slice(0, 14)}`)).toBe("the key is [redacted]");
    expect(r(key.slice(14))).toBe("");
  });

  test("a path under a usual root, or one that names a file, is still a path", () => {
    const values = ["/etc/agetor/secrets/token2", "/srv9/keys/service-account-1.json"];
    const r = makeStreamRedactor(values);
    for (const v of values) expect(r(`see ${v.slice(0, 12)}`)).toBe(`see ${v.slice(0, 12)}`);
  });
});

describe("escalateStop: SIGINT, SIGTERM after one wait, SIGKILL after another", () => {
  /** A scripted agent: it leaves at the `exitsAfter`th signal (1 for SIGINT, 2 for SIGTERM, 3 for SIGKILL), or never. */
  function scripted(exitsAfter: number | null, alreadyGone = false) {
    const events: string[] = [];
    let gone = alreadyGone;
    let signals = 0;
    let exit!: () => void;
    const leaderExited = new Promise<void>((r) => {
      exit = r;
      if (alreadyGone) r();
    });
    const steps = {
      leaderGone: () => gone,
      leaderExited,
      signalGroup: (signal: StopSignal) => {
        events.push(signal);
        signals += 1;
        if (exitsAfter !== null && signals >= exitsAfter) {
          gone = true;
          exit();
        }
      },
      sweepGroup: () => events.push("sweep"),
    };
    // A fake clock: a wait is recorded and ends at once with "the agent has gone" or "the time ran out".
    const waits: number[] = [];
    const wait = async (ms: number): Promise<boolean> => {
      waits.push(ms);
      await Promise.resolve();
      return gone;
    };
    return { steps, events, waits, wait };
  }

  test("an agent that ignores everything gets SIGINT, then SIGTERM after the wait, then SIGKILL after another", async () => {
    const s = scripted(3);
    await escalateStop(s.steps, 5000, s.wait);
    expect(s.events).toEqual(["SIGINT", "SIGTERM", "SIGKILL", "sweep"]);
    expect(s.waits).toEqual([5000, 5000]); // 5 s to SIGTERM, 10 s in all to SIGKILL
  });

  test("an agent that leaves at SIGINT is not signalled again, and its group is swept", async () => {
    const s = scripted(1);
    await escalateStop(s.steps, 5000, s.wait);
    expect(s.events).toEqual(["SIGINT", "sweep"]);
    expect(s.waits).toEqual([5000]);
  });

  test("an agent that leaves at SIGTERM is never sent SIGKILL", async () => {
    const s = scripted(2);
    await escalateStop(s.steps, 5000, s.wait);
    expect(s.events).toEqual(["SIGINT", "SIGTERM", "sweep"]);
  });

  test("an agent that had already gone gets no signal and no sweep", async () => {
    const s = scripted(null, true);
    await escalateStop(s.steps, 5000, s.wait);
    expect(s.events).toEqual([]);
    expect(s.waits).toEqual([]);
  });

  test("the default wait is real time and ends early when the agent leaves", async () => {
    const s = scripted(1);
    const t0 = Date.now();
    await escalateStop(s.steps, 60_000);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(s.events).toEqual(["SIGINT", "sweep"]);
  });
});

describe("ownGroupSteps: a group that cannot be signalled must not hang the stop", () => {
  /** A leader that ends when SIGKILL reaches it, by its group (when there is one) or through its own handle. */
  function leaderOf(groupExists: boolean) {
    const calls: string[] = [];
    let exit!: () => void;
    const exited = new Promise<void>((r) => (exit = r));
    const state = { exitCode: null as number | null, signalCode: null as NodeJS.Signals | null };
    const die = (): void => {
      state.signalCode = "SIGKILL";
      exit();
    };
    const leader: GroupLeader = {
      pid: 4242,
      get exitCode() {
        return state.exitCode;
      },
      get signalCode() {
        return state.signalCode;
      },
      exited,
      kill: () => {},
    };
    const seams = {
      signalGroup: (pid: number, signal: NodeJS.Signals): boolean => {
        calls.push(`group ${pid} ${signal}`);
        if (groupExists && signal === "SIGKILL") die();
        return groupExists;
      },
      killLeader: (): void => {
        calls.push("kill leader");
        die();
      },
      groupExists: (): boolean => groupExists,
    };
    return { leader, seams, calls, state, die };
  }
  const instant = async (): Promise<boolean> => false; // every wait runs out at once
  const withLimit = <T,>(p: Promise<T>): Promise<T | "hung"> => Promise.race([p, new Promise<"hung">((r) => setTimeout(() => r("hung"), 1500))]);

  test("the group does not exist while the leader lives: the leader is killed through its own handle and the stop ends", async () => {
    const t = leaderOf(false);
    expect(await withLimit(escalateStop(ownGroupSteps(t.leader, t.seams), 5000, instant))).toBeUndefined(); // "hung" without the fallback
    // The group is empty once the leader is gone: nothing is signalled after that (its number may be anyone's).
    expect(t.calls).toEqual(["group 4242 SIGINT", "group 4242 SIGTERM", "group 4242 SIGKILL", "kill leader"]);
  });

  test("the group exists: the leader is never killed through its own handle", async () => {
    const t = leaderOf(true);
    expect(await withLimit(escalateStop(ownGroupSteps(t.leader, t.seams), 5000, instant))).toBeUndefined();
    expect(t.calls).toEqual(["group 4242 SIGINT", "group 4242 SIGTERM", "group 4242 SIGKILL", "group 4242 SIGKILL"]);
  });

  test("a group seen empty is never signalled again, even when the number belongs to a new group by then", () => {
    const t = leaderOf(true);
    let exists = true;
    const steps = ownGroupSteps(t.leader, { ...t.seams, groupExists: () => exists });
    t.die();
    steps.sweepGroup(); // a straggler is there: it is ended
    expect(t.calls).toEqual(["group 4242 SIGKILL"]);
    exists = false;
    expect(steps.groupEmpty()).toBe(true); // seen empty
    exists = true; // a stranger's group took the number
    steps.sweepGroup();
    expect(steps.groupEmpty()).toBe(true);
    expect(t.calls).toEqual(["group 4242 SIGKILL"]); // not signalled again
  });

  test("a sweep that finds the group empty signals nothing", () => {
    const t = leaderOf(false);
    t.die();
    ownGroupSteps(t.leader, t.seams).sweepGroup();
    expect(t.calls).toEqual([]);
  });

  test("leaderOnlySteps signals the agent's own process through its handle and never a group", () => {
    const signals: Array<string | number | undefined> = [];
    const state = { exitCode: null as number | null, signalCode: null as NodeJS.Signals | null };
    const leader: GroupLeader = { pid: 4242, get exitCode() { return state.exitCode; }, get signalCode() { return state.signalCode; }, exited: new Promise(() => {}), kill: (s) => void signals.push(s) };
    const steps = leaderOnlySteps(leader);
    steps.signalGroup("SIGINT");
    steps.sweepGroup();
    steps.signalGroup("SIGTERM");
    state.exitCode = 0;
    steps.signalGroup("SIGKILL"); // gone: not signalled
    expect(signals).toEqual(["SIGINT", "SIGTERM"]);
  });

  test("a leader that has gone is not signalled by the steps", () => {
    const t = leaderOf(false);
    t.die();
    ownGroupSteps(t.leader, t.seams).signalGroup("SIGINT");
    expect(t.calls).toEqual([]);
  });
});
