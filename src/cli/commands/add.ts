import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as p from "@clack/prompts";
import { getClient, type Flags } from "../context.ts";
import { c, out, printJson, isTTY } from "../output.ts";
import { ApiError, type AgetorClient, type CreateTaskInput } from "../api-client.ts";
import { flagValue } from "../args.ts";
import { parseOpencodeServerFlag, parseSpeedFlag, warnOpencodeServerFlagIgnored } from "../usage.ts";
import { resolveRefs, warnMissingRefs } from "../refs.ts";
import {
  discoveredExtensionNames,
  filterUnresolvedRefs,
  unresolvedRefsForTask,
  unresolvedWarningLine,
  warnUnresolvedRefs,
} from "../at-warn.ts";
import {
  parseIssueUrl,
  sameIssueUrl,
  issueTaskTitle,
  renderIssueThreadMarkdown,
  buildIssueTaskPrompt,
  inferTaskTypeFromLabels,
} from "../../shared/issue-task.ts";
import {
  AGENT_OPTIONS,
  DEFAULT_EFFORT,
  defaultModeFor,
  type AgentKind,
  type AgentOption,
  type AgentProfile,
  type Harness,
  type Pipeline,
  type Speed,
  type Task,
} from "../../shared/types.ts";
import { antigravityDefaultMode } from "../../shared/antigravity-gate.ts";
import { isSpeed, SPEED_OPTIONS } from "../../shared/speed.ts";
import type { DiscoveredModel, ModelOption } from "../../shared/model-options.ts";
import {
  buildModelOptions,
  effortOptionsFor,
  resolveDefaultEffort,
  resolveDefaultModel,
  resolveSeedModel,
  speedOptionsFor,
} from "../../shared/model-catalog.ts";
import { asAgentKind, modelDisplayName } from "../../shared/model-display.ts";
import { agentProfileSummary, asProfileError, matchAgentProfileRef } from "../../shared/agent-profile.ts";
import { matchPipelineRef } from "../../shared/pipeline.ts";
import { escapeControlChars, escapeFreeText } from "../../shared/terminal-text.ts";
import { isMultiRepoTask } from "../../shared/multi-repo.ts";
import { queuedStartText } from "../../shared/crew.ts";
import { crewForFolders } from "../../shared/crew.ts";
import { defaultCrewFolder } from "../crew-placement.ts";
import { resolveCrew } from "./projects.ts";

export interface AddOpts {
  title?: string;
  prompt?: string;
  promptFile?: string;
  agent?: string;
  model?: string;
  mode?: string;
  effort?: string;
  /** `--speed <tier>`, or its `--fast` (`fast`) / `--no-fast` (`off`)
   *  aliases — whichever came last on the command line. */
  speed?: Speed;
  maxMode?: boolean;
  /** The retired `--opencode-server` flag was passed (and validated by
   *  `parseOpencodeServerFlag`). It is never sent to the core and is not a
   *  launch flag, so `--profile`/`--pipeline` accept it; `cmdAdd` prints the
   *  one-line notice. */
  opencodeServerIgnored?: boolean;
  workdir?: string;
  /** `--repo <path[=ref]>`, repeatable (issue #291). */
  repos: { path: string; baseRef?: string }[];
  isolation?: "worktree" | "none";
  baseRef?: string;
  type?: string;
  start?: boolean;
  refs: string[];
  /** Seed title/prompt from a GitHub/GitLab/Bitbucket issue + its comment
   *  thread — resolved against `--workdir` (or cwd) in `cmdAdd`. */
  issue?: string;
  /** `--profile <id|name>` — launch from a saved {@link AgentProfile} instead
   *  of picking harness/model/mode/effort by hand. Mutually exclusive with
   *  those four flags (plus --speed/--fast/--max-mode) — enforced by
   *  `assertProfileFlagCombo` before either the non-interactive or wizard
   *  path runs. Resolved to an id via `matchAgentProfileRef` in `cmdAdd`. */
  profile?: string;
  /** `--pipeline <id|name>` — launch a {@link Pipeline} instead of a single
   *  agent. The created task becomes the pipeline's parent (board) task; the
   *  pipeline itself defines every step's harness/model/mode/effort, so this
   *  is mutually exclusive with `--profile` and the six manual-launch flags
   *  — enforced by `assertPipelineFlagCombo`. Resolved to an id via
   *  `matchPipelineRef` in `cmdAdd`. */
  pipeline?: string;
  /** `--project <id|name>`: the v2 project the task belongs to. `null` is
   *  `--no-project`. Left out, it is the only project that has the folders. */
  project?: string | null;
}

/**
 * Parse one repeatable `--repo <path[=ref]>` value.
 *
 * A path may legitimately contain `=` (`/tmp/repo=backup`), so blindly
 * splitting on the last one silently turned the whole value into a different
 * repository path plus a bogus base ref. When the value as typed names an
 * existing file/directory (resolved against the CLI's cwd, matching
 * `baseInput`), the whole value wins as the path; only otherwise is the last
 * `=` read as the base-ref separator.
 */
export function parseRepoSpec(raw: string): { path: string; baseRef?: string } {
  if (existsSync(path.resolve(raw))) return { path: raw };
  const eq = raw.lastIndexOf("=");
  if (eq > 0) return { path: raw.slice(0, eq), baseRef: raw.slice(eq + 1) || undefined };
  return { path: raw };
}

export function parseAdd(args: string[]): AddOpts {
  const o: AddOpts = { refs: [], repos: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const val = (allowDash = false) => flagValue(args, ++i, a, allowDash);
    switch (a) {
      case "--title": o.title = val(); break;
      case "--prompt": o.prompt = val(); break;
      case "--prompt-file": o.promptFile = val(true); break;
      case "--agent": o.agent = val(); break;
      case "--model": o.model = val(); break;
      case "--mode": o.mode = val(); break;
      case "--effort": o.effort = val(); break;
      case "--speed": o.speed = parseSpeedFlag(val()); break;
      case "--fast": o.speed = "fast"; break;
      case "--no-fast": o.speed = "off"; break;
      case "--max-mode": o.maxMode = true; break;
      case "--no-max-mode": o.maxMode = false; break;
      case "--opencode-server": o.opencodeServerIgnored = parseOpencodeServerFlag(val()); break;
      case "--workdir": o.workdir = val(); break;
      case "--repo": o.repos.push(parseRepoSpec(val())); break;
      case "--isolation": o.isolation = val() === "none" ? "none" : "worktree"; break;
      case "--base-ref": o.baseRef = val(); break;
      case "--type": o.type = val(); break;
      case "--ref": o.refs.push(val()); break;
      case "--start": o.start = true; break;
      case "--issue": o.issue = val(); break;
      case "--profile": o.profile = val(); break;
      case "--pipeline": o.pipeline = val(); break;
      case "--project": o.project = val(); break;
      case "--no-project": o.project = null; break;
      default: break;
    }
  }
  o.repos = normalizeRepoSelection(o.workdir, o.repos);
  return o;
}

