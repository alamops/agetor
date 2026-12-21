import { existsSync } from "node:fs";
import path from "node:path";
import { c, errln } from "./output.ts";
import { findAtTokens, isListedPath, unresolvedAtTokens } from "../shared/at-refs.ts";
import { buildFileEntries } from "../shared/at-file-filter.ts";
import { isMultiRepoTask } from "../shared/multi-repo.ts";
import { discoveryScopesForTask, fileScopesForTask, splitNamedScopePath, type RepoFileScope } from "../shared/file-scope.ts";
import type { AgetorClient } from "./api-client.ts";
import type { Task } from "../shared/types.ts";

// Advisory, non-blocking copy for `@`-tokens that won't resolve to a real
// project file — the CLI-side twin of the webview's highlight/expansion
// split (docs/architecture/at-file-references.md). The server (or, for the CLI's own pre-send check,
// a local listing) tells us *which* raw tokens didn't resolve; this module
// decides which of those are worth telling a human about and how to phrase
// it. Pure filtering/copy helpers plus a thin stderr wrapper — mirrors
// `refs.ts`'s split of pure helpers (`resolveRefs`/`missingRefs`) from its
// warn wrapper (`warnMissingRefs`).

/** Cap on how many unresolved tokens get named in the warning line before
 *  falling back to "and N more". */
const MAX_LISTED = 3;

/**
 * Narrow a list of RAW unresolved `@`-tokens (as reported verbatim, `@`
 * included) down to the ones actually worth warning about:
 *
 *  - a token whose path names a known extension (the ExtensionPicker's own
 *    `@name` mention syntax — e.g. `@github`, `@some-mcp-server`) is never a
 *    file reference and is dropped unconditionally, regardless of
 *    `restrictTo`.
 *  - when `restrictTo` is a string, a token survives only if its RAW form
 *    also appears among `findAtTokens(restrictTo)` — used by `agetor add
 *    --issue`, whose composed prompt quotes issue text full of
 *    `@octocat`-style mentions that must not trigger warnings: only tokens
 *    the user themselves typed (into `--prompt`, `--prompt-file`, or the
 *    wizard's interactive prompt — never `--title`, which never holds prompt
 *    text) count.
 *    `restrictTo` of `null`/omitted applies no such filter.
 *
 * A raw token `findAtTokens` itself can't parse back into a token (e.g. a
 * bare `"@"` with nothing after it) is skipped rather than crashing — every
 * caller sources these from either the server's own tokenizer or a fresh
 * scan of the prompt, so this is a defensive no-op in practice, not a real
 * path.
 */
export function filterUnresolvedRefs(
  rawTokens: string[],
  opts: { extensionNames?: ReadonlySet<string>; restrictTo?: string | null } = {},
): string[] {
  const { extensionNames, restrictTo } = opts;
  const restrictRaws = restrictTo != null ? new Set(findAtTokens(restrictTo).map((t) => t.raw)) : null;

  const kept: string[] = [];
  for (const raw of rawTokens) {
    const token = findAtTokens(raw)[0];
    if (!token) continue;
    if (extensionNames?.has(token.path)) continue;
    if (restrictRaws && !restrictRaws.has(token.raw)) continue;
    kept.push(raw);
  }
  return kept;
}

/**
 * Human copy for a non-empty set of unresolved tokens (already filtered via
 * {@link filterUnresolvedRefs}); `null` when there's nothing to say. Singular
 * phrasing for exactly one token; plural otherwise, naming up to
 * {@link MAX_LISTED} of them and folding the rest into "and N more".
 */
export function unresolvedWarningLine(tokens: string[]): string | null {
  if (tokens.length === 0) return null;
  if (tokens.length === 1) {
    return `${tokens[0]} won't resolve to a project file — sent as plain text`;
  }
  const shown = tokens.slice(0, MAX_LISTED);
  const rest = tokens.length - shown.length;
  const list = shown.join(", ") + (rest > 0 ? `, and ${rest} more` : "");
  return `${tokens.length} @ references won't resolve to project files — sent as plain text: ${list}`;
}

/** Print the warning (yellow, stderr); no-op when `tokens` is empty. Same
 *  shape as `warnMissingRefs` in `refs.ts`. */
export function warnUnresolvedRefs(tokens: string[]): void {
  const line = unresolvedWarningLine(tokens);
  if (line) errln(c.yellow("! " + line));
}

