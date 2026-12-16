import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// Static guard for "no code reads a terminal screen or starts tmux" (docs/plans/agent-host-claude-sdk.md, C6, T70).
// Agents run on an agent host; the only code that may still know about a terminal multiplexer is `src/bun/legacy-tmux/`,
// which follows the sessions an earlier build left (it reads their files and ends the processes it recorded; it never
// starts one). Everywhere else under `src/` and `e2e/` the word `tmux` may appear only as:
//
//   1. the `legacy-tmux` directory and its exports (`sweepLegacyTmux`, ...),
//   2. the kept database name: the `runs.tmux_session` column and the `tmuxSession` field of a run,
//   3. the kept card names (the phone protocol's `tmux-prompts` route and the `tmux_prompt` card kind, plan P8 and §9):
//      KEPT_CARD_NAMES below, nothing broader,
//   4. a file under `src/bun/migrations/` (old migrations are never edited),
//   5. a line that tells history: it also carries one of HISTORY_MARKERS ("legacy", "earlier build", "no longer",
//      "removed", "used to" ...), whether it is a comment, a trailing comment or a test title or fixture string about a
//      session an earlier build left. A line that says tmux is used today has no marker and fails,
//   6. a line of RETIRED_SURFACE_FILES: the two tests that pin that a removed route or setting stays gone,
//   7. one quoted word in the voice-dictation vocabulary (SPOKEN_WORD_FILES): a developer may say "tmux" out loud, and the
//      speech model is primed to spell it; the line holds nothing but quoted words.
//
// A line that spawns tmux, imports a tmux module, or names the `AGETOR_TMUX_*` seams fails whatever its words. A file whose
// name contains `tmux` fails unless it is in KEPT_FILES.

const ROOT = path.resolve(import.meta.dir, "..", "..");
const SCAN_DIRS = ["src", "e2e", "scripts", ".github"];
/** Single files outside those folders that build, package or release the app. */
const SCAN_FILES = ["electrobun.config.ts", "package.json"];
const THIS_FILE = "src/bun/no-tmux.test.ts";
const SKIP_DIR_PARTS = ["node_modules", "legacy-tmux", "migrations", ".git", "dist", "build"];
const TEXT_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".css", ".html", ".sh", ".sql", ".txt", ".yml", ".yaml", ".ps1", ".cs", ".swift",
]);

/** The kept names, as an exact set of identifiers (a token is a run of `[A-Za-z0-9_./-]` around the word). */
export const KEPT_CARD_NAMES = [
  // the card kind and its route
  "tmux_prompt",
  "tmux-prompts",
  // the card's types and helpers (interactions.ts, shared/types.ts, mainview)
  "TmuxPromptRequest",
  "TmuxPromptChoice",
  "TmuxPromptAnswer",
  "TmuxPromptAnswerBody",
  "TmuxPromptCard",
  "PendingTmuxPrompt",
  "registerTmuxPrompt",
  "findTmuxPromptById",
  "answerTmuxPrompt",
  "tmuxPrompts",
  "tmuxPromptsSize",
  // the phone's choice classes (shared/tmux-choice-class.ts)
  "classifyTmuxChoice",
  "TmuxChoiceClass",
  "tmuxChoice",
  "tmuxChoiceLabel",
  "TmuxChoiceLike",
  // the phone protocol's card target kind and its content source
  "tmux-card",
  "tmuxCard",
  "tmux-choice-class",
  // the kept database name
  "tmux_session",
  "tmuxSession",
] as const;

/** Whole files that keep a tmux name because they are the card's code (the names above) or an old migration. */
const KEPT_FILES = new Set([
  "src/shared/tmux-choice-class.ts",
  "src/shared/tmux-choice-class.test.ts",
  "src/bun/server-tmux-prompt-answer.test.ts",
  "src/mainview/lib/tmux-prompt.ts",
  "src/mainview/lib/tmux-prompt.test.ts",
]);

/** Tests that pin a removed route or setting stays gone: they have to name it. Code lines there only; spawns and imports still fail. */
const RETIRED_SURFACE_FILES = new Set(["e2e/harness-behaviour-settings.spec.ts", "src/bun/route-policy-endpoint.test.ts"]);

