/**
 * The Skills tab of the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.10, §3.13): list, switch, reload,
 * create, and import from a folder or a Git address.
 *
 * An import is shown before it is made. The preview copies the files into a folder of Agetor's own and lists them from there with
 * a hash of each; the import writes exactly those bytes, so nothing that changes meanwhile, at the source or in the copy, is
 * installed unseen. Skills come from anywhere and can hold programs, so nothing here runs or follows any of it: the source folder
 * is read by a child process (disclaimed while the switch is on, docs/architecture/security.md), git runs without hooks,
 * submodules or prompts, and a symbolic link in a skill is refused.
 */

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, readdirSync } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  ExtContext,
  ExtSettingsResult,
  SkillCreateRequest,
  SkillCreateResponse,
  SkillImportFile,
  SkillImportPreview,
  SkillImportPreviewRequest,
  SkillImportRequest,
  SkillImportResponse,
  SkillRow,
  SkillScope,
  SkillsOpResult,
  SkillsReloadResponse,
  SkillsResponse,
  SkillState,
  SkillStateRequest,
} from "../../shared/claude-ext.ts";
import { cutTo, stripControls } from "../../shared/terminal-text.ts";
import type { Harness } from "../../shared/types.ts";
import { readCapped } from "../caller-fs.ts";
import { pickCloneDisplayLine, sanitizeCloneStderr } from "../clone.ts";
import type { listAgentCapabilities } from "../commands.ts";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { claudeConfigDirFor } from "../harness-config-root.ts";
import { ensurePlainDirUnder } from "../harness-file-transfer.ts";
import { endOwnChild, killOwnChild, readProcIdRetry } from "../host/process-tree.ts";
import { isPlainDirBelow, READ_NOFOLLOW, readTextNoFollow } from "../no-follow.ts";
import { IS_WINDOWS } from "../platform.ts";
import { copyTreeIntoTaskDir } from "../task-dir-fs.ts";
import { isObject, makeSettingsTab, member, type SettingsFileRead, type SettingsPlace, type SettingsTabDeps } from "./rules.ts";
import { ExtError, type AccountWrite, type ExtScope, type ExtSession, type ExtSessions } from "./types.ts";

export interface SkillsDeps extends SettingsTabDeps {
  sessions: Pick<ExtSessions, "get" | "live" | "turnOpen">;
  accountWrite: AccountWrite;
  /** `commands.ts`. It reads a project's tree in a disclaimed child, so no folder of a task is walked here. */
  listCapabilities: typeof listAgentCapabilities;
  /** Where previews are kept. */
  dataDir: string;
  /** Tests only. */
  now?: () => number;
  previewTtlMs?: number;
  gitTimeoutMs?: number;
}

export interface Skills {
  list(scope: ExtScope): Promise<SkillsResponse>;
  reload(scope: ExtScope): Promise<SkillsReloadResponse>;
  setState(scope: ExtScope, name: string, body: SkillStateRequest): Promise<ExtSettingsResult>;
  create(scope: ExtScope, body: SkillCreateRequest): Promise<SkillCreateResponse>;
  /** Can take as long as a clone. A `path` must have passed the route's path gate. */
  previewImport(scope: ExtScope, body: SkillImportPreviewRequest): Promise<SkillImportPreview>;
  importPreviewed(scope: ExtScope, body: SkillImportRequest): Promise<SkillImportResponse>;
}

const PREVIEW_TTL_MS = 10 * 60_000;
/** One per window or command line: a scope's next preview replaces its last one, and the oldest goes when there are more. */
const PREVIEWS_KEPT = 4;
const IMPORT_MAX_FILES = 1_000;
const IMPORT_MAX_BYTES = 32 * 1024 * 1024;
/** What is read from a folder before the skills in it are known. */
const SOURCE_MAX_BYTES = 2 * IMPORT_MAX_BYTES;
/** A cloned repository is searched for skills up to here. */
const SEARCH_MAX_ENTRIES = 50_000;
const SKILL_MD_MAX_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 120_000;
const TAR_TIMEOUT_MS = 30_000;
/** How long the output of a child that has exited is waited for: ssh can leave a connection open behind it. */
const DRAIN_MS = 2_000;

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DESCRIPTION_MAX_CHARS = 1_024;
const BODY_MAX_CHARS = 256 * 1024;
const SKILLS_IN_PROJECT = [".claude", "skills"] as const;
const STATES: readonly SkillState[] = ["on", "off", "user-invocable-only", "name-only"];

const invalid = (message: string): ExtError => new ExtError("invalid", message);
const errnoCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;

/* ── SKILL.md ───────────────────────────────────────────────────────────── */

/** On a disk that ignores case, Claude opens any spelling. */
const isSkillFile = (name: string): boolean => name.toLowerCase() === "skill.md";