/** CLI-side mirror of the webview's `isSafeClientRelPath`
 *  (`src/mainview/lib/at-highlight.ts`): a repo-relative path safe to
 *  `path.resolve` onto a trusted directory — non-empty, not itself absolute,
 *  NUL-free, and never escapes upward via a `..` segment. Used only to guard
 *  {@link existsInLiveScope}'s on-disk stat, so a path the server-side
 *  `resolveAtPath` would reject outright never gets "rescued" by finding
 *  something outside the project at that relative path. */
export function isSafeClientRelPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) return false;
  return !relPath.split("/").some((seg) => seg === "..");
}

/**
 * For a LIVE (non-pinned-ref) scope — `--isolation none`, i.e. `scope.ref ==
 * null` — whether `tokenPath` actually exists on disk under `dir`. The CLI
 * runs on the same machine the task's cwd lives on, so this mirrors the
 * server's real send-time oracle (`resolveAtPath` in `project-files.ts`)
 * directly rather than trusting the tracked/untracked-not-ignored listing
 * alone: a gitignored-but-present path (e.g. `@.env`) exists on disk even
 * though `listProjectFiles` never lists it, and send-time expansion WILL
 * resolve it — so it must not warn here either. Never throws; an unsafe or
 * missing path reads as "doesn't exist" (still warned about).
 */
export function existsInLiveScope(dir: string, tokenPath: string): boolean {
  let rel = tokenPath;
  while (rel.endsWith("/")) rel = rel.slice(0, -1);
  if (!rel || !isSafeClientRelPath(rel)) return false;
  try {
    return existsSync(path.resolve(dir, rel));
  } catch {
    return false;
  }
}

/** Cap on candidate tokens verified per `verifyTokensViaSearch` call —
 *  mirrors the webview's `PromptComposer.tsx` truncated-scope verification
 *  (same cap, same reasoning): a prompt with a pile of unresolved tokens
 *  can't fan out into an unbounded number of round-trips. */
const MAX_VERIFY_CANDIDATES = 8;

/**
 * For a TRUNCATED listing (the base `/files/index` fetch hit the 20k
 * `MAX_PROJECT_FILES` cap — a monorepo), the capped listing can't tell "not
 * present" from "present but past the cap" apart, so a token missing from it
 * isn't provably unresolved. This verifies each candidate token individually
 * against the server's full-depth search (`GET /files/index?q=`, the same
 * route+params `PromptComposer.tsx`'s truncated-mode verification uses) and
 * returns only the tokens PROVEN missing from the FULL listing.
 *
 * De-dupes candidates by their trailing-slash-stripped path, drops any that
 * fail {@link isSafeClientRelPath} (mirrors the webview's `byKey` guard —
 * there's nothing to usefully search for a `..`-escaping or absolute
 * candidate), and caps at {@link MAX_VERIFY_CANDIDATES}. A search request
 * that throws for a given token leaves that token UNPROVEN — it is never
 * added to the returned "missing" list, since an over-cautious skip beats a
 * false "won't resolve" warning caused by a transient network hiccup.
 *
 * Generic over `T` (rather than a fixed `{path, isDirectory}` shape) so a
 * caller can pass its own token type (e.g. `AtToken`, which also carries
 * `raw`) and get back the exact same objects for the ones proven missing —
 * no need to re-correlate by path afterward.
 */
export async function verifyTokensViaSearch<T extends { path: string; isDirectory: boolean }>(
  client: Pick<AgetorClient, "listProjectFiles">,
  scope: { dir: string; ref?: string | null },
  tokens: T[],
): Promise<T[]> {
  const byKey = new Map<string, T>();
  for (const t of tokens) {
    const key = t.path.replace(/\/+$/, "");
    if (!isSafeClientRelPath(key) || byKey.has(key)) continue;
    byKey.set(key, t);
    if (byKey.size >= MAX_VERIFY_CANDIDATES) break;
  }

  const missing: T[] = [];
  await Promise.all(
    [...byKey.entries()].map(async ([key, token]) => {
      let results: { files: string[] };
      try {
        results = await client.listProjectFiles({ ...scope, q: key, limit: 20 });
      } catch {
        return; // request failed — leave this token unproven, never warn.
      }
      const rowPaths = new Set(results.files);
      if (!isListedPath(rowPaths, token.path, token.isDirectory)) missing.push(token);
    }),
  );
  return missing;
}