/** Files holding the words a developer says out loud, so the dictation model spells them as written. A line there that is only
 *  a comma-separated list of quoted words may include `tmux` (it is a word the user speaks, not something Agetor runs). */
const SPOKEN_WORD_FILES = new Set(["src/shared/dictation.ts"]);
const QUOTED_WORD_LIST_LINE = /^\s*"[^"\n]+"(\s*,\s*"[^"\n]+")*\s*,?\s*$/;

/** The release gate and its test: `verifyNoMultiplexer` rejects a bundle that holds a terminal multiplexer, so the code and
 *  its comments and fixtures name the binaries by their file names. Spawns, imports and the retired seams still fail there. */
const REJECTION_FILES = new Set(["scripts/verify-release.ts", "scripts/verify-release.test.ts"]);

/** The retired test seams: never allowed to come back, in code or in a comment. */
const RETIRED_SEAMS = /AGETOR_TMUX_[A-Z_]+/;

/** A comment line with `tmux` in it must say it is history. */
const HISTORY_MARKERS =
  /\b(legacy|earlier (build|version|release|agetor)|older (build|version)|old (build|version|tmux)|tmux-based|used to|no longer|was removed|were removed|removed|before the update|until the update)\b/i;

/** The two terminal multiplexers Agetor never starts: `tmux`, and `psmux`, its Windows counterpart. Both are held to every rule below. */
const MULTIPLEXER_WORD = /tmux|psmux/i;

