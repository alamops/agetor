// A pass-through in front of a real ACP stub (cursor, fx or agy fixtures), for the kill tests of T80b
// (`kill-acp.it.test.ts`; docs/plans/agent-host-claude-sdk.md section 5, ledger K1 to K11).
//
// The agent host runs THIS file as the agent: `bun kill2-gate-agent-test-util.ts <argv of the real stub...>`. It starts the real stub
// as its child, copies stdin to the stub and the stub's stdout and stderr to its own, line for line and in order, and
// changes exactly one thing: the answer to a `session/prompt` request (the line that ENDS the turn; or to the methods named
// by KILL2_GATE_HOLD_METHODS, comma separated, such as `session/new` for "the agent has not given a session id yet") is
// held back until the file named by KILL2_GATE_RELEASE exists. Everything the stub says before that answer (message chunks, tool calls,
// a permission or question request) goes through at once, so the turn is open and visibly alive for as long as the test
// wants, and ends by itself the moment the test creates the file. That gives a turn of a real stub a length the test
// controls, without a timer anywhere and without touching the fixtures.
//
// With KILL2_GATE_RELEASE unset the gate holds nothing (an ungated run of the same stub).
//
// Signals: SIGTERM and SIGINT go to the stub and end this process when the stub has ended; stdin closing closes the
// stub's stdin. The host's own stop ends the process group, so nothing is left behind.

import { existsSync, readFileSync } from "node:fs";
import { coreSpawn } from "../core-spawn.ts";

// Shim mode: a CLI shim is a two-line `#!bun` script that only imports this file (one command line for its whole life, which the host
// needs to verify a leftover agent). The shim's settings are the JSON file beside it (`<shim>.json`): the stub, the version and help
// text, whether the stub answers everything, and the scenario file the test rewrites for each launch. Without that file this
// process is the gate itself, started with the stub's argv (or KILL2_GATE_ARGV).
interface ShimConfig {
  bun: string;
  stub: string;
  version: string;
  help: string;
  passThrough: boolean;
  scenario: string;
}
const shimFile = `${process.argv[1] ?? ""}.json`;
const shim: ShimConfig | null = existsSync(shimFile) ? (JSON.parse(readFileSync(shimFile, "utf8")) as ShimConfig) : null;
if (shim) {
  if (existsSync(shim.scenario)) Object.assign(process.env, JSON.parse(readFileSync(shim.scenario, "utf8")));
  const args = process.argv.slice(2);
  if (args.includes("acp") || shim.passThrough) {
    process.env.KILL2_GATE_ARGV = JSON.stringify([shim.bun, shim.stub, ...args]);
  } else {
    if (args[0] === "--version") console.log(shim.version);
    else if (args[0] === "--help") console.log(shim.help);
    else process.exitCode = 1;
    process.exit(process.exitCode ?? 0);
  }
}

// The real stub's argv: KILL2_GATE_ARGV (a JSON array, set by shim mode above) or the arguments of this process.
const argv: string[] = process.env.KILL2_GATE_ARGV ? (JSON.parse(process.env.KILL2_GATE_ARGV) as string[]) : process.argv.slice(2);
if (argv.length === 0) {
  process.stderr.write("kill2-gate-agent-test-util: no argv\n");
  process.exit(2);
}
const releaseFile = process.env.KILL2_GATE_RELEASE ?? "";
const holdMethods = new Set((process.env.KILL2_GATE_HOLD_METHODS ?? "session/prompt").split(",").map((m) => m.trim()).filter(Boolean));

const child = coreSpawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env } as Record<string, string> });
const promptIds = new Set<string>();

/** Lines the stub wrote, in order; one reader drains them, holding at a held answer. */
const queue: string[] = [];
let draining = false;

function isPromptAnswer(line: string): boolean {
  let msg: { id?: unknown; method?: unknown; result?: unknown; error?: unknown };
  try {
    msg = JSON.parse(line);
  } catch {
    return false;
  }
  if (msg.method !== undefined || msg.id === undefined) return false;
  if (msg.result === undefined && msg.error === undefined) return false;
  return promptIds.has(JSON.stringify(msg.id));
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const line = queue[0]!;
      if (releaseFile !== "" && isPromptAnswer(line)) {
        while (!existsSync(releaseFile)) await Bun.sleep(25);
      }
      queue.shift();
      process.stdout.write(`${line}\n`);
    }
  } finally {
    draining = false;
  }
}

async function pump(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      onLine(line);
    }
  }
  if (buf !== "") onLine(buf);
}

const out = pump(child.stdout as ReadableStream<Uint8Array>, (line) => {
  queue.push(line);
  void drain();
});
const err = pump(child.stderr as ReadableStream<Uint8Array>, (line) => process.stderr.write(`${line}\n`));

const input = pump(Bun.stdin.stream(), (line) => {
  try {
    const msg = JSON.parse(line) as { id?: unknown; method?: unknown };
    if (typeof msg.method === "string" && holdMethods.has(msg.method) && msg.id !== undefined) promptIds.add(JSON.stringify(msg.id));
  } catch {
    /* not JSON: passed on as it is */
  }
  (child.stdin as { write(s: string): number }).write(`${line}\n`);
  (child.stdin as unknown as { flush?: () => void }).flush?.();
}).then(() => {
  try {
    (child.stdin as unknown as { end(): void }).end();
  } catch {
    /* the stub is gone */
  }
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    try {
      child.kill(sig);
    } catch {
      /* gone */
    }
    // A held answer is dropped with the stop: nobody is left to read it.
    void child.exited.then(() => process.exit(1));
  });
}

const code = await child.exited;
await Promise.allSettled([out, err]);
while (queue.length > 0 || draining) await Bun.sleep(10);
void input;
process.exit(code ?? (child.signalCode ? 1 : 0));