/** The subset of `Task` fields the scope derivation reads — mirrors the
 *  `discoveredExtensionNames` parameter so both CLI helpers accept the same
 *  shape. */
type ScopeTask = Pick<
  Task,
  "agent" | "workdir" | "worktreePath" | "isolation" | "baseRef" | "branchSource" | "branch"
> & { id?: string; repositories?: Task["repositories"]; multiRepo?: boolean };

/**
 * The CLI's advisory `@`-reference pre-check for a freshly created, not-yet-
 * started task (`agetor add` without `--start`). Mirrors the webview's
 * composer warning: list each repository scope, merge the entries with their
 * `<name>/` workspace prefixes, and report only tokens PROVEN unresolved.
 *
 * A single-repository task is byte-identical to the pre-multi pre-check: one
 * listing, one valid-path set, a live-scope on-disk rescue for `--isolation
 * none`, and full-depth search verification when the listing was truncated.
 * A multi-repository task cannot list the workspace root — it is not a git
 * repository and would silently skip the whole check — so it unions every
 * repository's listing (issue #291 review S4). An unprefixed token cannot
 * resolve from the multi workspace root and is reported missing without a
 * round trip; a truncated scope verifies only its own repo-local path.
 *
 * Never throws for a listing failure: a scope that errors (or comes back
 * empty) cannot prove anything and contributes no warning.
 */
export async function unresolvedRefsForTask(
  client: Pick<AgetorClient, "listProjectFiles" | "agentDiscovery">,
  task: ScopeTask,
  prompt: string,
  opts: { restrictTo?: string | null } = {},
): Promise<string[]> {
  if (!prompt.includes("@")) return [];

  const scopes = fileScopesForTask(task);
  // A single task's one scope is unnamed; a multi task's scopes are all
  // named — also the one scope of a multi task left with one repository,
  // whose tokens still need their `<name>/` prefix (issue #291).
  const single = scopes.length === 1 && scopes[0]!.name === null;
  const listings = await Promise.all(
    scopes.map(async (scope) => {
      if (!scope.dir?.trim()) return null;
      try {
        return { scope, ...(await client.listProjectFiles(scope)) };
      } catch {
        return null;
      }
    }),
  );
  const loaded = listings.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  // An empty/errored listing can't prove a token unresolved (the pre-multi
  // contract) — only a non-empty listing is authoritative.
  const authoritative = loaded.filter((entry) => entry.files.length > 0);
  if (authoritative.length === 0) return [];

  const validPaths = new Set<string>();
  for (const entry of authoritative) {
    const prefix = entry.scope.name ? `${entry.scope.name}/` : "";
    // `buildFileEntries` synthesizes the implied directory rows (`src/`), so
    // a directory token resolves exactly like it did before the multi-scope
    // rewrite.
    for (const file of buildFileEntries(entry.files)) validPaths.add(prefix + file.path);
  }
  // The merged listing only contains paths *inside* each repository, but a
  // repository's own root is a real directory at the workspace root — the
  // agent can `@frontend` / `@frontend/` it and send-time expansion resolves
  // it. Add the root for every multi scope (an empty or failed listing still
  // does not make the repository itself suspect) or the advisory pre-check
  // falsely warned about a valid reference.
  for (const scope of scopes) {
    if (scope.name) validPaths.add(`${scope.name}/`);
  }

  let unresolved = unresolvedAtTokens(prompt, validPaths);
  // A LIVE scope (`--isolation none`) runs on this same machine, so mirror
  // the server's real oracle: a gitignored-but-present path (e.g. `@.env`)
  // is not in the listing but DOES exist on disk and will resolve at send
  // time — never warn about it.
  if (single && !scopes[0]!.ref) {
    unresolved = unresolved.filter((token) => !existsInLiveScope(scopes[0]!.dir, token.path));
  }
  if (unresolved.length === 0) return [];

  const extensionNames = await discoveredExtensionNames(client, task);
  const keep = new Set(
    filterUnresolvedRefs(unresolved.map((token) => token.raw), {
      extensionNames,
      restrictTo: opts.restrictTo ?? null,
    }),
  );

  const proven = new Set<string>();
  const seenVerify = new Set<string>();
  const verify: Array<{ raw: string; scope: RepoFileScope; path: string; isDirectory: boolean }> = [];
  for (const token of unresolved) {
    if (!keep.has(token.raw)) continue;
    let scope: RepoFileScope = scopes[0]!;
    let localPath = token.path;
    if (!single) {
      const split = splitNamedScopePath(scopes, token.path);
      if (!split) {
        // The merged listing always prefixes; an unprefixed path cannot
        // resolve from the workspace root.
        proven.add(token.raw);
        continue;
      }
      scope = split.scope;
      localPath = split.path;
    }
    const entry = loaded.find((candidate) => candidate.scope === scope);
    if (!entry || entry.files.length === 0) continue; // unprovable
    if (!entry.truncated) {
      proven.add(token.raw);
      continue;
    }
    // A prompt may repeat the same token; each raw token costs one full-depth
    // search below, so count it against the verification budget once.
    if (seenVerify.has(token.raw)) continue;
    seenVerify.add(token.raw);
    verify.push({ raw: token.raw, scope, path: localPath, isDirectory: token.isDirectory });
  }

  // A truncated scope's capped listing can't tell "missing" from "past the
  // cap"; verify those candidates against the server's full-depth search
  // (same cap as the webview's truncated-mode verification).
  await Promise.all(
    verify.slice(0, MAX_VERIFY_CANDIDATES).map(async (candidate) => {
      const missing = await verifyTokensViaSearch(client, candidate.scope, [
        { raw: candidate.raw, path: candidate.path, isDirectory: candidate.isDirectory },
      ]);
      if (missing.length > 0) proven.add(candidate.raw);
    }),
  );

  // Report each distinct reference once: a prompt that repeats the same
  // unresolved token should not read as "9 @ references won't resolve".
  const warned: string[] = [];
  const seenWarned = new Set<string>();
  for (const token of unresolved) {
    if (!proven.has(token.raw) || seenWarned.has(token.raw)) continue;
    seenWarned.add(token.raw);
    warned.push(token.raw);
  }
  return warned;
}

