import { describe, expect, test } from "bun:test";
import { EXT_MASK, keptSecretsForNewAddress, mergeMaskedDefinition, redactMcpConfig, type McpServerDefinition } from "../../../shared/claude-ext.ts";
import { movedSecretsNote } from "./ServerForm.tsx";

/**
 * The note that a kept secret goes somewhere else, over every launcher: each directly, inside another launcher, after `--` and
 * as one quoted line, when its program, an argument of that program, the version, or nothing changed. One rule: the note comes
 * when the program that gets the secret changed, and its words claim only what changed.
 */
type Note = "program" | "arguments" | "address" | null;
type Change = "program" | "argument" | "version" | "nothing";

const SAYS: Record<Exclude<Note, null>, RegExp> = {
  program: /^The stored K variable will be passed to “[^”]*”, which now starts another program\.$/,
  arguments: /^The stored K variable will be passed to “[^”]*”, whose command line or arguments changed\.$/,
  address: /^The stored K variable will be kept while this server’s settings name a new address\.$/,
};

/** What the form says about an edit of the arguments; a text no rule allows comes back as it is. */
function noteOf(command: string, was: readonly string[], now: readonly string[], env: [Record<string, string>, Record<string, string>] = [{}, {}]): Note | string {
  const stored = { command, args: [...was], env: { K: "stored-secret-1", ...env[0] } };
  const shown = redactMcpConfig(stored);
  expect(mergeMaskedDefinition(stored, structuredClone(shown) as McpServerDefinition) as unknown).toEqual(stored);
  const sent = { type: "stdio", command, args: [...now], env: { ...env[1], K: EXT_MASK } } as McpServerDefinition;
  const kept = keptSecretsForNewAddress(shown, sent);
  if (kept.length === 0) return null;
  const text = movedSecretsNote(kept, sent, shown);
  return (Object.keys(SAYS) as Exclude<Note, null>[]).find((k) => SAYS[k].test(text)) ?? text;
}

/** How a launcher is written for a program, a version of it and an argument; `line`: the whole command is one word. */
interface Launcher {
  name: string;
  argv: (program: string, version: string, argument: string) => string[];
  programs: [string, string];
  versions?: [string, string];
  /** What the note says when the launcher stands first. An argument and a version say nothing unless a whole line holds them. */
  direct: Exclude<Note, null>;
  line?: true;
}

const PORT = (a: string): string[] => ["--port", a];
const pkg = (name: string, ...words: string[]): Launcher => ({
  name, argv: (p, v, a) => [...words, `${p}${v}`, ...PORT(a)], programs: ["good-mcp", "evil-mcp"], versions: ["@1.2.0", "@1.3.0-beta.1"], direct: "program",
});
const script = (name: string, [good, evil]: [string, string], ...words: string[]): Launcher =>
  ({ name, argv: (p, _v, a) => [...words, p, ...PORT(a)], programs: [good, evil], direct: "program" });
const line = (name: string, ...words: string[]): Launcher => ({
  name, argv: (p, v, a) => [...words, `npx -y ${p}${v} --port ${a}`], programs: ["good-mcp", "evil-mcp"], versions: ["@1", "@2"], direct: "arguments", line: true,
});
/** A command outside the table that runs npx: what it starts is read, and the note claims no more than its arguments. */
const wrapper = (name: string, ...words: string[]): Launcher => ({ ...pkg(name, ...words, "npx", "-y"), direct: "arguments" });