/** `Bun.spawn(["tmux"`, `coreSpawn([bin, "new-session"` style launches, whatever the surrounding words are. */
const SPAWN_OF_TMUX =
  /(Bun\.spawn(Sync)?|coreSpawn(Sync)?|spawnSync|execFile(Sync)?)\s*\(\s*(\[\s*)?[^)\n]*(tmux|psmux)/i;
const IMPORT_OF_TMUX = /(from\s+|import\s*\(\s*|require\s*\(\s*)["'][^"']*(tmux|psmux)[^"']*["']/i;

function listFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(path.join(ROOT, dir))) {
    if (SKIP_DIR_PARTS.includes(name)) continue;
    const rel = `${dir}/${name}`;
    const abs = path.join(ROOT, rel);
    const st = statSync(abs);
    if (st.isDirectory()) listFiles(rel, out);
    else out.push(rel);
  }
  return out;
}

const KEPT_NAME_RE = new RegExp(`(?<![A-Za-z0-9])(${KEPT_CARD_NAMES.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![A-Za-z0-9])`, "g");

/** The source with every kept identifier removed, so what is left is tmux used as a word, a binary or an import. */
export function withoutKeptNames(line: string): string {
  let out = line.replace(/legacy[-_]?tmux|LegacyTmux|legacyTmux/g, "");
  out = out.replace(KEPT_NAME_RE, "");
  // a test id or a class that extends a kept name (`tmux-prompt-continue`, `tmuxPromptEntry`, `tmuxCard*`) is part of the card
  out = out.replace(/\btmux[-_]?prompt[-_A-Za-z0-9]*/gi, "").replace(/\b\w*[Tt]mux[-_]?[Pp]rompt\w*/g, "");
  return out;
}

function isCommentLine(line: string): boolean {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("#") || t.startsWith("<!--");
}

/** The `//` tail of a code line, or "" when it has none (a `//` right after `:` or a quote is a URL or a string). */
function trailingComment(line: string): string {
  for (let i = 0; i < line.length - 1; i++) {
    if (line[i] === "/" && line[i + 1] === "/" && !/[:"'`\\]/.test(line[i - 1] ?? "")) return line.slice(i);
  }
  return "";
}

export interface Violation {
  file: string;
  line: number;
  text: string;
  why: string;
}

/** Scan one file's text. `file` is the repo-relative path. Exported so the guard's own rules are tested below. */
export function scanText(file: string, text: string): Violation[] {
  const out: Violation[] = [];
  if (!MULTIPLEXER_WORD.test(text)) return out;
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, idx) => {
    if (!MULTIPLEXER_WORD.test(raw)) return;
    const add = (why: string): void => { out.push({ file, line: idx + 1, text: raw.trim().slice(0, 200), why }); };
    const rest = withoutKeptNames(raw);
    if (!MULTIPLEXER_WORD.test(rest)) return;
    const comment = isCommentLine(raw);
    if (SPAWN_OF_TMUX.test(raw) && !comment) { add("spawns tmux"); return; }
    if (IMPORT_OF_TMUX.test(raw) && !comment) { add("imports a tmux module"); return; }
    if (RETIRED_SEAMS.test(raw)) { add("names a retired AGETOR_TMUX_* seam"); return; }
    if (REJECTION_FILES.has(file)) return;
    if (SPOKEN_WORD_FILES.has(file) && QUOTED_WORD_LIST_LINE.test(raw)) return;
    if (comment) {
      if (!HISTORY_MARKERS.test(raw)) add("a comment that names tmux without telling history");
      return;
    }
    if (RETIRED_SURFACE_FILES.has(file)) return;
    const tail = trailingComment(raw);
    const code = tail ? raw.slice(0, raw.length - tail.length) : raw;
    if (!MULTIPLEXER_WORD.test(withoutKeptNames(code))) {
      if (!HISTORY_MARKERS.test(tail)) add("a trailing comment that names tmux without telling history");
      return;
    }
    if (!HISTORY_MARKERS.test(raw)) add("code names tmux without telling history");
  });
  return out;
}

function scanTree(): { violations: Violation[]; files: string[] } {
  const files = [...SCAN_DIRS.flatMap((d) => listFiles(d)), ...SCAN_FILES];
  const violations: Violation[] = [];
  for (const rel of files) {
    if (rel === THIS_FILE) continue;
    if (!TEXT_EXT.has(path.extname(rel))) continue;
    let text: string;
    try { text = readFileSync(path.join(ROOT, rel), "utf8"); } catch { continue; }
    violations.push(...scanText(rel, text));
  }
  return { violations, files };
}

function fmt(v: Violation[]): string[] {
  return v.map((x) => `${x.file}:${x.line}  [${x.why}]  ${x.text}`);
}

describe("no tmux outside legacy-tmux/", () => {
  const { violations, files } = scanTree();

  test("the scan sees the source tree and skips only what it names (guards against a vacuous pass)", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files).toContain("src/bun/orchestrator.ts");
    expect(files).toContain("e2e/fixtures.ts");
    // the build, packaging and release files are scanned too (a tmux dependency, step or script would be found there)
    expect(files).toContain("scripts/verify-release.ts");
    expect(files).toContain("scripts/build-windows.ts");
    expect(files.some((f) => f.startsWith(".github/workflows/") && f.endsWith(".yml"))).toBe(true);
    expect(files).toContain("electrobun.config.ts");
    expect(files).toContain("package.json");
    expect(files.some((f) => f.includes("/legacy-tmux/"))).toBe(false);
    expect(files.some((f) => f.includes("/migrations/"))).toBe(false);
  });

  test("no line of src/, e2e/, scripts/, .github/, electrobun.config.ts or package.json names tmux except the kept names and comments that tell history", () => {
    expect(fmt(violations)).toEqual([]);
  });

  test("no file is named for tmux outside legacy-tmux/ except the kept card files and the old migration", () => {
    const named = [...SCAN_DIRS.flatMap((d) => listFiles(d)), ...SCAN_FILES, ...listMigrations()]
      .filter((f) => MULTIPLEXER_WORD.test(path.basename(f)))
      .filter((f) => !KEPT_FILES.has(f) && f !== THIS_FILE)
      .filter((f) => f !== "src/bun/migrations/008_tmux_session.sql");
    expect(named).toEqual([]);
  });

  test("legacy-tmux/ never starts tmux either: no spawn of a tmux binary there", () => {
    const dir = "src/bun/legacy-tmux";
    const bad: string[] = [];
    for (const name of readdirSync(path.join(ROOT, dir))) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      const lines = readFileSync(path.join(ROOT, dir, name), "utf8").split(/\r?\n/);
      lines.forEach((l, i) => {
        if (isCommentLine(l)) return;
        if (SPAWN_OF_TMUX.test(l) || /["'`](new-session|new-window|send-keys|kill-server|start-server)["'`]/.test(l)) {
          bad.push(`${dir}/${name}:${i + 1}  ${l.trim()}`);
        }
      });
    }
    expect(bad).toEqual([]);
  });
});