/** `name` and `description` of the file's header; without one, the first line of text describes the skill. */
export function readSkillHeader(text: string): { name: string; description: string } {
  const body = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const header = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(body);
  const lines = header?.[1]!.split("\n") ?? [];
  const field = (key: string): string => {
    const at = lines.findIndex((l) => l.startsWith(`${key}:`));
    if (at < 0) return "";
    const first = lines[at]!.slice(key.length + 1).trim();
    const more: string[] = [];
    for (const line of lines.slice(at + 1)) {
      if (line.trim() !== "" && !/^[ \t]/.test(line)) break;
      more.push(line.trim());
    }
    // `>` and `|`, with or without their marks, start a block: the text is in the lines below.
    return unquote([/^[>|][+-]?\d?[+-]?$/.test(first) ? "" : first, ...more].filter(Boolean).join(" "));
  };
  const firstLine = () => body.slice(header?.[0].length ?? 0).split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("#")) ?? "";
  return { name: oneLine(field("name"), 200), description: oneLine(field("description") || firstLine(), DESCRIPTION_MAX_CHARS) };
}

function unquote(value: string): string {
  if (/^".*"$/.test(value)) {
    try {
      return String(JSON.parse(value));
    } catch {
      return value.slice(1, -1);
    }
  }
  return /^'.*'$/.test(value) ? value.slice(1, -1).replaceAll("''", "'") : value;
}

const oneLine = (text: string, max: number): string => cutTo(stripControls(text.replace(/\s+/g, " "), false).trim(), max);