/** `agentDiscovery`'s extension names, as the set `filterUnresolvedRefs`
 *  exempts from the "won't resolve" warning (the ExtensionPicker's own
 *  `@name` mention syntax — e.g. `@github` — is never a file reference).
 *  Shared by `add.ts` (`cmdAdd`'s pre-check and `--start`) and
 *  `lifecycle.ts` (`cmdSend`, `cmdStart`) so there's one copy of this
 *  fail-open lookup rather than one per caller. Discovery params come from
 *  `discoveryScopesForTask` (`src/shared/file-scope.ts`) — the same
 *  worktree-vs-committed-ref rule the webview's `RunPanel`/the TUI/the `@`
 *  file listing use (docs/architecture/at-file-references.md), not the raw `task.workdir`/`branch`
 *  pair, so a materialized worktree reads its own live tree instead of the
 *  source repo's committed ref. A multi-repository task unions every
 *  repository's scope (the workspace root is not a git repo). A discovery
 *  failure must not block or fail the caller's own operation: a failed scope
 *  is skipped (successful ones still contribute) and all failures fall back
 *  to an empty set (over-warn rather than crash) — the network call itself is
 *  the only non-injectable part, reached through the passed-in `client` so a
 *  test can swap in a fake `agentDiscovery` that throws or returns a
 *  controlled list without a real server. */
export async function discoveredExtensionNames(
  client: Pick<AgetorClient, "agentDiscovery">,
  task: Pick<Task, "agent" | "workdir" | "worktreePath" | "isolation" | "baseRef" | "branchSource" | "branch"> & {
    id?: string;
    multiRepo?: boolean;
    repositories?: Task["repositories"];
  },
): Promise<Set<string>> {
  // A Claude session of a task with several repositories runs at its workspace root: the core reads that root for it.
  const sessionTask = task.id !== undefined && isMultiRepoTask(task) ? task.id : null;
  const names = new Set<string>();
  const results = await Promise.all(
    discoveryScopesForTask(task).map(async ({ workdir, branch }) => {
      try {
        return await client.agentDiscovery(task.agent, workdir, branch, sessionTask);
      } catch {
        return null;
      }
    }),
  );
  for (const result of results) {
    if (!result) continue;
    for (const e of result.extensions) names.add(e.insert.startsWith("@") ? e.insert.slice(1) : e.name);
  }
  return names;
}