function listMigrations(): string[] {
  const dir = "src/bun/migrations";
  return readdirSync(path.join(ROOT, dir)).map((n) => `${dir}/${n}`);
}

describe("the guard's own rules", () => {
  const scan = (text: string): string[] => scanText("src/bun/x.ts", text).map((v) => v.why);

  test("a tmux spawn fails, in every spelling", () => {
    expect(scan('const p = Bun.spawn(["tmux", "new-session"]);')).toEqual(["spawns tmux"]);
    expect(scan('await coreSpawn(["/usr/bin/tmux", "-L", "x"], { env });')).toEqual(["spawns tmux"]);
    expect(scan("coreSpawnSync([tmuxBin, 'has-session'])")).toEqual(["spawns tmux"]);
  });

  test("psmux is held to the same rules as tmux", () => {
    expect(scan('const p = Bun.spawn(["psmux", "new-session"]);')).toEqual(["spawns tmux"]);
    expect(scan('import { x } from "./psmux-control.ts";')).toEqual(["imports a tmux module"]);
    expect(scan("// psmux does not quote a command path")).toEqual(["a comment that names tmux without telling history"]);
    expect(scan("// an earlier build ran psmux on Windows")).toEqual([]);
    expect(scan("const bin = psmuxBin();")).toEqual(["code names tmux without telling history"]);
    expect(scanText("src/bun/psmux-x.ts", "const a = 1;")).toEqual([]);
  });

  test("an import of a tmux module fails", () => {
    expect(scan('import { x } from "./tmux-control.ts";')).toEqual(["imports a tmux module"]);
    expect(scan('const m = await import("./claude-tmux.ts");')).toEqual(["imports a tmux module"]);
  });

  test("a binary seam or a plain code mention fails", () => {
    expect(scan('process.env.AGETOR_TMUX_BIN = "/bin/echo";')).toEqual(["names a retired AGETOR_TMUX_* seam"]);
    expect(scan("// removed: AGETOR_TMUX_SOCKET")).toEqual(["names a retired AGETOR_TMUX_* seam"]);
    expect(scan("const sock = tmuxSocketName();")).toEqual(["code names tmux without telling history"]);
  });

  test("a code line or test title about an earlier build passes, and the retired-surface tests may name what they pin", () => {
    expect(scan('test("a server of an earlier build (a tmux session) is left alone", () => {});')).toEqual([]);
    expect(scan('procs.add(100, 1, "tmux -L x"); // the legacy server')).toEqual([]);
    expect(scan('test("a tmux session is killed", () => {});')).toEqual(["code names tmux without telling history"]);
    expect(scanText("e2e/harness-behaviour-settings.spec.ts", 'await expect(page.getByText("tmux for Claude Code")).toHaveCount(0);')).toEqual([]);
    expect(scanText("e2e/other.spec.ts", 'await expect(page.getByText("tmux for Claude Code")).toHaveCount(0);').length).toBe(1);
  });

  test("a comment that says tmux is in use fails; a history comment passes", () => {
    expect(scan("// the tmux session is killed here")).toEqual(["a comment that names tmux without telling history"]);
    expect(scan(" * pastes into the live tmux pane")).toEqual(["a comment that names tmux without telling history"]);
    expect(scan("// a run an earlier, tmux-based build started")).toEqual([]);
    expect(scan("// the legacy follower ends the old tmux server")).toEqual([]);
  });

  test("a trailing comment on a code line is held to the same rule", () => {
    expect(scan("const a = 1; // tmux hook")).toEqual(["a trailing comment that names tmux without telling history"]);
    expect(scan("const a = 1; // the old tmux name is gone")).toEqual([]);
    expect(scan("const a = 1; // no longer a tmux hook")).toEqual([]);
  });

  test("the kept names pass and nothing broader does", () => {
    expect(scan('const k = "tmux_prompt"; fetch(`/tmux-prompts/${id}/answer`);')).toEqual([]);
    expect(scan("const row = { tmuxSession: null }; // runs.tmux_session")).toEqual([]);
    expect(scan('import { registerTmuxPrompt } from "./interactions.ts";')).toEqual([]);
    expect(scan('import { x } from "./legacy-tmux/index.ts";')).toEqual([]);
    expect(scan("const tmuxPrompts = new Map(); // test id tmux-prompt-continue")).toEqual([]);
    expect(scan("const tmuxSessionCalls = [];")).toEqual(["code names tmux without telling history"]);
    expect(scan("const t = tmuxPromptsLike; tmuxBin();")).toEqual(["code names tmux without telling history"]);
    expect(scan('const k = "tmux-card"; src.tmuxCard(a, b);')).toEqual([]);
    expect(scan("const tmuxCardful = 1;")).toEqual(["code names tmux without telling history"]);
  });

  test("the dictation vocabulary may list the spoken word, and only as a bare quoted-word line in its own file", () => {
    const words = '  "cherry-pick", "branch", "worktree", "tmux",';
    expect(scanText("src/shared/dictation.ts", words)).toEqual([]);
    expect(scanText("src/bun/orchestrator.ts", words).map((v) => v.why)).toEqual(["code names tmux without telling history"]);
    expect(scanText("src/shared/dictation.ts", 'const t = "tmux";').map((v) => v.why)).toEqual(["code names tmux without telling history"]);
    expect(scanText("src/shared/dictation.ts", '  Bun.spawn(["tmux", "ls"]),').map((v) => v.why)).toEqual(["spawns tmux"]);
  });

  test("a tmux dependency, script, workflow step or packaging line in the build files fails", () => {
    const pkg = '"dev": "AGETOR_TMUX_BIN=tmux bun run dev",';
    expect(scanText("package.json", pkg).map((v) => v.why)).toEqual(["names a retired AGETOR_TMUX_* seam"]);
    expect(scanText("package.json", '"postinstall": "brew install tmux",').map((v) => v.why)).toEqual(["code names tmux without telling history"]);
    expect(scanText(".github/workflows/ci.yml", "      - run: brew install tmux").map((v) => v.why)).toEqual(["code names tmux without telling history"]);
    expect(scanText(".github/workflows/ci.yml", "# a job that installs tmux for the tests").map((v) => v.why)).toEqual(["a comment that names tmux without telling history"]);
    expect(scanText(".github/workflows/ci.yml", "# No job installs tmux: it was removed with the old build").map((v) => v.why)).toEqual([]);
    expect(scanText("electrobun.config.ts", 'copy: { "vendor/tmux": "bin/tmux" },').map((v) => v.why)).toEqual(["code names tmux without telling history"]);
    expect(scanText("scripts/build-x.ts", 'await Bun.spawn(["tmux", "-V"]);').map((v) => v.why)).toEqual(["spawns tmux"]);
    expect(scanText("scripts/build-x.ts", 'import { t } from "./vendor-tmux.ts";').map((v) => v.why)).toEqual(["imports a tmux module"]);
  });

  test("the release gate's own rejection code and its test may name the binaries it rejects, nothing else may", () => {
    const rule = 'const MULTIPLEXER_FILE = /^(?:(?:tmux|psmux)(?:\\.exe)?)$/i;';
    expect(scanText("scripts/verify-release.ts", rule)).toEqual([]);
    expect(scanText("scripts/verify-release.ts", "// no tmux, psmux or terminfo in any bundle")).toEqual([]);
    expect(scanText("scripts/verify-release.ts", 'coreSpawn(["tmux", "-V"])').map((v) => v.why)).toEqual(["spawns tmux"]);
    expect(scanText("scripts/verify-release.ts", "const a = process.env.AGETOR_TMUX_BIN;").map((v) => v.why)).toEqual(["names a retired AGETOR_TMUX_* seam"]);
    expect(scanText("scripts/verify-release-other.ts", rule).map((v) => v.why)).toEqual(["code names tmux without telling history"]);
  });

  test("the scan skips this file by name only, so a copy of its words elsewhere is found", () => {
    expect(scanText("src/bun/other.test.ts", 'spawn(["tmux"])').length).toBe(1);
  });
});