/** Plain where YAML reads it back as the same text; a JSON string is a valid quoted one. */
const yamlText = (text: string): string => (/^[A-Za-z][^:#"'\\]*$/.test(text) && !/^(?:true|false|null|yes|no|on|off|y|n)$/i.test(text) ? text : JSON.stringify(text));

/** The name a skill's folder is installed under; null when nothing of the text can be one. */
function folderName(text: string): string | null {
  const name = text.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "").slice(0, 64).replace(/-+$/, "");
  return NAME.test(name) ? name : null;
}

/* ── Git addresses ──────────────────────────────────────────────────────── */

const ADDRESS_HINT = "Use an https:// address, or an SSH one like git@host:owner/repository.git";

/**
 * The address, or `ExtError`: only https and SSH, which run no program of the address's choosing. One that carries a user name or
 * password is refused, because the address is shown, kept in the preview and visible in the process list. `git`, the user every
 * Git host shares, is not a name in that sense. The message never repeats the address.
 */
export function checkGitAddress(raw: unknown): string {
  const address = typeof raw === "string" ? raw.trim() : "";
  if (address === "") throw invalid("The Git address is missing");
  if (address.length > 2_048 || address.startsWith("-") || /[\s\\\u0000-\u001f\u007f]/.test(address)) throw invalid(`That is not a Git address. ${ADDRESS_HINT}`);
  const credentials = () => invalid("This address carries a user name or password. Remove it: git uses the sign-in or key you have set up for that host");

  if (/^(?:https|ssh):\/\//i.test(address)) {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      throw invalid(`That is not a Git address. ${ADDRESS_HINT}`);
    }
    if (url.password !== "" || (url.username !== "" && !(url.protocol === "ssh:" && url.username === "git"))) throw credentials();
    // A query is where a token would be, and git has no use for either.
    if (url.search !== "" || url.hash !== "") throw invalid("Remove what follows ? or # from the Git address");
    if (/^(?:$|[-%])/.test(url.hostname) || /^\/*$/.test(url.pathname) || url.pathname.startsWith("/-")) {
      throw invalid(`That is not the address of a repository. ${ADDRESS_HINT}`);
    }
    return address;
  }
  if (address.includes("://") || address.includes("::")) throw invalid(`Agetor only copies from https and SSH addresses. ${ADDRESS_HINT}`);
  const scp = /^(?:([^@/]*)@)?([A-Za-z0-9][A-Za-z0-9._-]*):([^-/][^@]*|\/[^/-][^@]*)$/.exec(address);
  if (!scp) throw invalid(`That is not a Git address. ${ADDRESS_HINT}`);
  if (scp[1] !== undefined && scp[1] !== "git") throw credentials();
  return address;
}

const lastPart = (address: string): string => address.replace(/\/+$/, "").replace(/\.git$/i, "").split(/[/:]/).pop() ?? "";

/* ── Children ───────────────────────────────────────────────────────────── */

interface Ran {
  ok: boolean;
  stdout: Uint8Array;
  stderr: string;
  stopped: "timeout" | "too-large" | null;
}

/** One child to its end, bounded in time and output. It is stopped with whatever it started. */
async function run(argv: string[], o: { env?: Record<string, string | undefined>; stdin?: Uint8Array; maxStdout: number; timeoutMs: number }): Promise<Ran> {
  let proc: ReturnType<typeof coreSpawn>;
  try {
    proc = coreSpawn(argv, { env: childEnv({ LC_ALL: "C", ...o.env }), stdin: o.stdin ?? "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    return { ok: false, stdout: new Uint8Array(0), stderr: e instanceof Error ? e.message : String(e), stopped: null };
  }
  const enough = new AbortController();
  let stopped: Ran["stopped"] = null;
  const out = readCapped(proc.stdout as ReadableStream<Uint8Array>, o.maxStdout, enough.signal).then((read) => {
    if (read.truncated) {
      stopped = "too-large";
      killOwnChild(proc);
    }
    return read.bytes;
  });
  const errors = readCapped(proc.stderr as ReadableStream<Uint8Array>, 256 * 1024, enough.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), o.timeoutMs);
  });
  try {
    if ((await Promise.race([proc.exited, late])) === "late") {
      stopped = "timeout";
      // Read now and not at the start: while the child runs its pid is its own.
      const id = await readProcIdRetry(proc.pid);
      if (id === null || id === "lookup-failed") killOwnChild(proc);
      else await endOwnChild(proc, id);
    }
    clearTimeout(timer);
    timer = setTimeout(() => enough.abort(), DRAIN_MS);
    const [stdout, { bytes }] = await Promise.all([out, errors]);
    return { ok: stopped === null && proc.exitCode === 0, stdout, stderr: new TextDecoder().decode(bytes), stopped };
  } finally {
    clearTimeout(timer);
  }
}

const TAR = IS_WINDOWS ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar";
/** Without it macOS's tar packs every attribute of a file as one more file. */
const TAR_ENV = { COPYFILE_DISABLE: "1" };

const tooBig = (): ExtError =>
  invalid(`That is more than Agetor imports at once (${IMPORT_MAX_FILES} files, ${IMPORT_MAX_BYTES / 1024 / 1024} MB). Choose the folder of one skill.`);

/** Copies a folder of the user's into `to`. Links are copied as links, to be found and refused there. */
async function takeFolder(folder: string, to: string): Promise<void> {
  const unreadable = (why: string) => invalid(`Agetor could not read all of ${folder}, so nothing was taken from it${why ? `: ${why}` : ""}`);
  const packed = await run([TAR, "--exclude", ".git", "--exclude", "._*", "-cf", "-", "-C", folder, "."], { env: TAR_ENV, maxStdout: SOURCE_MAX_BYTES, timeoutMs: TAR_TIMEOUT_MS });
  if (packed.stopped === "too-large") throw tooBig();
  if (packed.stopped === "timeout") throw unreadable("it took too long. A macOS permission prompt may be waiting");
  if (!packed.ok) throw unreadable(firstLine(packed.stderr));
  const unpacked = await run([TAR, "-xf", "-", "-C", to], { env: TAR_ENV, stdin: packed.stdout, maxStdout: 1024, timeoutMs: TAR_TIMEOUT_MS });
  if (!unpacked.ok) throw unreadable(firstLine(unpacked.stderr));
}

const firstLine = (text: string): string => oneLine(text.split("\n").find((l) => l.trim() !== "") ?? "", 300);

/** These would point git at another repository, or make it copy files of the user's into the clone. */
const GIT_REPOSITORY_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE", "GIT_TEMPLATE_DIR", "GIT_PREFIX",
] as const;

/**
 * Clones the newest commit into `to`, with the user's own sign-in (credential helper, SSH key) and with nothing that asks: no
 * terminal prompt, no askpass window, no SSH question. No hook, template, submodule or protocol but the two the address may have.
 */
async function takeRepository(address: string, to: string, timeoutMs: number): Promise<void> {
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(GIT_REPOSITORY_ENV.map((key) => [key, undefined])),
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GIT_ALLOW_PROTOCOL: "https:ssh",
  };
  if (!process.env.GIT_SSH_COMMAND && !address.toLowerCase().startsWith("https:")) {
    // Both scopes by name: Agetor's own working folder can be a repository whose settings say nothing about this one.
    const own = await Promise.all(["--global", "--system"].map((s) => run(["git", "config", s, "--get", "core.sshCommand"], { env, maxStdout: 4096, timeoutMs: 5_000 })));
    if (!own.some((r) => r.ok && r.stdout.length > 0)) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  }
  const cloned = await run(
    [
      "git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "clone", "--quiet", "--depth", "1", "--single-branch", "--no-tags", "--no-recurse-submodules", "--template=", "--", address, to,
    ],
    { env, maxStdout: 64 * 1024, timeoutMs },
  );
  if (cloned.stopped === "timeout") throw invalid(`The repository did not arrive within ${Math.round(timeoutMs / 1000)} seconds, so nothing was taken from it`);
  if (!cloned.ok) throw invalid(`Git could not copy the repository: ${oneLine(pickCloneDisplayLine(sanitizeCloneStderr(cloned.stderr)), 300) || "it gave no reason"}`);
}

/* ── What an import holds ───────────────────────────────────────────────── */

/** Never part of a skill: git's own folder, and the files macOS leaves behind. */
const isLeftOut = (name: string): boolean => name === ".git" || name === ".DS_Store" || name.startsWith("._");

const SCRIPT_NAME = /\.(?:sh|bash|zsh|fish|command|py|rb|pl|php|lua|js|mjs|cjs|jsx|ts|mts|cts|tsx|ps1|psm1|bat|cmd|vbs|applescript|scpt|awk|tcl|r)$/i;

/** One file to install, below its skill's folder. `read` gives the bytes that were shown, or throws. */
interface FileToInstall {
  path: string;
  executable: boolean;
  read(): Promise<Uint8Array>;
}
interface SkillToInstall {
  name: string;
  files: FileToInstall[];
}