/**
 * The repository set an `agetor add` names, in order.
 *
 * With `--repo` present, `--workdir` is the first repository rather than a
 * value the repository set silently overrides (`--workdir W --repo b` used to
 * drop W). Entries are deduped by resolved path, keeping the first position;
 * a duplicate's `=ref` fills in a ref the kept entry didn't carry, so
 * `--workdir W --repo W=main` keeps W first and pins `main`. With no `--repo`
 * the list stays empty and `--workdir` keeps its single-repository meaning.
 */
export function normalizeRepoSelection(
  workdir: string | undefined,
  repos: { path: string; baseRef?: string }[],
): { path: string; baseRef?: string }[] {
  if (repos.length === 0) return [];
  const ordered = workdir?.trim() ? [{ path: workdir }, ...repos] : repos;
  const kept = new Map<string, { path: string; baseRef?: string }>();
  for (const entry of ordered) {
    const key = path.resolve(entry.path);
    const existing = kept.get(key);
    if (!existing) kept.set(key, { ...entry });
    else if (!existing.baseRef && entry.baseRef) existing.baseRef = entry.baseRef;
  }
  return [...kept.values()];
}

/** Multi-repository tasks need worktree isolation (each repository gets its
 *  own linked worktree in the task workspace), so `--isolation none` with two
 *  or more repositories is a usage error rather than something to override
 *  silently. One repository is an ordinary task and keeps `--isolation none`. */
export function assertRepoIsolationCombo(o: Pick<AddOpts, "repos" | "isolation">): void {
  if (o.repos.length > 1 && o.isolation === "none") {
    throw new Error(
      "--isolation none cannot be used with two or more repositories (multi-repository tasks need worktree isolation)",
    );
  }
}

/** Whether any of the manual harness/model/mode/effort/speed/maxMode flags
 *  were given — the block `--profile`/`--pipeline` each replace
 *  wholesale. Shared by `assertProfileFlagCombo`/`assertPipelineFlagCombo`
 *  (flag-vs-flag conflicts) and the wizard's Pipeline-step gating below (m20
 *  review fix) so the two can't drift. */
function hasManualLaunchFlags(o: AddOpts): boolean {
  return (
    o.agent !== undefined ||
    o.model !== undefined ||
    o.mode !== undefined ||
    o.effort !== undefined ||
    o.speed !== undefined ||
    o.maxMode !== undefined
  );
}

/** `--profile` replaces the whole harness/model/mode/effort/speed/maxMode
 *  block — the profile defines those — so combining it with any of the six
 *  flags that set them by hand is a usage error, in both the non-interactive
 *  and wizard paths (checked once, up front, before either runs). */
function assertProfileFlagCombo(o: AddOpts): void {
  if (!o.profile) return;
  if (hasManualLaunchFlags(o)) {
    throw new Error(
      "--profile cannot be combined with --agent/--model/--mode/--effort/--speed/--fast/--max-mode (the agent defines them)",
    );
  }
}

/** `--pipeline` replaces the whole harness/model/mode/effort/speed/maxMode
 *  block too — a pipeline's steps carry their own agent profiles — AND
 *  `--profile` (a task is either a pipeline's parent or launched from a
 *  single agent profile, never both). Checked once, up front, mirroring
 *  `assertProfileFlagCombo`. */
function assertPipelineFlagCombo(o: AddOpts): void {
  if (!o.pipeline) return;
  if (o.profile !== undefined || hasManualLaunchFlags(o)) {
    throw new Error(
      "--pipeline cannot be combined with --profile/--agent/--model/--mode/--effort/--speed/--fast/--max-mode (the pipeline defines the launch)",
    );
  }
}