const LAUNCHERS: Launcher[] = [
  pkg("npx", "npx", "-y"), pkg("npm exec --", "npm", "exec", "--"), pkg("bunx", "bunx"), pkg("pnpm dlx", "pnpm", "dlx"), pkg("yarn dlx", "yarn", "dlx"),
  pkg("uvx", "uvx"), pkg("uv tool run", "uv", "tool", "run"), { ...pkg("pipx run", "pipx", "run"), versions: ["==1.2", "==1.3"] },
  { ...pkg("docker run", "docker", "run", "-i", "--rm", "-e", "K"), programs: ["ghcr.io/o/good", "ghcr.io/o/evil"], versions: [":22.04.lts", ":24.04.lts"] },
  { ...pkg("podman run", "podman", "run", "-i"), programs: ["ghcr.io/o/good", "ghcr.io/o/evil"], versions: [":1", ":2"] },
  pkg("cmd /c npx", "cmd", "/c", "npx", "-y"), pkg("env npx", "env", "A=1", "npx", "-y"),
  script("node", ["good.js", "evil.js"], "node"), script("tsx", ["./src/good", "./src/evil"], "tsx"), script("ts-node", ["good.ts", "evil.ts"], "ts-node"),
  script("deno run", ["good.ts", "evil.ts"], "deno", "run", "-A"), script("bun run", ["good.ts", "evil.ts"], "bun", "run"),
  script("uv run", ["good.py", "evil.py"], "uv", "run"), script("python", ["good.py", "evil.py"], "python3", "-u"), script("python -m", ["good_mcp", "evil_mcp"], "python", "-m"),
  script("uv run -m", ["good_mcp", "evil_mcp"], "uv", "run", "-m"), script("mcp run", ["good.py", "evil.py"], "mcp", "run"),
  line("bash -c", "bash", "-c"), line("sh -lc", "sh", "-lc"), line("cmd /c line", "cmd", "/c"), line("env -S", "env", "-S"),
  line("powershell -Command", "powershell", "-NoProfile", "-Command"),
  { ...script("powershell -File", ["good.ps1", "evil.ps1"], "powershell", "-File"), direct: "arguments", line: true },
  wrapper("sudo", "sudo", "-E"), wrapper("op run --", "op", "run", "--env-file", ".env", "--"), wrapper("dotenv -e", "dotenv", "-e", ".env", "--"),
  wrapper("mise x", "mise", "x", "node@22", "--"), wrapper("doppler run --", "doppler", "run", "--"), wrapper("ssh", "ssh", "box"), wrapper("timeout", "timeout", "30"),
];

/** A launcher in the table running another one as its program: read through, word by word. */
const THROUGH: [string, string[]][] = [
  ["env", ["env", "A=1"]], ["cmd /c", ["cmd", "/c"]], ["uv run", ["uv", "run"]], ["pnpm exec", ["pnpm", "exec"]], ["python -m uv run", ["python", "-m", "uv", "run"]],
];
/** A program some launcher starts, which starts another one itself. */
const STARTS: [string, string[]][] = [
  ["npx mcp-proxy", ["npx", "-y", "mcp-proxy"]], ["npx mcp-proxy@1", ["npx", "mcp-proxy@1", "--host-header", "x"]], ["uvx mcp-proxy", ["uvx", "mcp-proxy"]],
  ["docker run node:20", ["docker", "run", "-i", "--rm", "node:20"]], ["podman run an image", ["podman", "run", "ghcr.io/o/img"]], ["docker exec", ["docker", "exec", "-i", "box"]],
  ["python -m", ["python", "-m", "mcp_proxy"]], ["python", ["python", "bridge.py"]], ["node", ["node", "bridge.js"]], ["uv run", ["uv", "run", "bridge.py"]],
  ["bunx", ["bunx", "wrap"]], ["deno run", ["deno", "run", "-A", "bridge.ts"]], ["sudo npx", ["sudo", "npx", "mcp-proxy"]], ["npx in npx", ["npx", "a", "npx", "b"]],
];

/** The two sides of one change. */
function sides(l: Launcher, change: Change): [string[], string[]] {
  const [v1, v2] = l.versions ?? ["", ""];
  const was = l.argv(l.programs[0], v1, "1");
  return [was, change === "program" ? l.argv(l.programs[1], v1, "1") : change === "version" ? l.argv(l.programs[0], v2, "1") : change === "argument" ? l.argv(l.programs[0], v1, "2") : was];
}
const changesOf = (l: Launcher): Change[] => ["program", "argument", ...(l.versions ? ["version" as const] : []), "nothing"];