interface Preview {
  id: string;
  /** The scope that asked for it. */
  key: string;
  folder: string;
  skills: SkillToInstall[];
  expiresAt: number;
  importing: boolean;
  timer: ReturnType<typeof setTimeout>;
}

/** The folders below `root` that hold a SKILL.md, `""` for itself. What is inside a skill belongs to it. */
async function findSkills(root: string): Promise<string[]> {
  const found: string[] = [];
  const queue = [""];
  let seen = 0;
  for (let rel = queue.shift(); rel !== undefined; rel = queue.shift()) {
    const entries = await readdir(path.join(root, rel), { withFileTypes: true });
    if ((seen += entries.length) > SEARCH_MAX_ENTRIES) throw tooBig();
    if (entries.some((e) => isSkillFile(e.name))) {
      found.push(rel);
      continue;
    }
    for (const e of entries) if (e.isDirectory() && !isLeftOut(e.name) && e.name !== "node_modules") queue.push(rel === "" ? e.name : `${rel}/${e.name}`);
  }
  return found.sort();
}

/** Every file below a skill's folder, relative to it. Anything that is not a plain file is refused: what it leads to was never shown. */
async function listFiles(folder: string, shownAs: string): Promise<{ path: string; size: number; executable: boolean }[]> {
  const files: { path: string; size: number; executable: boolean }[] = [];
  const queue = [""];
  for (let rel = queue.shift(); rel !== undefined; rel = queue.shift()) {
    for (const e of (await readdir(path.join(folder, rel), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (isLeftOut(e.name)) continue;
      const at = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        queue.push(at);
        continue;
      }
      const shown = oneLine(shownAs === "" ? at : `${shownAs}/${at}`, 300);
      if (e.isSymbolicLink()) throw invalid(`${shown} is a symbolic link. Agetor does not import links, because they can lead out of the skill`);
      if (!e.isFile()) throw invalid(`${shown} is not a regular file, so the skill was not taken`);
      const st = await lstat(path.join(folder, at));
      files.push({ path: at, size: st.size, executable: (st.mode & 0o111) !== 0 });
      if (files.length > IMPORT_MAX_FILES) throw tooBig();
    }
  }
  return files;
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

async function readPlainFile(file: string, maxBytes: number): Promise<Uint8Array> {
  const handle = await open(file, READ_NOFOLLOW);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) throw new Error(`not a file of the expected size: ${file}`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** The copy of a folder keeps its modes, and nothing can be removed from a read-only one. */
async function removeTree(folder: string): Promise<void> {
  const remove = () => rm(folder, { recursive: true, force: true });
  const openUp = async (dir: string): Promise<void> => {
    await chmod(dir, 0o700);
    for (const e of await readdir(dir, { withFileTypes: true })) if (e.isDirectory()) await openUp(path.join(dir, e.name));
  };
  await remove().catch(async () => {
    await openUp(folder);
    await remove();
  });
}

/** Writes the skills below `folder`, one folder each. `folder` is new and Agetor's own. */
async function writeSkills(folder: string, skills: readonly SkillToInstall[]): Promise<void> {
  for (const skill of skills) {
    for (const f of skill.files) {
      const file = path.join(folder, skill.name, ...f.path.split("/"));
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, await f.read(), { flag: "wx", mode: f.executable ? 0o700 : 0o600 });
    }
  }
}

/* ── Where a row comes from ─────────────────────────────────────────────── */

const SOURCES: Record<SkillRow["source"], string> = {
  user: "All my projects",
  project: "Shared with the project",
  plugin: "A plugin",
  managed: "Managed by your organization",
  builtin: "Comes with Claude Code",
};

/** Claude's name for a source (F17). One it has not used before is taken for its own. */
function sourceOf(source: unknown, name: string): SkillRow["source"] {
  if (source === "userSettings") return "user";
  if (source === "projectSettings" || source === "localSettings") return "project";
  if (source === "policySettings") return "managed";
  return (typeof source === "string" && /^plugin/i.test(source)) || name.includes(":") ? "plugin" : "builtin";
}

const readOnly = (source: SkillRow["source"]): boolean => source === "plugin" || source === "managed";

/** The switch a file holds for a skill; undefined when it holds none. */
function overrideIn(file: SettingsFileRead, name: string): string | undefined {
  const value = member(member(file.json, "skillOverrides"), name);
  return typeof value === "string" ? value : undefined;
}

/** The state such an entry stands for. A word Agetor does not know is shown as "on". */
function stateIn(file: SettingsFileRead, name: string): SkillState {
  const stored = overrideIn(file, name) as SkillState;
  return STATES.includes(stored) ? stored : "on";
}

/** The settings files a skill's switch can be in, the one that wins first. Skill switches are copied in every stack, so the first account's file speaks for all. */
const PRECEDENCE = ["local-worktree", "local", "project", "user"] as const;
const byPrecedence = (files: readonly SettingsFileRead[]): SettingsFileRead[] =>
  PRECEDENCE.flatMap((source) => files.filter((f) => f.source === source));

/* ── The service ────────────────────────────────────────────────────────── */

export function makeSkills(deps: SkillsDeps): Skills {
  const now = deps.now ?? Date.now;
  const ttlMs = deps.previewTtlMs ?? PREVIEW_TTL_MS;
  const tab = makeSettingsTab(deps);
  const importsDir = path.join(deps.dataDir, "claude-ext-imports");

  const previews = new Map<string, Preview>();
  /** The folders below `importsDir` in use; any other one was left by a core that ended. */
  const inUse = new Set<string>();
  /** Counts installed skills. A child that answered before the last one has to look at its folders again. */
  let installs = 0;
  const childHasSeen = new Map<string, number>();

  async function openFolder(): Promise<string> {
    ensurePlainDirUnder(deps.dataDir, importsDir);
    chmodSync(importsDir, 0o700);
    const folder = path.join(importsDir, randomUUID());
    inUse.add(path.basename(folder));
    await mkdir(folder, { mode: 0o700 });
    return folder;
  }

  async function dropFolder(folder: string): Promise<void> {
    await removeTree(folder).catch((e: unknown) => {
      console.warn(`[agetor:claude-ext] could not remove ${folder}: ${errnoCode(e) ?? "error"}`);
    });
    inUse.delete(path.basename(folder));
  }

  async function sweepFolders(): Promise<void> {
    if (!isPlainDirBelow(deps.dataDir, importsDir)) return;
    for (const name of await readdir(importsDir)) if (!inUse.has(name)) await dropFolder(path.join(importsDir, name));
  }

  /** Forgets a preview and removes its files, or leaves that to the import that is reading them. */
  async function dropPreview(preview: Preview): Promise<void> {
    clearTimeout(preview.timer);
    previews.delete(preview.id);
    if (!preview.importing) await dropFolder(preview.folder);
  }

  async function harnessOf(id: string): Promise<Harness> {
    const harness = await deps.getHarness(id);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    return harness;
  }

  function liveSession(scope: ExtScope): ExtSession | undefined {
    return "task" in scope ? deps.sessions.live().find((s) => s.taskId === scope.task) : undefined;
  }

  /* Listing */

  /** Null when no session can tell: an older host or `claude`, one that ended, a lost request. The files are then the list. */
  async function askSession(scope: ExtScope): Promise<{ skills: SkillsOpResult["skills"]; kind: ExtSession["kind"] } | null> {
    try {
      const session = await deps.sessions.get(scope);
      if (session.kind === "child") {
        const key = `${session.harnessId}\0${session.cwd}`;
        const upTo = installs;
        if ((childHasSeen.get(key) ?? 0) !== upTo) {
          await session.call("reload-skills");
          childHasSeen.set(key, upTo);
        }
      }
      const answer = await session.call<SkillsOpResult>("skills");
      if (!Array.isArray(answer?.skills)) return null;
      return { skills: answer.skills.filter((s) => isObject(s) && typeof s.name === "string" && s.name !== ""), kind: session.kind };
    } catch {
      return null;
    }
  }

  /** The folders in an account's `skills`; null when it is a link, which only a disclaimed child may follow. */
  function skillFolders(configDir: string): { name: string; link: boolean }[] | null {
    const dir = path.join(configDir, "skills");
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return [];
    if (!st.isDirectory()) return null;
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => ({ name: e.name, link: e.isSymbolicLink() }));
  }

  type Found = Pick<SkillRow, "name" | "displayName" | "description" | "source" | "tokens"> & { state?: SkillState };
  const found = (name: string, description: string, source: "user" | "project"): Found => ({ name, displayName: name, description, source, tokens: null });

  async function discovered(harness: Harness, workdir: string | null, source: "user" | "project"): Promise<Found[]> {
    const { commands } = await deps.listCapabilities({ agent: "claude-code", workdir, harnessHome: harness.home, harnessEnv: harness.env });
    return commands.filter((c) => c.kind === "skill" && c.source === source).map((c) => found(c.name.replace(/^\//, ""), c.description, source));
  }

  /** The account's own skills. What the user keeps elsewhere and links here is read by discovery, never through the link by this process. */
  async function userSkills(harness: Harness): Promise<Found[]> {
    const configDir = claudeConfigDirFor(harness);
    const folders = skillFolders(configDir);
    const linked = folders === null || folders.some((f) => f.link) ? await discovered(harness, null, "user") : [];
    if (folders === null) return linked;
    const links = new Set(folders.filter((f) => f.link).map((f) => f.name));
    const out = linked.filter((s) => links.has(s.name));
    for (const { name, link } of folders) {
      if (link) continue;
      try {
        const { description } = readSkillHeader(readTextNoFollow(path.join(configDir, "skills", name, "SKILL.md"), { maxBytes: SKILL_MD_MAX_BYTES }));
        out.push(found(name, description, "user"));
      } catch {
        // No SKILL.md, or a link at its place: Claude's own folder, not a skill to list.
      }
    }
    return out;
  }

  async function fromFiles(at: SettingsPlace): Promise<Found[]> {
    const harness = await harnessOf(at.context.harnessId);
    const [user, project] = await Promise.all([userSkills(harness), at.folders ? discovered(harness, at.folders.top, "project") : []]);
    return [...user, ...project].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /**
   * The folder to open; null when the account has none of that name. On a backup account, the first account's copy where it has
   * one: the next mirror replaces the other.
   */
  async function userSkillPath(at: SettingsPlace): Promise<(name: string) => string | null> {
    const accounts = [...new Set([at.writeAccount, at.context.harnessId])];
    const dirs = await Promise.all(accounts.map(async (id) => claudeConfigDirFor(await harnessOf(id))));
    const listed = dirs.map((dir) => ({ dir, folders: skillFolders(dir) }));
    return (name) => {
      // A `skills` folder that is a link was not looked into, so nothing says the skill is not there.
      const holder = listed.find(({ folders }) => folders === null || folders.some((f) => f.name === name));
      return holder ? path.join(holder.dir, "skills", name) : null;
    };
  }

  async function list(scope: ExtScope): Promise<SkillsResponse> {
    const at = await tab.place(scope);
    const [{ files, problems }, asked, userPath] = await Promise.all([tab.read(at), askSession(scope), userSkillPath(at)]);
    const switches = byPrecedence(files);
    const listed: Found[] = asked
      ? asked.skills.map((s) => ({
          name: s.name,
          displayName: oneLine(String(s.display_name || s.name), 200),
          description: oneLine(String(s.description ?? ""), DESCRIPTION_MAX_CHARS),
          source: sourceOf(s.source, s.name),
          tokens: typeof s.tokens === "number" ? s.tokens : null,
          state: STATES.includes(s.state) ? s.state : "on",
        }))
      : await fromFiles(at);
    const skills = listed.map((s): SkillRow => {
      const file = readOnly(s.source) ? undefined : switches.find((f) => overrideIn(f, s.name) !== undefined);
      const folder = s.source === "user" ? userPath(s.name) : s.source === "project" && at.folders ? path.join(at.folders.top, ...SKILLS_IN_PROJECT, s.name) : null;
      const own = s.source === "project" && at.context.scopes.includes("local") ? "local" : "user";
      return {
        name: s.name,
        displayName: s.displayName,
        description: s.description,
        source: s.source,
        sourceLabel: s.source === "plugin" && s.name.includes(":") ? `The plugin ${s.name.slice(0, s.name.indexOf(":"))}` : SOURCES[s.source],
        state: s.state ?? (file ? stateIn(file, s.name) : "on"),
        tokens: s.tokens,
        path: folder,
        // Where the switch is now, so that using it changes what is in force.
        stateScope: !file ? own : file.source === "local" || file.source === "local-worktree" ? "local" : file.source === "project" ? "project" : "user",
        actions: [...(readOnly(s.source) ? [] : ["set-state" as const]), ...(folder ? ["open" as const] : [])],
      };
    });
    return { context: { ...at.context, answeredBy: asked?.kind ?? "files" } satisfies ExtContext, skills, problems };
  }

  /* Installing */

  const skillExists = (name: string): ExtError => invalid(`There is already a skill called ${name} here. Nothing was changed`);
  const throughLink = (link: string): ExtError =>
    new ExtError("ext-settings-symlink", `${link} is a symbolic link, and Agetor does not write through links. Add the skill in the folder it points to`, { path: link });

  /** Puts the skills into the account's folder, whole or not at all. Runs under the account's lock. */
  async function installForAccount(writeAccount: string, skills: readonly SkillToInstall[]): Promise<string> {
    const configDir = claudeConfigDirFor(await harnessOf(writeAccount));
    const dir = path.join(configDir, "skills");
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw throughLink(dir);
    ensurePlainDirUnder(configDir, dir);
    const there = (name: string) => lstatSync(path.join(dir, name), { throwIfNoEntry: false }) !== undefined;
    const taken = skills.find((s) => there(s.name));
    if (taken) throw skillExists(taken.name);
    // One level down, where Claude does not look for skills.
    const tmp = path.join(dir, `.agetor-tmp-${randomUUID()}`);
    const placed: string[] = [];
    try {
      await mkdir(tmp, { mode: 0o700 });
      await writeSkills(tmp, skills);
      for (const { name } of skills) {
        // Again: an agent, or Claude, can have made one since. A rename would replace an empty folder.
        if (there(name)) throw skillExists(name);
        await rename(path.join(tmp, name), path.join(dir, name));
        placed.push(name);
      }
    } catch (e) {
      for (const name of placed) await rm(path.join(dir, name), { recursive: true, force: true });
      throw e;
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
    return dir;
  }

  async function installForProject(root: string, skills: readonly SkillToInstall[]): Promise<string> {
    const from = await openFolder();
    try {
      await writeSkills(from, skills);
      const copied = await copyTreeIntoTaskDir({ from, root, into: SKILLS_IN_PROJECT, names: skills.map((s) => s.name) });
      if (copied.kind === "exists") throw skillExists(copied.name);
      if (copied.kind === "link") throw throughLink(copied.path);
      return path.join(root, ...SKILLS_IN_PROJECT);
    } finally {
      await dropFolder(from);
    }
  }

  /** The folder the skills are in now, and what is left to do in running sessions. */
  async function install(scope: ExtScope, at: SettingsPlace, to: SkillScope, skills: readonly SkillToInstall[]) {
    if (to !== "user" && to !== "project") throw invalid("Say where: user or project");
    const target = tab.target(at, to, "add");
    const dir = target.kind === "user"
      ? await deps.accountWrite(at.context.harnessId, ({ writeAccount }) => installForAccount(writeAccount, skills))
      : await installForProject(target.folder, skills);
    installs += 1;
    try {
      return { dir, left: await deps.afterChange(at.context.harnessId, { kind: "skills" }, liveSession(scope)) };
    } catch (e) {
      // The files are there. Saying it failed would only make the user run into "there is already a skill called that".
      console.warn("[agetor:claude-ext] a skill is installed, but running sessions were not told:", e instanceof Error ? e.name : "error");
      return { dir, left: { waiting: 0, held: false } };
    }
  }

  return {
    list,

    async reload(scope) {
      const { context } = await tab.place(scope);
      const session = await deps.sessions.get(scope);
      if (session.kind === "live" && deps.sessions.turnOpen(session)) {
        // Claude takes it at the end of the turn.
        const left = await deps.afterChange(context.harnessId, { kind: "skills" }, session);
        return { ok: true, ...left, count: (await session.call<SkillsOpResult>("skills")).skills.length };
      }
      const { count } = await session.call<{ count: number }>("reload-skills");
      // Asked of an account, it means the account's running sessions: the child that counted has nobody to serve but this window.
      const left = session.kind === "child" ? await deps.afterChange(context.harnessId, { kind: "skills" }) : { waiting: 0, held: false };
      return { ok: true, ...left, count };
    },

    async setState(scope, name, { state, scope: to }) {
      if (typeof name !== "string" || name === "") throw invalid("The skill's name is missing");
      if (!STATES.includes(state)) throw invalid("A skill can be on, off, user-invocable-only or name-only");
      const at = await tab.place(scope);
      const target = tab.target(at, to, "add");
      const asked = await askSession(scope);
      const rows = asked?.skills.filter((s) => s.name === name).map((s) => sourceOf(s.source, s.name)) ?? [];
      if (name.includes(":") || (rows.length > 0 && rows.every(readOnly))) {
        const managed = rows.includes("managed");
        throw invalid(managed ? "Your organization manages this skill, so it cannot be switched here" : "This skill comes with a plugin. Switch the plugin on or off instead");
      }
      // A leftover switch of a skill that is gone can still be removed, and with no session to ask, not knowing a skill proves nothing.
      if (asked && rows.length === 0 && state !== "on") throw new ExtError("not-found", "This account has no skill of that name");

      const { files } = await tab.read(at);
      const held = byPrecedence(files).filter((f) => overrideIn(f, name) !== undefined);
      const op = { kind: "skill-state", name, state } as const;
      // Claude reads the worktree's own local file too, and it wins: an entry there has to change with the main checkout's. It goes
      // last, so that the answer's undo belongs to the file that decides.
      const inWorktree = to === "local" && held.some((f) => f.source === "local-worktree");
      const targets = inWorktree
        ? [...(held.some((f) => f.source === "local") ? [target] : []), tab.target(at, "local-worktree")]
        : [target];
      let result: ExtSettingsResult | undefined;
      for (const t of targets) {
        const one = await tab.edit(at, t, op);
        if (!result || one.changed) result = one;
      }
      // The file Claude goes by now. An edited one holds the new state, or no entry when that is "on": then the next one decides.
      const edited = new Set<SettingsFileRead["source"]>(targets.map((t) => t.kind));
      const decides = PRECEDENCE.find((source) => (edited.has(source) ? state !== "on" : held.some((f) => f.source === source)));
      const other = decides && !edited.has(decides) ? held.find((f) => f.source === decides) : undefined;
      const inForce = other ? stateIn(other, name) : state;
      if (other && inForce !== state) {
        if (state === "on" && !result!.changed) throw invalid(`This skill is switched to ${inForce} in ${other.path}. Switch it on there`);
        result = { ...result!, note: `The change is stored, but Claude goes by ${other.path}, where this skill is switched to ${inForce}. Change it there too` };
      }
      // The mirror copies skill switches in every stack, unlike rules and hooks.
      return { ...result!, mirrored: true };
    },

    async create(scope, { name, description, body, scope: to }) {
      if (typeof name !== "string" || !NAME.test(name)) throw invalid("A skill's name is made of a to z, 0 to 9 and -, at most 64 of them, and does not start with -");
      if (typeof description !== "string" || typeof body !== "string") throw invalid("The skill needs a description and a text");
      const text = description.trim();
      if (text === "") throw invalid("Say what the skill is for: Claude decides by it when to use the skill");
      if (text.length > DESCRIPTION_MAX_CHARS || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)) throw invalid(`The description must be one line of at most ${DESCRIPTION_MAX_CHARS} characters`);
      if (body.length > BODY_MAX_CHARS) throw invalid(`The skill's text can have at most ${BODY_MAX_CHARS} characters`);
      const at = await tab.place(scope);
      const bytes = new TextEncoder().encode(`---\nname: ${yamlText(name)}\ndescription: ${yamlText(text)}\n---\n\n${body.trim()}\n`);
      const { dir, left } = await install(scope, at, to, [{ name, files: [{ path: "SKILL.md", executable: false, read: async () => bytes }] }]);
      return { ok: true, ...left, name, path: path.join(dir, name) };
    },

    async previewImport(scope, body) {
      await deps.context(scope);
      const { path: from, git } = (isObject(body) ? body : {}) as { path?: unknown; git?: unknown };
      if ((from === undefined) === (git === undefined)) throw invalid("Give a folder or a Git address");
      const address = git === undefined ? null : checkGitAddress(git);
      if (address === null && (typeof from !== "string" || !path.isAbsolute(from) || from.includes("\0"))) throw invalid("The folder must be an absolute path");
      const source = address ?? path.resolve(from as string);

      await sweepFolders();
      const taken = await openFolder();
      let folder: string | null = null;
      try {
        if (address !== null) await takeRepository(address, taken, deps.gitTimeoutMs ?? GIT_TIMEOUT_MS);
        else await takeFolder(source, taken);

        const at = await findSkills(taken);
        if (at.length === 0) throw invalid("There is no skill here: no folder with a SKILL.md file");
        folder = await openFolder();
        const shown: SkillImportPreview["skills"] = [];
        const files: SkillImportFile[] = [];
        const skills: SkillToInstall[] = [];
        let total = 0;
        for (const rel of at) {
          const inside = await listFiles(path.join(taken, rel), rel);
          total += inside.reduce((sum, f) => sum + f.size, 0);
          if (files.length + inside.length > IMPORT_MAX_FILES || total > IMPORT_MAX_BYTES) throw tooBig();
          const header = inside.find((f) => isSkillFile(f.path));
          if (!header || header.size > SKILL_MD_MAX_BYTES) throw invalid(`The SKILL.md of ${rel || "this skill"} is not a text file Agetor can read`);
          const { name: ownName, description } = readSkillHeader(new TextDecoder().decode(await readPlainFile(path.join(taken, rel, header.path), SKILL_MD_MAX_BYTES)));
          const name = rel === "" ? (folderName(ownName) ?? folderName(address === null ? path.basename(source) : lastPart(address))) : folderName(path.posix.basename(rel));
          if (name === null) throw invalid(`The skill in ${rel || "this folder"} has no name Agetor can use: letters, digits and -`);
          if (skills.some((s) => s.name === name)) throw invalid(`There are two skills called ${name} here. Choose the folder of one of them`);

          const own = folder;
          const toInstall: FileToInstall[] = [];
          for (const f of inside) {
            const data = await readPlainFile(path.join(taken, rel, ...f.path.split("/")), IMPORT_MAX_BYTES);
            const [kept, hash] = [path.join(own, name, ...f.path.split("/")), sha256(data)];
            await mkdir(path.dirname(kept), { recursive: true, mode: 0o700 });
            await writeFile(kept, data, { flag: "wx", mode: f.executable ? 0o700 : 0o600 });
            files.push({
              path: rel === "" ? f.path : `${rel}/${f.path}`,
              size: data.length,
              executable: f.executable,
              script: SCRIPT_NAME.test(f.path) || (data[0] === 0x23 && data[1] === 0x21),
            });
            toInstall.push({
              path: f.path,
              executable: f.executable,
              // Any program of the user's can write to this folder: only the bytes that were listed are installed.
              async read() {
                const again = await readPlainFile(kept, data.length).catch(() => null);
                if (again === null || sha256(again) !== hash) throw new ExtError("ext-changed", "The files are not the ones that were shown any more. Look at them again");
                return again;
              },
            });
          }
          shown.push({ name, description });
          skills.push({ name, files: toInstall });
        }

        const key = JSON.stringify(scope);
        const last = [...previews.values()].find((p) => p.key === key);
        if (last) await dropPreview(last);
        while (previews.size >= PREVIEWS_KEPT) await dropPreview(previews.values().next().value!);
        const id = randomUUID();
        const expiresAt = now() + ttlMs;
        const timer = setTimeout(() => {
          const preview = previews.get(id);
          if (preview) void dropPreview(preview);
        }, ttlMs);
        timer.unref?.();
        previews.set(id, { id, key, folder, skills, expiresAt, importing: false, timer });
        folder = null;
        return { previewId: id, source, skills: shown, files, expiresAt };
      } finally {
        await dropFolder(taken);
        if (folder !== null) await dropFolder(folder);
      }
    },

    async importPreviewed(scope, { previewId, scope: to }) {
      const at = await tab.place(scope);
      const preview = typeof previewId === "string" ? previews.get(previewId) : undefined;
      if (!preview || now() >= preview.expiresAt) {
        if (preview) await dropPreview(preview);
        throw new ExtError("not-found", "This preview is no longer kept. Look at the files again, then import them");
      }
      if (preview.importing) throw invalid("This import is already running");
      preview.importing = true;
      let done = false;
      try {
        const { left } = await install(scope, at, to, preview.skills);
        done = true;
        return { ok: true, ...left, names: preview.skills.map((s) => s.name) };
      } finally {
        preview.importing = false;
        // One that failed (the name is taken) can be tried again elsewhere until it expires.
        if (done || !previews.has(preview.id)) await dropPreview(preview);
      }
    },
  };
}