export async function cmdAdd(args: string[], flags: Flags): Promise<void> {
  const o = parseAdd(args);
  assertProfileFlagCombo(o);
  assertPipelineFlagCombo(o);
  assertRepoIsolationCombo(o);
  if (o.opencodeServerIgnored) warnOpencodeServerFlagIgnored();
  let prompt = o.prompt;
  if (o.promptFile) {
    prompt = o.promptFile === "-" ? (await Bun.stdin.text()).trim() : readFileSync(o.promptFile, "utf8");
  }

  // The user-typed prompt, if any, exactly as supplied via `--prompt` or
  // `--prompt-file` — snapshotted here, BEFORE the `--issue` block below may
  // compose the thread body into `prompt` via `??=`, so it's provably
  // pre-composition regardless of which path runs next. This is what
  // `restrictTo` filters against for an `--issue` add (below): the wizard
  // never independently solicits additional prompt text for an issue task —
  // `wizard()`'s `prefilledPrompt` param is always already non-null by the
  // time it's called (either this snapshot, when the user passed
  // `--prompt`/`--prompt-file`, or the composed thread body otherwise), so
  // its own `p.text` prompt question never fires — meaning nothing after
  // this point can add more genuinely user-typed content for an issue task,
  // in either the TTY (wizard) or non-interactive (flag) path.
  const userTypedPrompt = prompt ?? null;

  // Captured BEFORE the `--issue` block below fills in title/prompt
  // fallbacks — otherwise every `--issue` invocation would look "explicit"
  // and `chooseAddPath` would always skip the wizard (see fix #3).
  const explicit = Boolean(o.title) && Boolean(prompt);

  const client = await getClient(flags);

  let crew = typeof o.project === "string" ? await resolveCrew(client, o.project) : null;
  // The project decides the folder when the command doesn't. In a terminal the
  // wizard asks instead, unless there is nothing to choose.
  if (crew && !o.workdir?.trim() && o.repos.length === 0) {
    const asks = chooseAddPath({ explicit, isTTY, json: flags.json }) === "wizard" && !o.issue;
    if (!asks || crew.folders.length < 2) o.workdir = defaultCrewFolder(crew, process.cwd());
  }

  // `--issue <url>` seeds title/prompt from the issue + its comment thread
  // (same route the app's issue dialogs and New Task form use) and stamps
  // `issueUrl`/`issueSnapshot` onto the created task. Resolved against
  // `--workdir` (or cwd) since the thread fetch needs a repo to match against.
  let issueUrl: string | undefined;
  let issueSnapshot: string | undefined;
  // Set from `thread.commentsError` when the issue loaded but its comment
  // thread couldn't be fetched (e.g. GitLab's 401-to-anonymous `/notes` even
  // on a public project) — surfaced as a terminal warning below, and folded
  // into the `--json` result's `warnings` array instead of the plain-text
  // print, matching the dialog/form's non-blocking treatment of the same
  // signal.
  let issueWarning: string | undefined;
  // The directory an `--issue` was matched against when it came from cwd
  // (no `--workdir`/`--repo`); the wizard keeps it as the first repository.
  let issueRepoDir: string | undefined;
  if (o.issue) {
    const parsed = parseIssueUrl(o.issue);
    if (!parsed) throw new Error("--issue: not a recognized GitHub/GitLab/Bitbucket issue URL");
    // Resolve relative to the CLI's cwd (not the daemon's — see `baseInput`'s
    // comment) so the thread fetch and the eventual task both land on the
    // same absolute path the user meant.
    //
    // `--repo` is a first-class way to name the project: `agetor add --issue
    // <url> --repo ~/src/widgets` used to resolve the thread against cwd (or
    // worse, a different checkout the user happened to be in) and fail with
    // "that issue belongs to a different repository". Try the explicit
    // `--workdir` first, then every selected repository in order, and only
    // fall back to cwd when neither was given. With `--repo`, `parseAdd`
    // already made `--workdir` the first repository, so every candidate is
    // part of the created set. The server matches the issue against the
    // whole repository set, so the first candidate whose remote matches wins.
    const explicitWorkdir = o.workdir?.trim() ? path.resolve(o.workdir) : null;
    const repoDirs = o.repos.map((r) => path.resolve(r.path));
    const candidateDirs = [
      ...new Set([
        ...(explicitWorkdir ? [explicitWorkdir] : []),
        ...repoDirs,
        ...(!explicitWorkdir && repoDirs.length === 0 ? [path.resolve(process.cwd())] : []),
      ]),
    ];
    let thread: Awaited<ReturnType<AgetorClient["getIssueThread"]>> | null = null;
    let matchedDir: string | null = null;
    let lastError: unknown = null;
    for (const dir of candidateDirs) {
      try {
        const candidate = await client.getIssueThread(dir, parsed.number);
        if (sameIssueUrl(candidate.item.htmlUrl, o.issue)) {
          thread = candidate;
          matchedDir = dir;
          break;
        }
        // Keep one successful-but-mismatched answer so the error below can
        // name what git actually found instead of pretending nothing loaded.
        lastError ??= new Error(
          candidateDirs.length === 1
            ? explicitWorkdir
              ? "--issue: that issue belongs to a different repository than --workdir"
              : repoDirs.length > 0
                ? "--issue: that issue belongs to a different repository than --repo"
                : "--issue: that issue belongs to a different repository than the current directory"
            : `--issue: that issue belongs to a different repository than any of the selected repositories (tried ${candidateDirs.join(", ")})`,
        );
      } catch (err) {
        // A repo with no matching forge remote (or a fetch failure) must not
        // abort the search through the remaining candidates.
        lastError ??= err;
      }
    }
    if (!thread) {
      throw lastError instanceof Error
        ? lastError
        : new Error("--issue: that issue belongs to a different repository");
    }
    // Preserve the historical single-project behavior: with no repository set,
    // the task's workdir is the directory the issue matched (an explicit
    // `--workdir`, or cwd). With `--repo`, the repository set owns the
    // workdir (baseInput sends its first entry), so leave `o.workdir` alone.
    if (candidateDirs.length === 1 && o.repos.length === 0) o.workdir = matchedDir!;
    // Neither `--workdir` nor `--repo` named the project, so the issue was
    // matched against cwd: the wizard keeps that repository and offers to
    // add more, the same multi-select a plain `agetor add` gets.
    if (!explicitWorkdir && repoDirs.length === 0) issueRepoDir = matchedDir!;
    o.title ??= issueTaskTitle(thread.item);
    prompt ??= buildIssueTaskPrompt({ ...thread, snapshotAttached: true }).prompt;
    // An explicit `--type` stays authoritative; only fill it from the
    // issue's own labels (e.g. `bug`, `kind/defect`, `spike`) when the user
    // didn't pass one — mirrors the "Work on this with Agetor" dialog's
    // Type-picker seeding (`CreateTaskFromIssueDialog`). Checked with
    // `?.trim()` rather than `??=`: `flagValue` returns `""` for a bare
    // `--type ""`, which `??=` would leave alone, silently falling through
    // to the server's default type instead of the issue's labels.
    if (!o.type?.trim()) o.type = inferTaskTypeFromLabels(thread.item.labels);
    issueUrl = thread.item.htmlUrl;
    issueSnapshot = renderIssueThreadMarkdown(thread);
    if (thread.commentsError) {
      issueWarning = thread.commentsError;
      if (!flags.json) {
        const partial = thread.comments.length > 0;
        out(c.yellow(
          partial
            ? `⚠ comments partial — ${thread.comments.length} loaded, some could not be fetched — ${thread.commentsError}`
            : "⚠ comments not fetched — " + thread.commentsError,
        ));
      }
    }
  }

  let input: CreateTaskInput | null;
  if (chooseAddPath({ explicit, isTTY, json: flags.json }) === "non-interactive") {
    if (!(o.title && prompt)) {
      throw new Error(
        "agetor add needs --title and --prompt (or --prompt-file), or --issue <url>, when not run interactively",
      );
    }
    // An explicit `--mode` is never touched; only fill the gap a scripted
    // add would otherwise leave (see `defaultNonInteractiveMode`'s doc). A
    // `--profile`/`--pipeline` add ignores mode entirely (the profile/
    // pipeline supplies it), so skip the fill rather than compute a default
    // `baseInput` will discard.
    if (!o.mode && !o.profile && !o.pipeline) {
      // A built-in harness's id is its kind (and the built-in antigravity row
      // is always a Google account); only another id needs its row read.
      const row = o.agent && !(o.agent in AGENT_OPTIONS) ? await harnessRow(client, o.agent) : null;
      o.mode = defaultNonInteractiveMode(o.agent, row);
    }
    let profileId: string | undefined;
    if (o.profile) {
      const result = matchAgentProfileRef(await client.listAgentProfiles(), o.profile);
      if ("error" in result) throw new Error(asProfileError(result.error));
      profileId = result.profile.id;
    }
    let pipelineId: string | undefined;
    if (o.pipeline) {
      const result = matchPipelineRef(await client.listPipelines(), o.pipeline);
      if (!result.ok) throw new Error(result.error);
      pipelineId = result.pipeline.id;
    }
    input = baseInput(o, o.title, prompt, profileId, pipelineId);
  } else {
    input = await wizard(client, o, prompt, { issueRepoDir, crewFolders: crew?.folders.map((f) => f.path) });
  }
  if (!input) {
    out("cancelled");
    return;
  }
  if (issueUrl) {
    input.issueUrl = issueUrl;
    input.issueSnapshot = issueSnapshot;
  }
  if (!crew && o.project === undefined) {
    const dirs = input.repositories?.map((r) => r.path) ?? (input.workdir ? [input.workdir] : []);
    // A core from before v2 has no projects, and knows nothing of Earlier tasks either.
    if (dirs.length > 0) {
      const crews = await client.listCrews().catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) return [];
        throw e;
      });
      crew = crewForFolders(crews, dirs);
    }
  }
  if (crew) input.crewId = crew.id;
  if (input.references?.length) warnMissingRefs(input.references);

  // Match the app's "Run task": create in "ready" when starting immediately.
  if (o.start) input.column = "ready";

  const task = await client.createTask(input);
  // Checked before `--start`: a task an older core flattened to one
  // repository must not be launched as if it were the requested set.
  const repoOutcome = repositorySetOutcome(input, task);
  if (repoOutcome === "core-too-old") {
    const short = task.id.slice(0, 8);
    throw new Error(
      `the running core is too old for multi-repository tasks: it ignored --repo and created ${short} ` +
        `as a single-repository task on ${task.workdir}. Remove it (agetor rm ${short}), update the app, and retry.`,
    );
  }
  const collapsedNote = repoOutcome === "collapsed" ? collapsedRepositoriesNote(input, task) : null;

  // `restrictTo` matches the `--start`/pre-check paths below: an `--issue`
  // task's composed prompt quotes issue text full of `@octocat`-style
  // mentions that must not trigger the warning — only tokens the user
  // themselves typed (into `--prompt`, `--prompt-file`, or the wizard's
  // interactive prompt — captured above as `userTypedPrompt`, never
  // `--title`) count. A plain add's whole prompt is user-typed, so no
  // restriction is needed.
  // An `--issue` add with no user-typed prompt has NO user-typed tokens at
  // all — restrict to the empty string (warn on nothing) rather than null
  // (warn on everything), or the composed thread body's quoted third-party
  // `@mentions` would all read as "won't resolve".
  const restrictTo = o.issue ? (userTypedPrompt ?? "") : null;
  let unresolvedRefsWarning: string[] = [];

  let started = false;
  let queuedNote: string | null = null;
  // A failed start (e.g. a pipeline whose step profile was deleted, a
  // logged-out harness, a missing binary) used to be swallowed into a bare
  // `started: false` — the task exists, so the add itself isn't a failure,
  // but the reason must reach the user (L-CLI9): a plain `! start failed:`
  // line, or a `warnings` entry under --json.
  let startError: string | null = null;
  if (o.start) {
    try {
      const startRes = await client.startTask(task.id);
      if (startRes.queued) queuedNote = queuedStartText(startRes.position);
      else started = true;
      if (!startRes.queued && startRes.unresolvedRefs?.length) {
        const extensionNames = await discoveredExtensionNames(client, task);
        unresolvedRefsWarning = filterUnresolvedRefs(startRes.unresolvedRefs, { extensionNames, restrictTo });
      }
    } catch (e) {
      started = false;
      startError = `start failed: ${(e as Error)?.message ?? String(e)}`;
    }
  } else if (restrictTo !== "" && input.prompt.includes("@")) {
    // Task wasn't started, so there's no server-side send-time expansion to
    // ask — advisory client-side pre-check instead: list the scope(s) the
    // task will actually run in (the same multi-scope table `RunPanel`, the
    // TUI composer and `at-file-references.md` use) and flag any `@`-token
    // the user typed that won't resolve there. For a multi-repository task
    // that means every repository's own scope with its `<name>/` prefix,
    // never the non-git workspace root (issue #291 review S4). Never blocks
    // or fails the add; a listing that errored or came back empty can't prove
    // a token unresolved, so it's skipped silently rather than false-warning.
    // `restrictTo === ""` (an `--issue` add with no user-typed prompt) is
    // checked above before this branch even runs: every candidate token
    // would be filtered out anyway, so there's no reason to pay for the
    // listing fetch.
    try {
      unresolvedRefsWarning = await unresolvedRefsForTask(client, task, input.prompt, { restrictTo });
    } catch {
      // listing failed — skip silently, see comment above.
    }
  }

  if (flags.json) {
    const warnings = [issueWarning, collapsedNote, unresolvedWarningLine(unresolvedRefsWarning), startError].filter(
      (w): w is string => Boolean(w),
    );
    const queued = queuedNote === null ? {} : { queued: true };
    return printJson(warnings.length ? { task, started, ...queued, warnings } : { task, started, ...queued });
  }
  out(
    `${c.green("✓")} created ${c.dim(task.id.slice(0, 8))} — ${escapeFreeText(task.title)}` +
      (crew ? c.dim(` in ${escapeControlChars(crew.name)}`) : "") +
      (started ? c.cyan("  ▸ started") : queuedNote ? c.yellow(`  ${queuedNote}`) : ""),
  );
  if (collapsedNote) out(c.dim(`  note: ${collapsedNote}`));
  if (startError) out(c.yellow(`  ! ${escapeFreeText(startError)}`));
  warnUnresolvedRefs(unresolvedRefsWarning);
  if (!started && !queuedNote) out(c.dim(`  start it: agetor start ${task.id.slice(0, 8)}`));
}