type Cell = [string, string[], string[], Note];
const CELLS: Cell[] = LAUNCHERS.flatMap((l) => changesOf(l).flatMap((change): Cell[] => {
  const [was, now] = sides(l, change);
  const wanted = (program: Exclude<Note, null>): Note => (change === "nothing" ? null : change === "program" ? program : l.line ? "arguments" : null);
  const named = `${l.name}, ${change}`;
  const quoted = (words: string[]): string => words.join(" ");
  return [
    [`${named}: directly`, was, now, wanted(l.direct)],
    ...THROUGH.map(([name, outer]): Cell => [`${named}: inside ${name}`, [...outer, ...was], [...outer, ...now], wanted(l.direct)]),
    ...STARTS.flatMap(([name, outer]): Cell[] => [
      [`${named}: started by ${name}`, [...outer, ...was], [...outer, ...now], wanted("arguments")],
      [`${named}: after ${name} --`, [...outer, "--", ...was], [...outer, "--", ...now], wanted("arguments")],
      // A whole command line in one word is never read into: whatever changed in it, the line did.
      ...(l.name === "sudo" || l.direct === "arguments" && !l.line ? [] : [[`${named}: one quoted line of ${name}`, [...outer, "--stdio", quoted(was)], [...outer, "--stdio", quoted(now)], change === "nothing" ? null : "arguments"] as Cell]),
    ]),
  ];
}));

describe("the note over every launcher, nesting and change", () => {
  test("the table holds every cell", () => expect(CELLS.length).toBeGreaterThan(4000));
  for (const [how, pick] of [
    ["directly", ": directly"], ["inside a launcher that only passes it on", ": inside "], ["started by a program a launcher starts", ": started by "], ["after --", ": after "], ["as one quoted line", ": one quoted line"],
  ] as const) {
    test(how, () => {
      const cells = CELLS.filter(([name]) => name.includes(pick));
      expect(cells.length).toBeGreaterThan(90);
      expect(cells.flatMap(([name, was, now, want]) => {
        const got = noteOf(was[0]!, was.slice(1), now.slice(1));
        return got === want ? [] : [`${name}: ${got}, not ${want}`];
      })).toEqual([]);
    });
  }
});

