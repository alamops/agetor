#!/usr/bin/env bun
// Test-only: a gate in front of one of the repo's one-shot CLI stubs (fixtures/oneshot), for kill1-*.it.test.ts.
//
//   kill1-oneshot-gate-test-util.ts <gate dir> <stub script> <the CLI's own arguments...>
//
// It is the agent a real host runs. It starts the real stub with the prompt the host gave it and passes the stub's
// output on, EXCEPT that a prompt carrying `__kill1_gate_<name>__` has its output held after the first `after`
// lines (`__kill1_after_<n>__`, default 2) until the file `<gate dir>/<name>` exists. That makes "the agent is in
// the middle of its turn" a state the test controls with a positive signal (a file it writes), where the stubs
// only know "hang until a signal" or "finish at once". Without a gate marker (or for any call that is not a turn:
// `--version` and the like) it is a plain pass-through. The stub's own output, exit code and stderr are unchanged.

import { existsSync } from "node:fs";
import path from "node:path";
import { coreSpawn } from "../core-spawn.ts";

const [gateDir, stub, ...args] = process.argv.slice(2) as [string, string, ...string[]];

/** Whether this call is a turn (it carries a prompt), and whether the prompt rides on stdin. */
function turnShape(a: string[]): { turn: boolean; stdin: boolean } {
  if (a.includes("--version")) return { turn: false, stdin: false };
  if (a[0] === "exec") return { turn: true, stdin: true }; // codex
  if (a[0] === "run") return { turn: true, stdin: true }; // opencode 1.x
  if (a.includes("-p")) return { turn: true, stdin: false }; // gemini: the prompt is argv
  if (a.includes("--output-format") && a[0] !== "help") return { turn: true, stdin: true }; // copilot
  return { turn: false, stdin: false };
}

const shape = turnShape(args);
if (!shape.turn) {
  const child = coreSpawn([process.execPath, stub, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  process.exit(await child.exited);
}

const stdinText = shape.stdin ? await Bun.stdin.text() : "";
const prompt = `${args.join(" ")}\n${stdinText}`;
const gate = /__kill1_gate_([a-z0-9]+)__/.exec(prompt)?.[1] ?? null;
const after = Number(/__kill1_after_(\d+)__/.exec(prompt)?.[1] ?? "2");
const child = coreSpawn([process.execPath, stub, ...args], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
(child.stdin as unknown as { write(s: string): void; end(): void }).write(stdinText);
(child.stdin as unknown as { write(s: string): void; end(): void }).end();

const gateOpen = (): boolean => gate === null || existsSync(path.join(gateDir, gate));
let emitted = 0;
const held: string[] = [];
let writing: Promise<unknown> = Promise.resolve();
const write = (text: string): void => {
  writing = writing.then(() => Bun.write(Bun.stdout, text));
};
const flush = (): void => {
  if (held.length === 0 || !gateOpen()) return;
  write(held.splice(0).join(""));
};
const poll = setInterval(flush, 20);

const decoder = new TextDecoder();
let pending = "";
const onLine = (line: string): void => {
  if (emitted < after || (gateOpen() && held.length === 0)) {
    write(`${line}\n`);
    emitted++;
  } else {
    held.push(`${line}\n`);
    flush();
  }
};
for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
  pending += decoder.decode(chunk, { stream: true });
  let nl: number;
  while ((nl = pending.indexOf("\n")) >= 0) {
    onLine(pending.slice(0, nl));
    pending = pending.slice(nl + 1);
  }
}
if (pending !== "") onLine(pending);
const code = await child.exited;
while (held.length > 0) {
  flush();
  if (held.length > 0) await new Promise((r) => setTimeout(r, 20));
}
clearInterval(poll);
await writing;
process.exit(code);
