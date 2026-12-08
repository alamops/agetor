// Static rules of the host's own sources (plan §3.1 rules 7 and 8, §7.1): it never reaches Agetor's
// API or database, loads everything at start, signals a pid from a file in one place only, and reads
// `AGETOR_*` variables in one place only.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const dir = import.meta.dir;
const sources = readdirSync(dir)
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith("-test-util.ts"))
  .map((f) => ({ name: f, code: stripComments(readFileSync(path.join(dir, f), "utf8")) }));

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .split("\n")
    .map((l) => (/^\s*\/\//.test(l) ? "" : l.replace(/\s\/\/ .*$/, "")))
    .join("\n");
}

const named = (n: string) => sources.find((s) => s.name === n)!;

describe("host sources", () => {
  test("there are host sources to check", () => {
    for (const n of ["protocol.ts", "log.ts", "paths.ts", "main.ts", "pipe-mode.ts", "acp-auto-reply.ts", "process-tree.ts", "socket-server.ts", "acp-mode.ts", "host-config.ts", "mode.ts"]) {
      expect(sources.map((s) => s.name)).toContain(n);
    }
  });

  test("the host imports no database, API client, server or token module and never calls fetch", () => {
    const forbidden = /from\s+"\.\.\/(db[\w-]*|server|api-config|route-policy|core-creds|agetor-client|orchestrator|interactions)(\.ts)?"|\bfetch\(|AGETOR_API_PORT|API_TOKEN|CLI_TOKEN/;
    for (const s of sources) {
      const hit = forbidden.exec(s.code);
      // main.ts names AGETOR_API_TOKEN once: the list of variables it removes
      if (s.name === "main.ts" && hit?.[0] === "API_TOKEN") continue;
      expect(hit?.[0], `${s.name} reaches Agetor`).toBeUndefined();
    }
    expect(named("main.ts").code.match(/API_TOKEN/g)).toHaveLength(1);
  });

  test("rule 7: nothing is imported late and no worker starts", () => {
    for (const s of sources) {
      expect(/\bimport\s*\(/.test(s.code), `${s.name} has a dynamic import`).toBe(false);
      expect(/\brequire\s*\(/.test(s.code), `${s.name} calls require`).toBe(false);
      expect(/new\s+Worker\b|worker_threads/.test(s.code), `${s.name} starts a worker`).toBe(false);
    }
  });

  test("a spawn is always coreSpawn, never a raw Bun.spawn or child_process", () => {
    for (const s of sources) {
      expect(/Bun\.spawn|spawnSync|child_process|Bun\.\$/.test(s.code), `${s.name} spawns directly`).toBe(false);
    }
  });

  test("§7.1: a process id is signalled in process-tree.ts only", () => {
    for (const s of sources) {
      if (s.name === "process-tree.ts") continue;
      expect(/process\.kill\(|\.kill\(/.test(s.code), `${s.name} signals a process`).toBe(false);
    }
  });

  test("AGETOR_* variables are read in host-config.ts only (pipe-mode.ts writes AGETOR_DISCLAIM_BIN for coreSpawn)", () => {
    for (const s of sources) {
      if (s.name === "host-config.ts") continue;
      const reads = [...s.code.matchAll(/(?:process\.)?env\.AGETOR_\w+(?!\w)(\s*=(?!=))?/g)].filter((m) => !m[1]);
      expect(reads.map((m) => m[0]), `${s.name} reads an AGETOR_ variable`).toEqual([]);
    }
  });
});