/**
 * Did the core create the repository set this add asked for?
 *
 * - `"ok"`: one repository (or none) was requested, or every requested
 *   repository came back.
 * - `"core-too-old"`: 2+ were requested and the task carries no
 *   `repositories` field at all. Every core that understands the field
 *   returns it on every task (a single row derives one entry), so its absence
 *   means a core from before multi-repository tasks silently dropped the
 *   unknown field and made a single-repository task on the first path.
 * - `"collapsed"`: the field is there but shorter — the core deduped
 *   selections that resolve to the same git root, which is the documented
 *   contract (docs/architecture/multi-repo-tasks.md), not an error.
 */
export function repositorySetOutcome(
  input: Pick<CreateTaskInput, "repositories">,
  task: Pick<Task, "repositories"> & Partial<Pick<Task, "references">>,
): "ok" | "core-too-old" | "collapsed" {
  // In a project a folder without Git becomes a reference, not a repository.
  const referenced = new Set(task.references?.map((r) => r.path));
  const requested = (input.repositories ?? []).filter((r) => !referenced.has(r.path)).length;
  if (requested < 2) return "ok";
  if (!Array.isArray(task.repositories)) return "core-too-old";
  return task.repositories.length < requested ? "collapsed" : "ok";
}

export function collapsedRepositoriesNote(
  input: Pick<CreateTaskInput, "repositories">,
  task: Pick<Task, "repositories" | "multiRepo">,
): string {
  const kept = task.repositories?.length ?? 0;
  // The core's own verdict (`multiRepo`), not the kept count: it decides
  // whether a set that collapsed was made a single-repository task.
  if (!isMultiRepoTask(task)) return "the selected paths are in one git repository, so the task was created as a single-repository task";
  const requested = input.repositories?.length ?? 0;
  return `${requested - kept} selected path${requested - kept === 1 ? "" : "s"} shared a git repository with another selection; the task has ${kept} ${kept === 1 ? "repository" : "repositories"}`;
}