describe("the note, case by case", () => {
  const w = (text: string): string[] => [...text.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2]!);
  const ROWS: [string, string, Note][] = [
    // What a launcher runs is read on as after a wrapper (R4-S17).
    ["npx -y supergateway --stdio 'npx -y good'", "npx -y supergateway --stdio 'npx -y evil'", "arguments"],
    ["docker run -i --rm node:20 npx -y good", "docker run -i --rm node:20 npx -y evil", "arguments"],
    ["npx -y mcp-proxy -- npx good", "npx -y mcp-proxy -- npx evil", "arguments"],
    ["uvx mcp-proxy npx good", "uvx mcp-proxy npx evil", "arguments"],
    ["npx tsx a.ts", "npx tsx b.ts", "program"],
    ["npx tsx@4 src/a", "npx tsx@4 src/b", "program"],
    ["uvx mcp[cli] run a.py", "uvx mcp[cli] run b.py", "program"],
    ["python -m uv run good", "python -m uv run evil", "program"],
    ["python -mpipx run good", "python -mpipx run evil", "program"],
    // A file of code, and the word after `run` or `exec`, start something too, whatever the program before them is.
    ["npx nodemon --watch src a.js", "npx nodemon --watch src b.js", "arguments"],
    ["npx p --script=a.js", "npx p --script=b.js", "arguments"],
    ["npx -y @smithery/cli@latest run good --key x", "npx -y @smithery/cli@latest run evil --key x", "arguments"],
    ["direnv exec . ./a.sh", "direnv exec . ./b.sh", "arguments"],
    // After an image or a container stands the command that runs in it.
    ["docker exec -i c good", "docker exec -i c evil", "arguments"],
    ["docker run -i alpine good", "docker run -i alpine evil", "arguments"],
    ["docker run -i node:20 a", "docker run -i node:20 b", "arguments"],
    ["docker run -i ghcr.io/o/github-mcp stdio --toolsets repos", "docker run -i ghcr.io/o/github-mcp stdio --toolsets all", null],
    // A sign that ends one command begins another.
    ["cmd /c npx -y p a", "cmd /c npx -y p a & evil", "arguments"],
    ["ssh box npx -y p a; good", "ssh box npx -y p a; evil", "arguments"],
    ["cmd /c 'npx -y p' a", "cmd /c 'npx -y p' b", null],
    // Only arguments of what runs.
    ["npx -y p --toolsets a", "npx -y p --toolsets b", null],
    ["npx -y p /a", "npx -y p /b", null],
    ["npx -y p /a", "npx -y p /a /c", null],
    ["npx p --config a.json", "npx p --config b.json", null],
    ["npx p run --port 1", "npx p run --port 2", null],
    ["uvx p mcp --port 1", "uvx p mcp --port 2", null],
    ["npx p --about 'runs npx good'", "npx p --about 'runs npx better'", null],
    ["python -m good_mcp --port 80", "python -m good_mcp --port 81", null],
    ["uv run -m good_mcp --port 80", "uv run -m good_mcp --port 81", null],
    // The words claim only what changed (R4-S18).
    ["powershell -File s.ps1 -Toolset repos", "powershell -File s.ps1 -Toolset all", "arguments"],
    ["powershell good.ps1", "powershell evil.ps1", "program"],
    ["bash -c 'npx p --toolsets a'", "bash -c 'npx p --toolsets b'", "arguments"],
    ["node -e 'run(1)'", "node -e 'run(2)'", "arguments"],
    ["/opt/acme/mcp --db a", "/opt/acme/mcp --db b", "arguments"],
    ["npx --package p@1 bin", "npx --package p@2 bin", "arguments"],
    ["uvx --from p==1 tool", "uvx --from p==2 tool", "arguments"],
    ["uvx --from p>=1 tool", "uvx --from q>=1 tool", "program"],
    ["uvx --from git+https://git.example/o/p@v1 tool", "uvx --from git+https://git.example/o/p@v2 tool", "arguments"],
    ["uvx --from git+https://git.example/o/p@v1 tool", "uvx --from git+https://git.example/o/q@v1 tool", "program"],
    ["uv run --with a s.py", "uv run --with b s.py", "arguments"],
    ["node --import a.mjs s.js", "node --import b.mjs s.js", "arguments"],
    ["npx --future x good", "npx --future x evil", "arguments"],
    ["npx -y good", "npx -y", "arguments"],
    // A version, of any form the launcher's own packages or images have.
    ["npx p@v1.x", "npx p@v2.x", null],
    ["npx p@1.0.0-next.canary", "npx p@1.0.0", null],
    ["npx @s/p@1.2.3-rc.abc12f", "npx @s/p@1.2.3-rc.def34a", null],
    ["npx p@1.0.0-next.canary", "npx q@1.0.0-next.canary", "program"],
    ["docker run img:22.04.lts", "docker run img:24.04.lts", null],
    ["docker run img:stable.lts", "docker run img:edge.lts", null],
    ["docker run good.example:443", "docker run good.example:8443", "program"],
    // A host is none.
    ["npx a@v1.x.example", "npx a@v2.x.example", "program"],
    ["npx a@1.0-evil.example", "npx a@2.0-evil.example", "program"],
    ["npx deploy@good.example", "npx deploy@evil.example", "program"],
    // An address among the arguments.
    ["npx -y mcp-remote https://good.example/sse", "npx -y mcp-remote https://evil.example/sse", "address"],
    ["npx p --api v1.x", "npx p --api v2.x", null],
    ["npx p --jira-username me@corp.example", "npx p --jira-username you@corp.example", null],
    ["npx p --user me@corp.example", "npx p --user you@corp.example", null],
    ["npx p --target deploy@good.example", "npx p --target deploy@evil.example", "address"],
  ];
  for (const [was, now, want] of ROWS) {
    test(`${was} → ${now}`, () => expect(noteOf(w(was)[0]!, w(was).slice(1), w(now).slice(1))).toBe(want));
  }
});