/** Pure decision of whether `agetor add` should run non-interactively (a
 *  ready-made title+prompt already in hand) or launch the interactive
 *  wizard — factored out of `cmdAdd` so the branching (fix for `--issue`
 *  wrongly bypassing the wizard) is testable without driving `@clack/prompts`.
 *
 *  Non-interactive whenever: the user explicitly supplied both `--title` and
 *  a prompt (`--prompt`/`--prompt-file`) themselves — `explicit` must be
 *  computed BEFORE any `--issue`-derived fallback fills those in, otherwise
 *  every `--issue` invocation would look "explicit" — or this isn't a real
 *  terminal (`!isTTY`), or `--json` output was requested (the wizard has no
 *  JSON rendering). Otherwise (a TTY, no `--json`, and the user didn't fully
 *  spell it out — e.g. `--issue` alone) the wizard runs, prefilled with
 *  whatever the caller already resolved (issue-derived title/prompt, etc). */
export function chooseAddPath(input: {
  explicit: boolean;
  isTTY: boolean;
  json: boolean;
}): "non-interactive" | "wizard" {
  return input.explicit || !input.isTTY || input.json ? "non-interactive" : "wizard";
}

/**
 * The `mode` a non-interactive `agetor add` should store when `--mode`
 * wasn't passed. Before this, the non-interactive path (`baseInput`)
 * forwarded `o.mode` verbatim, so a scripted add with no `--mode` stored
 * `null` and the task spawned on whatever bare fallback the driver picks at
 * launch time rather than the picker's own default — for fx specifically
 * that meant `auto` (its interactive-review mode, which stalls without a
 * Gateway reviewer on most accounts) instead of `yolo` ("Full access"), even
 * though `AGENT_OPTIONS.fx.modes[0]` is `yolo` and every picker (webview,
 * the wizard below) defaults to it.
 *
 * Delegates to the shared `defaultModeFor(kind)` (`src/shared/types.ts`,
 * `AGENT_OPTIONS[kind].modes[0]?.id ?? "auto"`) — the one place "what does
 * an unset mode mean" lives, per `docs/plans/fx-recovery-follow-ups.md` §3.6
 * (also used by `reconcileTaskSession`, the webview's `nullModeFallback` and
 * `onAgentChange` reset, and every `buildCommand`/`spawnAgent` fallback).
 * Mirrors the exact expression the interactive wizard's own Mode picker
 * seeds from (see the `pickOption` call in `wizard()` below) so a scripted
 * add matches what a human would get from pressing Enter on that step.
 * `agent` is a harness id — the raw `--agent` flag, or `undefined` when
 * omitted. For every BUILT-IN harness (the normal `--agent fx` / `--agent
 * codex` / … usage) the id equals its `AgentKind` verbatim (seeded that way
 * by migrations 032/037/046). `row` is the harness row `cmdAdd` reads for any
 * other id, and only an Antigravity one changes the answer: its default
 * follows the account's sign-in class (`antigravitySignIn`, derived by the
 * core — the CLI reads env values redacted, so it can't classify from `env`).
 * Any other custom-account id, or an omitted `--agent`, falls back to
 * `claude-code`'s modes — the same `?? "claude-code"` fallback the wizard
 * uses when a harness can't be found by id. The declared return type stays `string | undefined` (matching the
 * pre-`defaultModeFor` version of this function) even though the actual
 * value is never `undefined` in practice — `defaultModeFor` itself falls
 * back to `"auto"` for a hypothetical future kind with no modes configured,
 * so this only ever widens, never narrows, what callers can rely on.
 */
export function defaultNonInteractiveMode(
  agent: string | undefined,
  row?: Pick<Harness, "kind" | "antigravitySignIn"> | null,
): string | undefined {
  if (row?.kind === "antigravity") return antigravityModeDefault(row);
  const kind: AgentKind = (agent && agent in AGENT_OPTIONS ? agent : "claude-code") as AgentKind;
  return defaultModeFor(kind);
}

/** The mode an Antigravity harness runs with when none is picked. A row with
 *  no class (the field is response-only) reads as the built-in Google account. */
function antigravityModeDefault(row: Pick<Harness, "antigravitySignIn">): string {
  return antigravityDefaultMode(row.antigravitySignIn ?? "google-account");
}

/** One harness row, or null for an id the core doesn't know (the create then
 *  answers for it). Any other failure propagates: guessing a mode for a harness
 *  that couldn't be read could store one its account doesn't offer. */
async function harnessRow(client: AgetorClient, id: string): Promise<Harness | null> {
  try {
    return await client.getHarness(id);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

/** `profileId`/`pipelineId`, when given, replace the whole agent/model/mode/
 *  effort/speed/maxMode block with `agentProfileId`/`pipelineId` — the server
 *  resolves it and overrides (agent profile) or entirely owns (pipeline)
 *  those fields (plan §3 D5/routes table, `docs/plans/pipelines.md`'s routes
 *  table), so sending them here too would be dead weight at best and
 *  misleading at worst. `pipelineId` wins over `profileId` when somehow both
 *  are passed (unreachable in practice — `assertPipelineFlagCombo` already
 *  rejects `--pipeline` + `--profile` together before either resolves). */
function baseInput(
  o: AddOpts,
  title: string,
  prompt: string,
  profileId?: string,
  pipelineId?: string,
): CreateTaskInput {
  // Wizard picks reach here without passing through `cmdAdd`'s up-front check.
  assertRepoIsolationCombo(o);
  // Resolve relative to the CLI's cwd (not the daemon's — it may be a
  // long-lived detached process with a stale/unrelated cwd) so a typed or
  // `--workdir`-flagged relative path lands on disk where the user meant,
  // matching `projects add`'s path.resolve(target).
  const repos = normalizeRepoSelection(undefined, o.repos);
  let placement: Pick<CreateTaskInput, "workdir" | "isolation" | "baseRef" | "repositories">;
  if (repos.length > 1) {
    // The server derives a multi task's workdir (the per-task workspace) from
    // the set; sending the first entry keeps the payload self-consistent.
    placement = {
      workdir: path.resolve(repos[0]!.path),
      repositories: repos.map((r) => ({
        path: path.resolve(r.path),
        ...(r.baseRef ? { baseRef: r.baseRef } : {}),
      })),
      isolation: "worktree",
      baseRef: o.baseRef,
    };
  } else if (repos.length === 1) {
    // One repository is an ordinary task: send it the pre-multi-repository
    // way (workdir + base ref, no `repositories`). The server validates a
    // `repositories` entry as a git repo, which would refuse a plain folder
    // that `--isolation none` has always accepted. The entry's own `=ref`
    // wins over `--base-ref`, the same precedence the server applies.
    placement = {
      workdir: path.resolve(repos[0]!.path),
      isolation: o.isolation,
      baseRef: repos[0]!.baseRef ?? o.baseRef,
    };
  } else {
    placement = {
      workdir: o.workdir ? path.resolve(o.workdir) : o.workdir,
      isolation: o.isolation,
      baseRef: o.baseRef,
    };
  }
  const input: CreateTaskInput = {
    title,
    prompt,
    workdir: placement.workdir,
    ...(placement.repositories ? { repositories: placement.repositories } : {}),
    isolation: placement.isolation,
    baseRef: placement.baseRef,
    taskType: o.type,
    references: resolveRefs(o.refs),
  };
  if (pipelineId) {
    input.pipelineId = pipelineId;
  } else if (profileId) {
    input.agentProfileId = profileId;
  } else {
    input.agent = o.agent;
    input.model = o.model;
    input.mode = o.mode;
    input.effort = o.effort;
    input.speed = o.speed;
    input.maxMode = o.maxMode;
  }
  return input;
}

/** Seed for the interactive model picker: the stored `lastModel:<kind>` pref
 *  when it is still offerable — a curated row for the kind (for codex and
 *  copilot only while no trusted catalog is loaded, since one that lacks the
 *  model drops its row), or an id the harness's discovered catalog actually
 *  lists (a model only the CLI knows, an fx account's discovered-only id) —
 *  else the default (the owner's pick, or the CLI's own default model when a
 *  trusted catalog lacks it). Mirrors
 *  the webview pickers' validation (`resolveSeedModel`) so a retired id (e.g.
 *  gemini-3-pro-preview, shut down 2026-03-09 and cleared by migration 049)
 *  can't be re-offered as the pre-selected default via mergeModelOptions'
 *  unlisted-row rule. `loggedIn` mirrors mergeModelOptions rule 7: a
 *  logged-out harness's discovered catalog is untrustworthy (an expired login
 *  reads back the unauthenticated catalog), so it is not consulted — only
 *  curated rows can keep the pref. */
export function resolveInitialModel(
  kind: AgentKind,
  stored: string | undefined | null,
  discovered: readonly DiscoveredModel[],
  loggedIn: boolean | null = null,
): string {
  const rows = buildModelOptions(kind, { discovered, loggedIn });
  return resolveSeedModel(kind, stored, rows) ?? resolveDefaultModel(kind, discovered, loggedIn);
}

/** The interactive add wizard. Exported for unit tests (the repo's
 *  `@clack/prompts` mock drives it directly); `cmdAdd` is the only production
 *  caller and reaches it via `chooseAddPath`. */
export async function wizard(
  client: AgetorClient,
  o: AddOpts,
  prefilledPrompt: string | undefined,
  extra: { issueRepoDir?: string; crewFolders?: string[] } = {},
): Promise<CreateTaskInput | null> {
  p.intro(c.cyan("New Agetor task"));

  const title =
    o.title ??
    (await p.text({
      message: "Title",
      validate: (v) => (v && v.trim() ? undefined : "required"),
    }));
  if (p.isCancel(title)) return cancelled();

  const prompt =
    prefilledPrompt ??
    (await p.text({
      message: "Prompt",
      validate: (v) => (v && v.trim() ? undefined : "required"),
    }));
  if (p.isCancel(prompt)) return cancelled();

  // Load harnesses + saved preferences once, for the agent / model / mode /
  // effort defaults — so the common picks are a single Enter.
  const { harnesses, statuses } = await client
    .listHarnesses()
    .catch(() => ({ harnesses: [], statuses: [] }));
  const prefs = await client.getPreferences().catch(() => ({}) as Record<string, string>);
  // Kind-level catalog (older-daemon-safe fallback) and per-harness catalog
  // (what the app's pickers actually use — a second fx harness with its own
  // account sees its own list). Each is independently `.catch`-guarded so a
  // daemon that hasn't landed `/agent-models/harnesses` yet (or either probe
  // failing outright) degrades to the kind map instead of crashing the
  // wizard — see plan §3 D6.
  const discovered = await client
    .agentModels()
    .catch(() => ({}) as Record<string, DiscoveredModel[]>);
  const harnessModels = await client
    .harnessModels()
    .catch(() => ({ ready: true, byHarness: {} as Record<string, DiscoveredModel[]> }));

  // Pipeline step: a first "Pipeline" pick over saved pipelines (plus a
  // "None — launch a single agent" escape hatch), shown only when at least
  // one pipeline exists, `--pipeline` wasn't already given on the command
  // line, AND neither `--profile` nor any manual harness/model/mode/effort/
  // speed/max-mode flag was given (m20 review fix) — mirroring
  // `assertPipelineFlagCombo`'s exclusivity: those flags already commit the
  // task to a single-agent launch, so offering a Pipeline pick here would
  // let a wizard answer silently override (or conflict with) a flag the
  // user already set on the command line. Picking a pipeline skips the
  // Profile step and the harness/model/mode/effort steps below entirely —
  // the pipeline's steps supply all of it, the created task is just the
  // pipeline's parent (board) task.
  let pipelineId: string | undefined;
  if (o.pipeline) {
    const result = matchPipelineRef(await client.listPipelines().catch(() => [] as Pipeline[]), o.pipeline);
    if (!result.ok) throw new Error(result.error);
    pipelineId = result.pipeline.id;
  } else if (!o.profile && !hasManualLaunchFlags(o)) {
    const pipelines = await client.listPipelines().catch(() => [] as Pipeline[]);
    if (pipelines.length > 0) {
      const NONE = "__none__";
      const pick = await p.select({
        message: "Pipeline",
        options: [
          { value: NONE, label: "None — launch a single agent" },
          ...pipelines.map((pl) => ({
            value: pl.id,
            label: escapeControlChars(pl.name),
            hint: `${pl.graph.steps.length} step${pl.graph.steps.length === 1 ? "" : "s"}`,
          })),
        ],
      });
      if (p.isCancel(pick)) return cancelled();
      if (pick !== NONE) pipelineId = pick;
    }
  }

  // Agent-profile step: a first "Profile" pick over saved profiles (plus a
  // "Pick harness manually" escape hatch), shown only when at least one
  // profile exists, `--profile` wasn't already given on the command line,
  // and no pipeline was picked above. Picking a profile skips the harness/
  // model/mode/effort steps below entirely (and their pref writes) — the
  // profile supplies all of it.
  let profileId: string | undefined;
  if (!pipelineId) {
    if (o.profile) {
      const result = matchAgentProfileRef(
        await client.listAgentProfiles().catch(() => [] as AgentProfile[]),
        o.profile,
      );
      if ("error" in result) throw new Error(asProfileError(result.error));
      profileId = result.profile.id;
    } else {
      const profiles = await client.listAgentProfiles().catch(() => [] as AgentProfile[]);
      if (profiles.length > 0) {
        const MANUAL = "__manual__";
        const pick = await p.select({
          message: "Profile",
          options: [
            ...profiles.map((pr) => ({
              value: pr.id,
              label: escapeControlChars(pr.name),
              hint: escapeControlChars(
                agentProfileSummary({
                  harnessLabel: harnesses.find((h) => h.id === pr.harness)?.label ?? pr.harness,
                  model: modelDisplayName(asAgentKind(harnesses.find((h) => h.id === pr.harness)?.kind ?? pr.harness), pr.model),
                  effort: pr.effort,
                  mode: pr.mode,
                }),
              ),
            })),
            { value: MANUAL, label: "Pick harness manually" },
          ],
        });
        if (p.isCancel(pick)) return cancelled();
        if (pick !== MANUAL) profileId = pick;
      }
    }
  }

  let agent = o.agent;
  let model = o.model;
  let mode = o.mode;
  let effort = o.effort;
  let speed = o.speed;
  // Only a speed the user actually picked is remembered — a kind/model with
  // nothing beyond "off" must not overwrite `lastSpeed:<kind>`.
  let speedPicked = false;
  let kind: AgentKind | undefined;

  if (!profileId && !pipelineId) {
    if (!agent) {
      const enabled = harnesses.filter((h) => h.enabled !== false);
      if (enabled.length > 0) {
        const def = prefs.defaultHarness;
        const pick = await p.select({
          message: "Agent",
          options: enabled.map((h) => ({ value: h.id, label: h.label, hint: h.kind })),
          initialValue: enabled.some((h) => h.id === def) ? def : undefined,
        });
        if (p.isCancel(pick)) return cancelled();
        agent = pick;
      }
    }

    kind = harnesses.find((h) => h.id === agent)?.kind ?? "claude-code";
    // Prefer the per-harness catalog (keyed by harness id, e.g. distinguishes
    // an additional `fx-2` account from the built-in `fx`); fall back to the
    // kind-level map for an older daemon without `/agent-models/harnesses`.
    // Computed once agent/kind are known so the model picker and the effort
    // prompt below read the same discovered list.
    // Spec'd cursor models show as one base row + effort dropdown, not N
    // suffixed rows — `buildModelOptions` does that, the same composition the
    // webview pickers use.
    const catalog: DiscoveredModel[] = (agent && harnessModels.byHarness[agent]) || discovered[kind] || [];
    const loggedIn = statuses.find((s) => s.harnessId === agent)?.loggedIn ?? null;

    // Picker seed: an explicit `--model` wins verbatim (unknown ids pass
    // through — house convention); otherwise the stored `lastModel:<kind>`
    // pref only while it is still offerable (`resolveInitialModel`, which
    // mirrors the webview pickers' validation and rule 7's logged-out
    // distrust), else the kind's default.
    const initial = o.model ?? resolveInitialModel(kind, prefs[`lastModel:${kind}`], catalog, loggedIn);

    // Hoisted so both the model picker and the effort prompt below read the
    // same merged rows — computed unconditionally (not just inside the
    // `!model` branch) since `--model` can be passed without `--effort`, and
    // the effort prompt still needs rule-7/8-honoring `efforts` per model.
    const modelOptions = buildModelOptions(kind, { discovered: catalog, selected: initial, loggedIn });

    if (!model) {
      const picked = await pickOption("Model", modelOptions, initial);
      if (picked === null) return cancelled();
      model = picked;
    }
    if (!mode) {
      // Antigravity's default follows the account, not the last pick:
      // `lastMode:antigravity` is shared by every account of the kind, and an
      // Enterprise one doesn't offer `auto`.
      const agentRow = harnesses.find((h) => h.id === agent);
      const modeDefault =
        agentRow?.kind === "antigravity"
          ? antigravityModeDefault(agentRow)
          : (prefs[`lastMode:${kind}`] ?? AGENT_OPTIONS[kind].modes[0]?.id);
      const picked = await pickOption("Mode", AGENT_OPTIONS[kind].modes, modeDefault);
      if (picked === null) return cancelled();
      mode = picked;
    }
    if (!effort) {
      // Efforts must come from the merged rows, never the raw discovered
      // catalog — `modelOptions` already honours rule 7 (a logged-out
      // harness's discovered catalog is untrusted) and rule 8 (`efforts` is
      // computed per merged row), so reading `catalog` directly here would
      // bypass both.
      const efforts = effortOptionsFor(kind, model ?? null, modelOptions);
      if (efforts.length > 0) {
        const picked = await pickOption(
          "Effort",
          efforts,
          prefs[`lastEffort:${kind}`] ?? resolveDefaultEffort(kind, model ?? null, modelOptions) ?? DEFAULT_EFFORT[kind],
        );
        if (picked === null) return cancelled();
        effort = picked;
      }
    }
    if (speed === undefined) {
      // Only offered when the model has a tier beyond "off": cursor's Fast
      // variants, or the fx speed options discovery reported for this model
      // (the merged row carries rule 8's `fast`/`ultrafast` flags). Anything
      // else launches at "off" without a prompt.
      const choices = wizardSpeedChoices(kind, model ?? null, effort ?? null, modelOptions);
      if (choices.length > 0) {
        const stored = prefs[`lastSpeed:${kind}`];
        const picked = await pickOption(
          "Speed",
          choices,
          isSpeed(stored) && choices.some((opt) => opt.id === stored) ? stored : "off",
        );
        if (picked === null) return cancelled();
        speed = picked as Speed;
        speedPicked = true;
      } else {
        speed = "off";
      }
    }
  }

  let workdir = o.workdir;
  // An `--issue` matched against cwd (no `--workdir`/`--repo`) arrives with
  // `o.workdir` already set to that repository. It stays the first
  // repository, and the user can add more — the same multi-select a plain
  // add gets, minus the choice of dropping the issue's own repository.
  // `--isolation none` allows only one repository, so there is nothing to add.
  const issueRepoDir =
    extra.issueRepoDir && o.repos.length === 0 && workdir === extra.issueRepoDir && o.isolation !== "none"
      ? extra.issueRepoDir
      : undefined;
  if (!workdir && o.repos.length > 0) {
    // `--repo` already defines the set; don't ask again. The first selected
    // repository is the form's workdir, matching the server's create contract
    // (the workspace root is derived from it).
    workdir = o.repos[0]!.path;
  } else if (!workdir || issueRepoDir) {
    const projects = (await client.listProjects().catch(() => [])) as Array<{
      path: string;
      name?: string;
    }>;
    const fixed = issueRepoDir ? path.resolve(issueRepoDir) : null;
    const choices = extra.crewFolders
      ? extra.crewFolders.map((dir) => projects.find((pr) => pr.path === dir) ?? { path: dir })
      : projects;
    const offered = fixed ? choices.filter((pr) => path.resolve(pr.path) !== fixed) : choices;
    if (offered.length > 0) {
      // Multi-select is the CLI/TUI half of the owner's full-parity decision
      // (issue #291): one repository keeps today's single-pick flow, 2+ send
      // the whole set. Clack has no per-row editor, so multi selections are
      // followed by one optional base-ref prompt per repository — the same
      // fields the webview's `SelectProjectsDialog` + inline Branch rows expose.
      const OTHER = "__other__";
      const picked = await p.multiselect<string>({
        message: fixed
          ? `Also work in (optional — the issue's repository ${escapeControlChars(path.basename(fixed) || fixed)} is always included)`
          : "Repositories (space to select, enter to confirm)",
        options: [
          ...offered.map((pr) => ({
            value: pr.path,
            label: escapeControlChars(pr.name ?? (path.basename(pr.path) || pr.path)),
            hint: escapeControlChars(pr.path),
          })),
          // A project's tasks work on its own folders only.
          ...(extra.crewFolders ? [] : [{ value: OTHER, label: "Other (type a path)…" }]),
        ],
        initialValues: fixed ? [] : [offered[0]!.path],
        required: !fixed,
      });
      if (p.isCancel(picked)) return cancelled();
      const selections: Array<{ path: string; baseRef?: string }> = fixed ? [{ path: fixed }] : [];
      for (const value of picked) {
        if (value === OTHER) {
          const typed = await p.text({ message: "Path", placeholder: process.cwd() });
          if (p.isCancel(typed)) return cancelled();
          selections.push({ path: typed.trim() || process.cwd() });
        } else {
          selections.push({ path: value });
        }
      }
      const unique = normalizeRepoSelection(undefined, selections);
      if (unique.length === 0) return cancelled();
      if (unique.length > 1) {
        // Checked before the per-repository prompts so the user isn't asked
        // for base refs a refused combination would throw away.
        assertRepoIsolationCombo({ repos: unique, isolation: o.isolation });
        // The default an empty answer falls back to: `--base-ref` when given
        // (the task-level default for every entry), else the branch the project
        // has for it, else that repository's HEAD.
        const placeholder = o.baseRef
          ? `default (${escapeControlChars(o.baseRef)})`
          : extra.crewFolders ? "default (the project's branch, else HEAD)" : "default (HEAD)";
        for (const selection of unique) {
          const name = path.basename(selection.path.replace(/\/+$/, "")) || selection.path;
          const ref = await p.text({
            message: `Base ref for ${escapeControlChars(name)}`,
            placeholder,
          });
          if (p.isCancel(ref)) return cancelled();
          const trimmed = ref.trim();
          if (trimmed) selection.baseRef = trimmed;
        }
      }
      // `baseInput` sends one repository the single-repository way.
      o.repos = unique;
      workdir = unique[0]!.path;
    } else if (!workdir) {
      const typed = await p.text({ message: "Path", placeholder: process.cwd() });
      if (p.isCancel(typed)) return cancelled();
      workdir = typed.trim() || process.cwd();
    }
  }

  const start = await p.confirm({ message: "Start it now?", initialValue: false });
  if (p.isCancel(start)) return cancelled();
  o.start = start;

  // Remember the picks so the next `add` defaults to them — skipped entirely
  // for a profile- or pipeline-launched task (D12: no "last used profile"
  // preference, and the profile's/pipeline's own values shouldn't leak into
  // the manual defaults).
  if (!profileId && !pipelineId && kind) {
    await persistPrefs(client, kind, { model, mode, effort, speed: speedPicked ? speed : undefined });
  }

  p.outro(c.green("creating…"));
  return baseInput(
    { ...o, agent, model, mode, effort, speed, workdir },
    title,
    prompt,
    profileId,
    pipelineId,
  );
}

/** The Speed step's rows for the wizard: the tiers `speedOptionsFor` offers
 *  for this kind/model/effort — read from the selected merged model row
 *  (rule 8 copies the flags from discovery; fx, codex and claude only know
 *  their speed options that way) — or `[]` when only `off` is on offer, in
 *  which case the wizard skips the step and launches at `off`. */
export function wizardSpeedChoices(
  kind: AgentKind,
  model: string | null,
  effort: string | null,
  modelOptions: readonly ModelOption[],
): AgentOption[] {
  const speeds = speedOptionsFor(kind, model, effort, modelOptions);
  if (speeds.length <= 1) return [];
  return SPEED_OPTIONS.filter((opt) => speeds.includes(opt.id as Speed));
}

/** A select that returns the chosen value (or null on cancel), pre-selecting
 *  `initial` when it's a valid option. Structurally typed (`id`/`label`/
 *  optional `hint`) rather than `AgentOption[]` so it accepts both plain
 *  curated rows (modes, efforts) and `mergeModelOptions`'s `ModelOption[]`
 *  (models) without a cast — both shapes carry the fields this cares about
 *  and nothing else is read. */
async function pickOption(
  message: string,
  opts: ReadonlyArray<{ id: string; label: string; hint?: string }>,
  initial: string | undefined,
): Promise<string | null> {
  const pick = await p.select({
    message,
    // Labels and hints come from third-party catalogs: escape them for the
    // terminal (`escapeFreeText`); the value stays the raw id.
    options: opts.map((opt) => ({
      value: opt.id,
      label: escapeFreeText(opt.label),
      hint: opt.hint === undefined ? undefined : escapeFreeText(opt.hint),
    })),
    initialValue: opts.some((opt) => opt.id === initial) ? initial : opts[0]?.id,
  });
  return p.isCancel(pick) ? null : (pick as string);
}

/** Persist the chosen model/mode/effort/speed as the per-kind last-used
 *  defaults (`lastSpeed:<kind>` is the key the New Task form reads too). */
export async function persistPrefs(
  client: AgetorClient,
  kind: AgentKind,
  picks: { model?: string; mode?: string; effort?: string; speed?: Speed },
): Promise<void> {
  const writes: Array<Promise<unknown>> = [];
  if (picks.model) writes.push(client.setPreference(`lastModel:${kind}`, picks.model));
  if (picks.mode) writes.push(client.setPreference(`lastMode:${kind}`, picks.mode));
  if (picks.effort) writes.push(client.setPreference(`lastEffort:${kind}`, picks.effort));
  if (picks.speed) writes.push(client.setPreference(`lastSpeed:${kind}`, picks.speed));
  await Promise.allSettled(writes);
}

function cancelled(): null {
  p.cancel("cancelled");
  return null;
}
