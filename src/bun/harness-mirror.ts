/**
 * The harness mirror (docs/architecture/harness-stacks.md, plan T04/D12).
 *
 * A stack mirrors user-level config from the primary (position 0) onto its
 * backups so a failover keeps the same skills, commands, MCP servers, plugins
 * and settings. Each account keeps its own login: harness credential files are
 * never copied, the primary's provider credential and provider-selector env
 * keys are never imported into a merged `settings.json`, and the primary's
 * Codex login/provider keys and `[model_providers.*]` tables are never
 * imported into `config.toml` — a backup's own values survive.
 *
 * Safe mode skips settings hooks, permissions and every command setting
 * (status lines, file suggestion, process wrapper, policy and credential
 * helpers; Codex: notify) and every env var that runs a command
 * (`NODE_OPTIONS`, `BASH_ENV`, `*_HELPER`, …); plugins, MCP servers, skill
 * switches and the per-repository server on/off lists are still mirrored. Full
 * mode copies them, and the primary's `hooks`/`permissions` objects replace the
 * backup's. Login and login-selecting settings (`apiKeyHelper`,
 * `forceLoginMethod`, the AWS/GCP/proxy auth helpers, …) never cross in either
 * mode.
 *
 * Every account root is resolved lexically before the mirror touches it, and a
 * root that now resolves into a macOS-protected home folder it was not saved
 * under is refused (contract CR4); symlinked skills are resolved the same way
 * and never into a protected folder.
 *
 * Recorded, reversible, previewable (plan D7-D11). Every phase first DECIDES
 * what it would do and then applies it through one effect layer
 * (`MirrorCtx.dry`): a dry run records the decisions into a `MirrorPlan` and
 * writes nothing, a real run performs them and records provenance
 * (`harness_mirror_provenance`) for every file, merged key and link it wrote.
 * Provenance rows are UNTRUSTED on use: every removal or restore re-checks the
 * path (below the root, no symlinked component, regular file, mirror-allowlist
 * shape) and the current hash. The rules:
 * - An item the mirror wrote that the primary no longer has is removed only
 *   while its current hash still equals the recorded one. An edited item is
 *   kept (warning, ownership dropped).
 * - In a merged file one rule says whose each part of an entry is, for every
 *   kind of entry (`ownKnown`): a part that is not what the mirror wrote there is
 *   the backup's own, and in place of one that is, the saved one is. The gate,
 *   the preview, the copy and Restore all ask it (`ownIn`). So when the primary
 *   drops a part, what the mirror wrote goes and the backup's own is back; an
 *   edited one stays. A plugin's record or switch whose files are gone is never
 *   put back, what Claude would refuse alone is saved and not written
 *   (`stands`), and an original that cannot be read leaves the key out.
 * - A file of a plugin's payload that PREEXISTED on the backup goes back as its
 *   record does. Any other preexisted file or link stays as it is, un-owned:
 *   only Restore puts that original back.
 * - A plugin's file stays while a record of the backup's own, in its registry or
 *   saved, names its folder.
 * - A plugin's switch, and a marketplace's declaration, reach a backup only with
 *   the records and files they point at (`pluginNeeds`, `withholdPlugins`).
 * - What is the backup's own is saved under the data dir before it is replaced
 *   (`harness-mirror-backup.ts`): a file or link once, a merged key whenever the
 *   backup's own of it is another than what is saved. `restoreMirror` puts it
 *   back. A saved original that cannot be read leaves its file alone.
 * - An identical item the backup already had is not recorded (the mirror did
 *   not write it, so it never removes it).
 * - A primary that cannot be read (missing/unsafe file, truncated tree, refused
 *   symlink) never counts as a deletion.
 *
 * A mirror is idempotent and cheap to repeat: a copied file keeps the source's
 * mtime and an unchanged destination (same size + mtime, or the recorded source
 * size/mtime plus the recorded hash) is not rewritten, a merged JSON file whose
 * document equals the backup's (or a TOML file whose text does) is not
 * rewritten, and
 * `mirrorForSwap` is single-flight per destination account. Work on one
 * destination (mirror, preview, restore) is serialized, so a stack save and a
 * swap never write the same account at once.
 *
 * Failures are warnings, never blocks: a task must still be able to fail over
 * when a mirror cannot read one directory.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { openReadNoFollow, READ_NOFOLLOW } from "./no-follow.ts";
import {
  FULL_MODE_REPLACED_SETTINGS_KEYS,
  MIRROR_PAYLOAD_LIMITS,
  MIRROR_SPECS,
  SAFE_MODE_EXCLUDED_CODEX_KEYS,
  SAFE_MODE_EXCLUDED_SETTINGS_KEYS,
  isCodexLoginBearingKeyPath,
  isCodexSecretKeyPath,
  isCommandRunningEnvKey,
  isMirrorCopyShape,
  containsUrlUserinfo,
  isMirrorNeverImportedEnvEntry,
  isMirrorNeverImportedEnvKey,
  isMirrorNeverImportedSettingsKey,
  isNeverCopyPath,
  isNeverCopySegment,
  type HarnessMirrorSpec,
} from "../shared/harness-mirror.ts";
import type {
  Harness,
  HarnessMirrorMode,
  HarnessStack,
  HarnessStackKind,
  MirrorPlan,
  MirrorPreview,
  MirrorRestoreResult,
} from "../shared/types.ts";
import {
  assertNotCredentialPath,
  atomicWriteFile,
  canonicalRoot,
  copyRegularFileDetailed,
  destinationState,
  ensurePlainDirUnder,
  isPlainAncestorPathUnder,
  isPlainDir,
  isPlainPathUnder,
  isRegularFileNoFollow,
  resolvePathLexically,
  rootsRedirectRefusal,
  sameConfigRoot,
  sweepStaleTempFiles,
  TRANSFER_MAX_BYTES,
} from "./harness-file-transfer.ts";
import {
  backupFileOriginal,
  backupLinkOriginal,
  fileBackupRef,
  keyBackupRef,
  linkRef,
  MAX_BACKUP_BYTES,
  readBackup,
  readBackupMode,
  readKeyBackups,
  removeBackupEntry,
  removeFolderBackups,
  removeMirrorBackups,
  writeKeyBackups,
} from "./harness-mirror-backup.ts";
import {
  CREATED_FILE_KEY,
  isCreatedFileMarker,
  isUnownedRow,
  mirrorProvenance,
  mirrorSources,
  UNOWNED_STAMP,
  type MirrorProvenanceRow,
} from "./harness-mirror-provenance.ts";
import { nonBlankRootValue, ROOT_ENV_KEYS } from "../shared/harness-config-root.ts";
import { claudeConfigDirFor, claudeJsonDirFor, codexHomeFor, harnessStacks } from "./harness-stacks.ts";
import { dataDir, harnesses } from "./db-async.ts";

export interface MirrorResult {
  copied: string[];
  warnings: string[];
  /**
   * What the run did not bring to a backup: the allowlist entry or merged file (`settings.json`, `skills`), a path inside an
   * entry (`skills/x`), one key of a merged file ({@link leftOutKey}: `settings.json:env.FOO`, a key the backup edited that the
   * primary no longer has), or null for the whole account (refused). Warnings that only say what the mirror never copies (a
   * credential, safe mode's skips) are not in it, nor is a backup that shares the primary's config folder: it has every file.
   */
  leftOut?: { harnessId: string; rel: string | null }[];
  /**
   * What a backup has now of an item it did not get, or that it got back ({@link MirrorFate}); absent when there is none.
   * `insteadOf`, with fate `own`: the primary's opposite switch this one was kept in place of, named as `leftOut` names it.
   */
  fates?: { harnessId: string; rel: string; fate: MirrorFate; insteadOf?: string }[];
  /** The backups' own entries this run saved and replaced; absent when there is none. */
  replaced?: ReplacedOriginal[];
}

/**
 * What became of an item, named as `MirrorResult.leftOut` names it. Of an item left out: `absent`, the backup has nothing of its
 * own there, or it is a merged file that could not be merged at all, whatever the backup has in it; `kept`, a plugin's switch or a marketplace's declaration it keeps as its own because the primary's cannot be loaded
 * there. One left out without a fate was kept as the backup's own. Of a key the primary dropped: `given-back`, the backup has its
 * own value again; `files-gone` and `unreadable`, it has none, because the plugin's files are gone or nothing is saved under its
 * record any more; `saved`, what it had added went with the primary's and is saved, because it means nothing alone (the padding of
 * a status line that has no command any more): it comes back with the primary's next one. Of an entry a copy with
 * {@link MirrorOptions.keepOwn} left as it is: `own`, the account's own on/off switch of a server (named by that switch, not by
 * the primary's opposite one it did not get); `unsure`, an entry an earlier version recorded whole, of which Agetor cannot tell what
 * is the account's own ({@link Owned.guess}), so it stays as it was. One with no fate is the account's own.
 */
export type MirrorFate = "absent" | "kept" | "own" | "unsure" | "given-back" | "files-gone" | "unreadable" | "saved";

/**
 * A backup's own entry of a merged file that a copy saved and replaced, or that the primary set to the very value the backup had
 * set itself. It holds no value, and can be stored as JSON.
 */
export interface ReplacedOriginal {
  harnessId: string;
  file: string;
  /** The merged key (`permissions`, `enabledPlugins.x@y`). */
  key: string;
  /** sha256 of the saved original, in canonical form. */
  original: string;
  /** The parts of an entry merged part by part that this was true of, by their names; absent for a whole entry. */
  parts?: string[][];
}

export interface MirrorOptions {
  /** Swap: mirror only this destination account. */
  targetHarnessId?: string;
  /**
   * Copy only these: allowlist entries and merged files (`settings.json`, `skills`), or one folder inside an entry
   * (`skills/notes`). A plugin registry brings its payload along. Absent: everything, as a stack's Save and a swap copy. A change
   * made through the extensions manager copies only what it touched, so nothing else a backup has of its own is replaced unnamed.
   * A plugin these files switch on, or a marketplace they declare, brings its own record and files along.
   */
  only?: readonly string[];
  /**
   * Entries of merged JSON files that an earlier copy replaced ({@link MirrorResult.replaced}) that go back to the backup's own, although the primary has a
   * value for them: the undo of that change. Only one that still holds exactly what the mirror wrote, with that very original
   * saved, and of it only the parts that copy replaced; the value is the backup's own afterwards.
   */
  giveBack?: readonly ReplacedOriginal[];
  /**
   * The copy after a change of the extensions manager (design B, owner decisions O11 and O17): an entry of a merged JSON file of
   * which a backup has something of its own that the primary's would replace is left as it is, and named in `leftOut`
   * ({@link leftOutKey}): with no fate when it is the backup's own; with fate `own` for the backup's own on/off switch of a server
   * that the primary sets the other way, named by that switch; with fate `unsure` for a value an earlier version recorded whole, of
   * which what is the backup's own cannot be told ("cannot tell"). A caller counts such an entry against the account only when its
   * change is about it (for `own`, the opposite switch: `insteadOf` of its fate). Nothing of it is saved as the backup's original,
   * and it is not in `replaced`: only the stack's Save and a swap, which run without this, replace it. What the mirror wrote there
   * itself is updated as always.
   */
  keepOwn?: boolean;
  /**
   * Called for each account this run writes, in that account's queue: `before` the run looks at it, and `after`, also when the run
   * failed. What the account's files hold then is what this run found and left: no other copy or change of Agetor's is between.
   */
  around?(harnessId: string, when: "before" | "after"): Promise<void>;
  /** Per-allowlist-entry copy budget override, used by tests to exercise the
   *  truncation/registry interaction without planting 25,000 files. Any tree
   *  without an entry keeps the defaults (`MIRROR_PAYLOAD_LIMITS`, then the
   *  generic transfer caps). */
  copyLimits?: Partial<Record<string, { maxBytes?: number; maxEntries?: number }>>;
}

/** The config root the kind's user-level files live under. */
function mirrorRootFor(harness: Harness): string {
  return harness.kind === "claude-code" ? claudeConfigDirFor(harness) : codexHomeFor(harness);
}

/** Where a provenance path is rooted: `.claude.json` sits in the account's
 *  pinned `.claude.json` directory, everything else under the config root. */
function baseForPath(harness: Harness, rel: string): string {
  return harness.kind === "claude-code" && rel === ".claude.json" ? claudeJsonDirFor(harness) : mirrorRootFor(harness);
}

type TextRead =
  | { ok: true; text: string }
  /** The file genuinely does not exist (the only case a merge may treat as
   *  empty). */
  | { ok: false; missing: true }
  /** Present but unsafe/unreadable/oversized. A merge must leave it alone —
   *  treating this as `{}` would overwrite the user's real file with only the
   *  keys the primary supplies. */
  | { ok: false; missing: false; reason: string };

/**
 * Read a regular file without following a final-component symlink and without
 * reading more than `maxBytes`. The open itself enforces the type and the cap
 * (`O_NOFOLLOW`, `fstat` size), so there is no lstat→readFileSync window in
 * which an agent could swap in a symlink to a TCC-protected file or a huge
 * FIFO.
 */
function readTextIfRegular(p: string, maxBytes: number): TextRead {
  let fd: number;
  try {
    fd = openReadNoFollow(p, { maxBytes });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { ok: false, missing: true };
    return { ok: false, missing: false, reason: `${code ?? "read error"}: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    // Cap the read even if the file grows after the open; `readFileSync`
    // would follow it to EOF and defeat `maxBytes`.
    const size = Math.min(fstatSync(fd).size, maxBytes);
    const buf = Buffer.allocUnsafe(size);
    let read = 0;
    while (read < size) {
      const n = readSync(fd, buf, read, size - read, read);
      if (n <= 0) break;
      read += n;
    }
    return { ok: true, text: buf.subarray(0, read).toString("utf8") };
  } catch (err) {
    return { ok: false, missing: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * Mirror the stack's primary onto its backups. The primary is position 0 by
 * definition (the editor labels it "Primary"); a `targetHarnessId` mirrors only
 * that destination account (the swap path).
 */
export async function mirrorStack(
  stack: HarnessStack,
  opts: MirrorOptions,
): Promise<MirrorResult> {
  const copied: string[] = [];
  const warnings: string[] = [];
  const primaryMember = stack.members[0];
  if (!primaryMember) return { copied, warnings: ["stack has no primary account to mirror from"] };
  const targetIds = stack.members
    .filter((m) => m.harnessId !== primaryMember.harnessId)
    .filter((m) => opts.targetHarnessId === undefined || m.harnessId === opts.targetHarnessId)
    .map((m) => ({ id: m.harnessId, label: m.label }));
  const run = await runMirror({
    primaryId: primaryMember.harnessId,
    targets: targetIds,
    safe: stack.mirrorMode === "safe",
    stackId: stack.id,
    dry: false,
    copyLimits: opts.copyLimits,
    only: opts.only,
    giveBack: opts.giveBack,
    keepOwn: opts.keepOwn === true,
    around: opts.around,
  });
  if (run.fatal) return { copied, warnings: [run.fatal], leftOut: targetIds.map((t) => ({ harnessId: t.id, rel: null })) };
  const leftOut: { harnessId: string; rel: string | null }[] = [];
  const fates: NonNullable<MirrorResult["fates"]> = [];
  const replaced: ReplacedOriginal[] = [];
  for (const one of run.results) {
    copied.push(...one.copied.map((p) => `${one.harnessId}:${p}`));
    warnings.push(...one.warnings.map((w) => `${one.label}: ${w}`));
    leftOut.push(...(one.missed ?? [null]).map((rel) => ({ harnessId: one.harnessId, rel })));
    fates.push(...(one.fates ?? []));
    replaced.push(...(one.replaced ?? []));
  }
  return { copied, warnings, leftOut, ...(fates.length > 0 ? { fates } : {}), ...(replaced.length > 0 ? { replaced } : {}) };
}

/**
 * Dry run of {@link mirrorStack} for a draft stack (plan D10): the same code
 * path with the effect layer switched to "record into a plan", so the preview
 * is exactly what a real run would do. Nothing is written, no provenance row
 * is touched. `members` are harness ids, the first is the primary. Names only:
 * a plan never carries a value. `overwrites` is true when any plan backs up an
 * original or removes something.
 */
export async function previewMirror(
  draft: { kind: HarnessStackKind; members: string[]; mirrorMode: HarnessMirrorMode },
  opts: { stackId?: string } = {},
): Promise<MirrorPreview> {
  const [primaryId, ...rest] = draft.members;
  if (!primaryId) return { plans: [], overwrites: false };
  const run = await runMirror({
    primaryId,
    targets: rest.filter((id) => id !== primaryId).map((id) => ({ id, label: id })),
    safe: draft.mirrorMode === "safe",
    stackId: opts.stackId ?? null,
    dry: true,
    expectKind: draft.kind,
  });
  const plans = run.results.map((r) => r.plan);
  if (run.fatal) {
    plans.unshift({ ...emptyPlan(primaryId, primaryId), warnings: [run.fatal] });
  }
  // Dropping a re-pointed account's records and saved originals loses its
  // way back as surely as an overwrite does, so it needs the same
  // confirmation (the dialog, the CLI's `--yes`).
  const overwrites = run.results.some((r) => r.dropsRecords === true) || plans.some(
    (p) => p.backups.length > 0 || p.files.remove.length > 0 || p.keys.some((k) => k.action === "remove"),
  );
  return { plans, overwrites };
}

/**
 * A value one backup has of its own that the next mirror would replace by the primary's: not one the mirror wrote there (its
 * provenance) and the account left alone. `key` is the merged key (`permissions`, `env.FOO`, `mcpServers.x`); `own` the backup's
 * value, `next` what the merge would write, `before` the primary's value before the gate's `edit` (null: it had none).
 */
export interface MirrorReplacement {
  harnessId: string;
  label: string;
  file: string;
  key: string;
  own: unknown;
  next: unknown;
  before: { value: unknown } | null;
  /** {@link MirrorGate.kept} only: `own` is what the mirror wrote there, not the backup's; `restorable`: Restore has its original. */
  stacks?: { restorable: boolean };
}

/**
 * The merged files {@link mirrorReplacements} looks at: the settings a change of Claude's configuration makes, and the plugin
 * registries, where a backup's own install or marketplace is one entry.
 */
const GATED_FILES: readonly string[] = ["settings.json", ".claude.json", "plugins/installed_plugins.json", "plugins/known_marketplaces.json"];

/**
 * The primary's documents as one dry run read them, before its `edit`: one per backup and file (`gateDocKey`), since a plugin
 * registry is read with its paths rewritten to each backup's folder.
 */
export type MirrorGateDocs = Map<string, Record<string, unknown>>;

/**
 * A change about to be made to one of the primary's gated files ({@link GATED_FILES}), applied to a copy of what it holds. A plugin
 * registry is given to it with its paths already rewritten to the backup's folder.
 */
export interface MirrorGateEdit {
  "settings.json"?: (doc: Record<string, unknown>) => Record<string, unknown> | null;
  ".claude.json"?: (doc: Record<string, unknown>) => Record<string, unknown> | null;
  "plugins/installed_plugins.json"?: (doc: Record<string, unknown>) => Record<string, unknown> | null;
  "plugins/known_marketplaces.json"?: (doc: Record<string, unknown>) => Record<string, unknown> | null;
}

const gateEditOf = (gate: MirrorGate, rel: string) =>
  GATED_FILES.includes(rel) ? gate.edit?.[rel as keyof MirrorGateEdit] : undefined;

const gateDocKey = (harnessId: string, rel: string): string => `${harnessId}\u0000${rel}`;

interface MirrorGate {
  /** A change about to be made to the primary's file, applied to a copy of what it holds; null leaves it as it is. */
  edit?: MirrorGateEdit;
  /** Filled with the primary's documents as read, before `edit`. */
  seen?: MirrorGateDocs;
  /**
   * The primary as it was before a change that is made now (an earlier run's `seen`): `MirrorReplacement.before` is taken from
   * it, so a run after the change judges what the change itself took away as it did before. A file it lacks was absent.
   */
  before?: ReadonlyMap<string, Record<string, unknown>>;
  found: MirrorReplacement[];
  /**
   * The backups' entries of keys the primary had before the change and no longer has, which the merge leaves as they are (a
   * backup-only entry survives a copy; safe mode leaves what an earlier copy wrote, `stacks`): that backup does not get the
   * change. `next` is null.
   */
  kept: MirrorReplacement[];
}

/**
 * What the next {@link mirrorStack} of `stack` would replace on its backups that they have of their own, in the merged settings
 * files, with `edit` applied to the primary's first. The same decisions as a real run, made dry: an account the mirror would
 * refuse, or a file it would leave alone, replaces nothing. It reads only, and waits in no account's queue, so it may be called
 * while the primary's lock is held. Throws when a file could not be judged.
 */
export async function mirrorReplacements(
  stack: HarnessStack,
  opts: {
    edit?: MirrorGate["edit"];
    /** {@link MirrorOptions.only}: what the copy will bring. */
    only?: readonly string[];
    seen?: MirrorGateDocs;
    before?: ReadonlyMap<string, Record<string, unknown>>;
    /** Filled with {@link MirrorGate.kept}: what a backup keeps of its own of a key the change took away. */
    kept?: MirrorReplacement[];
    /** {@link MirrorOptions.giveBack} of the copy: what goes back is not asked about. */
    giveBack?: readonly ReplacedOriginal[];
    /** {@link MirrorOptions.keepOwn} of the copy: what it leaves as the backup's own replaces nothing, so it is not found. */
    keepOwn?: boolean;
  } = {},
): Promise<MirrorReplacement[]> {
  const [primary, ...rest] = stack.members;
  if (!primary || rest.length === 0) return [];
  const gate: MirrorGate = { edit: opts.edit, seen: opts.seen, before: opts.before, found: [], kept: opts.kept ?? [] };
  const run = await runMirror({
    primaryId: primary.harnessId,
    targets: rest.filter((m) => m.harnessId !== primary.harnessId).map((m) => ({ id: m.harnessId, label: m.label })),
    safe: stack.mirrorMode === "safe",
    stackId: stack.id,
    dry: true,
    gate,
    only: opts.only,
    giveBack: opts.giveBack,
    keepOwn: opts.keepOwn === true,
  });
  return run.fatal ? [] : gate.found;
}

interface MirrorRunInput {
  primaryId: string;
  targets: Array<{ id: string; label: string }>;
  safe: boolean;
  stackId: string | null;
  dry: boolean;
  copyLimits?: MirrorOptions["copyLimits"];
  expectKind?: HarnessStackKind;
  /** {@link mirrorReplacements}: a dry run of the merged settings files only, outside the accounts' queues. */
  gate?: MirrorGate;
  only?: readonly string[];
  giveBack?: readonly ReplacedOriginal[];
  keepOwn?: boolean;
  around?: MirrorOptions["around"];
}

interface OneResult extends MirrorResult {
  harnessId: string;
  label: string;
  plan: MirrorPlan;
  /** `MirrorResult.leftOut` of this account; undefined when the whole account was left out. */
  missed?: (string | null)[];
  /** The run drops (a preview: would drop) records or saved originals of a
   *  folder this account no longer resolves to. */
  dropsRecords?: boolean;
}

async function runMirror(input: MirrorRunInput): Promise<{ results: OneResult[]; fatal: string | null }> {
  const results: OneResult[] = [];
  const primary = await harnesses.getByIdOrKind(input.primaryId);
  if (!primary) return { results, fatal: `primary account ${input.primaryId} no longer exists` };
  const kind = primary.kind;
  if (kind !== "claude-code" && kind !== "codex") {
    return { results, fatal: `${kind} accounts do not support mirroring in this version` };
  }
  if (input.expectKind && input.expectKind !== kind) {
    return { results, fatal: `the primary account is a ${kind} account, not ${input.expectKind}` };
  }
  const spec = MIRROR_SPECS[kind];
  for (const member of input.targets) {
    const target = await harnesses.getByIdOrKind(member.id);
    if (!target) {
      const plan = emptyPlan(member.id, member.label);
      plan.warnings.push("account no longer exists");
      results.push({ copied: [], warnings: plan.warnings, harnessId: member.id, label: member.label, plan });
      continue;
    }
    if (target.id === primary.id) continue;
    const label = target.label;
    try {
      const run = () => mirrorOne(primary, target, kind, spec, input.safe, input.copyLimits, input.dry, input.stackId, input.gate, input.only, input.giveBack, input.keepOwn === true);
      // The gate only reads, and must not wait in a backup's queue while the caller holds the first account's.
      const one = input.gate ? await run() : await serializeForDestination(target.id, async () => {
        await input.around?.(target.id, "before");
        try {
          return await run();
        } finally {
          await input.around?.(target.id, "after");
        }
      });
      results.push({ ...one, harnessId: target.id, label });
    } catch (err) {
      const plan = emptyPlan(target.id, label);
      const message = `mirror failed — ${err instanceof Error ? err.message : String(err)}`;
      plan.warnings.push(message);
      if (input.gate) throw err;
      results.push({ copied: [], warnings: [message], harnessId: target.id, label, plan });
    }
  }
  return { results, fatal: null };
}

function emptyPlan(harnessId: string, label: string): MirrorPlan {
  return { harnessId, label, files: { add: [], update: [], remove: [] }, keys: [], backups: [], kept: [], warnings: [] };
}

/** The tail of the work queued for each destination account. Every mirror
 *  write to one account runs after the previous one settled, so a stack save
 *  and a swap (or two swaps) never interleave writes into the same files. */
const destinationTails = new Map<string, Promise<void>>();

/** As {@link destinationTails}, for each folder an account keeps its files in: two accounts can be pointed at one. */
const folderTails = new Map<string, Promise<void>>();

/**
 * Run `fn` alone in one account's queue: the same promise chain
 * ({@link serializeForDestination}) every mirror write, preview and Restore of
 * that account runs on, so a change Agetor itself makes to the account's
 * configuration never overlaps one of them. Pass the resolved account's own id
 * (`harness.id`), the key the mirror uses. Accounts that keep their files in one
 * folder (the same `CLAUDE_CONFIG_DIR`) wait for each other too.
 *
 * It must not be re-entered. A call for the same account, or for another one on
 * the same folder, from inside `fn` waits for `fn` itself and never returns, and `mirrorStack`, `mirrorForSwap`,
 * `previewMirror`, `restoreMirror`, `claimServerSwitch` and
 * `deleteMirrorStateForHarness` are all such calls for every account they write. Do the change under the lock, let it
 * go, then mirror: the mirror reads the primary without any lock and takes the
 * backups' locks one at a time, so nothing here holds one account while waiting
 * for another.
 */
export function withAccountConfigLock<T>(harnessId: string, fn: () => Promise<T>): Promise<T> {
  return serializeForDestination(harnessId, fn);
}

/**
 * The account's own queue first, so the work for one account runs in the order
 * it was asked for, and then the queue of each folder it keeps its files in. The
 * folders are taken last and all at once, so no two pieces of work can wait for
 * each other.
 */
function serializeForDestination<T>(harnessId: string, work: () => Promise<T>): Promise<T> {
  return inTails(destinationTails, [harnessId], async () => inTails(folderTails, await folderKeysOf(harnessId), work));
}

/** Runs `work` once everything queued under each of `keys` has settled, and as the last of each. */
function inTails<T>(tails: Map<string, Promise<void>>, keys: readonly string[], work: () => Promise<T>): Promise<T> {
  const run = Promise.all(keys.map((key) => tails.get(key) ?? Promise.resolve())).then(work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  for (const key of keys) tails.set(key, tail);
  void tail.then(() => {
    for (const key of keys) if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}

/**
 * The folders of an account as queue keys: one folder is one key, however it is
 * spelled ({@link resolvePathLexically}). None for an account that is gone or
 * cannot be looked up: its own queue is all there is then.
 */
async function folderKeysOf(harnessId: string): Promise<string[]> {
  try {
    const harness = await harnesses.getByIdOrKind(harnessId);
    if (harness?.kind !== "claude-code" && harness?.kind !== "codex") return [];
    const folders = harness.kind === "claude-code" ? [claudeConfigDirFor(harness), claudeJsonDirFor(harness)] : [codexHomeFor(harness)];
    // The file systems of macOS and Windows take two spellings that differ in case for one.
    const oneCase = process.platform === "darwin" || process.platform === "win32";
    return [...new Set(folders.map((folder) => {
      const real = resolvePathLexically(folder).path;
      return oneCase ? real.toLowerCase() : real;
    }))];
  } catch {
    return [];
  }
}

/** Where a test can pause a mirror run of one destination account:
 *  `after-copy` sits between the copy phase and the merge phase (rows and saved
 *  originals already written, more to come); `file-copied` between a copied
 *  file's rename and its final provenance row (where a crash would land);
 *  `primary-deletion-recheck` where a merged file the primary seems to have
 *  deleted is about to be looked at again ({@link loadMergeTexts}). */
export type MirrorHoldPoint = "after-copy" | "file-copied" | "primary-deletion-recheck" | "restore-file-written";

const mirrorHolds = new Map<string, { reached: () => void; released: Promise<void> }>();

/**
 * Tests only (like `holdTransferForTests` in harness-session-transfer.ts):
 * the next mirror or restore run into `harnessId` that gets to `point`
 * resolves `reached` and waits there until `release()`. One-shot; `release()`
 * also cancels a hold no run reached, so a later run never hangs on it.
 */
export function holdMirrorForTests(
  harnessId: string,
  point: MirrorHoldPoint = "after-copy",
): { reached: Promise<void>; release: () => void } {
  const key = `${harnessId}\u0000${point}`;
  let reached!: () => void;
  const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  mirrorHolds.set(key, { reached, released });
  return {
    reached: reachedPromise,
    release: () => {
      if (mirrorHolds.get(key)?.released === released) mirrorHolds.delete(key);
      release();
    },
  };
}

async function mirrorHoldPoint(harnessId: string, point: MirrorHoldPoint): Promise<void> {
  const key = `${harnessId}\u0000${point}`;
  const hold = mirrorHolds.get(key);
  if (!hold) return;
  mirrorHolds.delete(key);
  hold.reached();
  await hold.released;
}

/** In-flight `mirrorForSwap` per destination account (contract C4). */
const swapMirrorsInFlight = new Map<string, Promise<MirrorResult>>();

/**
 * Mirror `targetHarnessId` from the stack's primary, if both exist.
 *
 * Single-flight per destination: every account move (automatic swap, retry,
 * manual move, boot switch) calls this, and N tasks failing over onto one
 * backup at once would otherwise copy the same tree N times concurrently. A
 * caller that arrives while a mirror into the same account is running gets
 * that same promise; a call after it settled runs a fresh mirror (which skips
 * every unchanged file, so it is cheap).
 */
export function mirrorForSwap(
  stack: HarnessStack,
  targetHarnessId: string,
): Promise<MirrorResult> {
  const existing = swapMirrorsInFlight.get(targetHarnessId);
  if (existing) return existing;
  const promise: Promise<MirrorResult> = mirrorStack(stack, { targetHarnessId }).finally(() => {
    if (swapMirrorsInFlight.get(targetHarnessId) === promise) swapMirrorsInFlight.delete(targetHarnessId);
  });
  swapMirrorsInFlight.set(targetHarnessId, promise);
  return promise;
}

export { removeMirrorBackups };

/**
 * Delete everything the mirror keeps for one account: its provenance rows and
 * its saved originals. Runs inside the account's mirror queue, so it waits for
 * a mirror or Restore already writing into the account and nothing is
 * recreated after it. Safe for an id that no longer exists; never throws.
 */
export function deleteMirrorStateForHarness(harnessId: string): Promise<void> {
  return serializeForDestination(harnessId, () => dropMirrorState(harnessId));
}

/** The body of {@link deleteMirrorStateForHarness}, for a caller already
 *  running inside the account's mirror queue (queuing again would wait for
 *  itself). Never throws. */
async function dropMirrorState(harnessId: string): Promise<void> {
  try {
    await mirrorProvenance.deleteForHarness(harnessId);
    await mirrorSources.deleteForHarness(harnessId);
  } catch (err) {
    console.warn(`[harness-mirror] could not drop an account's mirror records: ${err instanceof Error ? err.message : String(err)}`);
  }
  await removeMirrorBackups(harnessId);
}

/** The recorded folder (line of a mirror-sources folder record) a provenance
 *  row's item lives in: a Claude account's `.claude.json` keys sit in its
 *  `.claude.json` folder (line 1), everything else under the config root
 *  (line 0). */
function folderLineOf(kind: HarnessStackKind, row: Pick<MirrorProvenanceRow, "path">): number {
  return kind === "claude-code" && row.path === ".claude.json" ? 1 : 0;
}

/** Every folder line an account of `kind` records. */
function folderLinesOf(kind: HarnessStackKind): number[] {
  return kind === "claude-code" ? [0, 1] : [0];
}

/**
 * Drop the provenance rows and saved originals of the items in the given
 * recorded folders only (a Claude account whose `.claude.json` folder moved
 * keeps its config root's records, and the other way round); with every
 * folder of the account named, all of its mirror state, the mirror-sources
 * row included ({@link dropMirrorState}). For a caller already inside the
 * account's mirror queue. Never throws.
 */
async function dropFolderState(harnessId: string, kind: HarnessStackKind, lines: ReadonlySet<number>): Promise<void> {
  if (folderLinesOf(kind).every((line) => lines.has(line))) {
    await dropMirrorState(harnessId);
    return;
  }
  const folder = lines.has(1) ? "claude-json" : "config-root";
  try {
    if (folder === "claude-json") await mirrorProvenance.removeForPath(harnessId, ".claude.json");
    else await mirrorProvenance.removeAllButPath(harnessId, ".claude.json");
  } catch (err) {
    console.warn(`[harness-mirror] could not drop an account's mirror records: ${err instanceof Error ? err.message : String(err)}`);
  }
  await removeFolderBackups(harnessId, folder, MIRROR_SPECS[kind].merge);
}

// ---------------------------------------------------------------------------
// The run context: decisions go in, effects come out
// ---------------------------------------------------------------------------

const YIELD_EVERY_MS = 20;

interface MirrorCtx {
  /** Dry run: record into `plan`, write nothing (files, backups, provenance). */
  dry: boolean;
  harnessId: string;
  stackId: string | null;
  kind: HarnessStackKind;
  safe: boolean;
  fromRoot: string;
  toRoot: string;
  guard: LinkGuard;
  /** The primary's config root is a plain directory, so a missing item there is
   *  a real deletion rather than an unreadable account. */
  propagate: boolean;
  rows: Map<string, MirrorProvenanceRow>;
  plan: MirrorPlan;
  copied: string[];
  warnings: string[];
  lastYield: number;
  /** The destination account was deleted while this run was in flight. */
  gone?: boolean;
  /** Entries and merged files this run did not bring over ({@link MirrorResult.leftOut}). */
  missed: Set<string>;
  /** {@link MirrorResult.fates} of this account, by the item's name. */
  fates: Map<string, MirrorFate>;
  /** The `insteadOf` of those with fate `own`, by the same name. */
  insteadOf: Map<string, string>;
  replaced: ReplacedOriginal[];
  /** {@link MirrorOptions.giveBack} of this account, by {@link rowId}. */
  giveBack: ReadonlyMap<string, ReplacedOriginal>;
  /** Where each side's `.claude.json` is (the config root for Codex). */
  fromJson: string;
  toJson: string;
  /** The primary's merged files as {@link primaryDoc} read them. */
  primaryDocs: Map<string, { read: Record<string, unknown>; doc: Record<string, unknown> } | null>;
  /** The backup's merged files as this run left them (a dry run: would leave them). */
  mergedDocs: Map<string, Record<string, unknown>>;
  /** The backup's merged files as {@link backupDoc} read them, before their merge. */
  backupDocs: Map<string, Record<string, unknown> | null>;
  /** {@link KeyRecords.saved}. */
  saved: Map<string, Record<string, unknown>>;
  /** Entries, or folders in them, whose copy this run could not finish. */
  incompletePayloads: Set<string>;
  /** The two accounts' `plugins` folder is one. */
  sharesPlugins: boolean;
  /** Plugin files to remove once the registries say what still names them ({@link removePluginFiles}). */
  pluginRemovals: MirrorProvenanceRow[];
  gate?: MirrorGate;
  /** {@link MirrorOptions.keepOwn}. */
  keepOwn: boolean;
}

const rowId = (p: string, key: string) => `${p}\u0000${key}`;

/**
 * The `valueHash` of an un-owned record whose item this account was seen without the mirror's value (removed or changed there).
 * No value has this hash, so the record is for Restore only: whatever the item holds from then on is the account's own, also
 * when it is once more what the mirror had written.
 */
const SEEN_WITHOUT = "";

const isRestoreOnly = (row: MirrorProvenanceRow): boolean => isUnownedRow(row) && row.valueHash === SEEN_WITHOUT;

/**
 * Where {@link WroteParts} of a merged file are kept: an entry of this name beside the saved originals of its keys, gone with them.
 * An earlier version neither reads nor drops it.
 */
const WROTE_KEY = "(the parts the mirror wrote)";

/**
 * There too, from just before a merged file is written until its records are: what each key is about to hold ({@link WroteParts};
 * null for one taken out), and whether an original is saved under it. See {@link settleRecords}.
 */
const ABOUT_KEY = "(what the mirror is writing)";

/** Names this module uses beside the keys of a merged file. A merged key spelled like one is never copied: nothing could be kept of it. */
const isReservedKey = (key: string): boolean => key === CREATED_FILE_KEY || key === WROTE_KEY || key === ABOUT_KEY;

/** The row of a file, link or merged key. */
function getRow(ctx: MirrorCtx, p: string, key = ""): MirrorProvenanceRow | undefined {
  if (isReservedKey(key)) return undefined;
  return ctx.rows.get(rowId(p, key));
}

/** The created-file marker of a merged file ({@link CREATED_FILE_KEY}). */
function createdMarkerOf(ctx: MirrorCtx, rel: string): MirrorProvenanceRow | undefined {
  const row = ctx.rows.get(rowId(rel, CREATED_FILE_KEY));
  return row && isCreatedFileMarker(row) ? row : undefined;
}

/** True while the destination account still exists. A mirror in flight when
 *  the account is deleted must not recreate its provenance or backups; the
 *  first check that finds it gone says so once. */
async function accountAlive(ctx: MirrorCtx): Promise<boolean> {
  if (ctx.dry) return true;
  if (ctx.gone) return false;
  if (await harnesses.getByIdOrKind(ctx.harnessId)) return true;
  ctx.gone = true;
  warn(ctx, "this account was deleted during the mirror — it stopped writing");
  return false;
}

async function putRow(ctx: MirrorCtx, row: Omit<MirrorProvenanceRow, "harnessId" | "stackId" | "updatedAt">): Promise<void> {
  if (ctx.dry) return;
  if (!(await accountAlive(ctx))) return;
  // Only the marker itself may use the marker's key (see `getRow`).
  if (isReservedKey(row.key) && row.scope !== "file") return;
  const full: MirrorProvenanceRow = { ...row, harnessId: ctx.harnessId, stackId: ctx.stackId, updatedAt: Date.now() };
  await mirrorProvenance.upsert(full);
  ctx.rows.set(rowId(row.path, row.key), full);
}

/** End the mirror's ownership of an item. A row whose item was the account's
 *  own before the mirror (`preexisted`, with a saved original) is KEPT as an
 *  un-owned restore pointer: propagation and the mirror skip it, a later write
 *  re-adopts it with the original intact, and Restore still puts the original
 *  back. Any other row goes, with its saved original (so an orphaned backup can
 *  never shadow a later, different original). `purge` drops the row whatever
 *  it is (a row that is garbage: an invalid shape). `without`: the account does
 *  not hold the mirror's value any more ({@link SEEN_WITHOUT}). */
async function dropRow(ctx: MirrorCtx, p: string, key = "", purge = false, without = false): Promise<void> {
  if (ctx.dry) return;
  const row = ctx.rows.get(rowId(p, key));
  if (row && !purge && row.preexisted && row.backupRef) {
    if (!isUnownedRow(row) || (without && !isRestoreOnly(row))) {
      await putRow(ctx, {
        scope: row.scope, path: p, key, valueHash: without ? SEEN_WITHOUT : row.valueHash,
        srcMtimeMs: UNOWNED_STAMP, srcSize: UNOWNED_STAMP, preexisted: true, backupRef: row.backupRef,
      });
    }
    return;
  }
  await mirrorProvenance.remove(ctx.harnessId, p, key);
  ctx.rows.delete(rowId(p, key));
  if (row?.backupRef) await removeBackupEntry(ctx.harnessId, row.scope, p, key);
}

function warn(ctx: MirrorCtx, message: string): void {
  ctx.warnings.push(message);
  ctx.plan.warnings.push(message);
}

/** How {@link MirrorResult.leftOut} names one key of a merged file the run did not bring over, apart from the file itself. */
export function leftOutKey(file: string, key: string): string {
  return `${file}:${key}`;
}

/** A warning about something this run did not bring to the backup: `rel` is left out ({@link MirrorResult.leftOut}). */
function miss(ctx: MirrorCtx, rel: string, message: string): void {
  ctx.missed.add(rel);
  warn(ctx, message);
}

async function tick(ctx: { lastYield: number }): Promise<void> {
  if (Date.now() - ctx.lastYield >= YIELD_EVERY_MS) {
    await Bun.sleep(0);
    ctx.lastYield = Date.now();
  }
}

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Stable JSON: object keys sorted, so a value hashes the same wherever it
 *  came from. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const hashValue = (value: unknown): string => sha256(canonicalJson(value));

/** sha256 of a regular file, read without following a final symlink, in
 *  chunks with a yield, so a large skill asset cannot block the event loop. */
async function hashFile(p: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await open(p, READ_NOFOLLOW);
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error(`not a regular file: ${p}`);
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, pos);
      if (bytesRead <= 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      pos += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

function sameMtime(a: number, b: number): boolean {
  return Math.abs(a - b) < 1;
}

function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

/** {@link lstatOrNull} where nothing there means it was removed: a failure to look is thrown, and is never taken for that. */
function lstatIfThere(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

const isMissing = (err: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException)?.code ?? "");

function setOwn(obj: Record<string, unknown>, key: string, value: unknown): void {
  // `obj["__proto__"] = x` would set the prototype instead of a key.
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

const UNSAFE_KEYS = new Set(["__proto__"]);

// ---------------------------------------------------------------------------
// One destination account
// ---------------------------------------------------------------------------

/** Top-level files the user may keep as symlinks into a dotfiles repo (stow,
 *  chezmoi, home-manager). They are resolved lexically like `linkTopLevel`. */
const DOTFILE_ENTRIES: readonly string[] = ["CLAUDE.md", "AGENTS.md", "settings.json", "config.toml", ".claude.json"];

async function mirrorOne(
  primary: Harness,
  target: Harness,
  kind: HarnessStackKind,
  spec: HarnessMirrorSpec,
  safe: boolean,
  copyLimits: MirrorOptions["copyLimits"],
  dry: boolean,
  stackId: string | null,
  gate?: MirrorGate,
  only?: readonly string[],
  giveBack?: readonly ReplacedOriginal[],
  keepOwn = false,
): Promise<MirrorResult & { plan: MirrorPlan; dropsRecords?: boolean; missed?: (string | null)[] }> {
  const plan = emptyPlan(target.id, target.label);
  const fromRoot = mirrorRootFor(primary);
  const toRoot = mirrorRootFor(target);
  const refuse = (message: string) => {
    plan.warnings.push(message);
    return { copied: [], warnings: [message], plan };
  };
  // Contract CR4: a root gated when the account was saved may since have been
  // replaced by a symlink into a macOS-protected folder. Resolve every root
  // the mirror reads or writes lexically (no stat inside the target) before
  // anything else touches it, including the realpath below.
  const redirected = rootsRedirectRefusal([
    [fromRoot, "the primary's config directory"],
    [toRoot, "this account's config directory"],
    ...(kind === "claude-code"
      ? [
        [claudeJsonDirFor(primary), "the primary's .claude.json directory"] as const,
        [claudeJsonDirFor(target), "this account's .claude.json directory"] as const,
      ]
      : []),
  ]);
  if (redirected) return refuse(redirected);
  // realpath, not `path.resolve`: an account edited after the stack was saved
  // can alias another member's root through a symlink. Mirroring onto itself
  // would rewrite the primary's own files.
  // Nothing is left out of such an account: it reads the primary's own files.
  if (sameConfigRoot(fromRoot, toRoot)) return { ...refuse("source and destination share a config directory"), missed: [] };
  const guard = linkGuardOf(kind, primary, target);
  // The mirror trusts that the primary's folder is the one the last run read.
  // The same primary, with unchanged root settings, resolving to a different
  // folder means the core's environment changed, not the user's files. Copying
  // from that folder would plant its content in the backup as mirror-owned
  // (and later remove it, or strand a preexisted key on its value), so this
  // backup is skipped entirely, with a warning, and the recorded folder kept.
  // A recorded folder that no longer exists is stale and does not block.
  //
  // The backup's own folder is pinned the same way: a backup with no folder of
  // its own resolves through the core's environment too, and its provenance
  // rows describe the folder they were written in. Applied to another folder,
  // every recorded file there would read as edited, its "original" would be
  // saved over the real one, and Restore would later write those originals
  // into the wrong folder.
  const source = folderSourceOf(primary, fromRoot);
  const destination = folderSourceOf(target, toRoot);
  const recorded = await mirrorSources.get(target.id);
  const envName = kind === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  if (recorded !== null && recorded.primaryId === primary.id && recorded.primaryConfig === source.config) {
    const moved = movedRecordedFolder(recorded.primaryRoot, source.root);
    if (moved) {
      return refuse(
        `skipped: the primary account's ${moved.what} is now ${moved.now}, but it was ${moved.was} on the last mirror and the account's settings did not change (Agetor was probably started with a different ${envName}); nothing is copied to or removed from this account until it resolves back. To use the new folder, give the primary account its own config folder`,
      );
    }
  }
  if (recorded !== null && recorded.backupRoot !== "" && recorded.backupConfig === destination.config) {
    const moved = movedRecordedFolder(recorded.backupRoot, destination.root);
    if (moved) {
      return refuse(
        `skipped: this account's ${moved.what} is now ${moved.now}, but it was ${moved.was} on the last mirror and its settings did not change (Agetor was probably started with a different ${envName}); nothing is copied to or removed from this account until it resolves back, so its mirror records are never applied to another folder. To use the new folder, give this account its own config folder`,
      );
    }
  }
  // Not skipped, yet a folder of the backup's is not the recorded one: the
  // user re-pointed the account (its fingerprint changed) or the recorded
  // folder is gone. Every provenance row and saved original of an item in that
  // folder describes the other folder, so none of them may drive an edit, a
  // removal or a forced backup here. Each recorded folder is judged on its own
  // (a Claude account records its config root and its `.claude.json` folder):
  // pinning an account to the config root it already used moves only its
  // `.claude.json`, and the config root's records and saved originals stay. A
  // real run drops the moved folder's state, exactly as an account delete does
  // for the whole account, and mirrors into the new folder as new; a preview
  // plans the same way.
  const changed = recorded !== null && recorded.backupRoot !== ""
    ? folderDifferences(recorded.backupRoot, destination.root).filter((d) => folderLinesOf(kind).includes(d.line))
    : [];
  const changedLines = new Set(changed.map((d) => d.line));
  const propagate = isDirectory(fromRoot);
  if (changed.length > 0 && !propagate) {
    // Nothing here could be dropped (the drop needs a primary to mirror from),
    // yet a merge from a folder outside the primary's config root (Claude's
    // `.claude.json`) would still save originals and write rows next to the
    // old folder's, which the next run's drop would then delete with them.
    return refuse(
      `skipped: this account's ${changed[0]!.what} changed from ${changed[0]!.was} to ${changed[0]!.now}, but the primary account's config folder ${fromRoot} is not a directory; nothing is copied to or removed from this account until it is`,
    );
  }
  const allRows = await mirrorProvenance.list(target.id);
  const dropsRecords = allRows.some((r) => !isCreatedFileMarker(r) && changedLines.has(folderLineOf(kind, r)));
  for (const moved of changed) {
    plan.warnings.push(
      `this account's ${moved.what} changed from ${moved.was} to ${moved.now}; the mirror's record and saved originals for ${moved.was} are dropped and what this account has in ${moved.now} is mirrored as new`,
    );
  }
  if (!dry && propagate && (await harnesses.getByIdOrKind(target.id))) {
    if (changed.length > 0) await dropFolderState(target.id, kind, changedLines);
    // Record the folders this run reads and writes BEFORE the first write: a
    // run cut short afterwards must not leave the old folder on record (the
    // next run would read the new folder as moved again and drop what this run
    // saved there), nor, on a first run, leave rows with no folder pinned.
    // Only an existing primary folder becomes the reference: a run against a
    // missing one copies nothing.
    await mirrorSources.set({
      harnessId: target.id,
      primaryId: primary.id,
      primaryRoot: source.root,
      primaryConfig: source.config,
      backupRoot: destination.root,
      backupConfig: destination.config,
      updatedAt: Date.now(),
    });
  }
  const sharesPlugins = kind === "claude-code" && sameFolderLexically(path.join(fromRoot, "plugins"), path.join(toRoot, "plugins"));
  const ctx: MirrorCtx = {
    dry,
    harnessId: target.id,
    stackId,
    kind,
    safe,
    fromRoot,
    toRoot,
    guard,
    propagate,
    rows: new Map(
      allRows.filter((r) => !changedLines.has(folderLineOf(kind, r))).map((r) => [rowId(r.path, r.key), r] as const),
    ),
    plan,
    copied: [],
    warnings: [...plan.warnings],
    lastYield: Date.now(),
    missed: new Set(),
    fates: new Map(),
    insteadOf: new Map(),
    replaced: [],
    giveBack: new Map((giveBack ?? []).filter((g) => g.harnessId === target.id).map((g) => [rowId(g.file, g.key), g] as const)),
    fromJson: kind === "claude-code" ? claudeJsonDirFor(primary) : fromRoot,
    toJson: kind === "claude-code" ? claudeJsonDirFor(target) : toRoot,
    primaryDocs: new Map(),
    mergedDocs: new Map(),
    backupDocs: new Map(),
    saved: new Map(),
    incompletePayloads: new Set(),
    sharesPlugins,
    pluginRemovals: [],
    gate,
    keepOwn,
  };

  // 1. Copy the allowlisted dirs/files verbatim FIRST, so the registry merge
  //    below can tell whether the payload it points at was copied completely.
  //    An incomplete payload plus a rewritten registry is worse than no
  //    registry: the CLI would resolve plugins to files that do not exist.
  const { incompletePayloads } = ctx;
  const wanted = only ? onlyWithPayloads(only) : null;
  if (gate && kind === "claude-code") {
    // Whatever registry entries the gate after the change looks at, it finds here how they were before.
    for (const rel of PLUGIN_REGISTRIES) gate.seen?.set(gateDocKey(target.id, rel), cloneJson(primaryDoc(ctx, rel)?.read ?? {}));
  }
  const needs = wanted && kind === "claude-code" ? pluginNeeds(ctx, wanted) : new Map<string, RegistryNeeds>();
  const payloads = [...needs.values()].flatMap((entries) => [...entries.values()].flat());
  // Nothing is left out of a `plugins` folder the two accounts share: the backup reads the primary's own files.
  const shared = (rel: string) => sharesPlugins && rel.startsWith("plugins/");
  if (sharesPlugins && !wanted) warn(ctx, "plugins: this account and the primary share this folder — nothing to copy");
  for (const { rel, entry } of gate ? [] : copiedEntries(spec, wanted && new Set([...wanted, ...payloads]))) {
    if (ctx.gone) break;
    if (shared(rel)) continue;
    try {
      await copyEntry(ctx, spec, rel, copyLimits, entry);
    } catch (err) {
      if (ctx.gone) break;
      miss(ctx, rel, `${rel}: ${err instanceof Error ? err.message : String(err)}`);
      incompletePayloads.add(rel);
    }
  }

  if (!gate) await mirrorHoldPoint(target.id, "after-copy");

  // 2. Merge the declared JSON/TOML files, the plugin registries first: a switch
  //    or a declaration in the settings is merged only when what it points at came,
  //    and a plugin's files go only when no record that stays names them.
  const merges = [...spec.merge.filter((r) => PLUGIN_REGISTRIES.includes(r)), null, ...spec.merge.filter((r) => !PLUGIN_REGISTRIES.includes(r))];
  for (const rel of merges) {
    if (ctx.gone) break;
    if (rel === null) {
      await removePluginFiles(ctx);
      continue;
    }
    if ((gate && !GATED_FILES.includes(rel)) || (wanted && !wanted.has(rel) && !needs.has(rel)) || shared(rel)) continue;
    try {
      assertNotCredentialPath(rel, kind);
      // `.claude.json` does not live in `~/.claude`: it sits directly in the
      // account's pinned config root (`home` or env CLAUDE_CONFIG_DIR), and in
      // the real home for the built-in account. `mergeClaudeJson` resolves and
      // validates its own parent.
      if (rel !== ".claude.json" && !isPlainAncestorPathUnder(fromRoot, path.join(fromRoot, rel))) {
        miss(ctx, rel, `${rel}: symlinked parent directory refused`);
        continue;
      }
      if (rel === "settings.json") {
        await mergeClaudeSettings(ctx);
      } else if (rel === ".claude.json") {
        await mergeClaudeJson(ctx, primary, target);
      } else if (rel === "plugins/installed_plugins.json" || rel === "plugins/known_marketplaces.json") {
        const payload = rel === "plugins/installed_plugins.json" ? "plugins/cache" : "plugins/marketplaces";
        const needed = wanted && !wanted.has(rel) ? needs.get(rel) : undefined;
        if (needed) {
          const complete = [...needed].filter(([key, folders]) => {
            if (!folders.some((folder) => incompletePayloads.has(folder))) return true;
            warn(ctx, `${rel}: ${key} was not copied, because the copy of its files was incomplete`);
            return false;
          });
          if (complete.length > 0) await mergePluginRegistry(ctx, rel, new Set(complete.map(([key]) => key)));
          continue;
        }
        if (incompletePayloads.has(payload)) {
          miss(
            ctx,
            rel,
            `${rel}: the ${payload} copy was incomplete — this account's registry was left untouched so it cannot point at missing files`,
          );
          continue;
        }
        await mergePluginRegistry(ctx, rel);
      } else if (rel === "config.toml") {
        await mergeCodexConfig(ctx);
      }
    } catch (err) {
      if (gate) throw err;
      miss(ctx, rel, `${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // A created-file marker outlives no key of its file: once the mirror owns
  // nothing in that file any more, the file is no longer the mirror's to remove.
  if (!dry && !ctx.gone) {
    for (const row of [...ctx.rows.values()]) {
      if (!isCreatedFileMarker(row)) continue;
      const owned = [...ctx.rows.values()].some((r) => r.path === row.path && r.scope === "key");
      if (!owned) await dropRow(ctx, row.path, CREATED_FILE_KEY);
    }
  }

  for (const rel of ctx.missed) {
    const file = rel.slice(0, Math.max(0, rel.indexOf(":")));
    if (ctx.fates.has(rel)) continue;
    // A merged file left out whole was not merged at all: whatever the backup has in it was not weighed against the primary's.
    if (spec.merge.includes(rel) || (!spec.merge.includes(file) && !hasItsOwn(ctx, rel))) ctx.fates.set(rel, "absent");
  }
  return {
    copied: ctx.copied, warnings: ctx.warnings, plan, dropsRecords, missed: [...ctx.missed],
    fates: [...ctx.fates].map(([rel, fate]) => {
      const insteadOf = ctx.insteadOf.get(rel);
      return { harnessId: target.id, rel, fate, ...(insteadOf === undefined ? {} : { insteadOf }) };
    }),
    replaced: ctx.replaced,
  };
}

/** Whether two folders are one, through links: resolved without a stat inside what a link points at (see {@link resolveDotfile}). */
function sameFolderLexically(a: string, b: string): boolean {
  const [x, y] = [resolvePathLexically(a), resolvePathLexically(b)];
  return [x, y].every((r) => !r.protectedFolder && !r.error && !r.missing) && x.path === y.path;
}

/** Whether the backup has something of its own at `rel`, an entry, folder or file left out: not nothing, nor what the mirror wrote there. */
function hasItsOwn(ctx: MirrorCtx, rel: string): boolean {
  // Plugin files are nobody's setting: what is missing is said of the plugin they belong to.
  if (ctx.kind === "claude-code" && rel.startsWith("plugins/")) return false;
  const base = rel === ".claude.json" ? ctx.toJson : ctx.toRoot;
  if (destinationState(base, path.join(base, rel)) === "absent") return false;
  return ![...ctx.rows.values()].some((r) => (r.path === rel || r.path.startsWith(`${rel}/`)) && !isUnownedRow(r) && !isCreatedFileMarker(r));
}

// ---------------------------------------------------------------------------
// A plugin's switch and what it points at
// ---------------------------------------------------------------------------

const INSTALLED_FILE = "plugins/installed_plugins.json";
const MARKETPLACES_FILE = "plugins/known_marketplaces.json";
const PLUGIN_REGISTRIES: readonly string[] = [INSTALLED_FILE, MARKETPLACES_FILE];

/** The entries of one registry a limited copy has to bring (by provenance key), each with the folders its paths name. */
type RegistryNeeds = Map<string, string[]>;

const pluginMarketplace = (id: string): string | null => (id.lastIndexOf("@") > 0 ? id.slice(id.lastIndexOf("@") + 1) : null);

/** The entry of plugin `name` in `installed_plugins.json`, or of marketplace `name` in `known_marketplaces.json`. */
function registryEntry(rel: string, doc: Record<string, unknown>, name: string): { found: boolean; value?: unknown } {
  return getAt(doc, rel === INSTALLED_FILE ? ["plugins", name] : [name]);
}

/** The primary's merged file as it is, a registry with its paths rewritten to the backup's folder. See {@link primaryDoc}. */
function readPrimaryDoc(at: Pick<MirrorCtx, "fromRoot" | "fromJson" | "toRoot" | "guard">, rel: string): Record<string, unknown> | null {
  const base = rel === ".claude.json" ? at.fromJson : at.fromRoot;
  let file = path.join(base, rel);
  if (!isPlainAncestorPathUnder(base, file)) return null;
  let st: Stats | null;
  try {
    st = lstatIfThere(file);
  } catch {
    return null;
  }
  if (!st) return {};
  if (st.isSymbolicLink()) {
    const resolved = DOTFILE_ENTRIES.includes(rel) ? resolveDotfile(at.guard, file, rel) : { ok: false as const };
    if (!resolved.ok) return null;
    file = resolved.path;
  }
  const text = readTextIfRegular(file, MAX_MIRROR_FILE_BYTES);
  const doc = text.ok ? parseJsonObject(text.text) : null;
  if (!doc || !PLUGIN_REGISTRIES.includes(rel)) return doc;
  return rewritePathPrefixes(doc, path.resolve(at.fromRoot), path.resolve(at.toRoot)) as Record<string, unknown>;
}

/**
 * The primary's merged file: as `read` (a registry with its paths rewritten to the backup's folder), and as a gate's `edit` makes
 * it (`doc`). Null when it cannot be read safely, which the merge of that file warns about; a missing file is empty.
 */
function primaryDoc(ctx: MirrorCtx, rel: string): { read: Record<string, unknown>; doc: Record<string, unknown> } | null {
  const known = ctx.primaryDocs.get(rel);
  if (known !== undefined) return known;
  const read = readPrimaryDoc(ctx, rel);
  const edit = ctx.gate ? gateEditOf(ctx.gate, rel) : undefined;
  const out = read && { read, doc: edit ? (edit(cloneJson(read)) ?? read) : read };
  ctx.primaryDocs.set(rel, out);
  return out;
}

/**
 * The backup's merged file as this run left it, or as it is when the run did not merge it; a missing file is empty. Null when it
 * cannot be read safely (its folder is a link, often to the primary's own): nothing is known then of what the backup has.
 */
function backupDoc(ctx: MirrorCtx, rel: string): Record<string, unknown> | null {
  const merged = ctx.mergedDocs.get(rel);
  if (merged) return merged;
  const known = ctx.backupDocs.get(rel);
  if (known !== undefined) return known;
  const load = (): Record<string, unknown> | null => {
    const base = rel === ".claude.json" ? ctx.toJson : ctx.toRoot;
    const file = path.join(base, rel);
    const state = destinationState(base, file);
    if (state !== "present") return state === "absent" ? {} : null;
    // The read refuses a symlinked file itself.
    const text = readTextIfRegular(file, MAX_MIRROR_FILE_BYTES);
    return text.ok ? parseJsonObject(text.text) : null;
  };
  const out = load();
  ctx.backupDocs.set(rel, out);
  return out;
}

/**
 * What a limited copy of `wanted` ({@link MirrorOptions.only}) has to bring besides, per registry: the records of every plugin
 * `wanted` switches on and of every marketplace it declares, when that entry changes on the backup or the backup has no record of
 * it, and the marketplaces of the plugins it brings. Only a record the primary has and the backup lacks or has otherwise: one the
 * backup already holds is not looked at, so a change of something else never asks about it. Nothing for a registry of the backup
 * that cannot be read: it cannot be written either.
 */
function pluginNeeds(ctx: MirrorCtx, wanted: ReadonlySet<string>): Map<string, RegistryNeeds> {
  const needs = new Map<string, RegistryNeeds>();
  const need = (rel: string, name: string) => {
    if (wanted.has(rel)) return;
    const theirs = registryEntry(rel, primaryDoc(ctx, rel)?.doc ?? {}, name);
    const registry = backupDoc(ctx, rel);
    if (!theirs.found || !registry) return;
    const mine = registryEntry(rel, registry, name);
    const key = rel === INSTALLED_FILE ? `plugins.${name}` : name;
    if (mine.found && holdsEntry(rel, mine.value, theirs.value) && !ctx.giveBack.has(rowId(rel, key))) return;
    const entries: RegistryNeeds = needs.get(rel) ?? new Map();
    entries.set(key, payloadFolders(ctx, rel, theirs.value));
    needs.set(rel, entries);
  };
  const plugin = (id: string) => {
    need(INSTALLED_FILE, id);
    const marketplace = pluginMarketplace(id);
    if (marketplace !== null) need(MARKETPLACES_FILE, marketplace);
  };
  const records = (doc: Record<string, unknown>) => (isPlainObject(doc.plugins) ? doc.plugins : {});
  const recorded = (rel: string, name: string) => registryEntry(rel, backupDoc(ctx, rel) ?? {}, name).found;
  for (const rel of ["settings.json", ".claude.json"]) {
    if (!wanted.has(rel)) continue;
    const from = primaryDoc(ctx, rel)?.doc ?? {};
    const to = backupDoc(ctx, rel) ?? {};
    const changes = (container: string, name: string, value: unknown) => {
      const mine = getAt(to, [container, name]);
      return !mine.found || canonicalJson(mine.value) !== canonicalJson(value);
    };
    for (const [id, value] of Object.entries(isPlainObject(from.enabledPlugins) ? from.enabledPlugins : {})) {
      if (value !== false && (changes("enabledPlugins", id, value) || !recorded(INSTALLED_FILE, id))) plugin(id);
    }
    if (rel !== "settings.json") continue;
    for (const [name, value] of Object.entries(isPlainObject(from.extraKnownMarketplaces) ? from.extraKnownMarketplaces : {})) {
      if (changes("extraKnownMarketplaces", name, value) || !recorded(MARKETPLACES_FILE, name)) need(MARKETPLACES_FILE, name);
    }
  }
  if (wanted.has(INSTALLED_FILE)) {
    const mine = records(backupDoc(ctx, INSTALLED_FILE) ?? {});
    for (const [id, value] of Object.entries(records(primaryDoc(ctx, INSTALLED_FILE)?.doc ?? {}))) {
      if (!ownProp(mine, id) || !holdsEntry(INSTALLED_FILE, mine[id], value)) plugin(id);
    }
  }
  for (const g of ctx.giveBack.keys()) {
    const [rel, key] = g.split("\u0000") as [string, string];
    if (PLUGIN_REGISTRIES.includes(rel)) need(rel, rel === INSTALLED_FILE ? key.slice("plugins.".length) : key);
  }
  return needs;
}

/** The payload folders inside the account that a registry entry's paths name, relative to its config root. */
function payloadFolders(ctx: Pick<MirrorCtx, "toRoot">, rel: string, entry: unknown): string[] {
  const paths = rel === INSTALLED_FILE
    ? (Array.isArray(entry) ? entry : []).map((r) => (isPlainObject(r) ? r.installPath : undefined))
    : [isPlainObject(entry) ? entry.installLocation : undefined];
  const payload = rel === INSTALLED_FILE ? "plugins/cache" : "plugins/marketplaces";
  return [...new Set(paths.flatMap((p) => {
    if (typeof p !== "string") return [];
    const inside = path.relative(path.resolve(ctx.toRoot), p).split(path.sep).join("/");
    return inside.startsWith(`${payload}/`) ? [inside] : [];
  }))];
}

/**
 * Whether the backup has, after the registry merges of this run, what the primary records of plugin or marketplace `name`: its
 * record, and the folder that names. What the backup's own registry holds cannot always be read; then only the folder tells, and the
 * record is said not to be known to have come.
 */
function registryArrived(ctx: MirrorCtx, rel: string, name: string): boolean {
  if (ctx.sharesPlugins) return true;
  const registry = backupDoc(ctx, rel);
  const from = primaryDoc(ctx, rel);
  const theirs = registryEntry(rel, from?.doc ?? {}, name);
  // The primary has no record of it either: there is nothing to bring.
  if (from && !theirs.found) return true;
  if (!registry) {
    const key = leftOutKey(rel, rel === INSTALLED_FILE ? `plugins.${name}` : name);
    if (!theirs.found || !folderArrived(ctx, rel, name, theirs.value)) return false;
    if (!ctx.missed.has(key)) miss(ctx, key, `${rel}: this account's own could not be read, so it is not known whether it has ${name}`);
    ctx.fates.set(key, "absent");
    return true;
  }
  const mine = registryEntry(rel, registry, name);
  // A registry that cannot be read brings nothing: only what the backup has already can be loaded there. One whose address holds a
  // credential never crosses: the backup has the marketplace only when it was added there.
  if (!mine.found || !(!from || containsUrlUserinfo(theirs.value) || holdsEntry(rel, mine.value, theirs.value))) return false;
  return folderArrived(ctx, rel, name, mine.value);
}

/**
 * Whether the folders that `record` names are there once the copy is done: one at least, and any other the primary has too. A dry
 * run answers for the copy to come.
 */
function folderArrived(ctx: MirrorCtx, rel: string, name: string, record: unknown): boolean {
  const field = rel === INSTALLED_FILE ? "installPath" : "installLocation";
  const named = (Array.isArray(record) ? record : [record]).flatMap((r) => (isPlainObject(r) && typeof r[field] === "string" ? [r[field]] : []));
  if (named.length === 0) return true;
  const there = named.map((p) => {
    if (recordedFolderExists(p)) return true;
    const inside = path.relative(path.resolve(ctx.toRoot), p);
    if (inside.startsWith("..") || path.isAbsolute(inside)) return false;
    const source = path.join(ctx.fromRoot, inside);
    const onPrimary = isPlainAncestorPathUnder(ctx.fromRoot, source) && isPlainDir(source);
    if (!ctx.dry) return onPrimary || lstatOrNull(source) ? false : null;
    // A record the change being judged makes: its folder comes with it.
    const made = ctx.gate !== undefined && !registryEntry(rel, primaryDoc(ctx, rel)?.read ?? {}, name).found;
    return (onPrimary || made) && destinationState(ctx.toRoot, p) !== "unsafe" ? true : onPrimary || lstatOrNull(source) ? false : null;
  });
  return there.includes(true) && !there.includes(false);
}

/** The marketplace of plugin `id` when it is why the plugin cannot be switched on: the primary's address of it holds a credential. */
function privateMarketplace(ctx: MirrorCtx, id: string): string | null {
  const name = pluginMarketplace(id);
  if (name === null || registryArrived(ctx, MARKETPLACES_FILE, name)) return null;
  return containsUrlUserinfo(registryEntry(MARKETPLACES_FILE, primaryDoc(ctx, MARKETPLACES_FILE)?.doc ?? {}, name).value) ? name : null;
}

function pluginArrived(ctx: MirrorCtx, id: string): boolean {
  const marketplace = pluginMarketplace(id);
  if (marketplace === "builtin") return true;
  return registryArrived(ctx, INSTALLED_FILE, id) && (marketplace === null || registryArrived(ctx, MARKETPLACES_FILE, marketplace));
}

/**
 * Take out of `filtered` every plugin it would switch on, and every marketplace it would declare, on a backup that did not get
 * the records and files behind it: Claude would report an error there at every start. Returns their keys, which the merge then
 * leaves as the backup has them. One whose value does not change on the backup stays as it is.
 */
async function withholdPlugins(ctx: MirrorCtx, rel: string, filtered: Record<string, unknown>, backup: Record<string, unknown>): Promise<ReadonlySet<string>> {
  const withheld = new Set<string>();
  const hold = async (container: string, arrived: (name: string) => boolean, needsFiles: (value: unknown) => boolean) => {
    const entries = filtered[container];
    if (!isPlainObject(entries)) return;
    const left: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(entries)) {
      const key = `${container}.${name}`;
      const mine = getAt(backup, [container, name]);
      const same = mine.found && canonicalJson(mine.value) === canonicalJson(value);
      if (same || !needsFiles(value) || arrived(name) || (await askedBack(ctx, rel, key, mine))?.value !== undefined) {
        setOwn(left, name, value);
        continue;
      }
      withheld.add(key);
      const address = container === "enabledPlugins" ? privateMarketplace(ctx, name) : null;
      miss(ctx, leftOutKey(rel, key), address !== null
        ? `${rel}: ${key} was not copied, because the address of its marketplace ${address} holds a password or token, and such an address is never copied: add the marketplace on this account to use the plugin there`
        : `${rel}: ${key} was not copied, because this account did not get ${container === "enabledPlugins" ? "the plugin" : "the marketplace"} itself`);
      const row = getRow(ctx, rel, key);
      const stacks = row !== undefined && !isUnownedRow(row) && mine.found && rowHolds(rel, row, mine.value);
      ctx.fates.set(leftOutKey(rel, key), mine.found && !stacks ? "kept" : "absent");
    }
    if (withheld.size === 0) return;
    if (Object.keys(left).length > 0) filtered[container] = left;
    else delete filtered[container];
  };
  await hold("enabledPlugins", (id) => pluginArrived(ctx, id), (value) => value !== false);
  if (rel === "settings.json") await hold("extraKnownMarketplaces", (name) => registryArrived(ctx, MARKETPLACES_FILE, name), () => true);
  return withheld;
}

/** Whether a folder a plugin record names exists. The record is agent-writable, so it is looked up as {@link recordedFolderExists} does. */
const hasFolder = (value: unknown, field: "installPath" | "installLocation"): boolean =>
  !isPlainObject(value) || typeof value[field] !== "string" || recordedFolderExists(value[field]);

/**
 * What of the backup's own value of an entry it can have: all of it, except a plugin's record or switch, or a marketplace's record,
 * whose files are gone (undefined: nothing is left). A plugin switched off needs no files, and what it has now (`now`) it keeps.
 */
function returnable(ctx: MirrorCtx, rel: string, key: string, own: unknown, now: Found): unknown {
  if (now.found && sameEntry(rel, own, now.value)) return own;
  if (rel === INSTALLED_FILE && key.startsWith("plugins.") && Array.isArray(own)) {
    const has = (record: unknown) => Array.isArray(now.value) && now.value.some((r) => sameEntry(rel, r, record));
    const records = own.filter((r) => has(r) || hasFolder(r, "installPath"));
    return records.length > 0 ? records : undefined;
  }
  if (rel === MARKETPLACES_FILE) {
    const has = isPlainObject(own) && isPlainObject(now.value) && own.installLocation === now.value.installLocation;
    return has || hasFolder(own, "installLocation") ? own : undefined;
  }
  if (key.startsWith("enabledPlugins.") && own !== false) {
    const id = key.slice("enabledPlugins.".length);
    const registry = backupDoc(ctx, INSTALLED_FILE);
    const records = registryEntry(INSTALLED_FILE, registry ?? {}, id).value;
    const loads = pluginMarketplace(id) === "builtin" || !registry || (Array.isArray(records) && records.some((r) => hasFolder(r, "installPath")));
    return loads ? own : undefined;
  }
  return own;
}

/** {@link ReplacedOriginal.parts} as it was stored: the file is agent-writable. */
const isPaths = (value: unknown): value is string[][] => Array.isArray(value) && value.every((p) => Array.isArray(p) && p.every((name) => typeof name === "string"));

/**
 * What {@link MirrorOptions.giveBack} asks back of an entry, while the backup (`now`) still holds exactly what the mirror wrote and
 * the saved original (`saved`) is the one that was replaced then; null for any other entry. No `value`: its files are gone.
 */
async function askedBack(ctx: MirrorCtx, rel: string, key: string, now: Found): Promise<{ value: unknown; saved: unknown } | null> {
  const asked = ctx.giveBack.get(rowId(rel, key));
  const row = getRow(ctx, rel, key);
  if (asked === undefined || !row?.preexisted || isUnownedRow(row) || !now.found || !rowHolds(rel, row, now.value)) return null;
  const store = await savedIn(ctx, rel);
  const saved = ownProp(store, key) ? store[key] : undefined;
  if (saved === undefined || hashValue(saved) !== asked.original) return null;
  const back = isPaths(asked.parts) ? partsAt(partsOf(rel, key, saved), asked.parts) : saved;
  return back === undefined ? null : { value: returnable(ctx, rel, key, back, now), saved };
}

/**
 * Whether marketplace `name`, which the primary dropped, stays because the backup has a plugin of its own from it. Not known while
 * the backup's record of its plugins cannot be read.
 */
async function marketplaceStays(ctx: MirrorCtx, name: string): Promise<"needed" | "unknown" | "goes"> {
  const registry = ctx.missed.has(INSTALLED_FILE) ? null : backupDoc(ctx, INSTALLED_FILE);
  if (!registry) return "unknown";
  for (const [id, value] of Object.entries(isPlainObject(registry.plugins) ? registry.plugins : {})) {
    if (pluginMarketplace(id) !== name || (Array.isArray(value) && value.length === 0)) continue;
    const theirs = registryEntry(INSTALLED_FILE, primaryDoc(ctx, INSTALLED_FILE)?.doc ?? {}, id).value;
    const own = await ownIn(ctx, INSTALLED_FILE, `plugins.${id}`, theirs, { found: true, value });
    if (own.value !== undefined && !(theirs !== undefined && sameEntry(INSTALLED_FILE, own.value, theirs))) return "needed";
  }
  return "goes";
}

/** Whether `whole` has every part of `part`, an object's members one by one; any other value is one part. */
function holdsParts(whole: unknown, part: unknown): boolean {
  if (!isPlainObject(part)) return canonicalJson(whole) === canonicalJson(part);
  return isPlainObject(whole) && Object.entries(part).every(([key, value]) => ownProp(whole, key) && holdsParts(whole[key], value));
}

/**
 * Whether `whole`, an entry of the merged file `rel`, has everything `part` has: {@link holdsParts}, and for a plugin's install
 * records each record. The times Claude refreshes a registry entry at are not part of it.
 */
function holdsEntry(rel: string, whole: unknown, part: unknown): boolean {
  if (!PLUGIN_REGISTRIES.includes(rel)) return holdsParts(whole, part);
  const [all, some] = [withoutClockFields(whole), withoutClockFields(part)];
  if (!Array.isArray(all) || !Array.isArray(some)) return holdsParts(all, some);
  const has = new Set(all.map(canonicalJson));
  return some.every((record) => has.has(canonicalJson(record)));
}

/**
 * The payload a plugin registry points at: a registry is never copied without it ({@link mirrorOne}). What plugins keep in
 * `plugins/data` is not payload: a copy of one change leaves it alone, and only a whole mirror brings it.
 */
const REGISTRY_PAYLOADS: Readonly<Record<string, readonly string[]>> = {
  "plugins/installed_plugins.json": ["plugins/cache"],
  "plugins/known_marketplaces.json": ["plugins/marketplaces"],
};

/** {@link MirrorOptions.only} with the payload of every registry in it. */
function onlyWithPayloads(only: readonly string[]): Set<string> {
  const out = new Set(only);
  for (const rel of only) for (const payload of REGISTRY_PAYLOADS[rel] ?? []) out.add(payload);
  return out;
}

/**
 * The allowlist entries a run copies: every one, or those `wanted` names, and a folder inside an entry on its own
 * (`skills/notes`, with `entry` its allowlist entry).
 */
function copiedEntries(spec: HarnessMirrorSpec, wanted: ReadonlySet<string> | null): { rel: string; entry?: string }[] {
  if (!wanted) return spec.copy.map((rel) => ({ rel }));
  return spec.copy.flatMap((entry) => wanted.has(entry)
    ? [{ rel: entry }]
    : [...wanted].filter((w) => w.startsWith(`${entry}/`) && !w.slice(entry.length + 1).split("/").some((s) => s === "" || s === "." || s === "..")).map((rel) => ({ rel, entry })));
}

/** An account's resolved folder(s) — the config root, plus the `.claude.json`
 *  folder for Claude, one per line — and a fingerprint of its own settings that
 *  choose them (see {@link mirrorOne}). */
function folderSourceOf(harness: Harness, root: string): { root: string; config: string } {
  const roots = [path.resolve(root)];
  if (harness.kind === "claude-code") roots.push(path.resolve(claudeJsonDirFor(harness)));
  const env: Record<string, string> = {};
  for (const key of ROOT_ENV_KEYS) {
    const value = harness.env?.[key];
    if (nonBlankRootValue(value)) env[key] = value;
  }
  return {
    root: roots.join("\n"),
    config: JSON.stringify({ home: nonBlankRootValue(harness.home) ? harness.home : null, env }),
  };
}

interface FolderDifference {
  /** The line of the folder record: 0 the config root, 1 Claude's
   *  `.claude.json` folder. */
  line: number;
  what: string;
  was: string;
  now: string;
}

/** A recorded folder that differs from the one the account resolves to now
 *  and still exists (the first such); null when nothing moved or every
 *  differing recorded folder is gone (stale). Every differing line counts: a
 *  Claude account whose old config root is gone while its old `.claude.json`
 *  folder still exists has not moved for good, and treating it as stale would
 *  drop the saved originals of a folder that is still there. */
function movedRecordedFolder(recorded: string, current: string): FolderDifference | null {
  for (const moved of folderDifferences(recorded, current)) {
    if (recordedFolderExists(moved.was)) return moved;
  }
  return null;
}

/** Every recorded folder (one per line) that is not the current one. A line
 *  spelled differently that resolves to the same existing folder (a symlinked
 *  spelling) is the same folder. */
function folderDifferences(recorded: string, current: string): FolderDifference[] {
  if (recorded === current) return [];
  const was = recorded.split("\n");
  const now = current.split("\n");
  const out: FolderDifference[] = [];
  for (let i = 0; i < Math.max(was.length, now.length); i++) {
    if (sameRecordedFolder(was[i], now[i])) continue;
    out.push({ line: i, what: i === 0 ? "config folder" : ".claude.json folder", was: was[i] ?? "", now: now[i] ?? "" });
  }
  return out;
}

/** A recorded folder an account edit moves the account away from, with the
 *  mirror records (and saved originals) kept for it. */
export interface MirrorEditDropFolder {
  what: string;
  was: string;
  now: string;
  /** Provenance rows of items in that folder. */
  records: number;
  /** Those of them that hold a saved original. */
  savedOriginals: number;
}

/**
 * What saving `patched` over `current` (the same account, its `home` or env
 * changed) would cost the account's mirror records: each recorded folder the
 * edit moves the account away from that still holds records, or null when
 * nothing would be dropped. It predicts {@link mirrorOne}'s own decision for
 * the next run into the account: once the account's root settings are no
 * longer the recorded ones, that run drops every recorded folder the account
 * does not resolve to (`folderDifferences(recorded, after)`), including one
 * the core's environment had already moved it away from, which the run
 * before the edit would only have skipped. An edit that leaves the root
 * settings alone (the label, the binary) or goes back to the recorded ones
 * never counts, and only a line with records does (an account with none
 * loses nothing).
 */
export async function mirrorRecordsAffectedByEdit(current: Harness, patched: Harness): Promise<MirrorEditDropFolder[] | null> {
  const kind = current.kind;
  if (kind !== "claude-code" && kind !== "codex") return null;
  const rows = (await mirrorProvenance.list(current.id)).filter((r) => !isCreatedFileMarker(r));
  if (rows.length === 0) return null;
  const recorded = await mirrorSources.get(current.id);
  // No folder on record: the next run applies the rows where it is and drops
  // nothing (see mirrorOne).
  if (recorded === null || recorded.backupRoot === "") return null;
  const before = folderSourceOf(current, mirrorRootFor(current));
  const after = folderSourceOf(patched, mirrorRootFor(patched));
  // An edit that keeps the root settings changes nothing about the next run,
  // and one back to the recorded settings makes it skip (keeping every
  // record) rather than drop.
  if (before.config === after.config || after.config === recorded.backupConfig) return null;
  const out: MirrorEditDropFolder[] = [];
  for (const moved of folderDifferences(recorded.backupRoot, after.root)) {
    if (!folderLinesOf(kind).includes(moved.line)) continue;
    const inFolder = rows.filter((r) => folderLineOf(kind, r) === moved.line);
    if (inFolder.length === 0) continue;
    out.push({
      ...moved,
      records: inFolder.length,
      savedOriginals: inFolder.filter((r) => r.backupRef !== null).length,
    });
  }
  return out.length > 0 ? out : null;
}

/** The sentence a refused account edit carries (PATCH /harnesses/:id answers
 *  409 `mirror-records` with it): which folder moves and what the mirror
 *  drops for the old one. */
export function describeMirrorEditDrop(label: string, folders: readonly MirrorEditDropFolder[]): string {
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const parts = folders.map((f) => {
    const originals = f.savedOriginals > 0 ? `, ${plural(f.savedOriginals, "saved original")}` : "";
    return `its ${f.what} from ${f.was} to ${f.now} (the config mirror keeps ${plural(f.records, "record")}${originals} for ${f.was})`;
  });
  return `This edit moves ${label}'s ${parts.join(" and ").replace(/^its /, "")}. Saving drops those records and saved originals on the next mirror into this account, and Restore can no longer put the originals back.`;
}

/** Whether a recorded folder and a current one are the same directory. The
 *  recorded one comes from an agent-writable row, so it is resolved lexically
 *  ({@link resolvePathLexically}: nothing below a macOS-protected folder is
 *  stat'ed); one that is missing, lands in a protected folder or cannot be
 *  resolved is never "the same" by resolution, only by its spelling. */
function sameRecordedFolder(was: string | undefined, now: string | undefined): boolean {
  if (was === now) return true;
  if (!was || !now || !path.isAbsolute(was) || !path.isAbsolute(now)) return false;
  const a = resolvePathLexically(was);
  if (a.missing || a.protectedFolder || a.error) return false;
  const b = resolvePathLexically(now);
  if (b.missing || b.protectedFolder || b.error) return false;
  return a.path === b.path;
}

/** Whether a folder named by a mirror-sources row still exists. The row is
 *  agent-writable, so its path is resolved lexically first and never stat'ed
 *  inside a macOS-protected folder: one that lands there (or cannot be
 *  resolved) counts as existing, which can only make the mirror skip or
 *  Restore refuse, never write anywhere. */
function recordedFolderExists(p: string): boolean {
  if (!p || !path.isAbsolute(p)) return false;
  const resolved = resolvePathLexically(p);
  if (resolved.protectedFolder || resolved.error) return true;
  if (resolved.missing) return false;
  return lstatOrNull(resolved.path)?.isDirectory() ?? false;
}

function isDirectory(p: string): boolean {
  try {
    // The root is trusted (it may be a user symlink) and has already passed the
    // protected-folder redirect gate; this asks only whether it is a directory.
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * One allowlist entry: a directory tree, a single file, or a dotfile symlink.
 */
async function copyEntry(
  ctx: MirrorCtx,
  spec: HarnessMirrorSpec,
  rel: string,
  copyLimits: MirrorOptions["copyLimits"],
  /** Set when `rel` is a folder inside this allowlist entry, copied on its own ({@link MirrorOptions.only}). */
  entry?: string,
): Promise<void> {
  const { incompletePayloads } = ctx;
  assertNotCredentialPath(rel, ctx.kind);
  const from = path.join(ctx.fromRoot, rel);
  // A leaf `lstat` follows every parent, so a linked intermediate folder
  // (`plugins/` → outside the account) would hand back the target's
  // regular file. Refuse it before any stat/read.
  if (!isPlainAncestorPathUnder(ctx.fromRoot, from)) {
    miss(ctx, rel, `${rel}: symlinked parent directory refused`);
    incompletePayloads.add(rel);
    return;
  }
  let st = lstatIfThere(from);
  let src = from;
  if (!st) {
    // Not present on the primary: a deletion, but only for an account whose
    // root is a real directory (an unmounted account is not a deletion).
    if (ctx.propagate) await propagateRemovals(ctx, rel, { complete: true });
    return;
  }
  if (st.isSymbolicLink()) {
    const name = entry === undefined ? "" : rel.slice(entry.length + 1);
    if (entry !== undefined && spec.linkTopLevel.includes(entry) && !name.includes("/")) {
      // A skill kept as a link: the backup gets the same link, as when the whole entry is copied.
      // Nothing below it is removed: a name the primary has as a link is the link row's business.
      await linkTopLevelSymlinks(ctx, path.join(ctx.fromRoot, entry), entry, new Set([name]));
      return;
    }
    if (!DOTFILE_ENTRIES.includes(rel)) {
      miss(ctx, rel, `${rel}: symlink refused`);
      incompletePayloads.add(rel);
      return;
    }
    const resolved = resolveDotfile(ctx.guard, from, rel);
    if (!resolved.ok) {
      miss(ctx, rel, `${rel}: ${resolved.reason}`);
      incompletePayloads.add(rel);
      return;
    }
    src = resolved.path;
    st = lstatOrNull(src);
    if (!st) return;
  }
  const toRel = rel;
  if (st.isDirectory()) {
    if (!isPlainDir(src)) {
      miss(ctx, rel, `${rel}: not a plain directory`);
      incompletePayloads.add(rel);
      return;
    }
    const limits = { ...MIRROR_PAYLOAD_LIMITS[entry ?? rel], ...copyLimits?.[entry ?? rel] };
    const tree = await planTree(ctx, src, rel, limits);
    const visited = new Set<string>();
    const reasons = new Map<string, number>();
    // One file that cannot be copied (EACCES, a file that grew past the cap,
    // a disk error) is a skip, not the end of the entry: the rest still
    // mirrors and deletion propagation still runs (the failed file is in
    // `visited`, so it is never removed). The payload counts as incomplete, so
    // a plugin registry is not pointed at it.
    const failures: string[] = [];
    // Each file may be as large as its tree's own budget (`planTree` already
    // kept the tree within it), so a big plugin asset under a 512 MB payload
    // budget is not refused by the generic per-file cap.
    const fileCap = limits.maxBytes ?? TRANSFER_MAX_BYTES;
    for (const file of tree.files) {
      const fileRel = `${toRel}/${file.child}`;
      visited.add(fileRel);
      let result: { reason?: string };
      try {
        result = await mirrorFile(ctx, fileRel, file.abs, file.st, fileCap);
      } catch (err) {
        if (ctx.gone) throw err;
        failures.push(`${fileRel}: could not be copied — ${err instanceof Error ? err.message : String(err)}`);
        result = {};
      }
      if (result.reason) reasons.set(result.reason, (reasons.get(result.reason) ?? 0) + 1);
      await tick(ctx);
    }
    for (const [reason, count] of reasons) {
      miss(ctx, rel, `${rel}: ${reason}${count > 1 ? ` (${count} files)` : ""}`);
    }
    if (failures.length > 0) {
      incompletePayloads.add(rel);
      for (const failure of failures.slice(0, MAX_LISTED_FAILURES)) miss(ctx, rel, failure);
      if (failures.length > MAX_LISTED_FAILURES) {
        miss(ctx, rel, `${rel}: ${failures.length - MAX_LISTED_FAILURES} more files could not be copied`);
      }
    }
    if (tree.truncated) {
      incompletePayloads.add(rel);
      miss(ctx, rel, `${rel}: copy hit its size/entry budget — the copy on this account is incomplete`);
    }
    if (tree.unreadable.length > 0) {
      // Incomplete, but not truncated: deletion propagation still runs for the
      // rest of the entry (the unreadable folders are in `skipped`), while a
      // plugin registry is not pointed at a payload that may lack files.
      incompletePayloads.add(rel);
      const listed = tree.unreadable.slice(0, MAX_LISTED_FAILURES).map((u) => `${rel}/${u.rel} (${u.code})`).join(", ");
      const more = tree.unreadable.length > MAX_LISTED_FAILURES ? ` and ${tree.unreadable.length - MAX_LISTED_FAILURES} more` : "";
      miss(ctx, rel, `${rel}: could not read ${listed}${more} — left as it is on this account; the rest of the entry was mirrored`);
    }
    // Top-level symlinked skills/commands/agents are re-created as links
    // on the backup instead of being skipped (the walk never follows them).
    const linkedNames = new Set<string>();
    if (spec.linkTopLevel.includes(rel)) {
      const links = await linkTopLevelSymlinks(ctx, src, rel);
      for (const name of links.handled) linkedNames.add(name);
    }
    // An unreadable sub-folder has its own warning above; it is not counted
    // again here (it stays in `tree.skipped`, which keeps its files).
    const unreadable = new Set(tree.unreadable.map((u) => u.rel));
    const skipped = tree.skipped.filter((entry) => !linkedNames.has(entry) && !unreadable.has(entry));
    if (skipped.length > 0) {
      // Not silent: a never-copy cache, a symlink, a vanished entry or a
      // size/entry cap is exactly what a user needs to know did not move
      // (review nit).
      warn(
        ctx,
        `${rel}: skipped ${skipped.length} entr${skipped.length === 1 ? "y" : "ies"}`
        + " (symlink, never-copy cache, vanished entry, or size/entry cap)",
      );
    }
    if (ctx.propagate && !tree.truncated) {
      await propagateRemovals(ctx, rel, {
        complete: true,
        visited,
        skippedPrefixes: tree.skipped.map((s) => `${toRel}/${s}`),
        handledLinks: linkedNames,
      });
    }
  } else if (st.isFile()) {
    if (!isRegularFileNoFollow(src)) {
      miss(ctx, rel, `${rel}: not a regular file`);
      incompletePayloads.add(rel);
      return;
    }
    const result = await mirrorFile(ctx, rel, src, st);
    if (result.reason) miss(ctx, rel, `${rel}: ${result.reason}`);
  } else {
    miss(ctx, rel, `${rel}: not a regular file or directory`);
    incompletePayloads.add(rel);
  }
}

function formatMegabytes(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/** Per-file copy failures listed one by one in a run's warnings; the rest are
 *  counted. */
const MAX_LISTED_FAILURES = 5;

interface PlannedFile {
  /** Relative to the tree root. */
  child: string;
  abs: string;
  st: Stats;
}

/** The files a copy of `srcDir` would visit, with the same rules as
 *  `copyTreeCooperative` (no symlinks, never-copy segments, one slot per
 *  entry, byte budget) but without writing: the effect layer applies them. */
async function planTree(
  ctx: MirrorCtx,
  srcDir: string,
  entryRel: string,
  limits: { maxBytes?: number; maxEntries?: number },
): Promise<{ files: PlannedFile[]; skipped: string[]; truncated: boolean; unreadable: Array<{ rel: string; code: string }> }> {
  const maxBytes = limits.maxBytes ?? 64 * 1024 * 1024;
  const maxEntries = limits.maxEntries ?? 5_000;
  const files: PlannedFile[] = [];
  const skipped: string[] = [];
  /** Sub-folders that could not be listed (EACCES, a folder that vanished):
   *  skipped like any other entry, and they make the copy incomplete. */
  const unreadable: Array<{ rel: string; code: string }> = [];
  let truncated = false;
  let bytes = 0;
  let entries = 0;
  if (!isPlainDir(srcDir)) return { files, skipped, truncated, unreadable };
  const walk = async (rel: string): Promise<void> => {
    if (rel && entries >= maxEntries) {
      truncated = true;
      skipped.push(rel);
      return;
    }
    if (rel) {
      entries++;
      await tick(ctx);
    }
    if (rel && rel.split(/[\\/]+/).some((segment) => isNeverCopySegment(segment))) {
      skipped.push(rel);
      return;
    }
    if (rel) {
      // `child` is relative to `srcDir`, but the allowlist's never-copy
      // entries are root-relative ("plugins/store"): check the full path or a
      // nested store would slip through.
      try {
        assertNotCredentialPath(`${entryRel}/${rel}`, ctx.kind);
      } catch {
        skipped.push(rel);
        return;
      }
    }
    const abs = path.join(srcDir, rel);
    const st = lstatOrNull(abs);
    if (!st) {
      skipped.push(rel);
      return;
    }
    if (st.isSymbolicLink()) {
      skipped.push(rel);
      return;
    }
    if (st.isDirectory()) {
      let names: string[];
      try {
        names = readdirSync(abs).sort();
      } catch (err) {
        // The entry's own top folder failing is the entry failing (the caller
        // warns and nothing propagates). One sub-folder that cannot be listed
        // is a skip: `skipped` keeps its mirrored files from being removed, so
        // the rest of the entry still mirrors.
        if (!rel) throw err;
        skipped.push(rel);
        unreadable.push({ rel, code: (err as NodeJS.ErrnoException)?.code ?? "read error" });
        return;
      }
      for (const name of names) await walk(rel ? path.join(rel, name) : name);
      return;
    }
    if (!st.isFile()) {
      skipped.push(rel);
      return;
    }
    if (bytes + st.size > maxBytes) {
      truncated = true;
      skipped.push(rel);
      return;
    }
    bytes += st.size;
    files.push({ child: rel, abs, st });
  };
  await walk("");
  return { files, skipped, truncated, unreadable };
}

/**
 * Decide and apply one file: add, update or leave it. See the module comment
 * for the provenance rules. `reason` is set when the file was skipped. A file
 * over `maxBytes` is a skip, decided before anything is written, so a preview
 * reports the same skip a real run makes.
 */
async function mirrorFile(
  ctx: MirrorCtx,
  rel: string,
  from: string,
  srcSt: Stats,
  maxBytes: number = TRANSFER_MAX_BYTES,
): Promise<{ outcome: "add" | "update" | "unchanged" | "skipped"; reason?: string }> {
  const to = path.join(ctx.toRoot, rel);
  const state = destinationState(ctx.toRoot, to);
  if (state === "unsafe") {
    return { outcome: "skipped", reason: "destination path goes through a symlink or non-directory — skipped" };
  }
  if (srcSt.size > maxBytes) {
    return { outcome: "skipped", reason: `larger than the ${formatMegabytes(maxBytes)} mirror limit for this entry — skipped` };
  }
  const row = getRow(ctx, rel);
  let existing: Stats | null = null;
  if (state === "present") {
    existing = lstatIfThere(to);
    if (existing?.isSymbolicLink()) {
      return { outcome: "skipped", reason: "destination is a symlink — kept, not replaced by a regular file" };
    }
    if (existing && !existing.isFile()) return { outcome: "skipped", reason: "destination is not a regular file — kept" };
    // The folder is verified plain (`destinationState`): clear what an
    // interrupted earlier copy left in it, even when nothing is written now.
    if (!ctx.dry) sweepStaleTempFiles(path.dirname(to));
  }
  const write = async (preexisted: boolean, backupRef: string | null, planned: "add" | "update") => {
    const record = () => {
      (planned === "add" ? ctx.plan.files.add : ctx.plan.files.update).push(rel);
      ctx.copied.push(rel);
    };
    if (ctx.dry) return record();
    if (planned === "add") {
      // Record the intent before the copy, as an update does: the copy keeps
      // the source's mtime, so after a crash between the two the next run
      // would see an unchanged file with no record, never own it, and neither
      // a primary deletion nor Restore would ever touch it. The pending row
      // (no source stamp) is adopted by the equal-stamp branch below. It
      // carries the hash of the bytes about to be copied, so a primary
      // deletion or a Restore that comes before that adoption still recognizes
      // the file as the mirror's own; a source that changes during the copy
      // reads as an edit, which keeps the file (the safe side).
      if (!(await accountAlive(ctx))) throw new Error("account deleted");
      const intendedHash = await hashFile(from);
      await putRow(ctx, {
        scope: "file", path: rel, key: "", valueHash: intendedHash,
        srcMtimeMs: null, srcSize: null, preexisted, backupRef,
      });
    }
    await copyRegularFileDetailed(from, to, { root: ctx.toRoot, skipUnchanged: true, maxBytes });
    await mirrorHoldPoint(ctx.harnessId, "file-copied");
    await putRow(ctx, {
      scope: "file",
      path: rel,
      key: "",
      valueHash: await hashFile(to),
      srcMtimeMs: srcSt.mtimeMs,
      srcSize: srcSt.size,
      preexisted,
      backupRef,
    });
    record();
  };
  if (!existing) {
    // The account deleted a file the mirror had replaced: the saved original
    // still belongs to it, so the re-added copy keeps the record's
    // `preexisted`/`backupRef` and Restore can still put the original back.
    const keepOriginal = row !== undefined && row.preexisted && row.backupRef !== null;
    await write(keepOriginal, keepOriginal ? row.backupRef : null, "add");
    return { outcome: "add" };
  }
  const srcMatchesRow = (r: MirrorProvenanceRow) =>
    r.srcSize === srcSt.size && r.srcMtimeMs !== null && sameMtime(r.srcMtimeMs, srcSt.mtimeMs);
  // Cheap equality first: every mirror write keeps the source's mtime.
  if (existing.size === srcSt.size && sameMtime(existing.mtimeMs, srcSt.mtimeMs)) {
    // A row left half-written by a crash (intent row: no source stamp) is
    // refreshed so Restore can still tell edits from the mirror's own bytes.
    if (row && !ctx.dry && !srcMatchesRow(row) && !isRestoreOnly(row)) {
      await putRow(ctx, {
        scope: "file", path: rel, key: "", valueHash: await hashFile(to),
        srcMtimeMs: srcSt.mtimeMs, srcSize: srcSt.size, preexisted: row.preexisted, backupRef: row.backupRef,
      });
    }
    return { outcome: "unchanged" };
  }
  let destHash: string | null = null;
  let edited = false;
  if (row) {
    destHash = await hashFile(to);
    if (srcMatchesRow(row) && destHash === row.valueHash) return { outcome: "unchanged" };
    edited = destHash !== row.valueHash;
  }
  if (!row || edited) {
    destHash ??= await hashFile(to);
    // Identical bytes: nothing to write (and nothing to back up).
    if (destHash === (await hashFile(from))) {
      if (row && !ctx.dry && !isRestoreOnly(row)) {
        await putRow(ctx, {
          scope: "file", path: rel, key: "", valueHash: destHash,
          srcMtimeMs: srcSt.mtimeMs, srcSize: srcSt.size, preexisted: row.preexisted, backupRef: row.backupRef,
        });
      }
      return { outcome: "unchanged" };
    }
  }
  // No row: the backup's own file (preexisted). A row whose bytes changed: the
  // account's edit; the primary still wins, but the edit is saved as the
  // original first, so Restore and the preview both see it.
  const preexisted = row ? row.preexisted || edited : true;
  let backupRef = row?.backupRef ?? null;
  if (!row || edited || (preexisted && !backupRef)) {
    // The backup store holds originals up to its own limit. A larger one
    // could not be saved, and an original is never overwritten unsaved, so
    // the file is planned as a skip, which the preview reports the same way.
    if (existing.size > MAX_BACKUP_BYTES) {
      return {
        outcome: "skipped",
        reason: `this account's own copy is larger than the ${formatMegabytes(MAX_BACKUP_BYTES)} backup limit — not updated`,
      };
    }
    ctx.plan.backups.push(rel);
    if (!ctx.dry) {
      if (!(await accountAlive(ctx))) throw new Error("account deleted");
      const intendedHash = await hashFile(from);
      backupRef = await backupFileOriginal(ctx.harnessId, rel, to, { force: true });
      // Record the intent before the write (no source stamp marks it pending):
      // a crash in between must not lose the link to the saved original. Like
      // an add's intent row, it carries the hash of the bytes about to be
      // copied, not the original's (the saved original is `backupRef`): after
      // a crash past the copy, a primary deletion or a Restore that comes
      // before the next run's adoption still sees the mirror's own bytes and
      // puts the original back. A copy that never happened leaves the
      // original in place, which reads as an edit and is saved again as the
      // same original; a source that changes during the copy reads as an
      // edit too, which keeps the file (the safe side).
      await putRow(ctx, {
        scope: "file", path: rel, key: "", valueHash: intendedHash,
        srcMtimeMs: null, srcSize: null, preexisted: true, backupRef,
      });
    }
  }
  await write(preexisted, backupRef, "update");
  return { outcome: "update" };
}

// ---------------------------------------------------------------------------
// Deletion propagation (plan D8)
// ---------------------------------------------------------------------------

/**
 * Remove (or drop ownership of) every item the mirror wrote below `entry` that
 * the primary no longer has. `visited` is every file the primary still has;
 * with no `visited` the whole entry is gone from the primary. Rows are
 * untrusted: see {@link removeOwnedFile}.
 */
async function propagateRemovals(
  ctx: MirrorCtx,
  entry: string,
  opts: {
    complete: boolean;
    visited?: ReadonlySet<string>;
    skippedPrefixes?: readonly string[];
    handledLinks?: ReadonlySet<string>;
  },
): Promise<void> {
  if (!opts.complete) return;
  const rows = [...ctx.rows.values()].filter(
    (r) => (r.scope === "file" || r.scope === "link") && !isUnownedRow(r) && !isCreatedFileMarker(r)
      && (r.path === entry || r.path.startsWith(`${entry}/`)),
  );
  for (const row of rows) {
    await tick(ctx);
    if (row.scope === "link") {
      const name = row.path.startsWith(`${entry}/`) ? row.path.slice(entry.length + 1) : "";
      if (name && !name.includes("/") && opts.handledLinks?.has(name)) continue;
      await removeOwnedLink(ctx, row);
      continue;
    }
    if (opts.visited?.has(row.path)) continue;
    if (opts.skippedPrefixes?.some((s) => row.path === s || row.path.startsWith(`${s}/`))) continue;
    // A name the primary still has as a symlink is a link row's business.
    if (opts.handledLinks && row.path.startsWith(`${entry}/`)) {
      const first = row.path.slice(entry.length + 1).split("/")[0] ?? "";
      if (opts.handledLinks.has(first)) continue;
    }
    if (isPluginPayload(ctx, row.path)) ctx.pluginRemovals.push(row);
    else await removeOwnedFile(ctx, row);
  }
}

/**
 * Remove the plugin files the primary no longer has ({@link MirrorCtx.pluginRemovals}), after the registries are merged: one in a
 * folder that a record of the backup's own still names is the account's from now on, and one that only a saved original names stays
 * for it. While a registry could not be read or merged it is not known which do, so nothing goes, and the next run looks again.
 */
async function removePluginFiles(ctx: MirrorCtx): Promise<void> {
  const named = new Map<string, { own: readonly string[]; saved: readonly string[] } | null>();
  for (const row of ctx.pluginRemovals) {
    if (ctx.gone) return;
    await tick(ctx);
    const rel = row.path;
    const registry = PLUGIN_REGISTRIES.find((r) => REGISTRY_PAYLOADS[r]!.some((p) => rel.startsWith(`${p}/`)))!;
    let folders = named.get(registry);
    if (folders === undefined) {
      const own = ownPayloadFolders(ctx, registry);
      const store = own && await savedIn(ctx, registry).catch(() => null);
      folders = store && {
        own: own!,
        saved: Object.values(store).flatMap((value) => payloadFolders(ctx, registry, value)).filter((folder) => !replacedIn(ctx.rows.values(), folder)),
      };
      named.set(registry, folders);
    }
    if (folders === null) continue;
    const within = (folder: string) => rel.startsWith(`${folder}/`);
    if (!row.preexisted && folders.own.some(within)) await dropRow(ctx, rel);
    else if (row.preexisted || !folders.saved.some(within)) await removeOwnedFile(ctx, row);
  }
}

/** Whether a copy replaced a file the account had in `folder`: what else the mirror put there is then not what the account's own record needs. */
function replacedIn(rows: Iterable<MirrorProvenanceRow>, folder: string): boolean {
  for (const r of rows) if (r.scope === "file" && r.preexisted && r.path.startsWith(`${folder}/`)) return true;
  return false;
}

/** The payload folders that records of `rel` name on the backup once it is merged, and none on the primary; null when that is not known. */
function ownPayloadFolders(ctx: MirrorCtx, rel: string): readonly string[] | null {
  // One that was not merged may still name what the primary removed.
  const merged = ctx.mergedDocs.has(rel) || ![...ctx.rows.values()].some((r) => r.path === rel && r.scope === "key" && !isUnownedRow(r));
  const [mine, theirs] = [backupDoc(ctx, rel), primaryDoc(ctx, rel)?.doc];
  if (!merged || ctx.missed.has(rel) || !mine || !theirs) return null;
  const foldersIn = (doc: Record<string, unknown>) => enumeratorFor(rel)!(doc).flatMap((e) => payloadFolders(ctx, rel, getEntry(doc, e).value));
  const shared = new Set(foldersIn(theirs));
  return foldersIn(mine).filter((folder) => !shared.has(folder) && !replacedIn(ctx.rows.values(), folder));
}

/** Remove a file the mirror wrote, after every re-check a hostile row could
 *  need: allowlist shape, below the root, no symlinked component, a regular
 *  file, and a content hash that still equals the recorded one. */
async function removeOwnedFile(ctx: MirrorCtx, row: MirrorProvenanceRow): Promise<void> {
  const rel = row.path;
  const abs = path.join(ctx.toRoot, rel);
  if (!isMirrorCopyShape(ctx.kind, rel)) {
    await dropRow(ctx, rel, "", true);
    return;
  }
  if (!isPlainPathUnder(ctx.toRoot, abs)) {
    await dropRow(ctx, rel, "", false, destinationState(ctx.toRoot, abs) === "absent");
    return;
  }
  /** Not a file that is gone or edited: the record stays, and the next run looks again. */
  const unread = (err: unknown) => miss(ctx, rel, `${rel}: could not be looked at on this account, so it stays for now (${err instanceof Error ? err.message : String(err)})`);
  let st: Stats | null;
  try {
    st = lstatIfThere(abs);
  } catch (err) {
    return unread(err);
  }
  if (!st || !st.isFile()) {
    await dropRow(ctx, rel, "", false, true);
    return;
  }
  // A preexisted item was the backup's own before the mirror. A plugin's file
  // goes back to it, as its record and switch do; for any other one ownership
  // ends and the file stays (a primary deletion must not destroy it).
  if (row.preexisted) {
    if (!isPluginPayload(ctx, rel)) return dropRow(ctx, rel);
    try {
      if (!(await giveFileBack(ctx, row, abs))) await dropRow(ctx, rel, "", false, true);
    } catch (err) {
      unread(err);
    }
    return;
  }
  let hash: string;
  try {
    hash = await hashFile(abs);
  } catch (err) {
    return unread(err);
  }
  if (hash !== row.valueHash) {
    ctx.plan.kept.push(rel);
    miss(ctx, rel, `${rel}: edited on this account since the mirror wrote it — kept, no longer mirrored`);
    await dropRow(ctx, rel);
    return;
  }
  ctx.plan.files.remove.push(rel);
  if (!ctx.dry) {
    try {
      unlinkSync(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        miss(ctx, rel, `${rel}: could not remove — ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
    pruneEmptyMirrorDirs(ctx, path.dirname(abs));
  }
  await dropRow(ctx, rel);
}

const isPluginPayload = (ctx: MirrorCtx, rel: string): boolean =>
  ctx.kind === "claude-code" && Object.values(REGISTRY_PAYLOADS).some((payloads) => payloads.some((p) => rel.startsWith(`${p}/`)));

/**
 * Put the backup's own original of a plugin's file back where it still holds exactly what the mirror wrote (the caller checked the
 * path), or take the mirror's file away when none is saved. False when the account changed it since: it stays. Throws when either
 * cannot be read.
 */
async function giveFileBack(ctx: MirrorCtx, row: MirrorProvenanceRow, abs: string): Promise<boolean> {
  const rel = row.path;
  if ((await hashFile(abs)) !== row.valueHash) return false;
  const original = await readBackup(fileBackupRef(ctx.harnessId, rel));
  const mode = original ? await readBackupMode(ctx.harnessId, rel) : null;
  (original ? ctx.plan.files.update : ctx.plan.files.remove).push(rel);
  if (ctx.dry) return true;
  if (original) {
    await atomicWriteFile(abs, original, { root: ctx.toRoot, ...(mode !== null ? { mode } : {}) });
  } else {
    unlinkSync(abs);
    pruneEmptyMirrorDirs(ctx, path.dirname(abs));
  }
  await dropRow(ctx, rel, "", true);
  return true;
}

/** Remove now-empty plain directories below a mirrored entry, from `start`
 *  upwards, never the entry's own top directory or the account root. */
function pruneEmptyMirrorDirs(ctx: MirrorCtx, start: string): void {
  let cur = path.resolve(start);
  const root = path.resolve(ctx.toRoot);
  for (;;) {
    const rel = path.relative(root, cur);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return;
    // Keep the allowlist entry's own directory (e.g. `skills/`).
    if (!rel.includes(path.sep)) return;
    const st = lstatOrNull(cur);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
    try {
      if (readdirSync(cur).length > 0) return;
      rmdirSync(cur);
    } catch {
      return;
    }
    cur = path.dirname(cur);
  }
}

async function removeOwnedLink(ctx: MirrorCtx, row: MirrorProvenanceRow): Promise<void> {
  const rel = row.path;
  const abs = path.join(ctx.toRoot, rel);
  if (!isMirrorCopyShape(ctx.kind, rel)) {
    await dropRow(ctx, rel, "", true);
    return;
  }
  const state = destinationState(ctx.toRoot, abs);
  if (state !== "present") {
    await dropRow(ctx, rel, "", false, state === "absent");
    return;
  }
  let st: Stats | null;
  let current = "";
  try {
    st = lstatIfThere(abs);
    if (st?.isSymbolicLink()) current = readlinkSync(abs);
  } catch (err) {
    miss(ctx, rel, `${rel}: could not be looked at on this account, so it stays for now (${err instanceof Error ? err.message : String(err)})`);
    return;
  }
  if (!st?.isSymbolicLink() || row.preexisted) {
    await dropRow(ctx, rel, "", false, !st?.isSymbolicLink());
    return;
  }
  if (current !== row.valueHash) {
    ctx.plan.kept.push(rel);
    miss(ctx, rel, `${rel}: link changed on this account since the mirror wrote it — kept, no longer mirrored`);
    await dropRow(ctx, rel);
    return;
  }
  ctx.plan.files.remove.push(rel);
  if (!ctx.dry) {
    try {
      unlinkSync(abs);
    } catch {
      // Already gone.
    }
  }
  await dropRow(ctx, rel);
}

// ---------------------------------------------------------------------------
// Symlinks: top-level skills and dotfile-manager configs
// ---------------------------------------------------------------------------

interface LinkGuard {
  kind: HarnessStackKind;
  /** Canonical config roots of the source and destination accounts. A link
   *  target equal to/above one of them, or at/above/inside one of its
   *  never-copy paths, is refused. */
  configRoots: string[];
  /** Canonical folders that hold an account file outside its config root
   *  (Claude's `.claude.json` dir). A target equal to or above one is
   *  refused. */
  accountDirs: string[];
}

/** File names that are a login wherever they sit. */
const CREDENTIAL_BASENAMES = new Set([".credentials.json", "auth.json", ".claude.json"]);

/** Home-relative folders that hold secrets; a link into one is never followed. */
const SENSITIVE_HOME_SUBPATHS: readonly string[] = [
  ".ssh", ".aws", ".gnupg", ".config/gh", ".netrc", ".docker",
  ".git-credentials", ".npmrc", ".kube", ".config/gcloud", ".pypirc",
];

/** The extension a dotfile entry's resolved target must have. */
const DOTFILE_EXTENSIONS: Readonly<Record<string, string>> = {
  "CLAUDE.md": ".md",
  "AGENTS.md": ".md",
  "settings.json": ".json",
  ".claude.json": ".json",
  "config.toml": ".toml",
};

function isInsideOrEqual(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** True when a resolved symlink target would hand a backup the primary's (or
 *  its own) login or session data: the target is an account root or one of
 *  its ancestors, a never-copy path (or a folder containing one), a `.git`
 *  folder, a credential file by name, or secret-bearing home folder.
 *  `ownName` is the dotfile being resolved (`.claude.json` may link to a file
 *  of that name; every other credential basename may not). */
function isForbiddenLinkTarget(target: string, guard: LinkGuard, ownName?: string): boolean {
  if (target.split(path.sep).some((segment) => isNeverCopySegment(segment))) return true;
  const base = path.basename(target);
  if (CREDENTIAL_BASENAMES.has(base) && !(ownName !== undefined && base === ownName)) return true;
  for (const dir of [...guard.configRoots, ...guard.accountDirs]) {
    if (isInsideOrEqual(dir, target)) return true;
  }
  const never = MIRROR_SPECS[guard.kind].never;
  for (const root of guard.configRoots) {
    if (!isInsideOrEqual(target, root)) continue;
    const rel = path.relative(root, target).split(path.sep).join("/");
    if (isNeverCopyPath(guard.kind, rel)) return true;
    if (never.some((entry) => entry.startsWith(`${rel}/`))) return true;
  }
  // Agetor's own data dir holds the core's token file and the saved originals.
  // Both spellings: the data dir is core-trusted, so its realpath is safe to
  // take (macOS /var vs /private/var, a dotfile-linked ~/.agetor). The link
  // target is never realpathed.
  for (const data of dataDirCandidates()) {
    if (isInsideOrEqual(target, data) || isInsideOrEqual(data, target)) return true;
  }
  for (const home of homeCandidates()) {
    for (const sub of SENSITIVE_HOME_SUBPATHS) {
      if (isInsideOrEqual(target, path.join(home, sub))) return true;
    }
  }
  return false;
}

function dataDirCandidates(): string[] {
  const dirs = [path.resolve(dataDir)];
  try {
    const real = realpathSync(dataDir);
    if (real !== dirs[0]) dirs.push(real);
  } catch {
    // Not resolvable: only the spelled one applies.
  }
  return dirs;
}

function homeCandidates(): string[] {
  const homes = [homedir()];
  try {
    const real = realpathSync(homes[0]!);
    if (real !== homes[0]) homes.push(real);
  } catch {
    // No resolvable home: only the spelled one applies.
  }
  return homes;
}

/** The roots a re-created or followed symlink must never expose (see `linkTopLevelSymlinks`). */
function linkGuardOf(kind: LinkGuard["kind"], primary: Harness, target: Harness): LinkGuard {
  return {
    kind,
    configRoots: [canonicalRoot(mirrorRootFor(primary)), canonicalRoot(mirrorRootFor(target))],
    accountDirs: kind === "claude-code" ? [canonicalRoot(claudeJsonDirFor(primary)), canonicalRoot(claudeJsonDirFor(target))] : [],
  };
}

/**
 * Resolve a symlinked top-level config file the way `linkTopLevel` resolves a
 * skill: lexically (`resolvePathLexically`, no stat inside a macOS-protected
 * folder), then refuse a dangling or looping target, one at or above either
 * account root, one under a protected home folder, a never-copy/credential
 * path, and the secret-bearing home folders. The accepted path has no symlink
 * component left, so the caller reads it with a no-follow final component.
 */
function resolveDotfile(guard: LinkGuard, linkPath: string, name: string): { ok: true; path: string } | { ok: false; reason: string } {
  const resolved = resolvePathLexically(linkPath);
  if (resolved.protectedFolder) {
    return { ok: false, reason: `symlink points into the macOS-protected folder ~/${resolved.protectedFolder} — skipped` };
  }
  if (resolved.error) return { ok: false, reason: `symlink target could not be resolved (${resolved.error}) — skipped` };
  if (resolved.missing) return { ok: false, reason: "symlink target is missing — skipped" };
  const base = path.basename(name);
  if (isForbiddenLinkTarget(resolved.path, guard, base)) {
    return { ok: false, reason: "symlink points at account login or session data — skipped" };
  }
  // Only a regular file of the entry's own type: a link must not turn
  // `CLAUDE.md` into some other file's contents.
  const expected = DOTFILE_EXTENSIONS[base];
  if (expected !== undefined && path.extname(resolved.path).toLowerCase() !== expected) {
    return { ok: false, reason: `symlink target is not a ${expected} file — skipped` };
  }
  const targetSt = lstatOrNull(resolved.path);
  if (!targetSt?.isFile()) return { ok: false, reason: "symlink target is not a regular file — skipped" };
  return { ok: true, path: resolved.path };
}

/**
 * Re-create the top-level symlinked entries of a mirrored folder (`skills/x ->
 * ../../.agents/skills/x`) on the backup as an ABSOLUTE symlink to the source
 * link's resolved target. Nothing is read through the link, and the target is
 * resolved LEXICALLY (`readlink` + `lstat` of each component,
 * {@link resolvePathLexically}) rather than with `realpath`: the link is
 * agent-plantable, and resolving `skills/x -> ~/Documents/notes` with
 * `realpath` would stat inside a macOS-protected folder in the core's own
 * process (review R-S5). A target that reaches a protected folder is refused
 * without anything below that folder being touched. A dangling link, a chain
 * that cannot be resolved, or a target inside a credential or never-copy path
 * (see {@link isForbiddenLinkTarget}) is skipped with a warning. The
 * destination entry is created when absent and replaced only when it is
 * itself a symlink (atomically, via a temp link + rename); a real file or
 * folder the backup has at that name is never replaced. A replaced link is
 * a preexisted item: its old target is saved first.
 */
async function linkTopLevelSymlinks(
  ctx: MirrorCtx,
  from: string,
  rel: string,
  /** Only these names ({@link MirrorOptions.only}). */
  onlyNames?: ReadonlySet<string>,
): Promise<{ handled: string[] }> {
  const handled: string[] = [];
  const to = path.join(ctx.toRoot, rel);
  // A folder that cannot be listed fails the entry: its links are not gone.
  const names = readdirSync(from).sort().filter((name) => !onlyNames || onlyNames.has(name));
  for (const name of names) {
    const src = path.join(from, name);
    const srcSt = lstatIfThere(src);
    if (!srcSt?.isSymbolicLink()) continue;
    handled.push(name);
    const relPath = `${rel}/${name}`;
    const resolved = resolvePathLexically(src);
    if (resolved.protectedFolder) {
      miss(ctx, relPath, `${relPath}: symlink points into the macOS-protected folder ~/${resolved.protectedFolder} — not linked`);
      continue;
    }
    if (resolved.error) {
      miss(ctx, relPath, `${relPath}: symlink target could not be resolved (${resolved.error}) — not linked`);
      continue;
    }
    if (resolved.missing) {
      miss(ctx, relPath, `${relPath}: symlink target is missing — not linked`);
      continue;
    }
    const target = resolved.path;
    if (isForbiddenLinkTarget(target, ctx.guard)) {
      miss(ctx, relPath, `${relPath}: symlink points at account login or session data — not linked`);
      continue;
    }
    const dest = path.join(to, name);
    try {
      if (destinationState(ctx.toRoot, to) === "unsafe") {
        miss(ctx, relPath, `${relPath}: destination folder goes through a symlink — not linked`);
        continue;
      }
      const existing = destinationState(ctx.toRoot, dest) === "present" ? lstatOrNull(dest) : null;
      const row = getRow(ctx, relPath);
      if (!existing) {
        ctx.plan.files.add.push(relPath);
        ctx.copied.push(relPath);
        if (!ctx.dry) {
          if (!(await accountAlive(ctx))) throw new Error("account deleted");
          // A link the account deleted after the mirror replaced its own keeps
          // the saved original. The row goes in first (its value, the target,
          // is known before the link exists), so a crash in between never
          // leaves a link no record owns.
          const keepOriginal = row !== undefined && row.preexisted && row.backupRef !== null;
          await putRow(ctx, {
            scope: "link", path: relPath, key: "", valueHash: target, srcMtimeMs: null, srcSize: null,
            preexisted: keepOriginal, backupRef: keepOriginal ? row.backupRef : null,
          });
          ensurePlainDirUnder(ctx.toRoot, to);
          symlinkSync(target, dest);
        }
        continue;
      }
      if (!existing.isSymbolicLink()) {
        miss(ctx, relPath, `${relPath}: kept this account's own copy — not replaced by the primary's link`);
        continue;
      }
      const current = readlinkSync(dest);
      if (current === target) {
        if (row && !isRestoreOnly(row) && (row.valueHash !== target || isUnownedRow(row))) {
          await putRow(ctx, { scope: "link", path: relPath, key: "", valueHash: target, srcMtimeMs: null, srcSize: null, preexisted: row.preexisted, backupRef: row.backupRef });
        }
        continue;
      }
      const edited = row !== undefined && row.valueHash !== current;
      const preexisted = row ? row.preexisted || edited : true;
      let backupRef = row?.backupRef ?? null;
      if (!row || edited || (preexisted && !backupRef)) {
        ctx.plan.backups.push(relPath);
        if (!ctx.dry) {
          if (!(await accountAlive(ctx))) throw new Error("account deleted");
          backupRef = await backupLinkOriginal(ctx.harnessId, relPath, current, { force: true });
          await putRow(ctx, { scope: "link", path: relPath, key: "", valueHash: current, srcMtimeMs: null, srcSize: null, preexisted: true, backupRef });
        }
      }
      ctx.plan.files.update.push(relPath);
      ctx.copied.push(relPath);
      if (ctx.dry) continue;
      sweepStaleTempFiles(to);
      const tmp = path.join(to, `.agetor-tmp-${randomUUID()}`);
      symlinkSync(target, tmp);
      try {
        renameSync(tmp, dest);
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          // Already gone.
        }
        throw err;
      }
      await putRow(ctx, { scope: "link", path: relPath, key: "", valueHash: target, srcMtimeMs: null, srcSize: null, preexisted, backupRef });
    } catch (err) {
      miss(ctx, relPath, `${relPath}: could not link — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { handled };
}

// ---------------------------------------------------------------------------
// Merged files (JSON and TOML)
// ---------------------------------------------------------------------------

const MAX_MIRROR_FILE_BYTES = 8 * 1024 * 1024;

/**
 * Deep-merge `backup` under `primary`: primary scalars win, objects recurse,
 * backup-only keys survive, and an ARRAY the primary defines replaces the
 * backup's whole value for that key (a union kept a server's old and new `args`
 * side by side and left a server in both `enabledMcpjsonServers` and
 * `disabledMcpjsonServers`).
 *
 * Per-key rules for every caller (see the callers' own comments):
 * - `settings.json`: this function, except that `env`, `mcpServers`,
 *   `enabledPlugins`, `extraKnownMarketplaces` and `skillOverrides` entries are
 *   replaced whole per name (`SETTINGS_NAMED_CONTAINERS`), and (full mode)
 *   `hooks`/`permissions` replace outright;
 * - `.claude.json`: only per-name replacement of the owned structures, and the
 *   per-repository on/off lists merged name by name (`PROJECT_TOGGLE_LISTS`);
 * - plugin registries: this function for flat registries; install records by
 *   identity ({@link mergeInstallRecords}) for `installed_plugins.json`.
 */
export function deepMerge(primary: unknown, backup: unknown): unknown {
  if (Array.isArray(primary)) return primary;
  if (isPlainObject(primary) && isPlainObject(backup)) {
    const out: Record<string, unknown> = { ...backup };
    for (const [key, value] of Object.entries(primary)) {
      setOwn(out, key, Object.prototype.hasOwnProperty.call(backup, key) ? deepMerge(value, backup[key]) : value);
    }
    return out;
  }
  return primary === undefined ? backup : primary;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `{...backup, ...primary}` for the entries of a named structure
 *  (`mcpServers`, `enabledPlugins`, `skillOverrides`, `env`): each entry is
 *  replaced whole. */
function replaceEntries(primary: unknown, backup: unknown): Record<string, unknown> {
  return { ...(isPlainObject(backup) ? backup : {}), ...(isPlainObject(primary) ? primary : {}) };
}

function ownProp(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getAt(doc: Record<string, unknown>, segs: readonly string[]): { found: boolean; value?: unknown } {
  let cur: unknown = doc;
  for (const seg of segs) {
    if (!isPlainObject(cur) || !ownProp(cur, seg)) return { found: false };
    cur = cur[seg];
  }
  return { found: true, value: cur };
}

function setAt(doc: Record<string, unknown>, segs: readonly string[], value: unknown): void {
  let cur = doc;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!;
    const next = ownProp(cur, seg) ? cur[seg] : undefined;
    if (isPlainObject(next)) {
      cur = next;
    } else {
      const created: Record<string, unknown> = {};
      setOwn(cur, seg, created);
      cur = created;
    }
  }
  setOwn(cur, segs[segs.length - 1]!, value);
}

function deleteAt(doc: Record<string, unknown>, segs: readonly string[]): void {
  const parent = segs.length === 1 ? { found: true, value: doc } : getAt(doc, segs.slice(0, -1));
  if (parent.found && isPlainObject(parent.value)) delete parent.value[segs[segs.length - 1]!];
}

/** The value a {@link JsonEntry} names in `doc`. A list member's value is
 *  `true`: it is there or it is not. */
function getEntry(doc: Record<string, unknown>, entry: JsonEntry): Found {
  const at = getAt(doc, entry.segs);
  if (entry.member === undefined) return at;
  return Array.isArray(at.value) && at.value.includes(entry.member) ? { found: true, value: true } : { found: false };
}

function setEntry(doc: Record<string, unknown>, entry: JsonEntry, value: unknown): void {
  if (entry.member === undefined) return setAt(doc, entry.segs, value);
  const list = getAt(doc, entry.segs).value;
  setAt(doc, entry.segs, withMembers(list, [entry.member]));
}

function deleteEntry(doc: Record<string, unknown>, entry: JsonEntry): void {
  if (entry.member === undefined) return deleteAt(doc, entry.segs);
  const list = getAt(doc, entry.segs).value;
  if (Array.isArray(list)) setAt(doc, entry.segs, list.filter((item) => item !== entry.member));
}

/** `list` in its own order plus the `names` it lacks, at the end. */
function withMembers(list: unknown, names: readonly string[]): unknown[] {
  const own: unknown[] = Array.isArray(list) ? list : [];
  return [...own, ...names.filter((name) => !own.includes(name))];
}

/** The distinct strings of a list; nothing for any other value. */
function listedNames(list: unknown): string[] {
  return Array.isArray(list) ? [...new Set(list.filter((item): item is string => typeof item === "string"))] : [];
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

interface MergeTexts {
  primaryText: string;
  /** null when the destination file does not exist yet. */
  backupText: string | null;
  toPath: string;
  toBase: string;
}

/**
 * Read the two sides of a merged file safely. Returns null (after a warning
 * where the situation is worth one) when the merge must leave the file alone.
 * The DESTINATION is checked before it is read: `destinationState` walks it
 * one component at a time, so a symlinked parent never makes the core stat
 * inside a protected folder, and a destination that is itself a symlink (a
 * dotfile manager's link) is skipped, never replaced by a regular file. The
 * primary file may be a dotfile-manager symlink ({@link resolveDotfile}).
 */
async function loadMergeTexts(
  ctx: MirrorCtx,
  rel: string,
  fromPath: string,
  toBase: string,
  toPath: string,
  opts: { dotfile: boolean; emptyText: string; fromBase?: string },
): Promise<MergeTexts | null> {
  const fromBase = opts.fromBase ?? ctx.fromRoot;
  let primaryText: string;
  // The primary deleted the whole file: merge it as an empty document so the
  // keys this mirror wrote (and the account never edited) are removed, exactly
  // as deleting one key does. Only a real deletion counts — see
  // {@link primaryDeletionPropagates}.
  let deleted = false;
  const srcSt = lstatIfThere(fromPath);
  if (!srcSt && ctx.gate) {
    // The change about to be made may create the file, and the gate never waits for an editor's save.
    if (!gateEditOf(ctx.gate, rel) && !(await primaryDeletionPropagates(ctx, rel, fromBase, fromPath))) return null;
    primaryText = opts.emptyText;
    deleted = !gateEditOf(ctx.gate, rel);
  } else if (!srcSt) {
    if (!(await primaryDeletionPropagates(ctx, rel, fromBase, fromPath))) return null;
    await mirrorHoldPoint(ctx.harnessId, "primary-deletion-recheck");
    // An editor that saves by renaming leaves the file absent for a moment:
    // look again before treating it as deleted. Back already → leave it for
    // the next run rather than merge a half-observed state.
    await Bun.sleep(PRIMARY_DELETION_RECHECK_MS);
    if (lstatIfThere(fromPath)) return null;
    primaryText = opts.emptyText;
    deleted = true;
  } else {
    let readPath = fromPath;
    if (srcSt.isSymbolicLink() && opts.dotfile) {
      const resolved = resolveDotfile(ctx.guard, fromPath, path.basename(fromPath));
      if (!resolved.ok) {
        miss(ctx, rel, `${rel}: primary file ${resolved.reason}`);
        return null;
      }
      readPath = resolved.path;
    }
    const primaryRead = readTextIfRegular(readPath, MAX_MIRROR_FILE_BYTES);
    if (primaryRead.ok) {
      primaryText = primaryRead.text;
    } else {
      // Gone between the lstat and the open (most likely mid-save) is left
      // for the next run, like an unreadable file.
      if (!primaryRead.missing) miss(ctx, rel, `${rel}: primary file could not be read safely — left alone (${primaryRead.reason})`);
      return null;
    }
  }
  const state = destinationState(toBase, toPath);
  if (state === "unsafe") {
    miss(ctx, rel, `${rel}: backup file path goes through a symlinked directory — left alone`);
    return null;
  }
  let backupText: string | null = null;
  if (state === "present") {
    const dstSt = lstatOrNull(toPath);
    if (dstSt?.isSymbolicLink()) {
      miss(ctx, rel, `${rel}: backup file is a symlink (a dotfile manager's?) — skipped, not replaced by a regular file`);
      return null;
    }
    const backupRead = readTextIfRegular(toPath, MAX_MIRROR_FILE_BYTES);
    if (!backupRead.ok) {
      if (!backupRead.missing) {
        miss(ctx, rel, `${rel}: backup file could not be read safely — left alone (${backupRead.reason})`);
        return null;
      }
    } else {
      backupText = backupRead.text;
    }
  }
  // Nothing to remove from a backup that has no such file, and an empty
  // primary must never create one.
  if (deleted && backupText === null) return null;
  return { primaryText, backupText, toPath, toBase };
}

/** How long a missing primary merged file must stay missing before it counts
 *  as deleted (see {@link loadMergeTexts}). */
const PRIMARY_DELETION_RECHECK_MS = 250;

/**
 * Whether a primary file that does not exist is a deletion to propagate to
 * the backup. All must hold: the primary's config root is a directory
 * (`ctx.propagate`; an unreadable or missing account is never a deletion), the
 * file's folder exists — `fromBase` (trusted like the root: it passed the
 * protected-folder gate) is a directory and every folder below it is a real,
 * non-symlink directory (a `.claude.json` beside a missing home, or a removed
 * `plugins/` folder, is not a deletion) — and the mirror still knows at least
 * one key in this file for its own, or was stopped before it could record one
 * ({@link ABOUT_KEY}). A dangling dotfile link or an unreadable file never gets here:
 * those are left alone.
 */
async function primaryDeletionPropagates(ctx: MirrorCtx, rel: string, fromBase: string, fromPath: string): Promise<boolean> {
  if (!ctx.propagate || !isDirectory(fromBase)) return false;
  const base = path.resolve(fromBase);
  const relDir = path.relative(base, path.dirname(path.resolve(fromPath)));
  if (relDir.startsWith("..") || path.isAbsolute(relDir)) return false;
  let cur = base;
  for (const part of relDir.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    const st = lstatOrNull(cur);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  for (const row of ctx.rows.values()) {
    if (row.path === rel && row.scope === "key" && !isRestoreOnly(row)) return true;
  }
  return ownProp(await savedIn(ctx, rel), ABOUT_KEY);
}

interface JsonEntry {
  /** Stable key path recorded in provenance (`env.FOO`, `mcpServers.x`). */
  key: string;
  /** The real object path, since a name may itself contain dots. */
  segs: string[];
  /** Set when the key is one string of the list at `segs`
   *  (`projects.<path>.disabledMcpServers.<name>`) rather than a value. */
  member?: string;
}

interface JsonMerge {
  rel: string;
  texts: MergeTexts;
  /** The primary as read, or as the gate's `edit` makes it. */
  raw: Record<string, unknown>;
  /** {@link MirrorGate}: the primary as read, before `edit`. */
  before?: Record<string, unknown>;
  /** The primary after the strippers: what may be imported. */
  filtered: Record<string, unknown>;
  backup: Record<string, unknown>;
  mergeDoc(filtered: Record<string, unknown>, backup: Record<string, unknown>): Record<string, unknown>;
  enumerate(doc: Record<string, unknown>): JsonEntry[];
  /** Entries of the merged document that contradict what the primary says under
   *  another key, so the merge takes them out, saving the account's own first. */
  contradicted?(merged: Record<string, unknown>): JsonEntry[];
  /** Keys this run has nothing to say about: they, and their records, stay as they are on the backup. */
  leaves?(key: string): boolean;
  /** A recorded key the current policy no longer mirrors: ownership is dropped
   *  and nothing is deleted on the backup (plan D11). */
  excluded(key: string): boolean;
}

/**
 * The primary's document as a merge uses it (`raw`, with a gate's `edit` applied), and as it was before the change being judged
 * (`before`: as read, or as an earlier gate read it before a change made since). Records what was read for a later gate.
 */
function gateDocs(ctx: MirrorCtx, rel: string, read: Record<string, unknown>): { raw: Record<string, unknown>; before: Record<string, unknown> } {
  const gate = ctx.gate;
  if (!gate) return { raw: read, before: read };
  const key = gateDocKey(ctx.harnessId, rel);
  gate.seen?.set(key, cloneJson(read));
  const edit = gateEditOf(gate, rel);
  const raw = edit ? (edit(cloneJson(read)) ?? read) : read;
  return { raw, before: gate.before ? (gateDocBefore(gate.before, ctx.harnessId, rel) ?? {}) : read };
}

/** The accounts a dry run judged ({@link MirrorGateDocs}). */
const judgedIn = (docs: ReadonlyMap<string, unknown>): Set<string> => new Set([...docs.keys()].map((key) => key.slice(0, key.indexOf("\u0000"))));

/**
 * The primary's file `rel` as an earlier dry run read it for this backup. For a backup that was not in the stack then, as that run
 * read it for another one: it is the primary's own file, and only a plugin registry reads apart for each. Undefined when that run
 * does not say.
 */
function gateDocBefore(before: ReadonlyMap<string, Record<string, unknown>>, harnessId: string, rel: string): Record<string, unknown> | undefined {
  const own = before.get(gateDocKey(harnessId, rel));
  if (own || PLUGIN_REGISTRIES.includes(rel) || judgedIn(before).has(harnessId)) return own;
  for (const [key, doc] of before) if (key.slice(key.indexOf("\u0000") + 1) === rel) return doc;
  return undefined;
}

/** Keys the mirror owns in a JSON file, as (key path, object path). */
function enumerateNamed(doc: Record<string, unknown>, containers: readonly string[], whole: boolean): JsonEntry[] {
  const out: JsonEntry[] = [];
  for (const [k, v] of Object.entries(doc)) {
    if (containers.includes(k) && isPlainObject(v)) {
      for (const name of Object.keys(v)) out.push({ key: `${k}.${name}`, segs: [k, name] });
    } else if (whole) {
      out.push({ key: k, segs: [k] });
    }
  }
  return out;
}

/** Why something is kept that an earlier version copied, or that the account may have added to what it copied ({@link ownGuessed}). */
const UNSURE = "was copied by an earlier version, which did not record what in it is this account's own";

const EDITED = "was edited on this account since the mirror wrote it";

/** A merged entry as it is compared: a plugin registry's without the times Claude refreshes it at. */
const comparable = (rel: string, value: unknown): unknown => (PLUGIN_REGISTRIES.includes(rel) ? withoutClockFields(value) : value);

/** The `valueHash` a row has for `value`: of a Codex key or table, of its text. */
const entryHash = (rel: string, value: unknown): string => (rel === "config.toml" ? sha256(String(value)) : hashValue(comparable(rel, value)));

/** The same install records are one value in any order. */
const inOrder = (rel: string, value: unknown): unknown =>
  rel === INSTALLED_FILE && Array.isArray(value) ? value.map((record) => [installIdentity(record), record] as const).sort(([a], [b]) => (a < b ? -1 : 1)) : value;

const sameEntry = (rel: string, a: unknown, b: unknown): boolean =>
  canonicalJson(inOrder(rel, comparable(rel, a))) === canonicalJson(inOrder(rel, comparable(rel, b)));

/** Whether `hash` is of `value`. Rows hold a registry entry without its times; an older row may have them. */
const isHashOf = (rel: string, value: unknown, hash: string): boolean => hash === entryHash(rel, value) || hash === hashValue(value);

/** Whether `value` is what the mirror last wrote, by the record of its key. */
const rowHolds = (rel: string, row: MirrorProvenanceRow, value: unknown): boolean => row.valueHash !== null && isHashOf(rel, value, row.valueHash);

// ---- whose each part is ----------------------------------------------------

type Found = { found: boolean; value?: unknown };

/**
 * Whether an entry is merged part by part: what only the backup has in it survives. Any other is replaced whole, and is one part.
 */
function inParts(rel: string, key: string): boolean {
  if (rel === "settings.json") return !SETTINGS_NAMED_CONTAINERS.some((c) => key.startsWith(`${c}.`)) && !FULL_MODE_REPLACED_SETTINGS_KEYS.includes(key);
  return rel === INSTALLED_FILE ? key.startsWith("plugins.") : rel === MARKETPLACES_FILE;
}

/**
 * The members of an entry that mean nothing apart (an address, and the folder its content is in), so they are one part
 * ({@link CORE}), and the one Claude needs: it refuses a whole settings file over a status line without its command, so an entry
 * without that one is never written ({@link stands}).
 */
interface Core {
  needs: string;
  fields: readonly string[];
}

const COMMAND_CORE: Core = { needs: "command", fields: ["type", "command"] };
const SETTINGS_CORES: Readonly<Record<string, Core>> = {
  statusLine: COMMAND_CORE,
  subagentStatusLine: COMMAND_CORE,
  fileSuggestion: COMMAND_CORE,
  spinnerVerbs: { needs: "verbs", fields: ["mode", "verbs"] },
  policyHelper: { needs: "path", fields: ["path"] },
  modelPicker: { needs: "options", fields: ["options"] },
};

/** The fields of a plugin registry entry that Claude rewrites by itself, at an update check or a refresh. */
const REGISTRY_CLOCK_FIELDS: ReadonlySet<string> = new Set(["installedAt", "lastUpdated"]);

const MARKETPLACE_CORE: Core = { needs: "source", fields: ["source", "installLocation", ...REGISTRY_CLOCK_FIELDS] };

const coreOf = (rel: string, key: string): Core | undefined =>
  rel === MARKETPLACES_FILE ? MARKETPLACE_CORE : rel === "settings.json" && ownProp(SETTINGS_CORES, key) ? SETTINGS_CORES[key] : undefined;

/** The name of the part that {@link Core.fields} are together. No member of a settings file is called so. */
const CORE = "\u0000core";

/** The members of `value` that are its {@link Core}. */
const coreIn = (rel: string, key: string, value: unknown): unknown =>
  isPlainObject(value) ? Object.fromEntries(Object.entries(value).filter(([name]) => coreOf(rel, key)?.fields.includes(name))) : value;

/** Members inside an entry that Claude also refuses in pieces: each is one part. */
const isWholeMember = (at: readonly string[]): boolean =>
  (at.length === 2 && at[0] === "sandbox" && at[1] === "ripgrep") || (at.length === 3 && at[0] === "modelPricing" && at[1] === "overrides");

/** Whether `value` can stand in the file: it has the member Claude needs of it. */
function stands(rel: string, key: string, value: unknown): boolean {
  const core = coreOf(rel, key);
  return !core || !isPlainObject(value) || ownProp(value, core.needs);
}

/** A merged value as the parts that are told apart. Null `parts`: it is one part itself. */
interface Parts {
  value: unknown;
  parts: ReadonlyMap<string, Parts> | null;
}

/**
 * The parts of an entry's value: the members of an object and their members, down to a value that is no object (a list is one part,
 * since the primary's replaces it). Of a plugin's install records each is one part, named by what it is an install of.
 */
function partsOf(rel: string, key: string, value: unknown): Parts {
  const one = (v: unknown): Parts => ({ value: v, parts: null });
  if (!inParts(rel, key)) return one(value);
  if (rel === INSTALLED_FILE) return Array.isArray(value) ? { value, parts: new Map(value.map((record) => [installIdentity(record), one(record)])) } : one(value);
  const core = coreOf(rel, key);
  const walk = (v: unknown, at: readonly string[]): Parts => {
    if (!isPlainObject(v) || isWholeMember(at)) return one(v);
    const parts = new Map<string, Parts>();
    const together: Record<string, unknown> = {};
    for (const [name, member] of Object.entries(v)) {
      if (at.length === 1 && core?.fields.includes(name)) setOwn(together, name, member);
      else parts.set(name, walk(member, [...at, name]));
    }
    return { value: v, parts: Object.keys(together).length > 0 ? new Map([[CORE, one(together)], ...parts]) : parts };
  };
  return walk(value, [key]);
}

/** `parts` as the kind of value `like` is; undefined for none. */
function fromParts(parts: ReadonlyMap<string, unknown>, like: unknown): unknown {
  if (parts.size === 0) return undefined;
  if (Array.isArray(like)) return [...parts.values()];
  const out: Record<string, unknown> = {};
  for (const [name, value] of parts) {
    if (name === CORE) Object.assign(out, value);
    else setOwn(out, name, value);
  }
  return out;
}

/** `under` as {@link deepMerge} may take it below `over`: a part that `over` has, and that is not merged itself, gives nothing. */
function underneath(rel: string, key: string, over: unknown, under: unknown): unknown {
  const clear = (a: Parts, b: Parts): unknown => {
    if (!a.parts || !b.parts || !isPlainObject(b.value)) return b.value;
    const out: Record<string, unknown> = { ...b.value };
    for (const [name, part] of b.parts) {
      const there = a.parts.get(name);
      if (!there) continue;
      if (name === CORE) {
        // Null, which the primary's replaces, keeps the member's place in the file.
        for (const field of Object.keys(part.value as object)) {
          if (ownProp(there.value as Record<string, unknown>, field)) out[field] = null;
          else delete out[field];
        }
      } else {
        setOwn(out, name, there.parts && part.parts ? clear(there, part) : null);
      }
    }
    return out;
  };
  return clear(partsOf(rel, key, over), partsOf(rel, key, under));
}

/** One entry as the merge makes it of `over` and `under`, whose own parts survive. */
function mergedParts(rel: string, key: string, over: unknown, under: unknown): unknown {
  if (under === undefined || !inParts(rel, key)) return over;
  if (rel === INSTALLED_FILE) return Array.isArray(over) && Array.isArray(under) ? mergeInstallRecords(over, under) : over;
  return deepMerge(over, underneath(rel, key, over, under));
}

/**
 * What the mirror wrote in an entry merged part by part, as hashes. A row has the hash of the whole only, which does not say what
 * the account added since, nor, when an earlier version wrote it, what it had added before: that one took a value that already
 * held an addition for its own writing. So this is what a row is believed by: without it, or with the hash of another value
 * (an earlier version has copied since), whose each part is can only be guessed ({@link ownGuessed}).
 */
type WroteParts = string | { hash: string; parts: Record<string, WroteParts> };

function wrotePartsOf(rel: string, value: Parts): WroteParts {
  const hash = entryHash(rel, value.value);
  if (!value.parts) return hash;
  const parts: Record<string, WroteParts> = {};
  for (const [name, part] of value.parts) setOwn(parts, name, wrotePartsOf(rel, part));
  return { hash, parts };
}

const wroteHash = (wrote: WroteParts): string => (typeof wrote === "string" ? wrote : wrote.hash);

const wrotePart = (wrote: WroteParts, name: string): WroteParts | undefined =>
  typeof wrote !== "string" && ownProp(wrote.parts, name) ? wrote.parts[name] : undefined;

/** The file is agent-writable: anything that is not {@link WroteParts} is nothing. */
function isWroteParts(value: unknown): value is WroteParts {
  return typeof value === "string" || (isPlainObject(value) && typeof value.hash === "string" && isPlainObject(value.parts) && Object.values(value.parts).every(isWroteParts));
}

/** What an account has of its own in an entry. Undefined: nothing. */
interface OwnPart {
  /** What the merge starts from, and what stays when the primary drops the entry. */
  value: unknown;
  /** What is saved: `value`, and what the mirror replaced that the account took out since, which only Restore puts back. */
  original: unknown;
}

const NOTHING: OwnPart = { value: undefined, original: undefined };
const ownAll = (value: unknown): OwnPart => ({ value, original: value });
const onlySaved = (original: unknown): OwnPart => ({ value: undefined, original });

/** What of `original` is not in `left`, part by part: a part that is another value there is not in it. Undefined for nothing. */
function notIn(rel: string, key: string, original: unknown, left: unknown): unknown {
  if (original === undefined || left === undefined) return original;
  const rest = (o: Parts, l: Parts | undefined): unknown => {
    if (!l) return o.value;
    if (!o.parts || !l.parts) return sameEntry(rel, o.value, l.value) ? undefined : o.value;
    const parts = new Map<string, unknown>();
    for (const [name, part] of o.parts) {
      const value = rest(part, l.parts.get(name));
      if (value !== undefined) parts.set(name, value);
    }
    return fromParts(parts, o.value);
  };
  return rest(partsOf(rel, key, original), partsOf(rel, key, left));
}

/** Whether `later` has another value for a part of `original`, or one above or below it. */
function overtakes(rel: string, key: string, later: unknown, original: unknown): boolean {
  if (original === undefined || later === undefined) return false;
  const visit = (o: Parts, l: Parts): boolean => {
    if (!o.parts || !l.parts) return !sameEntry(rel, o.value, l.value);
    return [...o.parts].some(([name, part]) => l.parts!.has(name) && visit(part, l.parts!.get(name)!));
  };
  return visit(partsOf(rel, key, original), partsOf(rel, key, later));
}

/** An {@link OwnPart} from those of each part that `own` or `now` has. */
function ownOfEach(own: Parts | undefined, now: Parts | undefined, of: (name: string, own: Parts | undefined, now: Parts | undefined) => OwnPart): OwnPart {
  const [value, original] = [new Map<string, unknown>(), new Map<string, unknown>()];
  for (const name of new Set([...(now?.parts?.keys() ?? []), ...(own?.parts?.keys() ?? [])])) {
    const part = of(name, own?.parts?.get(name), now?.parts?.get(name));
    if (part.value !== undefined) value.set(name, part.value);
    if (part.original !== undefined) original.set(name, part.original);
  }
  const like = (now ?? own)?.value;
  // An empty object of the account's own is one, too.
  const none = own?.parts?.size === 0 ? own.value : undefined;
  return { value: fromParts(value, like) ?? none, original: fromParts(original, like) ?? none };
}

/**
 * Whose each part is, where the mirror had `wrote`, with `own` saved and the account at `now`. The one rule: a part that is not what
 * the mirror wrote is the account's own; in place of one that is, the saved one is. Of a part the account took out, what was saved
 * stays saved, unless it took out its own.
 */
function ownKnown(rel: string, own: Parts | undefined, wrote: WroteParts | undefined, now: Parts | undefined): OwnPart {
  if (!now) {
    if (!own || (wrote !== undefined && isHashOf(rel, own.value, wroteHash(wrote)))) return NOTHING;
    // What is saved and was not in what the mirror wrote was gone before that: it is still only saved.
    if (own.parts?.size && wrote !== undefined && typeof wrote !== "string") return ownOfEach(own, undefined, (name, o) => ownKnown(rel, o, wrotePart(wrote, name), undefined));
    return onlySaved(own.value);
  }
  if (wrote === undefined) return own?.parts && now.parts ? ownOfEach(own, now, (name, o, n) => ownKnown(rel, o, undefined, n)) : ownAll(now.value);
  // Part by part also where all of it is what the mirror wrote: a part that is only saved was not in that.
  if (!(own?.parts && now.parts) && isHashOf(rel, now.value, wroteHash(wrote))) return own ? ownAll(own.value) : NOTHING;
  if (!now.parts || typeof wrote === "string") return ownKnown(rel, own, undefined, now);
  const parts = ownOfEach(own?.parts ? own : undefined, now, (name, o, n) => ownKnown(rel, o, wrotePart(wrote, name), n));
  // A text of the account's own stays saved under the mirror's object until the account has something of its own in there.
  return own && !own.parts && parts.original === undefined ? ownAll(own.value) : parts;
}

/** What {@link ownGuessed} could not tell: `kept` as the account's own, and `over` another value that is saved, which may be it instead. */
type Guess = "kept" | "over";

/**
 * {@link ownKnown} where nothing says what the mirror wrote ({@link WroteParts}): a row of an earlier version. A part the primary
 * has (`theirs`) is the mirror's. One it does not have is the account's when it differs from the saved original, and so is its being
 * gone. `holds`: the value is the one that version left, so a part which must be its writing (`core`: an address, the one install the
 * row was written for) is, also where the primary has another by now.
 */
function ownGuessed(
  rel: string, theirs: Parts | undefined, own: Parts | undefined, now: Parts | undefined, holds: boolean, core: boolean, guess: (what: Guess) => void,
): OwnPart {
  if (!now) {
    if (!own || !theirs) return NOTHING;
    return own.parts?.size && theirs.parts
      ? ownOfEach(own, undefined, (name, o) => ownGuessed(rel, theirs.parts?.get(name), o, undefined, holds, core, guess))
      : onlySaved(own.value);
  }
  const before = own ? ownAll(own.value) : NOTHING;
  if (own && sameEntry(rel, now.value, own.value)) return before;
  if (theirs && sameEntry(rel, now.value, theirs.value) && !(now.parts && own?.parts)) return before;
  if (now.parts?.size) {
    const single = rel === INSTALLED_FILE && now.parts.size === 1;
    // A saved part that is not there is gone with the whole where the primary has another kind of value: the mirror replaced it.
    const theirsOf = (name: string, n: Parts | undefined) => (n || theirs?.parts ? theirs?.parts?.get(name) : theirs);
    return ownOfEach(own?.parts ? own : undefined, now, (name, o, n) => ownGuessed(rel, theirsOf(name, n), o, n, holds, core || single || name === CORE, guess));
  }
  if (holds && (core || (theirs && (own || rel === INSTALLED_FILE)))) return before;
  guess(own && !theirs ? "over" : "kept");
  return ownAll(now.value);
}

/** The records and saved originals of one account's merged files, as a mirror run or a Restore works on them. */
interface KeyRecords {
  harnessId: string;
  rows: Map<string, MirrorProvenanceRow>;
  /** The store of saved originals of each merged file looked at, with what the module keeps beside them. */
  saved: Map<string, Record<string, unknown>>;
}

/** The saved originals of `rel`, read once. Throws when they cannot be read: that file is then left alone. */
async function savedIn(at: KeyRecords, rel: string): Promise<Record<string, unknown>> {
  const known = at.saved.get(rel);
  if (known) return known;
  const read = await readKeyBackups(at.harnessId, rel);
  at.saved.set(rel, read);
  return read;
}

/** What is known of the parts of `row`'s value, see {@link WroteParts}. */
function wroteFor(store: Readonly<Record<string, unknown>>, row: MirrorProvenanceRow): WroteParts | undefined {
  const all = ownProp(store, WROTE_KEY) ? store[WROTE_KEY] : undefined;
  const parts = isPlainObject(all) && ownProp(all, row.key) ? all[row.key] : undefined;
  return isWroteParts(parts) && wroteHash(parts) === row.valueHash ? parts : undefined;
}

interface Owned extends OwnPart {
  /** The record says something about the value the account holds: which parts of it the mirror wrote, or that the mirror took it out. */
  live: boolean;
  /** What is saved now; undefined for nothing. */
  saved: unknown;
  /** `original` is not what is saved now. */
  changed: boolean;
  /** The account has set another value where the saved one was, so that one is kept no more. The answer says so. */
  overtaken: boolean;
  /** An original is on record and not in the store. */
  unreadable: boolean;
  guess?: Guess;
  /** What the mirror wrote there; undefined for nothing, null where it is not known. */
  wrote: WroteParts | null | undefined;
}

/**
 * What the account has of its own in one entry of a merged file, of any kind. `theirs` is the primary's value of it, undefined for
 * none. The gate, the preview, the copy and Restore all ask here. A record that ownership ended for still knows which parts the
 * mirror wrote. One for Restore only says nothing of what the account holds, and one of an entry the mirror took out only counts
 * while it is gone: any other value is the account's own, and what is saved under the record and not in it stays saved.
 */
async function ownIn(at: KeyRecords, rel: string, key: string, theirs: unknown, now: Found): Promise<Owned> {
  const row = isReservedKey(key) ? undefined : at.rows.get(rowId(rel, key));
  const store = row ? await savedIn(at, rel) : {};
  // A Codex original is text; the store is agent-writable.
  const saved = row?.preexisted && ownProp(store, key) && (rel !== "config.toml" || typeof store[key] === "string") ? store[key] : undefined;
  const takenOut = row !== undefined && isTakenOut(row);
  const live = row !== undefined && (takenOut ? !now.found : !isRestoreOnly(row));
  const [ownOf, nowOf] = [saved === undefined ? undefined : partsOf(rel, key, saved), now.found ? partsOf(rel, key, now.value) : undefined];
  let wrote: Owned["wrote"];
  let guess: Guess | undefined;
  let own: OwnPart;
  if (live && takenOut) {
    own = ownAll(saved);
  } else {
    // A value that is one part is told by the row alone.
    wrote = live ? wroteFor(store, row) ?? (nowOf?.parts?.size ? null : row.valueHash ?? "") : undefined;
    own = wrote === null
      ? ownGuessed(rel, theirs === undefined ? undefined : partsOf(rel, key, theirs), ownOf, nowOf, rowHolds(rel, row!, now.value), false,
        (what) => { if (guess !== "over") guess = what; })
      : ownKnown(rel, ownOf, wrote, nowOf);
  }
  const unreadable = row?.preexisted === true && saved === undefined;
  const changed = saved === undefined || own.original === undefined ? saved !== own.original : !sameEntry(rel, own.original, saved);
  const overtaken = changed && guess !== "over" && overtakes(rel, key, own.original, saved);
  return { value: own.value, original: changed ? own.original : saved, live, saved, changed, overtaken, unreadable, wrote, ...(guess ? { guess } : {}) };
}

/** {@link ownIn} for a merge, where a plugin whose files are gone does not come back (`filesGone`: something was held back so). */
async function ownHere(ctx: MirrorCtx, rel: string, key: string, theirs: unknown, now: Found): Promise<Owned & { filesGone: boolean; end(left: unknown, untouched?: boolean): KeyEnd }> {
  const own = await ownIn(ctx, rel, key, theirs, now);
  const value = own.value === undefined ? undefined : returnable(ctx, rel, key, own.value, now);
  const filesGone = own.value !== undefined && (value === undefined || !sameEntry(rel, value, own.value));
  return { ...own, value, filesGone, end: (left, untouched) => endOf(rel, key, filesGone ? { ...own, original: notIn(rel, key, own.original, own.value) } : own, left, untouched) };
}

/**
 * How the record of an entry ends that the mirror writes no more. The account holds `left` of it, as its own; with `left` the
 * mirror's value as it is (`untouched`), what the mirror wrote in it is known on. The one place where a saved original is let go:
 * of {@link Owned.original}, which has every part that is saved or was replaced by the account itself, only what `left` has the
 * very value of. Where either of two values may be the account's own, the one saved stays so.
 */
function endOf(rel: string, key: string, own: Owned, left: unknown, untouched = false): KeyEnd {
  const end = { overtaken: own.overtaken };
  if (untouched) return { ...end, as: "un-owned", original: own.guess === "over" ? own.saved : own.original };
  const rest = own.guess === "over" ? own.saved : notIn(rel, key, own.original, left);
  return rest === undefined ? { ...end, as: "gone" } : { ...end, as: "restore-only", original: rest };
}

/** {@link endOf} for an entry the mirror takes out of the file with all that is the account's own in it. */
const takenOutEnd = (own: Owned): KeyEnd => ({
  overtaken: own.overtaken, ...(own.original === undefined ? { as: "gone" } : { as: "taken-out", original: own.original }),
});

/**
 * The account's own parts of an entry that the merge puts the primary's over: each one it has now that is another value in `next`
 * (`lost`), or that the primary sets to the same value the account had set itself. By their paths, which an undo gives back.
 */
function coveredParts(rel: string, key: string, own: Owned, now: unknown, next: unknown, theirs: unknown): { parts: string[][]; lost: boolean } {
  const parts: string[][] = [];
  let lost = false;
  const visit = (mine: Parts, there: Parts | undefined, after: Parts | undefined, their: Parts | undefined, wrote: Owned["wrote"], at: string[]): void => {
    if (!there) return;
    if (mine.parts && there.parts && (mine.parts.size > 0 || after?.parts)) {
      for (const [name, part] of mine.parts) {
        const before = wrote === null || wrote === undefined ? wrote : wrotePart(wrote, name);
        visit(part, there.parts.get(name), after?.parts?.get(name), their?.parts?.get(name), before, [...at, name]);
      }
      return;
    }
    if (!sameEntry(rel, mine.value, there.value)) return;
    const stays = after !== undefined && sameEntry(rel, after.value, mine.value);
    const written = wrote === null || (wrote !== undefined && isHashOf(rel, there.value, wroteHash(wrote)));
    if (stays && (!their || written)) return;
    if (!stays) lost = true;
    parts.push(at);
  };
  const of = (value: unknown) => (value === undefined ? undefined : partsOf(rel, key, value));
  if (own.value !== undefined) visit(of(own.value)!, of(now), of(next), of(theirs), own.wrote, []);
  return { parts, lost };
}

/** The parts of `value` at `paths` ({@link coveredParts}); undefined for none. */
function partsAt(value: Parts, paths: readonly (readonly string[])[]): unknown {
  if (paths.some((p) => p.length === 0)) return value.value;
  const left = new Map<string, unknown>();
  for (const [name, part] of value.parts ?? []) {
    const under = paths.filter((p) => p[0] === name).map((p) => p.slice(1));
    const picked = under.length > 0 ? partsAt(part, under) : undefined;
    if (picked !== undefined) left.set(name, picked);
  }
  return fromParts(left, value.value);
}

/**
 * What the mirror wrote of a value where it is either `was` or, when a copy got that far, `next`: the one a part has the value of.
 * A part with neither is the account's own by both.
 */
function wroteEither(rel: string, now: Parts | undefined, next: WroteParts, was: WroteParts | undefined): WroteParts {
  // All of it is what the copy was to write, and what is known of that is exact: `was`, when this has settled before, is of two copies.
  if (!now || was === undefined || isHashOf(rel, now.value, wroteHash(next))) return next;
  if (isHashOf(rel, now.value, wroteHash(was))) return was;
  if (!now.parts || typeof was === "string") return next;
  if (typeof next === "string") return was;
  const parts: Record<string, WroteParts> = {};
  for (const name of new Set([...Object.keys(next.parts), ...Object.keys(was.parts)])) {
    const [after, before] = [wrotePart(next, name), wrotePart(was, name)];
    setOwn(parts, name, after === undefined ? before! : wroteEither(rel, now.parts.get(name), after, before));
  }
  return { hash: next.hash, parts };
}

/** `wrote` without the parts that the account does not have now: after a run that was cut short nobody can say who took those out. */
function wroteThere(wrote: WroteParts, now: Parts): WroteParts {
  if (typeof wrote === "string" || !now.parts) return wrote;
  const parts: Record<string, WroteParts> = {};
  for (const [name, part] of now.parts) {
    const of = wrotePart(wrote, name);
    if (of !== undefined) setOwn(parts, name, wroteThere(of, part));
  }
  return { hash: wrote.hash, parts };
}

/**
 * What a copy cut short between the saved originals and its records left: {@link ABOUT_KEY} names what it was about to write. It is
 * not known whether the file was written, and the account may have changed it since, so this is told part by part
 * ({@link wroteEither}), and every original it saved gets its record.
 */
async function settleRecords(at: KeyRecords, rel: string, currentOf: (key: string) => Found, write: ((row: MirrorProvenanceRow) => Promise<void>) | null): Promise<void> {
  const store = await savedIn(at, rel);
  const about = ownProp(store, ABOUT_KEY) ? store[ABOUT_KEY] : undefined;
  if (about === undefined) return;
  const { [ABOUT_KEY]: _, ...next } = store;
  const wrote: Record<string, unknown> = isPlainObject(next[WROTE_KEY]) ? { ...next[WROTE_KEY] } : {};
  for (const [key, entry] of Object.entries(isPlainObject(about) ? about : {})) {
    if (!isPlainObject(entry) || isReservedKey(key)) continue;
    const now = currentOf(key);
    const takenOut = entry.wrote === null;
    if (!takenOut && !isWroteParts(entry.wrote)) continue;
    const before = at.rows.get(rowId(rel, key));
    const recorded = before && !isRestoreOnly(before) && !isTakenOut(before) ? before : undefined;
    // A record that an earlier try at this wrote, without getting to the store: what the mirror had written before is still in there.
    const all = store[WROTE_KEY];
    const had = isPlainObject(all) && ownProp(all, key) ? all[key] : undefined;
    const tried = recorded && !takenOut && recorded.valueHash === wroteHash(entry.wrote as WroteParts) && isWroteParts(had) ? had : undefined;
    const exact = recorded && (tried ?? wroteFor(store, recorded));
    const was = exact ?? recorded?.valueHash ?? undefined;
    // Of an entry that had been taken out and is not there, nobody can say that the copy wrote it: what is saved still waits for one.
    const waits = takenOut || (before !== undefined && isTakenOut(before));
    const nowOf = now.found ? partsOf(rel, key, now.value) : undefined;
    const told = waits && !now.found ? undefined : takenOut ? was : wroteEither(rel, nowOf, entry.wrote as WroteParts, was);
    const known = told !== undefined && nowOf ? wroteThere(told, nowOf) : told;
    const preexisted = entry.own === true && ownProp(next, key);
    const row: MirrorProvenanceRow = {
      harnessId: at.harnessId, stackId: before?.stackId ?? null, scope: "key", path: rel, key,
      valueHash: known === undefined ? null : wroteHash(known), srcMtimeMs: null, srcSize: null,
      preexisted, backupRef: preexisted ? keyBackupRef(at.harnessId, rel) : null, updatedAt: Date.now(),
    };
    if (write) await write(row);
    at.rows.set(rowId(rel, key), row);
    // The hash of a record alone says nothing of the parts; what the note says does.
    if (known !== undefined && inParts(rel, key) && (known === entry.wrote || known !== was || exact)) setOwn(wrote, key, known);
  }
  if (Object.keys(wrote).length > 0) next[WROTE_KEY] = wrote;
  if (write) await writeKeyBackups(at.harnessId, rel, next);
  at.saved.set(rel, next);
}

/** {@link settleRecords} before a merge; a dry run decides on the same records. */
async function settleMerge(ctx: MirrorCtx, rel: string, currentOf: (key: string) => Found): Promise<void> {
  await settleRecords(ctx, rel, currentOf, ctx.dry ? null : async (row) => {
    if (!(await accountAlive(ctx))) throw new Error("account deleted");
    await mirrorProvenance.upsert({ ...row, stackId: ctx.stackId });
  });
}

/**
 * The merge itself, shared by every JSON file: compute the merged document and the key operations, then hand them to
 * {@link commitMerged}. Every entry, whatever its kind, starts from what is the backup's own in it ({@link ownHere}) with the
 * primary's over it, so a part the primary dropped goes, and the backup's own of it comes back. An entry the primary no longer has
 * (plan D8) keeps what is the backup's own and loses the rest.
 *
 * What is the backup's own is saved as the original also when the merge changes nothing: the next one would otherwise take what
 * the account added for the mirror's.
 */
async function mergeJsonDoc(ctx: MirrorCtx, m: JsonMerge): Promise<void> {
  const { rel, texts } = m;
  await settleMerge(ctx, rel, (key) => getEntry(m.backup, entryForKey(rel, key, m.backup)));
  const unfit = new Set<string>();
  for (const entry of m.enumerate(m.filtered)) {
    const reserved = isReservedKey(entry.key);
    if (!reserved && stands(rel, entry.key, getEntry(m.filtered, entry).value)) continue;
    const why = reserved ? "Agetor uses that name itself" : `it has no ${coreOf(rel, entry.key)!.needs} on the primary`;
    miss(ctx, leftOutKey(rel, entry.key), `${rel}: ${entry.key} was not copied, because ${why}`);
    if (!getEntry(m.backup, entry).found) ctx.fates.set(leftOutKey(rel, entry.key), "absent");
    deleteEntry(m.filtered, entry);
    unfit.add(entry.key);
  }
  const leaves = (key: string) => unfit.has(key) || m.leaves?.(key) === true;
  const owned = m.enumerate(m.filtered);
  const ownedKeys = new Set(owned.map((e) => e.key));
  const ownOf = new Map<string, Awaited<ReturnType<typeof ownHere>>>();
  let base = m.backup;
  for (const entry of owned) {
    await tick(ctx);
    const now = getEntry(m.backup, entry);
    const theirs = getEntry(m.filtered, entry).value;
    const own = await ownHere(ctx, rel, entry.key, theirs, now);
    ownOf.set(entry.key, own);
    if (!inParts(rel, entry.key) || (!now.found && own.value === undefined)) continue;
    if (base === m.backup) base = cloneJson(m.backup);
    const nothing = Array.isArray(now.value) ? [] : isPlainObject(now.value) ? {} : now.value;
    setEntry(base, entry, own.value === undefined ? nothing : rel === INSTALLED_FILE ? own.value : underneath(rel, entry.key, theirs, own.value));
  }
  const merged = cloneJson(m.mergeDoc(m.filtered, base));
  const upserts: KeyUpsert[] = [];
  /** What becomes of the record of each key the mirror no longer writes. */
  const ends = new Map<string, KeyEnd>();
  /** Keys the document loses, or gets another value of, without being written by the primary. */
  const changes = new Map<string, "remove" | "update">();
  const fates = new Map<string, MirrorFate>();
  /** Keys the primary dropped, of which the backup has its own part as it had it all along. */
  const stayed = new Set<string>();
  const beforeOf = (entry: JsonEntry) => (ctx.gate ? { before: getEntry(m.before ?? m.raw, entry) } : {});
  for (const entry of owned) {
    await tick(ctx);
    const { key } = entry;
    const made = getEntry(merged, entry);
    if (!made.found) continue;
    const old = getEntry(m.backup, entry);
    const own = ownOf.get(key)!;
    const asked = await askedBack(ctx, rel, key, old);
    let next = made.value;
    if (asked) fates.set(key, asked.value === undefined ? "files-gone" : "given-back");
    if (asked && asked.value !== undefined) {
      // Only what that change replaced goes back; the primary's other parts stay beside it, and are still the mirror's.
      next = mergedParts(rel, key, asked.value, next);
      setEntry(merged, entry, next);
      if (sameEntry(rel, next, asked.saved)) {
        ends.set(key, own.end(next));
        changes.set(key, "update");
        continue;
      }
    } else if (own.value !== undefined && !holdsEntry(rel, old.value, own.value) && holdsEntry(rel, next, own.value)) {
      fates.set(key, "given-back");
    }
    const covered = coveredParts(rel, key, own, old.value, next, getEntry(m.filtered, entry).value);
    const equal = old.found && canonicalJson(old.value) === canonicalJson(next);
    if (ctx.keepOwn && old.found && (covered.lost || covered.parts.some((p) => equal || p.length === 0))) {
      // Design B: a change of the extensions manager never replaces what the account has of its own here, nor takes a value of its
      // own for the mirror's because it is the same (whole, or in parts of an entry that is right already): nothing of it is saved or recorded, so nothing of the stack's can come
      // back later as the account's own. Only the stack's Save and a swap replace it.
      if (covered.lost) {
        setEntry(merged, entry, old.value);
        fates.delete(key);
        // Of a value an earlier version recorded whole, what is the account's own is a guess: it stays, and is not called its own.
        if (own.guess) fates.set(key, "unsure");
        miss(ctx, leftOutKey(rel, key), own.guess
          ? `${rel}: ${key} ${UNSURE} — a change made through the extensions manager leaves it as it is; the stack's Save replaces it`
          : `${rel}: ${key} is this account's own — a change made through the extensions manager leaves it as it is; the stack's Save replaces it`);
      }
      continue;
    }
    const row = getRow(ctx, rel, key);
    const nextOf = partsOf(rel, key, next);
    const wrote = inParts(rel, key) ? wrotePartsOf(rel, nextOf) : undefined;
    const right = row !== undefined && !isUnownedRow(row) && rowHolds(rel, row, next) && (!nextOf.parts || (typeof own.wrote === "object" && own.wrote !== null));
    if (equal && right && !own.changed) continue;
    if (own.guess === "over") {
      warn(ctx, `${rel}: ${key} ${UNSURE}: what this account has now is kept as its own, in place of what was saved`);
    }
    if (own.unreadable && own.original !== undefined) {
      warn(ctx, `${rel}: ${key}: what was saved of this account's own before is gone; what it has of its own now is saved`);
    }
    upserts.push({
      key, valueHash: entryHash(rel, next), hasOld: old.found, own, next, covered,
      ...(equal ? { unchanged: true } : {}), ...(wrote === undefined ? {} : { wrote }), ...beforeOf(entry),
    });
  }
  const backupIndex = new Map(m.enumerate(m.backup).map((e) => [e.key, e] as const));
  const rawKeys = new Set(m.enumerate(m.raw).map((e) => e.key));
  if (ctx.propagate) {
    const keep = (key: string, why: string) => {
      ctx.plan.kept.push(`${rel}:${key}`);
      miss(ctx, leftOutKey(rel, key), `${rel}: ${key} ${why} — kept, no longer mirrored`);
    };
    for (const row of inTurn(ctx.rows.values())) {
      if (row.path !== rel || row.scope !== "key" || isReservedKey(row.key) || isRestoreOnly(row) || ownedKeys.has(row.key) || leaves(row.key)) continue;
      await tick(ctx);
      const { key } = row;
      const takenOut = isTakenOut(row);
      const unowned = isUnownedRow(row);
      const entry = backupIndex.get(key) ?? entryForKey(rel, key, merged);
      const now = getEntry(m.backup, entry);
      const own = await ownHere(ctx, rel, key, undefined, now);
      const clear = () => {
        if (!getEntry(merged, entry).found) return;
        deleteEntry(merged, entry);
        changes.set(key, "remove");
      };
      if (m.excluded(key) || rawKeys.has(key)) {
        // What the mirror wrote stays as it is, and known for that, until none of it is left.
        const untouched = now.found && !(own.value !== undefined && sameEntry(rel, own.value, now.value));
        if (!takenOut && !(unowned && untouched && !own.changed)) ends.set(key, own.end(now.value, untouched));
        continue;
      }
      // What the mirror took out because the primary said the opposite goes back once nothing says that any more; what it took out
      // because it could not stand, only with the primary's next one or by Restore.
      if (takenOut && ((!now.found && inParts(rel, key)) || switchedTheOtherWay(merged, entry))) continue;
      if (!own.live || (!now.found && !takenOut)) {
        ends.set(key, own.end(now.value));
        continue;
      }
      if (saysHowToRead(rel, key, merged)) {
        ends.set(key, own.end(now.value));
        continue;
      }
      if (rel === MARKETPLACES_FILE && now.found && !(own.value !== undefined && stands(rel, key, own.value))) {
        const why = await marketplaceStays(ctx, key);
        if (why === "unknown") {
          miss(ctx, leftOutKey(rel, key), `${rel}: ${key} stays for now, because ${INSTALLED_FILE} of this account could not be read`);
          continue;
        }
        if (why === "needed") {
          const left = mergedParts(rel, key, own.value ?? {}, coreIn(rel, key, now.value));
          if (!sameEntry(rel, now.value, left)) {
            setEntry(merged, entry, left);
            changes.set(key, "update");
          }
          ends.set(key, own.end(left));
          keep(key, "is where a plugin comes from that this account has of its own");
          continue;
        }
      }
      if (own.value !== undefined && stands(rel, key, own.value)) {
        const there = now.found && holdsEntry(rel, now.value, own.value);
        if (!(now.found && sameEntry(rel, now.value, own.value))) {
          setEntry(merged, entry, own.value);
          changes.set(key, "update");
        }
        if (!own.changed && !own.guess) {
          if (there) stayed.add(key);
          else fates.set(key, "given-back");
        } else if (!unowned) {
          keep(key, own.guess ? UNSURE : EDITED);
        }
        ends.set(key, own.end(own.value));
        continue;
      }
      if (own.value !== undefined) {
        // What is left of it Claude would refuse, with everything else in the file.
        clear();
        ends.set(key, takenOutEnd(own));
        fates.set(key, "saved");
        warn(ctx, `${rel}: ${key} went with the primary's, because what this account had added to it means nothing without a ${coreOf(rel, key)!.needs}; it is saved, and comes back with the next one`);
        continue;
      }
      clear();
      if (own.unreadable || own.filesGone) fates.set(key, own.unreadable ? "unreadable" : "files-gone");
      ends.set(key, own.end(undefined));
    }
  }
  for (const entry of m.contradicted?.(merged) ?? []) {
    const { key } = entry;
    const now = getEntry(m.backup, entry);
    const own = await ownIn(ctx, rel, key, undefined, now);
    if (ctx.keepOwn && now.found && own.value !== undefined && entry.member !== undefined) {
      // Design B: the account's own switch stays, and the primary's opposite one is not written beside it (Claude would read both).
      const [, projectPath, list] = entry.segs;
      const otherList = oppositeToggleList(list!);
      const other: JsonEntry = { key: `projects.${projectPath!}.${otherList}.${entry.member}`, segs: ["projects", projectPath!, otherList], member: entry.member };
      if (!getEntry(m.backup, other).found) {
        deleteEntry(merged, other);
        // A list the account did not have, emptied by that, is not left behind as an empty one (R6-N1).
        const list = getAt(merged, other.segs).value;
        if (!getAt(m.backup, other.segs).found && Array.isArray(list) && list.length === 0) deleteAt(merged, other.segs);
      }
      const at = upserts.findIndex((u) => u.key === other.key);
      if (at >= 0) upserts.splice(at, 1);
      fates.delete(other.key);
      // Named by the account's own switch, which it keeps: the primary's opposite one is what it did not get.
      fates.set(key, "own");
      ctx.insteadOf.set(leftOutKey(rel, key), leftOutKey(rel, other.key));
      miss(ctx, leftOutKey(rel, key), `${rel}: ${other.key} was not copied — this account switched that server the other way itself (${key}), and a change made through the extensions manager leaves that as it is; the stack's Save replaces it`);
      continue;
    }
    ends.set(key, takenOutEnd(own));
    changes.set(key, "remove");
    fates.delete(key);
    stayed.delete(key);
    deleteEntry(merged, entry);
    // The account's own entry, taken out because the primary says the opposite under another key (a server switched off there
    // that this account has switched on): replaced as surely as an upsert replaces a value.
    if (ctx.gate && now.found && own.value !== undefined) {
      const before = getEntry(m.before ?? m.raw, entry);
      ctx.gate.found.push({ harnessId: ctx.harnessId, label: ctx.plan.label, file: rel, key, own: own.value, next: null, before: before.found ? { value: before.value } : null });
    }
  }
  if (ctx.gate && m.before) {
    // A key the change takes away from the primary, which this backup keeps: a backup-only entry survives the copy. One that got
    // its own value back kept nothing.
    for (const entry of m.enumerate(m.before)) {
      if (rawKeys.has(entry.key) || leaves(entry.key) || fates.has(entry.key) || stayed.has(entry.key)) continue;
      const loc = backupIndex.get(entry.key);
      const there = loc ? getEntry(merged, loc) : { found: false as const };
      if (!there.found) continue;
      const was = getEntry(m.before, entry);
      const row = getRow(ctx, rel, entry.key);
      const stacks = row !== undefined && ends.get(entry.key)?.as !== "gone" && rowHolds(rel, row, there.value);
      ctx.gate.kept.push({
        harnessId: ctx.harnessId, label: ctx.plan.label, file: rel, key: entry.key,
        own: there.value, next: null, before: was.found ? { value: was.value } : null,
        ...(stacks ? { stacks: { restorable: row.preexisted && row.backupRef !== null } } : {}),
      });
    }
  }
  await commitMerged(ctx, {
    rel,
    toBase: texts.toBase,
    toPath: texts.toPath,
    // A merge that changes nothing writes nothing: Claude writes these files
    // without a trailing newline, so comparing re-serialized text rewrote
    // `.claude.json` on every run (and showed it as an update in every
    // preview), and each rewrite is a window in which a live CLI's own write
    // can be lost. When a write is needed it keeps the file's own layout.
    text: texts.backupText !== null && canonicalJson(merged) === canonicalJson(m.backup)
      ? texts.backupText
      : renderJsonLike(merged, texts.backupText),
    backupText: texts.backupText,
    upserts,
    ends,
    changes,
  });
  ctx.mergedDocs.set(rel, merged);
  for (const [key, fate] of fates) ctx.fates.set(leftOutKey(rel, key), fate);
}

/**
 * The record of an entry the mirror took out of the file with something of the account's own saved: the primary says the opposite
 * under another key, or what was left of it could not stand ({@link stands}).
 */
const isTakenOut = (row: MirrorProvenanceRow): boolean => row.scope === "key" && row.preexisted && row.valueHash === null;

/** Whether `key` is the version of the plugin registry's layout: it stays while a record is there that is read by it. */
const saysHowToRead = (rel: string, key: string, doc: Record<string, unknown>): boolean =>
  rel === INSTALLED_FILE && key === "version" && isPlainObject(doc.plugins) && Object.keys(doc.plugins).length > 0;

/** The records of keys in the order they end in: what depends on the other entries of the file last. */
function inTurn(rows: Iterable<MirrorProvenanceRow>): MirrorProvenanceRow[] {
  const last = (row: MirrorProvenanceRow) => isTakenOut(row) || (row.path === INSTALLED_FILE && row.key === "version");
  const all = [...rows];
  return [...all.filter((row) => !last(row)), ...all.filter(last)];
}

interface KeyUpsert {
  key: string;
  valueHash: string;
  /** The backup already has a value for this key. */
  hasOld: boolean;
  /** What is the account's own in it: any JSON value, or block text for TOML. */
  own: Owned;
  /** The value the merge writes. */
  next: unknown;
  /** {@link coveredParts} of `own`. */
  covered: { parts: string[][]; lost: boolean };
  /** {@link MirrorGate} only: the primary's value before the gate's `edit`. */
  before?: Found;
  /** The value is right already: only its record and saved original are not. */
  unchanged?: boolean;
  /** {@link WroteParts} of `next`; absent for a value that is one part. */
  wrote?: WroteParts;
}

/**
 * What becomes of a key's record: `gone`, with nothing saved; `un-owned`, the mirror writes it no more, and what it wrote is
 * still there; `restore-only`, the account holds nothing of that any more ({@link SEEN_WITHOUT}); `taken-out`
 * ({@link isTakenOut}). `original`: what is saved from now on. Made by {@link endOf}.
 */
interface KeyEnd {
  as: "gone" | "un-owned" | "restore-only" | "taken-out";
  original?: unknown;
  /** {@link Owned.overtaken}. */
  overtaken: boolean;
}

interface MergedCommit {
  rel: string;
  toBase: string;
  toPath: string;
  text: string;
  backupText: string | null;
  upserts: KeyUpsert[];
  ends: ReadonlyMap<string, KeyEnd>;
  /** What else the document changes, for the plan. */
  changes: ReadonlyMap<string, "remove" | "update">;
}

/**
 * The effect layer for a merged file: plan entries first (identical for a dry
 * run and a real one), then, unless `ctx.dry`, save the originals, write the
 * file atomically and record provenance. An original that cannot be saved aborts
 * the write (the caller turns the throw into a warning), so it is
 * never overwritten unsaved. The originals go in with what the file is about to
 * hold ({@link ABOUT_KEY}), in one write, so a run cut short after the file is
 * still told from the account's own edits ({@link settleRecords}).
 */
async function commitMerged(ctx: MirrorCtx, c: MergedCommit): Promise<void> {
  const fileChanged = c.backupText !== c.text;
  const replaced: ReplacedOriginal[] = [];
  const saves = new Map<string, unknown>();
  const overtaken = (key: string) =>
    warn(ctx, `${c.rel}: ${key} was changed on this account since the mirror replaced its own: the changed value is its own now, in place of what was saved`);
  for (const { key, own, hasOld, next, covered, unchanged, before } of c.upserts) {
    if (!unchanged) ctx.plan.keys.push({ file: c.rel, key, action: hasOld ? "update" : "add" });
    if (own.changed && own.original !== undefined) {
      saves.set(key, own.original);
      if (!unchanged) ctx.plan.backups.push(`${c.rel}:${key}`);
    }
    if (own.overtaken) overtaken(key);
    if (covered.parts.length > 0) {
      const whole = covered.parts.some((p) => p.length === 0);
      replaced.push({ harnessId: ctx.harnessId, file: c.rel, key, original: hashValue(own.original), ...(whole ? {} : { parts: covered.parts }) });
    }
    if (ctx.gate && covered.lost) {
      ctx.gate.found.push({ harnessId: ctx.harnessId, label: ctx.plan.label, file: c.rel, key, own: own.value, next, before: before?.found ? { value: before.value } : null });
    }
  }
  for (const [key, action] of c.changes) ctx.plan.keys.push({ file: c.rel, key, action });
  const store = await savedIn(ctx, c.rel);
  for (const [key, end] of c.ends) {
    if (end.overtaken) overtaken(key);
    if (end.original === undefined || (ownProp(store, key) && sameEntry(c.rel, store[key], end.original))) continue;
    saves.set(key, end.original);
    ctx.plan.backups.push(`${c.rel}:${key}`);
  }
  if (fileChanged) (c.backupText === null ? ctx.plan.files.add : ctx.plan.files.update).push(c.rel);
  if (ctx.dry) return;

  const alive = async () => {
    if (!(await accountAlive(ctx))) throw new Error("account deleted");
  };
  const saving: Record<string, unknown> = { ...store };
  for (const [key, original] of saves) {
    const whole = fileChanged && c.ends.has(key) && ownProp(store, key);
    setOwn(saving, key, whole ? (c.rel === "config.toml" ? store[key] : mergedParts(c.rel, key, store[key], original)) : original);
  }
  // Also when the file stays as it is: the records are to change, and only the note says so when that fails.
  const about: Record<string, unknown> = {};
  for (const u of c.upserts) setOwn(about, u.key, { wrote: u.wrote ?? u.valueHash, own: u.own.original !== undefined });
  for (const [key, end] of c.ends) if (end.as === "taken-out") setOwn(about, key, { wrote: null, own: true });
  if (Object.keys(about).length > 0) saving[ABOUT_KEY] = about;
  const ref = keyBackupRef(ctx.harnessId, c.rel);
  if (saves.size > 0 || ownProp(saving, ABOUT_KEY)) {
    await alive();
    await writeKeyBackups(ctx.harnessId, c.rel, saving);
    ctx.saved.set(c.rel, saving);
  }
  // Whether the mirror created this file, recorded explicitly (`preexisted` is
  // per key, and "every key was an add" also fits an account's own `{}` or
  // comment-only file). The marker goes in before the write that creates the
  // file; it holds the hash of the text the mirror last wrote, and a file that
  // no longer holds exactly that (the account rewrote it, or deleted it and
  // made its own) is no longer known to be the mirror's creation.
  const marker = createdMarkerOf(ctx, c.rel);
  const markerRow = (text: string) => ({
    scope: "file" as const, path: c.rel, key: CREATED_FILE_KEY, valueHash: sha256(text),
    srcMtimeMs: null, srcSize: null, preexisted: false, backupRef: null,
  });
  let keepMarker = false;
  if (fileChanged && c.backupText === null) {
    await alive();
    await putRow(ctx, markerRow(c.text));
  } else if (marker && c.backupText !== null) {
    if (sha256(c.backupText) === marker.valueHash) keepMarker = true;
    else await dropRow(ctx, c.rel, CREATED_FILE_KEY);
  }
  if (fileChanged) {
    await alive();
    await atomicWriteFile(c.toPath, c.text, { root: c.toBase });
    ctx.copied.push(c.rel);
    if (keepMarker) await putRow(ctx, markerRow(c.text));
  }
  const keyRow = { scope: "key" as const, path: c.rel, srcMtimeMs: null, srcSize: null };
  for (const u of c.upserts) {
    const preexisted = u.own.original !== undefined || u.own.unreadable;
    await putRow(ctx, { ...keyRow, key: u.key, valueHash: u.valueHash, preexisted, backupRef: preexisted ? ref : null });
  }
  for (const [key, end] of c.ends) {
    const row = getRow(ctx, c.rel, key);
    if (end.as === "gone") {
      await mirrorProvenance.remove(ctx.harnessId, c.rel, key);
      ctx.rows.delete(rowId(c.rel, key));
      continue;
    }
    const stamp = end.as === "taken-out" ? null : UNOWNED_STAMP;
    const valueHash = end.as === "taken-out" ? null : end.as === "restore-only" ? SEEN_WITHOUT : row?.valueHash ?? SEEN_WITHOUT;
    const preexisted = end.original !== undefined;
    await putRow(ctx, { ...keyRow, key, valueHash, srcMtimeMs: stamp, srcSize: stamp, preexisted, backupRef: preexisted ? ref : null });
  }
  // What is saved follows the records: an original, and what the mirror wrote, of a key with none is of no use.
  const wrote: Record<string, unknown> = isPlainObject(saving[WROTE_KEY]) ? { ...saving[WROTE_KEY] } : {};
  for (const u of c.upserts) if (u.wrote !== undefined) setOwn(wrote, u.key, u.wrote);
  const next: Record<string, unknown> = {};
  for (const [key, original] of Object.entries(saving)) if (!isReservedKey(key) && getRow(ctx, c.rel, key)?.preexisted) setOwn(next, key, saves.has(key) ? saves.get(key) : original);
  const kept = Object.entries(wrote).filter(([key, parts]) => isWroteParts(parts) && getRow(ctx, c.rel, key)?.valueHash === wroteHash(parts));
  if (kept.length > 0) next[WROTE_KEY] = Object.fromEntries(kept);
  if (canonicalJson(next) !== canonicalJson(ctx.saved.get(c.rel) ?? store)) {
    await alive();
    await writeKeyBackups(ctx.harnessId, c.rel, next);
    ctx.saved.set(c.rel, next);
  }
  ctx.replaced.push(...replaced);
}

function withoutClockFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutClockFields);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !REGISTRY_CLOCK_FIELDS.has(k)).map(([k, v]) => [k, withoutClockFields(v)]));
}

/**
 * `doc` serialized in the layout of `like` (the file it replaces): the same
 * indentation (detected from the first indented line; none for a one-line
 * file), line endings and trailing newline. A new file gets two-space
 * indentation and a trailing newline.
 */
function renderJsonLike(doc: unknown, like: string | null): string {
  if (like === null) return `${JSON.stringify(doc, null, 2)}\n`;
  const newline = like.includes("\r\n") ? "\r\n" : "\n";
  const body = like.trimEnd();
  let indent = "";
  if (body.includes("\n")) indent = /\n([ \t]+)\S/.exec(body)?.[1] ?? "  ";
  // JSON.stringify escapes every newline inside a string, so each "\n" here
  // is a line break of the layout.
  let out = JSON.stringify(doc, null, indent);
  if (newline !== "\n") out = out.replace(/\n/g, newline);
  return /\n$/.test(like) ? `${out}${newline}` : out;
}

// ---- settings.json ---------------------------------------------------------

/** `settings.json` objects whose entries are owned, replaced and propagated
 *  per name. `extraKnownMarketplaces` is one: deep-merged as a whole key, a
 *  marketplace the primary removed stayed on every backup forever. So is
 *  `skillOverrides` (skill name -> on/off state), for the same reason. */
const SETTINGS_NAMED_CONTAINERS: readonly string[] = [
  "env", "mcpServers", "enabledPlugins", "extraKnownMarketplaces", "skillOverrides",
];

/** Merge Claude's `settings.json`, stripping the primary's provider
 *  credential and provider-selector env keys and login-bearing settings while
 *  keeping a backup's own. `safe` mode drops the primary's hooks, permissions,
 *  status line, helper commands and command-running env vars and preserves
 *  whatever the backup already has; full mode makes the primary's
 *  `hooks`/`permissions` replace the backup's (no array union — an edited hook
 *  would otherwise run twice and a revoked permission survive forever). Every
 *  other array the primary defines replaces the backup's value too, and
 *  `env`, `mcpServers`, `enabledPlugins`, `extraKnownMarketplaces` and
 *  `skillOverrides` entries replace (and are owned, so a primary removal
 *  propagates) per name. */
const settingsEntries = (doc: Record<string, unknown>): JsonEntry[] => enumerateNamed(doc, SETTINGS_NAMED_CONTAINERS, true);

/** The keys of `settings.json`, as the mirror owns and names them (`permissions`, `env.FOO`), whose value `after` changed. */
export function changedSettingsKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return changedMergedKeys("settings.json", before, after);
}

/**
 * The keys of the primary's gated files that changed between two dry runs ({@link MirrorGateDocs}: an earlier run's `seen`, and a
 * later one's), as {@link leftOutKey} names them: what a change made in between touched. A file one of them lacks counts as empty.
 * That a backup joined the stack in between, or left it, is no change of the primary's: one that joined is compared with what the
 * earlier run read for another ({@link gateDocBefore}), its plugin registries not at all, and one that left is skipped.
 */
export function changedGateKeys(before: ReadonlyMap<string, Record<string, unknown>>, after: ReadonlyMap<string, Record<string, unknown>>): string[] {
  const out = new Set<string>();
  const [were, are] = [judgedIn(before), judgedIn(after)];
  for (const docKey of new Set([...before.keys(), ...after.keys()])) {
    const at = docKey.indexOf("\u0000");
    const [harnessId, rel] = [docKey.slice(0, at), docKey.slice(at + 1)];
    if (!are.has(harnessId) || (!were.has(harnessId) && PLUGIN_REGISTRIES.includes(rel))) continue;
    for (const key of changedMergedKeys(rel, gateDocBefore(before, harnessId, rel) ?? {}, after.get(docKey) ?? {})) out.add(leftOutKey(rel, key));
  }
  return [...out];
}

/** {@link changedSettingsKeys} for any merged JSON file (`.claude.json`: `mcpServers.x`, `projects.<p>.disabledMcpServers.x`). */
export function changedMergedKeys(rel: string, before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const enumerate = enumeratorFor(rel);
  if (!enumerate) return [];
  const entries = new Map([...enumerate(before), ...enumerate(after)].map((e) => [e.key, e] as const));
  const valueIn = (doc: Record<string, unknown>, entry: JsonEntry): string | null => {
    const at = getEntry(doc, entry);
    return at.found ? canonicalJson(at.value) : null;
  };
  return [...entries.values()].filter((e) => valueIn(before, e) !== valueIn(after, e)).map((e) => e.key);
}

async function mergeClaudeSettings(ctx: MirrorCtx): Promise<void> {
  const rel = "settings.json";
  const toPath = path.join(ctx.toRoot, rel);
  const texts = await loadMergeTexts(ctx, rel, path.join(ctx.fromRoot, rel), ctx.toRoot, toPath, { dotfile: true, emptyText: "{}" });
  if (!texts) return;
  const read = parseJsonObject(texts.primaryText);
  const backup = parseJsonObject(texts.backupText ?? "{}");
  if (!read) return void miss(ctx, "settings.json", "settings.json: primary file is not a JSON object — left alone");
  if (!backup) return void miss(ctx, "settings.json", "settings.json: backup file is not a JSON object — left alone");
  const { raw, before } = gateDocs(ctx, rel, read);

  await splitWholeKeyRow(ctx, rel, "skillOverrides", raw, backup);

  const safe = ctx.safe;
  const filtered: Record<string, unknown> = { ...raw };
  if (safe) for (const key of SAFE_MODE_EXCLUDED_SETTINGS_KEYS) delete filtered[key];
  // Login-selecting keys never cross accounts. Deleting them from the primary
  // side before the merge leaves the backup's own value intact (when it has
  // one) and leaves the key absent otherwise.
  let strippedSettings = 0;
  for (const key of Object.keys(filtered)) {
    if (!isMirrorNeverImportedSettingsKey(key)) continue;
    delete filtered[key];
    strippedSettings++;
  }
  // Provider login keys are account-scoped: every credential-shaped or
  // provider-selecting env entry stays out, and (safe mode) so does every env
  // var that runs a command. The backup's own value of each survives.
  let stripped = 0;
  let safeSkipped = 0;
  if (isPlainObject(filtered.env)) {
    const env: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(filtered.env)) {
      if (isMirrorNeverImportedEnvEntry(key, value)) {
        stripped++;
        continue;
      }
      if (safe && isCommandRunningEnvKey(key)) {
        safeSkipped++;
        continue;
      }
      setOwn(env, key, value);
    }
    if (Object.keys(env).length > 0) filtered.env = env;
    else delete filtered.env;
  }
  // Marketplace entries whose URL embeds credentials never cross.
  if (isPlainObject(filtered.extraKnownMarketplaces)) {
    const entries: Record<string, unknown> = {};
    let dropped = 0;
    for (const [name, value] of Object.entries(filtered.extraKnownMarketplaces)) {
      if (containsUrlUserinfo(value)) dropped++;
      else setOwn(entries, name, value);
    }
    if (dropped > 0) {
      filtered.extraKnownMarketplaces = entries;
      warn(ctx, `settings.json: did not copy ${dropped} marketplace entr${dropped === 1 ? "y" : "ies"} whose URL carries credentials`);
    }
  }
  if (stripped > 0) {
    warn(
      ctx,
      `settings.json: stripped ${stripped} provider credential or login-selector key${stripped === 1 ? "" : "s"} from the primary`,
    );
  }
  if (safeSkipped > 0) {
    warn(ctx, `settings.json: safe mode did not copy ${safeSkipped} env variable${safeSkipped === 1 ? "" : "s"} that run${safeSkipped === 1 ? "s" : ""} a command`);
  }
  if (strippedSettings > 0) {
    warn(
      ctx,
      `settings.json: kept this account's own login settings; did not copy ${strippedSettings} login key${strippedSettings === 1 ? "" : "s"} from the primary`,
    );
  }
  const withheld = await withholdPlugins(ctx, rel, filtered, backup);
  await mergeJsonDoc(ctx, {
    rel,
    texts,
    raw,
    before,
    filtered,
    backup,
    leaves: (key) => withheld.has(key),
    mergeDoc: (f, b) => {
      const merged = deepMerge(f, b) as Record<string, unknown>;
      for (const container of SETTINGS_NAMED_CONTAINERS) {
        if (isPlainObject(f[container])) setOwn(merged, container, replaceEntries(f[container], b[container]));
      }
      if (!safe) {
        for (const key of FULL_MODE_REPLACED_SETTINGS_KEYS) {
          if (ownProp(f, key)) setOwn(merged, key, f[key]);
        }
      }
      return merged;
    },
    enumerate: settingsEntries,
    excluded: (key) => {
      const top = key.split(".")[0]!;
      if (isMirrorNeverImportedSettingsKey(top)) return true;
      if (safe && SAFE_MODE_EXCLUDED_SETTINGS_KEYS.includes(top)) return true;
      if (key.startsWith("env.")) {
        const name = key.slice(4);
        return isMirrorNeverImportedEnvKey(name) || (safe && isCommandRunningEnvKey(name));
      }
      return false;
    },
  });
}

/**
 * Turn the one row an earlier build recorded for a whole object into a row per
 * name, so that a name the primary has goes on this backup once it goes there.
 * Such a row does not say which names the account added since ({@link WroteParts}):
 * one the primary does not have is the account's, and where the saved original
 * has another value for it, or the account took out one the primary has, that is
 * kept for Restore. Only an unedited object is split; any other row keeps its own rules.
 */
async function splitWholeKeyRow(ctx: MirrorCtx, rel: string, container: string, primary: Record<string, unknown>, backup: Record<string, unknown>): Promise<void> {
  const whole = getRow(ctx, rel, container);
  const current = ownProp(backup, container) ? backup[container] : undefined;
  if (!whole || isUnownedRow(whole) || !isPlainObject(current) || hashValue(current) !== whole.valueHash) return;
  const store = await savedIn(ctx, rel);
  const original = whole.preexisted ? store[container] : {};
  if (!isPlainObject(original)) return;
  const theirs = isPlainObject(primary[container]) ? primary[container] : {};
  const saving = { ...store };
  const rows: MirrorProvenanceRow[] = [];
  for (const name of new Set([...Object.keys(current), ...Object.keys(original)])) {
    const key = `${container}.${name}`;
    const [has, had, copied] = [ownProp(current, name), ownProp(original, name), ownProp(theirs, name)];
    // The account's own, untouched by the mirror: no row, like any other.
    if (has && had && canonicalJson(original[name]) === canonicalJson(current[name])) continue;
    if (has ? !copied && !had : !copied) continue;
    const stamp = has && copied ? null : UNOWNED_STAMP;
    if (had) setOwn(saving, key, original[name]);
    rows.push({
      ...whole, key, valueHash: has && copied ? hashValue(current[name]) : SEEN_WITHOUT,
      srcMtimeMs: stamp, srcSize: stamp, preexisted: had, backupRef: had ? whole.backupRef : null,
    });
  }
  if (!ctx.dry) {
    if (!(await accountAlive(ctx))) return;
    await writeKeyBackups(ctx.harnessId, rel, saving);
  }
  ctx.saved.set(rel, saving);
  for (const row of rows) {
    // A dry run must decide on the same rows a real one would have.
    if (ctx.dry) ctx.rows.set(rowId(rel, row.key), row);
    else await putRow(ctx, row);
  }
  if (!ctx.dry) await mirrorProvenance.remove(ctx.harnessId, rel, container);
  ctx.rows.delete(rowId(rel, container));
}

// ---- .claude.json ----------------------------------------------------------

/** The two lists of server names in a `projects.<path>` entry where Claude
 *  stores a server switched off or on for that repository. A name belongs in
 *  one of them at most. */
const PROJECT_TOGGLE_LISTS = ["disabledMcpServers", "enabledMcpServers"] as const;

/** The other list of the pair. */
function oppositeToggleList(list: string): string {
  return list === PROJECT_TOGGLE_LISTS[0] ? PROJECT_TOGGLE_LISTS[1] : PROJECT_TOGGLE_LISTS[0];
}

/**
 * Merge only the user-level keys of Claude's `.claude.json` blob that carry
 * configuration: `mcpServers`, `enabledPlugins`, and for each project path its
 * `mcpServers` (`claude mcp add` defaults to project scope) and its server
 * on/off lists ({@link PROJECT_TOGGLE_LISTS}). The blob also holds
 * session/project state (trust dialogs, history, allowed tools) and an account
 * id; none of it is copied. Every server entry is replaced whole by
 * name — a union would leave the old and new `args` of a server side by side —
 * and backup-only entries survive. The lists merge name by name, and a name the
 * primary has in one list leaves the backup's other one, whoever put it there:
 * a server both on and off would mean whatever Claude checks first.
 */
async function mergeClaudeJson(ctx: MirrorCtx, primary: Harness, target: Harness): Promise<void> {
  const rel = ".claude.json";
  const fromBase = claudeJsonDirFor(primary);
  const fromPath = path.join(fromBase, rel);
  const toBase = claudeJsonDirFor(target);
  const toPath = path.join(toBase, rel);
  // Compare the DIRECTORIES (already past the protected-folder gate), never the
  // leaf: `realpath` of a planted `.claude.json` symlink would stat inside the
  // folder it points at.
  if (sameConfigRoot(fromBase, toBase)) return;
  if (!isPlainAncestorPathUnder(fromBase, fromPath)) {
    return void miss(ctx, ".claude.json", ".claude.json: symlinked parent directory refused — left alone");
  }
  const texts = await loadMergeTexts(ctx, rel, fromPath, toBase, toPath, { dotfile: true, emptyText: "{}", fromBase });
  if (!texts) return;
  const read = parseJsonObject(texts.primaryText);
  const backup = parseJsonObject(texts.backupText ?? "{}");
  if (!read) return void miss(ctx, ".claude.json", ".claude.json: primary file is not a JSON object — left alone");
  if (!backup) return void miss(ctx, ".claude.json", ".claude.json: backup file is not a JSON object — left alone");
  const { raw, before } = gateDocs(ctx, rel, read);
  const filtered = claudeJsonOwned(raw);
  const withheld = await withholdPlugins(ctx, rel, filtered, backup);
  await mergeJsonDoc(ctx, {
    rel,
    texts,
    raw,
    before,
    filtered,
    backup,
    leaves: (key) => withheld.has(key),
    mergeDoc: (f, b) => {
      const merged: Record<string, unknown> = { ...b };
      for (const container of ["mcpServers", "enabledPlugins"]) {
        if (isPlainObject(f[container])) setOwn(merged, container, replaceEntries(f[container], b[container]));
      }
      if (isPlainObject(f.projects)) {
        const projects: Record<string, unknown> = isPlainObject(b.projects) ? { ...b.projects } : {};
        for (const [projectPath, value] of Object.entries(f.projects)) {
          if (!isPlainObject(value)) continue;
          const existing = ownProp(projects, projectPath) ? projects[projectPath] : undefined;
          const project: Record<string, unknown> = isPlainObject(existing) ? { ...existing } : {};
          if (isPlainObject(value.mcpServers)) setOwn(project, "mcpServers", replaceEntries(value.mcpServers, project.mcpServers));
          for (const list of PROJECT_TOGGLE_LISTS) {
            const names = listedNames(value[list]);
            if (names.length > 0) setOwn(project, list, withMembers(project[list], names));
          }
          setOwn(projects, projectPath, project);
        }
        setOwn(merged, "projects", projects);
      }
      return merged;
    },
    enumerate: enumerateClaudeJson,
    contradicted: (merged) => enumerateClaudeJson(merged).filter((entry) => {
      if (entry.member === undefined) return false;
      const [, projectPath, list] = entry.segs;
      const other = { ...entry, segs: ["projects", projectPath!, oppositeToggleList(list!)] };
      return getEntry(filtered, other).found && !getEntry(filtered, entry).found;
    }),
    excluded: () => false,
  });
}

/**
 * Make the mirror the owner of a server switch Claude itself stored in a
 * backup's `.claude.json`. Switching a server from a session on a backup writes
 * the entry there, and Agetor makes the same switch on the primary; the next
 * mirror then finds the two equal, takes the entry for the account's own and
 * would keep it after the primary switches back. `name`'s entries under
 * `repoKey` get the row a mirror that had added them would have written, and an
 * original saved for one goes: the switch is the stack's now, so Restore
 * removes it.
 *
 * Call it after the switch is on both accounts. A mirror that runs between the
 * switch and the claim (the copy that ends the extensions manager's write)
 * finds the two entries equal and leaves the backup's alone, so the claim still
 * takes it over. It does nothing for a primary, an unstacked account or an
 * entry that is not there, and never edits the file. `enabled` is what the
 * server was switched to: an entry in the other list is one the account made
 * since, and stays its own. It takes the account's
 * lock ({@link withAccountConfigLock}), so never call it under that lock, nor
 * under the first account's: the extensions manager calls it once both are let
 * go (`toggle` in `claude-ext/servers.ts`).
 */
export async function claimServerSwitch(harnessId: string, repoKey: string, name: string, enabled: boolean): Promise<void> {
  const id = (await harnesses.getByIdOrKind(harnessId))?.id ?? harnessId;
  await serializeForDestination(id, () => claimSwitchOf(id, repoKey, name, enabled));
}

async function claimSwitchOf(harnessId: string, repoKey: string, name: string, enabled: boolean): Promise<void> {
  const rel = ".claude.json";
  const harness = await harnesses.getByIdOrKind(harnessId);
  if (harness?.kind !== "claude-code") return;
  const stack = await harnessStacks.getByMember(harnessId);
  if (!stack || stack.members[0]?.harnessId === harnessId) return;
  const skip = (reason: string) => console.warn(`[harness-mirror] could not record a server switch as the mirror's: ${reason}`);
  const root = mirrorRootFor(harness);
  const base = claudeJsonDirFor(harness);
  const redirected = rootsRedirectRefusal([[base, "this account's .claude.json directory"]]);
  if (redirected) return skip(redirected);
  // A row describes the folder the mirror last wrote into (see mirrorOne).
  const recorded = await mirrorSources.get(harnessId);
  if (recorded !== null && recorded.backupRoot !== ""
    && folderDifferences(recorded.backupRoot, folderSourceOf(harness, root).root).some((d) => d.line === 1)) {
    return skip("this account's .claude.json folder is not the one the mirror last wrote into");
  }
  const file = path.join(base, rel);
  const state = destinationState(base, file);
  if (state === "absent") return;
  // The read refuses a symlinked file itself.
  const read = state === "unsafe" ? null : readTextIfRegular(file, MAX_MIRROR_FILE_BYTES);
  const doc = read?.ok ? parseJsonObject(read.text) : null;
  if (!doc) return skip(`${rel} could not be read safely as a JSON object`);
  for (const entry of enumerateClaudeJson(doc)) {
    if (entry.member !== name || entry.segs[1] !== repoKey || entry.segs[2] !== PROJECT_TOGGLE_LISTS[enabled ? 1 : 0]) continue;
    const { value } = getEntry(doc, entry);
    await mirrorProvenance.upsert({
      harnessId, stackId: stack.id, scope: "key", path: rel, key: entry.key, valueHash: hashValue(value),
      srcMtimeMs: null, srcSize: null, preexisted: false, backupRef: null, updatedAt: Date.now(),
    });
    await removeBackupEntry(harnessId, "key", rel, entry.key);
  }
}

/** The importable slice of a `.claude.json`: the owned structures and nothing
 *  else, so no other per-project field can cross. */
function claudeJsonOwned(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const container of ["mcpServers", "enabledPlugins"]) {
    if (isPlainObject(raw[container])) setOwn(out, container, raw[container]);
  }
  if (isPlainObject(raw.projects)) {
    const projects: Record<string, unknown> = {};
    for (const [projectPath, value] of Object.entries(raw.projects)) {
      if (!isPlainObject(value)) continue;
      const project: Record<string, unknown> = {};
      if (isPlainObject(value.mcpServers)) project.mcpServers = value.mcpServers;
      for (const list of PROJECT_TOGGLE_LISTS) {
        const names = listedNames(value[list]);
        if (names.length > 0) project[list] = names;
      }
      if (Object.keys(project).length > 0) setOwn(projects, projectPath, project);
    }
    if (Object.keys(projects).length > 0) setOwn(out, "projects", projects);
  }
  return out;
}

function enumerateClaudeJson(doc: Record<string, unknown>): JsonEntry[] {
  const out = enumerateNamed(doc, ["mcpServers", "enabledPlugins"], false);
  if (isPlainObject(doc.projects)) {
    for (const [projectPath, value] of Object.entries(doc.projects)) {
      if (!isPlainObject(value)) continue;
      for (const name of isPlainObject(value.mcpServers) ? Object.keys(value.mcpServers) : []) {
        out.push({ key: `projects.${projectPath}.mcpServers.${name}`, segs: ["projects", projectPath, "mcpServers", name] });
      }
      for (const list of PROJECT_TOGGLE_LISTS) {
        for (const name of listedNames(value[list])) {
          out.push({ key: `projects.${projectPath}.${list}.${name}`, segs: ["projects", projectPath, list], member: name });
        }
      }
    }
  }
  return out;
}

// ---- plugin registries -----------------------------------------------------

/**
 * Merge a Claude plugin registry (`plugins/installed_plugins.json` or
 * `plugins/known_marketplaces.json`) with every absolute path that points into
 * the primary's config root rewritten to the destination root.
 *
 * The payload itself is copied by the `plugins/cache`/`plugins/marketplaces`
 * allowlist entries, so the backup can load its own copy instead of silently
 * reading the primary's (and breaking when the primary's home is removed). The
 * merge is additive: a backup-only plugin/marketplace entry survives, while
 * the primary wins on a shared key. `installed_plugins.json` arrays are merged
 * by install identity — scope plus `projectPath` (review S1, R17-M1) — and the
 * caller has already refused to write this registry when the payload copy was
 * incomplete (review S3). `limit`: merge only these keys (a limited copy's
 * {@link pluginNeeds}) and leave every other entry as the backup has it.
 */
async function mergePluginRegistry(ctx: MirrorCtx, rel: string, limit?: ReadonlySet<string>): Promise<void> {
  const toPath = path.join(ctx.toRoot, rel);
  const texts = await loadMergeTexts(ctx, rel, path.join(ctx.fromRoot, rel), ctx.toRoot, toPath, { dotfile: false, emptyText: "{}" });
  if (!texts) return;
  const raw = parseJsonObject(texts.primaryText);
  const backup = parseJsonObject(texts.backupText ?? "{}");
  if (!raw) return void miss(ctx, rel, `${rel}: primary file is not a JSON object — left alone`);
  if (!backup) return void miss(ctx, rel, `${rel}: backup file is not a JSON object — left alone`);
  // A gate's prediction of an install record or a marketplace is applied to the registry as the backup would read it.
  const read = rewritePathPrefixes(raw, path.resolve(ctx.fromRoot), path.resolve(ctx.toRoot)) as Record<string, unknown>;
  const { raw: rewritten, before } = gateDocs(ctx, rel, read);
  ctx.primaryDocs.set(rel, { read, doc: rewritten });
  // `installed_plugins.json` maps a plugin to an ARRAY of per-scope install
  // records. A generic array union kept the primary's AND the backup's `user`
  // record, so the CLI saw the same plugin installed twice at user scope
  // (review S1). Merge those arrays by install identity instead; every other
  // registry (and key) keeps the deep-merge rule.
  const installed = rel === "plugins/installed_plugins.json";
  // An entry whose URL embeds credentials (a token in a git remote) never crosses.
  const filtered: Record<string, unknown> = { ...rewritten };
  let credentialed = 0;
  const stripEntries = (container: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(container)) {
      if (containsUrlUserinfo(value)) credentialed++;
      else setOwn(out, name, value);
    }
    return out;
  };
  if (installed && isPlainObject(filtered.plugins)) filtered.plugins = stripEntries(filtered.plugins);
  if (!installed) for (const [name, value] of Object.entries(filtered)) {
    if (containsUrlUserinfo(value)) {
      delete filtered[name];
      credentialed++;
    }
  }
  if (credentialed > 0) {
    warn(ctx, `${rel}: did not copy ${credentialed} entr${credentialed === 1 ? "y" : "ies"} whose URL carries credentials`);
  }
  const enumerate = enumeratorFor(rel)!;
  // A registry made here needs its format's `version` beside the entries.
  const leaves = (key: string) => limit !== undefined && !limit.has(key) && !(installed && key === "version" && !ownProp(backup, key));
  for (const entry of enumerate(filtered)) if (leaves(entry.key)) deleteAt(filtered, entry.segs);
  await mergeJsonDoc(ctx, {
    rel,
    texts,
    raw: rewritten,
    before,
    filtered,
    backup,
    mergeDoc: (f, b) => installed ? mergeInstalledPluginsJson(f, b) : (deepMerge(f, b) as Record<string, unknown>),
    enumerate,
    leaves,
    excluded: () => false,
  });
}

// ---- Codex config.toml -----------------------------------------------------

/**
 * Section-preserving merge of Codex's `config.toml`. There is no TOML writer
 * dependency (plan §2.3), so this works on text blocks: every primary block
 * except `[projects.*]` replaces the backup block with the same header, new
 * primary blocks are appended, and backup-only blocks are kept. `[projects.*]`
 * trust entries are never inherited — directory trust is per-account and
 * security-sensitive — in header form AND as dotted/inline assignments
 * (`projects."/x".trust_level = "trusted"`).
 *
 * Login never crosses accounts: the primary's login-bearing keys
 * (`CODEX_LOGIN_BEARING_CONFIG_KEYS`: `model_provider`, `forced_login_method`,
 * `cli_auth_credentials_store`, …), every `[model_providers]`/
 * `[model_providers.*]` table (bearer tokens, auth headers) and the same keys
 * inside a profile are dropped — whether the profile is a `[profiles.<name>]`
 * table, dotted keys in a `[profiles]` table, or an inline profile table
 * (dropped whole, since it cannot be split). Secrets that are not logins do
 * not cross either: credential-shaped variables in
 * `[shell_environment_policy] set` (table, dotted or inline form; an inline
 * table is filtered member by member) and every `headers` under `[otel]`. The
 * backup's own keys and tables survive: its login assignments are carried into
 * a merged table even when the primary's same-named table has none. Safe mode
 * also drops `notify`, `hooks` and `permissions`.
 *
 * In TOML one name is a key or a table, never both ({@link TomlNames}), so
 * whatever of the backup's cannot stand beside a key or table of the primary's
 * (`tools = {…}` beside `[tools]`, `[x.env]` beside an `env` in `[x]`) is taken
 * out whole and saved, like the subtables of an `mcp_servers.<name>` entry the
 * primary has, and comes back once nothing of the primary's is in its place.
 * The backup's comments between the tables stay where they are; the primary's
 * do not cross.
 *
 * The result is validated twice: it must be TOML ({@link tomlFault}), and every key
 * the primary contributes and every backup key the merge was not meant to
 * replace must still exist in it; otherwise the write is refused.
 */
async function mergeCodexConfig(ctx: MirrorCtx): Promise<void> {
  const rel = "config.toml";
  const toPath = path.join(ctx.toRoot, rel);
  const texts = await loadMergeTexts(ctx, rel, path.join(ctx.fromRoot, rel), ctx.toRoot, toPath, { dotfile: true, emptyText: "" });
  if (!texts) return;
  const safe = ctx.safe;
  let primaryParsed: Record<string, unknown>;
  try {
    primaryParsed = Bun.TOML.parse(texts.primaryText) as Record<string, unknown>;
  } catch (err) {
    return void miss(ctx, "config.toml", `config.toml: primary file is not valid TOML — left alone (${err instanceof Error ? err.message : String(err)})`);
  }
  const primaryBlocks = splitToml(texts.primaryText).blocks;
  const { blocks: backupBlocks, tail: backupTail } = splitToml(texts.backupText ?? "");
  // Codex MCP OAuth tokens live in a store Agetor never copies (security
  // review deviation). The definitions do move, but a backup that has never
  // signed in to that server must do so once; warn instead of pretending the
  // mirror made it work.
  const primaryMcpSections = primaryBlocks.filter(
    (b) => b.header === "mcp_servers" || b.header.startsWith("mcp_servers."),
  ).length;
  const backupHeaders = new Map(backupBlocks.map((b) => [b.header, b.text] as const));
  let skippedProjects = 0;
  /** Login-bearing keys/tables of the primary that were not imported. */
  const loginSkipped = new Set<string>();
  const safeExcluded = (segments: readonly string[]) =>
    safe && segments.length > 0 && SAFE_MODE_EXCLUDED_CODEX_KEYS.includes(segments[0]!);
  /** Key paths whose primary content was deliberately not imported (backstop). */
  const droppedPrefixes: string[][] = [];
  /** Key paths the merge replaces from the primary, or removes (backstop). */
  const replacedPrefixes: string[][] = [];

  // Top-level scalars are their own merge: the primary's replace by key,
  // while a backup-only key (a model override, notify list, custom setting)
  // survives. The old whole-block replacement silently dropped every
  // backup-only top-level key.
  const primaryTopAssignments = splitTopLevelAssignments(
    primaryBlocks.filter((b) => b.header === "").map((b) => b.text).join("\n"),
  ).assignments;
  const backupTopText = backupBlocks.filter((b) => b.header === "").map((b) => b.text).join("\n");
  const backupTopAssignments = splitTopLevelAssignments(backupTopText).assignments;
  const backupTopByKey = new Map(backupTopAssignments.map((a) => [a.key, a] as const));
  const keptTop: Array<{ key: string; text: string }> = [];
  const backupNames = tomlNamesOf(backupBlocks, backupTopAssignments).filter((n) => n.path[0] !== "projects");
  const signIns = backupNames.filter((n) => tomlKeysOf(n).some((k) => codexVerdict(k.path, k.local, k.text) !== "keep"));
  const signInNames = new TomlNames(signIns);
  /** Leaves a key or table of the primary's out that could only stand in place of one with sign-in settings of the account's own. */
  const givesUpSignIn = (name: TomlName): boolean => {
    if (!signInNames.clash(name) || signIns.some((n) => n.key === name.key && n.table === name.table)) return false;
    miss(ctx, leftOutKey(rel, name.key), `config.toml: ${name.key} was not copied, because this account writes that table another way and has sign-in settings of its own in it`);
    droppedPrefixes.push(name.path);
    return true;
  };
  for (const a of primaryTopAssignments) {
    const segments = splitTomlKeyPath(a.key);
    // Directory trust is per account: a dotted or inline `projects` key never
    // crosses, exactly like a `[projects.*]` table.
    if (segments[0] === "projects") {
      skippedProjects++;
      droppedPrefixes.push(segments);
      continue;
    }
    const verdict = codexVerdict(segments, segments, a.text);
    if (verdict === "drop") {
      loginSkipped.add(segments.join("."));
      droppedPrefixes.push(segments);
      continue;
    }
    if (safeExcluded(segments)) {
      droppedPrefixes.push(segments);
      continue;
    }
    // The backup spells the same key as a `[table]` (mixed forms): merge
    // member-wise into one inline table, carrying the backup's credential
    // members, so non-secret members cross and the file stays valid TOML.
    const conflicting = backupBlocks.filter(
      (b) => b.header !== "" && isUnder(splitTomlKeyPath(b.header), segments),
    );
    const isShellSet = segments.length === 2 && segments[0] === "shell_environment_policy" && segments[1] === "set";
    if (conflicting.length > 0 && isShellSet && isPlainObject(inlineSetEntries(segments, segments, a.text))) {
      const table = conflicting.find((b) => b.header === segments.join("."));
      let tableEntries: Record<string, unknown> = {};
      if (table) {
        try {
          const body = table.text.split(/\r?\n/).slice(1).join("\n");
          tableEntries = Bun.TOML.parse(body) as Record<string, unknown>;
        } catch {
          tableEntries = {};
        }
      }
      const synthetic: TomlAssignment = { key: a.key, text: `${a.key} = ${renderInlineTable(tableEntries)}` } as TomlAssignment;
      loginSkipped.add(segments.join("."));
      keptTop.push({ key: a.key, text: filterInlineSet(a, segments, segments, synthetic, droppedPrefixes) });
      replacedPrefixes.push(segments);
      continue;
    }
    if (verdict === "filter") {
      loginSkipped.add(segments.join("."));
      keptTop.push({ key: a.key, text: filterInlineSet(a, segments, segments, backupTopByKey.get(a.key), droppedPrefixes) });
      replacedPrefixes.push(segments);
      continue;
    }
    if (givesUpSignIn({ key: a.key, path: segments, table: false, text: a.text })) continue;
    keptTop.push({ key: a.key, text: a.text.trimEnd() });
    replacedPrefixes.push(segments);
  }

  const keptBlocks: Array<{ header: string; text: string }> = [];
  for (const block of primaryBlocks) {
    if (block.header === "") continue;
    const segments = splitTomlKeyPath(block.header);
    if (segments[0] === "projects") {
      skippedProjects++;
      droppedPrefixes.push(segments);
      continue;
    }
    if (isCodexLoginBearingKeyPath(segments) || isCodexSecretKeyPath(segments)) {
      loginSkipped.add(segments.join("."));
      droppedPrefixes.push(segments);
      continue;
    }
    if (safeExcluded(segments)) {
      droppedPrefixes.push(segments);
      continue;
    }
    if (givesUpSignIn({ key: block.header, path: segments, table: true, text: block.text })) continue;
    // Every assignment is judged by its FULL key path (header + key), so a
    // `[profiles]` table written in dotted (`work.model_provider = …`) or
    // inline (`work = { model_provider = … }`) form loses the primary's login
    // keys exactly like a `[profiles.work]` table does (review R-S1).
    const text = mergeBlockLoginKeys(block.text, backupHeaders.get(block.header), segments, loginSkipped, droppedPrefixes);
    keptBlocks.push({ header: block.header, text: text.trimEnd() });
    replacedPrefixes.push(segments);
  }
  const keptHeaders = new Set(keptBlocks.map((b) => b.header));
  const primaryHeaders = new Set(primaryBlocks.map((b) => b.header));

  // New values (canonical text per provenance key).
  const newValues = new Map<string, string>();
  for (const t of keptTop) newValues.set(t.key, canonicalToml(t.text));
  for (const b of keptBlocks) {
    const prior = newValues.get(b.header);
    const canon = canonicalToml(b.text);
    newValues.set(b.header, prior === undefined ? canon : `${prior}\n${canon}`);
  }
  // Current values on the backup.
  const oldValues = collectTomlValues(backupBlocks, backupTopAssignments);

  const keptNames = new TomlNames([
    ...keptTop.map((a) => ({ key: a.key, path: splitTomlKeyPath(a.key), table: false, text: a.text })),
    ...keptBlocks.map((b) => ({ key: b.header, path: splitTomlKeyPath(b.header), table: true, text: b.text })),
  ]);
  const keptPaths = new Set(keptBlocks.map((b) => JSON.stringify(splitTomlKeyPath(b.header))));
  /** Whether something of the backup's cannot stand beside what the primary contributes, or is of a server the primary replaces. */
  const isStale = (name: TomlName): boolean =>
    keptNames.clash(name)
    || (name.path[0] === "mcp_servers" && name.path.length > 2 && !primaryHeaders.has(name.key) && keptPaths.has(JSON.stringify(name.path.slice(0, 2))));
  const stale = new Map<string, TomlName>();
  for (const name of backupNames) {
    await tick(ctx);
    if (!newValues.has(name.key) && isStale(name)) stale.set(name.key, name);
  }

  // Deletion propagation (plan D8) and safe-mode unowning (plan D11).
  const ownedKeys = new Set(newValues.keys());
  const primaryKeys = new Set([...primaryTopAssignments.map((a) => a.key), ...primaryHeaders].filter((k) => k !== ""));
  const removeTop = new Set<string>();
  const removeHeaders = new Set<string>();
  const ends = new Map<string, KeyEnd>();
  const changes = new Map<string, "remove" | "update">();
  /** The backup's own blocks that go back in place of the mirror's, or where the merge took a stale one out. */
  const giveBacks = new Map<string, Owned>();
  const currentOf = (key: string): Found => (oldValues.has(key) ? { found: true, value: oldValues.get(key) } : { found: false });
  await settleMerge(ctx, rel, currentOf);
  if (ctx.propagate) {
    for (const row of inTurn(ctx.rows.values())) {
      if (row.path !== rel || row.scope !== "key" || isReservedKey(row.key) || isRestoreOnly(row) || ownedKeys.has(row.key) || stale.has(row.key)) continue;
      await tick(ctx);
      const { key } = row;
      const segments = splitTomlKeyPath(key);
      const now = currentOf(key);
      const takenOut = isTakenOut(row);
      const own = await ownIn(ctx, rel, key, undefined, now);
      if (
        segments[0] === "projects"
          || isCodexLoginBearingKeyPath(segments)
          || isCodexSecretKeyPath(segments)
          || safeExcluded(segments)
          || primaryKeys.has(key)
      ) {
        const untouched = now.found && own.value !== now.value;
        if (!takenOut && !(isUnownedRow(row) && untouched && !own.changed)) ends.set(key, endOf(rel, key, own, now.value, untouched));
        continue;
      }
      // What was taken out stays so while something of the primary's is still in its place.
      if (takenOut && own.value !== undefined && isStale({ key, path: segments, table: String(own.value).startsWith("["), text: String(own.value) })) continue;
      if (!own.live || (!now.found && !takenOut)) {
        ends.set(key, endOf(rel, key, own, now.value));
      } else if (own.value === undefined) {
        ends.set(key, endOf(rel, key, own, undefined));
        if (own.unreadable) ctx.fates.set(leftOutKey(rel, key), "unreadable");
        changes.set(key, "remove");
        if (backupTopByKey.has(key)) removeTop.add(key);
        else removeHeaders.add(key);
        replacedPrefixes.push(segments);
      } else if (now.found && own.value === now.value) {
        ends.set(key, endOf(rel, key, own, now.value));
        if (!own.changed) continue;
        ctx.plan.kept.push(`${rel}:${key}`);
        miss(ctx, leftOutKey(rel, key), `${rel}: ${key} ${EDITED} — kept, no longer mirrored`);
      } else {
        giveBacks.set(key, own);
      }
    }
  }
  for (const [key, { path: segments }] of stale) {
    ends.set(key, takenOutEnd(await ownIn(ctx, rel, key, undefined, currentOf(key))));
    changes.set(key, "remove");
    replacedPrefixes.push(segments);
  }

  // Assemble. The file's header comment (`splitFileHeader`) rides on its
  // first assignment's text, or is the whole top block when that holds only
  // comments. It belongs to the file, not to that key: whenever the backup's
  // first key does not stay first as it is (the primary's keys go above it,
  // or replace or remove it), the header is lifted off it and kept at the top.
  // The backup's own header wins; the primary's crosses (as it always did, on
  // its first key) only when the backup has none. A lifted header is never
  // written twice, so a second run writes the same file.
  const out: string[] = [];
  const firstBackupTop = backupTopAssignments[0];
  /** The backup's keys that are not written again as they are. */
  const goes = (key: string) => removeTop.has(key) || stale.has(key) || newValues.has(key);
  const lifted = keptTop.length > 0 || (firstBackupTop !== undefined && goes(firstBackupTop.key));
  const backupHeader = !lifted
    ? ""
    : firstBackupTop !== undefined
      ? splitFileHeader(firstBackupTop.text).header
      : commentOnlyBlock(backupTopText);
  const primaryFirst = keptTop[0] !== undefined && keptTop[0].key === primaryTopAssignments[0]?.key
    ? splitFileHeader(keptTop[0].text)
    : null;
  const topParts = keptTop.map((a, i) => (i === 0 && primaryFirst ? primaryFirst.rest : a.text).trimEnd());
  for (const assignment of backupTopAssignments) {
    if (goes(assignment.key)) continue;
    const text = lifted && assignment === firstBackupTop ? splitFileHeader(assignment.text).rest : assignment.text;
    topParts.push(text.trimEnd());
  }
  const keptHeader = backupHeader || (primaryFirst?.header ?? "");
  const topText = [keptHeader, topParts.join("\n")].filter((t) => t.trim().length > 0).join("\n\n");
  if (topText.trim().length > 0) {
    out.push(topText);
  } else if (keptTop.length === 0 && backupTopAssignments.length === 0 && backupTopText.trim()) {
    // No primary top-level key is written and nothing is being removed: keep
    // the backup's block as it is (a comment-only header). With a removal, the
    // block is what `topParts` rebuilt from the backup's assignments minus the
    // removed ones (each keeps its own comments): writing the old block back
    // would keep the removed keys while their records are dropped.
    out.push(backupTopText.trimEnd());
  }
  const leads = new Map<string, string>();
  for (const { header, lead } of backupBlocks) if (lead && keptHeaders.has(header)) leads.set(header, (leads.get(header) ?? "") + lead);
  for (const block of keptBlocks) {
    out.push((leads.get(block.header) ?? "") + block.text);
    leads.delete(block.header);
  }
  // Everything else of the backup's, its own trust entries included (the primary's `[projects.*]` were never written above).
  for (const block of backupBlocks) {
    if (block.header === "" || keptHeaders.has(block.header)) continue;
    out.push(block.lead + (goes(block.header) || removeHeaders.has(block.header) ? "" : block.text));
  }
  let merged = joinToml([...out, backupTail]);
  const fault = tomlFault(merged);
  if (fault !== null) return void miss(ctx, "config.toml", `config.toml: merge produced invalid TOML — backup left untouched (${fault})`);
  // Backstop: a top-level key this run removes (and the primary does not define) must really be gone, or its record would be
  // dropped while the key stays.
  // Parsed once for every key: the cost must not grow with the file times the keys (review 5, R5-S1).
  const parsedMerged = removeTop.size > 0 ? (Bun.TOML.parse(merged) as Record<string, unknown>) : null;
  for (const key of removeTop) {
    const segments = splitTomlKeyPath(key);
    if (getAt(parsedMerged!, segments).found && !getAt(primaryParsed, segments).found) {
      return void miss(ctx, "config.toml", `config.toml: the merge would have kept ${key}, which it was removing — backup left untouched`);
    }
  }
  const fits = await putTomlBack(merged, [...giveBacks].map(([key, own]) => [key, String(own.value)] as const), ctx);
  merged = fits.text;
  for (const [key, own] of [...giveBacks]) {
    if (fits.back.has(key)) {
      replacedPrefixes.push(splitTomlKeyPath(key));
      ends.set(key, endOf(rel, key, own, own.value));
      changes.set(key, "update");
      continue;
    }
    // An original that no longer fits the file (it spells a table another way now) stays saved: Restore still has it.
    warn(ctx, `config.toml: this account's own ${key} could not go back into the file — left as it is`);
    const now = currentOf(key);
    ends.set(key, endOf(rel, key, own, now.value, now.found));
    giveBacks.delete(key);
  }
  const mergedParsed = Bun.TOML.parse(merged) as Record<string, unknown>;
  // Backstop: nothing the primary contributes, and nothing of the backup's the
  // merge was not meant to replace, may be missing from the result.
  const lost = findLostKeys(
    primaryParsed,
    texts.backupText === null ? {} : (Bun.TOML.parse(texts.backupText) as Record<string, unknown>),
    mergedParsed,
    { isExcluded: (segments) => segments[0] === "projects" || isCodexLoginBearingKeyPath(segments) || isCodexSecretKeyPath(segments) || safeExcluded(segments), droppedPrefixes, replacedPrefixes },
  );
  if (lost) return void miss(ctx, "config.toml", `config.toml: the merge would have lost ${lost} — backup left untouched`);
  if (skippedProjects > 0) {
    warn(ctx, "config.toml: did not copy the primary's [projects.*] trust entries");
  }
  if (loginSkipped.size > 0) {
    warn(
      ctx,
      `config.toml: kept this account's own login and provider settings; did not copy ${[...loginSkipped].sort().join(", ")} from the primary`,
    );
  }
  if (primaryMcpSections > 0) {
    warn(ctx, "config.toml: MCP sign-in may need repeating on this account — OAuth tokens are not copied");
  }
  const upserts: KeyUpsert[] = [];
  for (const [key, value] of newValues) {
    const now = currentOf(key);
    const own = await ownIn(ctx, rel, key, value, now);
    const row = getRow(ctx, rel, key);
    const equal = now.value === value;
    // The account's own value, which the primary has too, gets a record like any other.
    if (equal && !own.changed && row && !isUnownedRow(row) && rowHolds(rel, row, value)) continue;
    upserts.push({
      key, valueHash: entryHash(rel, value), hasOld: now.found, own, next: value,
      covered: coveredParts(rel, key, own, now.value, value, value), ...(equal ? { unchanged: true } : {}),
    });
  }
  await commitMerged(ctx, { rel, toBase: ctx.toRoot, toPath, text: merged, backupText: texts.backupText, upserts, ends, changes });
  for (const key of giveBacks.keys()) ctx.fates.set(leftOutKey(rel, key), "given-back");
}

/** Leaf key paths of a parsed TOML/JSON value (arrays and empty tables are
 *  leaves). */
function leafPaths(value: unknown, prefix: string[] = [], out: string[][] = []): string[][] {
  if (isPlainObject(value) && Object.keys(value).length > 0) {
    for (const [k, v] of Object.entries(value)) leafPaths(v, [...prefix, k], out);
  } else if (prefix.length > 0) {
    out.push(prefix);
  }
  return out;
}

function isUnder(segments: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= segments.length && prefix.every((s, i) => segments[i] === s);
}

/** A table or a top-level key as the names it takes in the file. */
interface TomlName {
  key: string;
  path: string[];
  table: boolean;
  /** The table or key it is. */
  text: string;
}

const tomlNamesOf = (blocks: readonly TomlBlock[], top: readonly TomlAssignment[]): TomlName[] => [
  ...top.map((a) => ({ key: a.key, path: splitTomlKeyPath(a.key), table: false, text: a.text })),
  ...blocks.filter((b) => b.header !== "").map((b) => ({ key: b.header, path: splitTomlKeyPath(b.header), table: true, text: b.text })),
];

/** The assignments in a table's block, or of a top-level key itself, each with its full path. */
const tomlKeysOf = (name: Pick<TomlName, "path" | "table" | "text">): { path: string[]; local: string[]; text: string }[] =>
  name.table
    ? splitTopLevelAssignments(name.text.split(/\r?\n/).slice(1).join("\n")).assignments.map((a) => {
        const local = splitTomlKeyPath(a.key);
        return { path: [...name.path, ...local], local, text: a.text };
      })
    : [{ path: name.path, local: name.path, text: name.text }];

/**
 * Names that are taken in a file. In TOML one name is a key or a table, and once: a key with a table of that name or in it, a dotted
 * key with a table it goes through, and one table in two spellings are refused by Codex. Bun's parser lets some of them pass.
 */
class TomlNames {
  private tables = new Set<string>();
  private aboveTables = new Set<string>();
  private keys = new Set<string>();
  private aboveKeys = new Set<string>();

  constructor(names: readonly TomlName[] = []) {
    for (const name of names) this.add(name);
  }

  private static prefixes(path: readonly string[], from: number, to: number): string[] {
    const out: string[] = [];
    for (let n = from; n <= to; n++) out.push(JSON.stringify(path.slice(0, n)));
    return out;
  }

  add(name: TomlName): void {
    const above = name.table ? name.path.length : 0;
    if (name.table) {
      this.tables.add(JSON.stringify(name.path));
      for (const p of TomlNames.prefixes(name.path, 1, above - 1)) this.aboveTables.add(p);
    }
    for (const { path } of tomlKeysOf(name)) {
      this.keys.add(JSON.stringify(path));
      for (const p of TomlNames.prefixes(path, above + 1, path.length - 1)) this.aboveKeys.add(p);
    }
  }

  /** Whether `name` cannot be in a file beside these. */
  clash(name: TomlName): boolean {
    const itself = JSON.stringify(name.path);
    if (name.table && (this.tables.has(itself) || this.aboveKeys.has(itself) || TomlNames.prefixes(name.path, 1, name.path.length).some((p) => this.keys.has(p)))) return true;
    const above = name.table ? name.path.length : 0;
    return tomlKeysOf(name).some(({ path }) => {
      const full = JSON.stringify(path);
      return this.aboveTables.has(full) || this.aboveKeys.has(full)
        || TomlNames.prefixes(path, above + 1, path.length).some((p) => this.tables.has(p) || this.keys.has(p));
    });
  }
}

/**
 * `text` with each of `entries` (a key and the TOML it goes back as) put back, in order, and the keys that went back. All are put
 * in, then the file is checked once; only when that fails is each one tried in turn, yielding between them, and one that would
 * make the file one Codex refuses is left out. A check reads the whole file, so one per entry blocked the core for seconds on a
 * large `config.toml` (review 5, R5-S1).
 */
async function putTomlBack(text: string, entries: readonly (readonly [string, string])[], ctx: { lastYield: number }): Promise<{ text: string; back: Set<string> }> {
  if (entries.length === 0) return { text, back: new Set() };
  let all = text;
  for (const [key, value] of entries) all = replaceTomlKey(all, key, value);
  if (tomlFault(all) === null) return { text: all, back: new Set(entries.map(([key]) => key)) };
  const back = new Set<string>();
  let current = text;
  for (const [key, value] of entries) {
    await tick(ctx);
    const next = replaceTomlKey(current, key, value);
    if (tomlFault(next) !== null) continue;
    current = next;
    back.add(key);
  }
  return { text: current, back };
}

/** Why Codex would not read `text`, or null. */
function tomlFault(text: string): string | null {
  try {
    Bun.TOML.parse(text);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  const { blocks } = splitToml(text);
  const taken = new TomlNames();
  const lists: string[][] = [];
  for (const name of tomlNamesOf(blocks, splitTopLevelAssignments(blocks.find((b) => b.header === "")?.text ?? "").assignments)) {
    // Every [[x]] starts anew what is in it.
    if (name.text.trimStart().startsWith("[[")) lists.push(name.path);
    if (lists.some((list) => isUnder(name.path, list))) continue;
    if (taken.clash(name)) return `${name.key} is there twice, or as a key and as a table`;
    taken.add(name);
  }
  return null;
}

/** A description of the first key the merge lost, or null. */
function findLostKeys(
  primary: Record<string, unknown>,
  backup: Record<string, unknown>,
  merged: Record<string, unknown>,
  policy: {
    isExcluded: (segments: readonly string[]) => boolean;
    droppedPrefixes: readonly string[][];
    replacedPrefixes: readonly string[][];
  },
): string | null {
  for (const leaf of leafPaths(primary)) {
    if (policy.isExcluded(leaf) || policy.droppedPrefixes.some((p) => isUnder(leaf, p))) continue;
    if (!getAt(merged, leaf).found) return `the primary's ${leaf.join(".")}`;
  }
  for (const leaf of leafPaths(backup)) {
    if (policy.replacedPrefixes.some((p) => isUnder(leaf, p) || isUnder(p, leaf))) continue;
    if (policy.droppedPrefixes.some((p) => isUnder(leaf, p))) continue;
    if (!getAt(merged, leaf).found) return `this account's ${leaf.join(".")}`;
  }
  return null;
}

/** Block / assignment text without leading and trailing comment or blank
 *  lines, so a neighbour's comment never changes a value's hash. */
function canonicalToml(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd());
  const noise = (l: string) => l.trim() === "" || l.trim().startsWith("#");
  let start = 0;
  while (start < lines.length && noise(lines[start]!)) start++;
  let end = lines.length;
  while (end > start && noise(lines[end - 1]!)) end--;
  return lines.slice(start, end).join("\n");
}

/** The login-key names, for spotting one inside an inline-table value. */
const USERINFO_IN_TEXT_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s"']*@/;

const CODEX_LOGIN_KEY_IN_TEXT_RE =
  /\b(?:model_providers?|forced_login_method|forced_chatgpt_workspace_id|preferred_auth_method|cli_auth_credentials_store|mcp_oauth_credentials_store|mcp_enterprise_managed_auth|chatgpt_base_url|openai_base_url)\b/;

/** True for a primary assignment that must not be imported: a login-bearing
 *  key path, or a `profiles`/`profiles.<name>` inline table whose value names a
 *  login key (an inline profile can set `model_provider` too). */
function isCodexLoginAssignment(segments: readonly string[], text: string): boolean {
  if (isCodexLoginBearingKeyPath(segments)) return true;
  return segments[0] === "profiles" && segments.length < 3 && CODEX_LOGIN_KEY_IN_TEXT_RE.test(text);
}

/** `keep`: import as is. `drop`: never import (the backup's own survives).
 *  `filter`: an inline `shell_environment_policy.set` table with credential
 *  members: import the rest. */
type CodexVerdict = "keep" | "drop" | "filter";

function codexVerdict(fullPath: readonly string[], localKey: readonly string[], text: string): CodexVerdict {
  if (isCodexLoginAssignment(fullPath, text) || isCodexSecretKeyPath(fullPath)) return "drop";
  // A URL with userinfo in any `shell_environment_policy.set` member is a credential.
  if (fullPath[0] === "shell_environment_policy" && fullPath[1] === "set" && fullPath.length >= 3 && USERINFO_IN_TEXT_RE.test(text)) {
    return "drop";
  }
  // An inline exporter table that names `headers` (OTLP auth) is dropped whole.
  if (fullPath[0] === "otel" && /\bheaders\b/i.test(text)) return "drop";
  if (fullPath[0] === "shell_environment_policy" && (fullPath.length === 1 || (fullPath[1] === "set" && fullPath.length === 2))) {
    const entries = inlineSetEntries(fullPath, localKey, text);
    if (entries && Object.entries(entries).some(([k, v]) => isMirrorNeverImportedEnvEntry(k, v))) {
      return fullPath.length === 1 ? "drop" : "filter";
    }
  }
  return "keep";
}

/** The members of an inline `set = { … }` table, or null if it is not one. */
function inlineSetEntries(fullPath: readonly string[], localKey: readonly string[], text: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch {
    return null;
  }
  let cur = getAt(parsed as Record<string, unknown>, localKey);
  if (cur.found && fullPath.length === 1 && isPlainObject(cur.value)) cur = getAt(cur.value, ["set"]);
  return cur.found && isPlainObject(cur.value) ? cur.value : null;
}

/** A flat table of primitive members as an inline TOML table. */
function renderInlineTable(entries: Record<string, unknown>): string {
  const rendered = Object.entries(entries)
    .filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    .map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`);
  return `{ ${rendered.join(", ")} }`;
}

/** An inline `set` table rewritten without the primary's credential members
 *  and with the backup's own credential members carried over. */
function filterInlineSet(
  a: TomlAssignment,
  fullPath: readonly string[],
  localKey: readonly string[],
  backupAssignment: TomlAssignment | undefined,
  droppedPrefixes: string[][],
): string {
  const members: Array<[string, unknown]> = [];
  const backupEntries = backupAssignment ? inlineSetEntries(fullPath, localKey, backupAssignment.text) : null;
  for (const [k, v] of Object.entries(backupEntries ?? {})) if (isMirrorNeverImportedEnvEntry(k, v)) members.push([k, v]);
  for (const [k, v] of Object.entries(inlineSetEntries(fullPath, localKey, a.text) ?? {})) {
    if (!isMirrorNeverImportedEnvEntry(k, v)) members.push([k, v]);
    // A member the filter stripped on purpose is not a "lost" key (backstop).
    else droppedPrefixes.push([...fullPath, ...(fullPath.length === 1 ? ["set"] : []), k]);
  }
  const rendered = members
    .filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    .map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`);
  return `${a.key} = { ${rendered.join(", ")} }`;
}

/**
 * A primary table block with its never-imported assignments removed and the
 * backup's own from the same table carried over. The merged table replaces the
 * backup's, so the backup's `model_provider` (or any other login key) would
 * otherwise be lost — including when the primary's table has no login key at
 * all (review R-S2). Each assignment is judged by its full key path
 * `[...tableSegments, ...key]`, so `[profiles]` + `work.model_provider` and
 * `[profiles.work]` + `model_provider` are the same key. A block where neither
 * side has such an assignment is returned unchanged.
 */
function mergeBlockLoginKeys(
  primaryText: string,
  backupText: string | undefined,
  tableSegments: readonly string[],
  loginSkipped: Set<string>,
  droppedPrefixes: string[][],
): string {
  const [headerLine, ...body] = primaryText.split(/\r?\n/);
  const assignments = splitTopLevelAssignments(body.join("\n")).assignments;
  const backupAssignments = backupText === undefined
    ? []
    : splitTopLevelAssignments(backupText.split(/\r?\n/).slice(1).join("\n")).assignments;
  const fullPath = (a: TomlAssignment) => [...tableSegments, ...splitTomlKeyPath(a.key)];
  const verdictOf = (a: TomlAssignment) => codexVerdict(fullPath(a), splitTomlKeyPath(a.key), a.text);
  const verdicts = assignments.map(verdictOf);
  const backupVerdicts = backupAssignments.map(verdictOf);
  if (verdicts.every((v) => v === "keep") && backupVerdicts.every((v) => v === "keep")) return primaryText;
  const backupByKey = new Map(backupAssignments.map((a) => [a.key, a] as const));
  const kept: string[] = [];
  assignments.forEach((a, i) => {
    const v = verdicts[i]!;
    if (v === "keep") {
      kept.push(a.text.trimEnd());
      return;
    }
    loginSkipped.add(fullPath(a).join("."));
    if (v === "drop") droppedPrefixes.push(fullPath(a));
    else kept.push(filterInlineSet(a, fullPath(a), splitTomlKeyPath(a.key), backupByKey.get(a.key), droppedPrefixes));
  });
  const primaryKeys = new Set(assignments.map((a) => a.key));
  backupAssignments.forEach((a, i) => {
    const v = backupVerdicts[i]!;
    if (v === "drop" || (v === "filter" && !primaryKeys.has(a.key))) kept.push(a.text.trimEnd());
  });
  return [headerLine ?? "", ...kept].join("\n");
}

/** Split a TOML key path (`a.b`, `a."b.c"`, `'x'.y`) into unquoted segments.
 *  Whitespace outside quotes is ignored. */
export function splitTomlKeyPath(key: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < key.length; i++) {
    const ch = key[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < key.length) {
        cur += key[++i];
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ".") {
      segments.push(cur);
      cur = "";
      continue;
    }
    if (/\s/.test(ch)) continue;
    cur += ch;
  }
  segments.push(cur);
  return segments;
}

interface TomlBlock {
  header: string;
  /** From its header to its last line that is no comment or blank; of the top block, of comments only, all of it. */
  text: string;
  /** The lines before it, when there is a comment in them. They are the file's, and stay when the block goes or gets another text. */
  lead: string;
}

/**
 * The line scanner behind both splitters. It tracks what a line leaves open:
 * a multi-line basic (`"""`) or literal (`'''`) string and the depth of `[`/`{`
 * brackets. A line is only a table header, or the start of a new assignment,
 * when nothing is open. Comments and ordinary strings on a line are skipped.
 */
class TomlScan {
  depth = 0;
  multiline: '"""' | "'''" | null = null;

  get clean(): boolean {
    return this.depth === 0 && this.multiline === null;
  }

  reset(): void {
    this.depth = 0;
    this.multiline = null;
  }

  scan(line: string, start: number): void {
    let i = start;
    while (i < line.length) {
      if (this.multiline) {
        const close = line.indexOf(this.multiline, i);
        if (close < 0) return;
        i = close + 3;
        this.multiline = null;
        continue;
      }
      const ch = line[i]!;
      if (ch === "#") return;
      if (ch === '"' || ch === "'") {
        const triple = line.slice(i, i + 3);
        if (triple === '"""' || triple === "'''") {
          const close = line.indexOf(triple, i + 3);
          if (close < 0) {
            this.multiline = triple;
            return;
          }
          i = close + 3;
          continue;
        }
        const quote = ch;
        i++;
        while (i < line.length) {
          if (quote === '"' && line[i] === "\\") {
            i += 2;
            continue;
          }
          if (line[i] === quote) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === "[" || ch === "{") this.depth++;
      else if (ch === "]" || ch === "}") this.depth = Math.max(0, this.depth - 1);
      i++;
    }
  }
}

const isTomlNoise = (line: string): boolean => /^\s*(?:#.*)?$/.test(line);

/**
 * Split TOML text into a leading top-level block plus one block per table header (`[a.b]` or `[[a.b]]`), and the comments after the
 * last one (`tail`). A `[x]` line inside a multi-line string or a multi-line array is part of that value, not a header.
 */
function splitToml(text: string): { blocks: TomlBlock[]; tail: string } {
  const blocks: TomlBlock[] = [];
  const comments = (lines: readonly string[]) => (lines.some((l) => l.trim() !== "") ? lines.slice(lines.findIndex((l) => l.trim() !== "")).map((l) => `${l}\n`).join("") : "");
  let current: { header: string; lines: string[]; lead: string; end: number } = { header: "", lines: [], lead: "", end: 0 };
  const state = new TomlScan();
  /** Ends the block being read; returns the comments after it. */
  const finish = (last: boolean): string => {
    const { header, lines, lead, end } = current;
    if (end === 0) {
      // Comments alone above the first table: the file's header, down to the last blank line ({@link commentOnlyBlock}).
      const from = last ? lines.length : lines.findLastIndex((l) => l.trim() === "") + 1;
      if (last || lines.slice(0, from).some((l) => l.trim() !== "")) blocks.push({ header, text: lines.slice(0, from).join("\n"), lead });
      return comments(lines.slice(from));
    }
    blocks.push({ header, text: lines.slice(0, end).join("\n"), lead });
    return comments(lines.slice(end));
  };
  for (const line of text.split(/\r?\n/)) {
    if (state.clean) {
      const m = /^\s*(\[\[?)([^\]]+)\]\]?\s*(?:#.*)?$/.exec(line);
      if (m) {
        current = { header: m[2]!.trim(), lines: [line], lead: finish(false), end: 1 };
        continue;
      }
    }
    current.lines.push(line);
    if (!state.clean || !isTomlNoise(line)) current.end = current.lines.length;
    state.scan(line, 0);
  }
  const tail = finish(true);
  return { blocks, tail: tail.trimEnd() };
}

/**
 * The file-header comment carried by a TOML file's first top-level assignment:
 * the comment and blank lines above it, up to its last blank line. The comment
 * lines right above a key, with no blank line between, are that key's own and
 * go with it; a header is set off by a blank line. "" when there is none.
 */
function fileHeaderOf(firstAssignmentText: string): string {
  return splitFileHeader(firstAssignmentText).header;
}

/** {@link fileHeaderOf}'s header, and the assignment's text without it (the
 *  whole text when there is no header). */
function splitFileHeader(firstAssignmentText: string): { header: string; rest: string } {
  const lines = firstAssignmentText.split(/\r?\n/);
  let lastBlank = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line === "") lastBlank = i;
    else if (!line.startsWith("#")) break;
  }
  const header = lastBlank < 0 ? "" : lines.slice(0, lastBlank).join("\n");
  if (header.trim() === "") return { header: "", rest: firstAssignmentText };
  return { header: header.trimEnd(), rest: lines.slice(lastBlank + 1).join("\n") };
}

/** A TOML top block with no assignment that holds only comment and blank
 *  lines: its comments (leading blank lines dropped), or "" otherwise. */
function commentOnlyBlock(topText: string): string {
  const lines = topText.split(/\r?\n/);
  if (!lines.every((l) => l.trim() === "" || l.trim().startsWith("#"))) return "";
  const first = lines.findIndex((l) => l.trim() !== "");
  return first < 0 ? "" : lines.slice(first).join("\n").trimEnd();
}

export interface TomlAssignment {
  /** Normalized key (`a.b`, no whitespace) for matching across files. */
  key: string;
  /** The full assignment text, including leading comments and any multiline
   *  value continuation. */
  text: string;
}

const TOML_KEY = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*'))*`;
const TOML_ASSIGN_RE = new RegExp(String.raw`^\s*(${TOML_KEY})\s*=`);

/**
 * Split the top-level (pre-table) portion of a TOML document into
 * key assignments. Only used for the Codex `config.toml` merge, where the
 * primary's top-level scalars replace the backup's by key while backup-only
 * keys are appended. Multiline arrays/strings and comments are kept with the
 * assignment they belong to; the merged output is validated by
 * `Bun.TOML.parse` before it is written, so a parse-shape we get wrong leaves
 * the backup untouched rather than corrupting it.
 */
export function splitTopLevelAssignments(text: string): { assignments: TomlAssignment[] } {
  const assignments: TomlAssignment[] = [];
  const lines = text.split(/\r?\n/);
  let current: { key: string; lines: string[] } | null = null;
  let pending: string[] = [];
  const state = new TomlScan();

  const finish = () => {
    if (!current) return;
    assignments.push({ key: current.key, text: current.lines.join("\n") });
    current = null;
  };

  for (const line of lines) {
    if (!current) {
      if (/^\s*(?:#.*)?$/.test(line)) {
        pending.push(line);
        continue;
      }
      const match = TOML_ASSIGN_RE.exec(line);
      if (!match) {
        pending.push(line);
        continue;
      }
      current = { key: match[1]!.replace(/\s+/g, ""), lines: [...pending, line] };
      pending = [];
      state.reset();
      state.scan(line, match[0].length);
      if (state.clean) finish();
      continue;
    }
    current.lines.push(line);
    state.scan(line, 0);
    if (state.clean) finish();
  }
  finish();
  if (pending.length > 0 && assignments.length > 0) {
    assignments[assignments.length - 1]!.text += `\n${pending.join("\n")}`;
  }
  return { assignments };
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Restore (plan D9)
// ---------------------------------------------------------------------------

/** Canonical text per provenance key of a parsed TOML document: header blocks
 *  (same-header blocks joined) and top-level assignments. */
function collectTomlValues(blocks: readonly TomlBlock[], topAssignments: readonly TomlAssignment[]): Map<string, string> {
  const values = new Map<string, string>();
  for (const a of topAssignments) values.set(a.key, canonicalToml(a.text));
  for (const b of blocks) {
    if (b.header === "") continue;
    const prior = values.get(b.header);
    const canon = canonicalToml(b.text);
    values.set(b.header, prior === undefined ? canon : `${prior}\n${canon}`);
  }
  return values;
}

/** The parts of a TOML file, with a blank line between them. */
const joinToml = (parts: readonly string[]): string => `${parts.map((p) => p.trimEnd()).filter(Boolean).join("\n\n")}\n`;

/**
 * `text` with the value at provenance `key` (a table or a top-level key) replaced by `replacement`, which may be the other of the
 * two, or removed when that is null. The file is re-assembled block by block, and keeps its comments.
 */
function replaceTomlKey(text: string, key: string, replacement: string | null): string {
  const { blocks, tail } = splitToml(text);
  const value = replacement?.trimEnd() ?? null;
  const table = value?.trimStart().startsWith("[") ?? false;
  const topText = blocks.find((b) => b.header === "")?.text ?? "";
  const all = splitTopLevelAssignments(topText).assignments;
  // Replacing or removing the first key keeps the file's header comment, and a top block of comments only stays above the key
  // (see `fileHeaderOf`).
  const header = all.length === 0 ? commentOnlyBlock(topText) : all[0]!.key === key ? fileHeaderOf(all[0]!.text) : "";
  const parts = all.flatMap((a) => (a.key !== key ? [a.text.trimEnd()] : value !== null && !table ? [value] : []));
  if (value !== null && !table && !all.some((a) => a.key === key)) parts.push(value);
  const out = [header, parts.join("\n")];
  let placed = !table;
  for (const b of blocks) {
    if (b.header === "") continue;
    out.push(b.lead + (b.header !== key ? b.text : placed ? "" : value!));
    placed ||= b.header === key;
  }
  if (!placed) out.push(value!);
  return joinToml([...out, tail]);
}

/** Where a provenance key that a JSON file no longer holds belongs (the key
 *  string joins names with dots, and a name may itself contain dots). */
function entryForKey(rel: string, key: string, doc: Record<string, unknown>): JsonEntry {
  if (rel === ".claude.json" && key.startsWith("projects.")) {
    const inProject = (projectPath: string, container: string, name: string): JsonEntry => container === "mcpServers"
      ? { key, segs: ["projects", projectPath, container, name] }
      : { key, segs: ["projects", projectPath, container], member: name };
    const containers = ["mcpServers", ...PROJECT_TOGGLE_LISTS];
    for (const projectPath of isPlainObject(doc.projects) ? Object.keys(doc.projects) : []) {
      for (const container of containers) {
        const prefix = `projects.${projectPath}.${container}.`;
        if (key.startsWith(prefix)) return inProject(projectPath, container, key.slice(prefix.length));
      }
    }
    const m = new RegExp(`^projects\\.(.*)\\.(${containers.join("|")})\\.(.*)$`).exec(key);
    if (m) return inProject(m[1]!, m[2]!, m[3]!);
  }
  for (const container of [...SETTINGS_NAMED_CONTAINERS, "plugins"]) {
    if (key.startsWith(`${container}.`)) return { key, segs: [container, key.slice(container.length + 1)] };
  }
  return { key, segs: [key] };
}

function enumeratorFor(rel: string): ((doc: Record<string, unknown>) => JsonEntry[]) | null {
  if (rel === "settings.json") return (doc) => enumerateNamed(doc, SETTINGS_NAMED_CONTAINERS, true);
  if (rel === ".claude.json") return enumerateClaudeJson;
  if (rel === "plugins/installed_plugins.json") return (doc) => enumerateNamed(doc, ["plugins"], true);
  if (rel === "plugins/known_marketplaces.json") return (doc) => Object.keys(doc).map((k) => ({ key: k, segs: [k] }));
  return null;
}

/**
 * Restore an account to how it was before the mirror touched it (plan D9):
 * 1. every backed-up original goes back (files, links and keys), provided the
 *    item still holds what the mirror wrote;
 * 2. every item the mirror added (not `preexisted`) is removed while it is
 *    unedited;
 * 3. an item the account edited since is left alone and reported as `kept`.
 * Then the account's provenance is dropped, and (when nothing failed) its saved
 * originals are deleted. Every path is re-checked like a removal: the rows are
 * untrusted. Serialized with the account's mirror queue.
 */
export async function restoreMirror(harnessId: string): Promise<MirrorRestoreResult> {
  // Key everything on the resolved account's id (a kind name such as
  // "claude-code" resolves to a synthetic built-in row).
  const id = (await harnesses.getByIdOrKind(harnessId))?.id ?? harnessId;
  return serializeForDestination(id, () => restoreOne(harnessId));
}

async function restoreOne(requestedId: string): Promise<MirrorRestoreResult> {
  const harness = await harnesses.getByIdOrKind(requestedId);
  const harnessId = harness?.id ?? requestedId;
  const result: MirrorRestoreResult = { harnessId, restored: [], removed: [], kept: [], warnings: [] };
  if (!harness || (harness.kind !== "claude-code" && harness.kind !== "codex")) {
    await mirrorProvenance.deleteForHarness(harnessId);
    await mirrorSources.deleteForHarness(harnessId);
    await removeMirrorBackups(harnessId);
    result.warnings.push("the account no longer exists or cannot be mirrored — its mirror records were dropped");
    return result;
  }
  const kind = harness.kind;
  const root = mirrorRootFor(harness);
  const redirected = rootsRedirectRefusal([
    [root, "this account's config directory"],
    ...(kind === "claude-code" ? [[claudeJsonDirFor(harness), "this account's .claude.json directory"] as const] : []),
  ]);
  if (redirected) {
    result.warnings.push(redirected);
    return result;
  }
  // The rows describe the folder the mirror wrote into. Restoring them into
  // any other folder would write saved originals into the wrong place and
  // delete the records, so each recorded folder the account no longer
  // resolves to is judged on its own (a Claude account records its config
  // root and its `.claude.json` folder; the other one's rows still restore):
  // - it still exists: its rows are refused and kept, so a Restore under the
  //   environment that resolves the account there can still use them;
  // - it is gone: nothing can ever be restored into it, and an account that
  //   left its stack is never mirrored again to drop the records, so Restore
  //   drops them, saved originals included, and says so.
  const refusedLines = new Set<number>();
  const recorded = await mirrorSources.get(harnessId);
  if (recorded !== null && recorded.backupRoot !== "") {
    const moves = folderDifferences(recorded.backupRoot, folderSourceOf(harness, root).root)
      .filter((d) => folderLinesOf(kind).includes(d.line));
    const recordedRows = await mirrorProvenance.list(harnessId);
    const staleLines = new Set<number>();
    for (const moved of moves) {
      const hasRows = recordedRows.some((r) => !isCreatedFileMarker(r) && folderLineOf(kind, r) === moved.line);
      if (recordedFolderExists(moved.was)) {
        refusedLines.add(moved.line);
        if (hasRows) {
          result.warnings.push(
            `restore refused: this account's ${moved.what} is now ${moved.now}, but the mirror wrote into ${moved.was}; restoring here would put its saved originals into the wrong folder. Start Agetor with the environment that resolves the account to ${moved.was} (or give the account that folder) and restore again`,
          );
        }
      } else {
        staleLines.add(moved.line);
        if (hasRows) {
          result.warnings.push(
            `the mirror's record is for ${moved.was}, which no longer exists (this account's ${moved.what} is now ${moved.now}); nothing was restored from it, and its records and saved originals were dropped`,
          );
        }
      }
    }
    if (staleLines.size > 0) await dropFolderState(harnessId, kind, staleLines);
  }
  const rows = (await mirrorProvenance.list(harnessId)).filter((r) => !refusedLines.has(folderLineOf(kind, r)));
  const spec = MIRROR_SPECS[kind];
  const theirs = (rel: string) => primaryDocOf(harness, recorded?.primaryId, rel);
  let lastYield = Date.now();
  const yieldNow = async () => {
    if (Date.now() - lastYield >= YIELD_EVERY_MS) {
      await Bun.sleep(0);
      lastYield = Date.now();
    }
  };
  const failed = (message: string): void => void result.warnings.push(message);
  const at: KeyRecords = { harnessId, rows: new Map(rows.map((r) => [rowId(r.path, r.key), r] as const)), saved: new Map() };
  /** A row that was fully handled (restored, removed, nothing left to do, or
   *  garbage) goes away with its saved original; a kept or failed row stays so
   *  Restore can be retried. */
  const finish = async (row: MirrorProvenanceRow) => {
    await mirrorProvenance.remove(harnessId, row.path, row.key);
    await removeBackupEntry(harnessId, row.scope, row.path, row.key);
  };

  // Keys, one merged file at a time: those with records, and one whose first copy was cut short before it had any.
  const keyRowsOf = (rel: string) => [...at.rows.values()].filter((r) => r.path === rel && r.scope === "key");
  const files = new Set(rows.filter((r) => r.scope === "key").map((r) => r.path));
  /** Files whose turn has not come to its end: something may be saved of them that has no record yet. */
  const undone = new Set<string>();
  for (const rel of spec.merge) {
    if (refusedLines.has(folderLineOf(kind, { path: rel }))) continue;
    try {
      if (ownProp(await savedIn(at, rel), ABOUT_KEY)) files.add(rel);
    } catch {
      // Said when its own turn comes.
      files.add(rel);
    }
  }
  /** Plugin registries that could not be put back: what their records name is not known, so no plugin file goes. */
  const unsure = new Set<string>();
  const restoreFile = async (rel: string): Promise<void> => {
    await yieldNow();
    unsure.add(rel);
    undone.add(rel);
    const base = baseForPath(harness, rel);
    const toPath = path.join(base, rel);
    const state = destinationState(base, toPath);
    if (state === "unsafe") return failed(`${rel}: path goes through a symlink — left alone`);
    if (state === "absent") {
      // Nothing to restore into; an unrestorable original keeps its row, and one saved by a copy that stopped gets one.
      await settleRecords(at, rel, () => ({ found: false }), (row) => mirrorProvenance.upsert(row));
      const left = keyRowsOf(rel).filter((row) => row.preexisted).map((row) => row.key);
      for (const row of keyRowsOf(rel)) if (!row.preexisted) await finish(row);
      if (left.length > 0) failed(`${rel}: this account has no such file now, so its own ${left.join(", ")} could not be put back; what was saved is kept`);
      unsure.delete(rel);
      undone.delete(rel);
      return;
    }
    if (lstatOrNull(toPath)?.isSymbolicLink()) return failed(`${rel}: file is a symlink — left alone`);
    const read = readTextIfRegular(toPath, MAX_MIRROR_FILE_BYTES);
    if (!read.ok) {
      if (!read.missing) failed(`${rel}: could not be read safely — left alone`);
      return;
    }
    const outcome = rel === "config.toml"
      ? await restoreTomlKeys(at, rel, read.text, result, failed)
      : await restoreJsonKeys(at, rel, read.text, theirs, () => registryNow(INSTALLED_FILE), result, failed);
    if (!outcome) return;
    if (outcome.takenOut.size > 0) {
      // What goes from the file here is saved first, with the note a copy writes ({@link ABOUT_KEY}).
      const saving: Record<string, unknown> = { ...(await savedIn(at, rel)) };
      const about: Record<string, unknown> = {};
      for (const [key, original] of outcome.takenOut) {
        setOwn(saving, key, original);
        setOwn(about, key, { wrote: null, own: true });
      }
      await writeKeyBackups(harnessId, rel, { ...saving, [ABOUT_KEY]: about });
    }
    if (outcome.text !== null && outcome.text !== read.text) {
      // A file the mirror created that Restore empties goes away, rather
      // than staying behind as `{}` or a comment-only TOML file. "Created"
      // is the marker the mirror wrote when it made the file, never a guess
      // from the keys (an account's own `{}` or comment-only file has only
      // added keys too), and the file must still hold exactly the text the
      // mirror last wrote. No marker (rows from before it existed): kept.
      const marker = rows.find((r) => isCreatedFileMarker(r) && r.path === rel);
      if (
        marker !== undefined
        && marker.valueHash === sha256(read.text)
        && keyRowsOf(rel).every((r) => !r.preexisted)
        && isEmptyDocument(rel, outcome.text)
      ) {
        // `unlink` removes the leaf itself, never a link's target, and the
        // folders above it were checked by `destinationState`.
        unlinkSync(toPath);
        result.removed.push(rel);
      } else {
        await atomicWriteFile(toPath, outcome.text, { root: base });
      }
    }
    // Only after the file is back in place do the handled rows go.
    let left: Record<string, unknown> = { ...(await savedIn(at, rel)) };
    for (const [key, original] of outcome.takenOut) {
      setOwn(left, key, original);
      await mirrorProvenance.upsert({
        ...at.rows.get(rowId(rel, key))!, valueHash: null, srcMtimeMs: null, srcSize: null, preexisted: true, backupRef: keyBackupRef(harnessId, rel), updatedAt: Date.now(),
      });
    }
    for (const row of outcome.done) {
      await mirrorProvenance.remove(harnessId, rel, row.key);
      delete left[row.key];
    }
    // What the mirror wrote under a key is known as long as the key has a record.
    const { [WROTE_KEY]: noted, ...originals } = left;
    if (isPlainObject(noted)) {
      const gone = new Set(outcome.done.map((row) => row.key));
      const still = Object.entries(noted).filter(([key]) => !gone.has(key));
      left = still.length > 0 ? { ...originals, [WROTE_KEY]: Object.fromEntries(still) } : originals;
    }
    if (outcome.done.length > 0 || outcome.takenOut.size > 0) await writeKeyBackups(harnessId, rel, left);
    unsure.delete(rel);
    undone.delete(rel);
  };
  const restoreFiles = async (which: (rel: string) => boolean) => {
    for (const rel of files) {
      if (!which(rel)) continue;
      try {
        if (spec.merge.includes(rel)) {
          await restoreFile(rel);
          continue;
        }
        failed(`${rel}: not a mirrored file — left alone`);
        for (const r of keyRowsOf(rel)) await finish(r);
      } catch (err) {
        failed(`${rel}: could not restore — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
  /** A plugin registry of the account as it is now; a missing one is empty, and null is one that cannot be read. */
  const registryNow = (rel: string): Record<string, unknown> | null => {
    const file = path.join(root, rel);
    const state = destinationState(root, file);
    if (state !== "present") return state === "absent" ? {} : null;
    const read = readTextIfRegular(file, MAX_MIRROR_FILE_BYTES);
    return read.ok ? parseJsonObject(read.text) : null;
  };
  // The plugin registries go first: a plugin's file stays while a record the account made itself names its folder.
  const registries = kind === "claude-code" ? PLUGIN_REGISTRIES : [];
  await restoreFiles((rel) => registries.includes(rel));
  const ownFolders: string[] = [];
  for (const rel of registries) {
    const now = unsure.has(rel) ? null : registryNow(rel);
    if (!now) {
      unsure.add(rel);
      continue;
    }
    ownFolders.push(...enumeratorFor(rel)!(now).flatMap((e) => payloadFolders({ toRoot: root }, rel, getEntry(now, e).value)).filter((f) => !replacedIn(rows, f)));
  }
  let pluginFilesLeft = 0;

  // Files and links. A merged file's created-file marker is not a file the
  // mirror copied: the merged-file pass below reads it.
  for (const row of rows) {
    if (row.scope === "key" || isCreatedFileMarker(row)) continue;
    await yieldNow();
    const rel = row.path;
    const registry = row.scope === "file" && !row.preexisted ? registries.find((r) => REGISTRY_PAYLOADS[r]!.some((p) => rel.startsWith(`${p}/`))) : undefined;
    if (registry !== undefined && unsure.has(registry)) {
      pluginFilesLeft++;
      continue;
    }
    if (registry !== undefined && ownFolders.some((folder) => rel.startsWith(`${folder}/`))) {
      await finish(row);
      continue;
    }
    const abs = path.join(root, rel);
    if (!isMirrorCopyShape(kind, rel)) {
      await finish(row);
      continue;
    }
    // Only a path through a symlinked or non-directory parent is skipped. A
    // missing leaf is handled below (a preexisted original goes back), and a
    // symlink leaf is a link row's normal state, so neither is "unsafe".
    if (destinationState(root, abs) === "unsafe") {
      failed(`${rel}: path goes through a symlink — left alone`);
      continue;
    }
    const st = lstatOrNull(abs);
    try {
      if (row.scope === "file") {
        if (st && !st.isFile()) {
          failed(`${rel}: not a regular file — left alone`);
          continue;
        }
        const currentHash = st ? await hashFile(abs) : null;
        const untouched = currentHash !== null && row.valueHash !== null && currentHash === row.valueHash;
        if (row.preexisted) {
          const original = await readBackup(fileBackupRef(harnessId, rel));
          if (!original) {
            failed(`${rel}: the saved original is missing — left alone`);
          } else if (st && !untouched) {
            result.kept.push(rel);
            failed(`${rel}: edited since the mirror wrote it — kept, original not restored`);
          } else {
            // The mode goes on the temp file before the rename: a chmod of the
            // final path afterwards would follow a symlink swapped in there.
            const mode = await readBackupMode(harnessId, rel);
            await atomicWriteFile(abs, original, { root, ...(mode !== null ? { mode } : {}) });
            // Test seam: pause after the restored original is in place (and
            // before any later bookkeeping), so a test can deterministically
            // swap in a link and prove nothing chmods through it.
            await mirrorHoldPoint(harnessId, "restore-file-written");
            result.restored.push(rel);
            await finish(row);
          }
        } else if (!st) {
          await finish(row);
        } else if (untouched) {
          unlinkSync(abs);
          pruneEmptyDirsUnder(root, path.dirname(abs));
          result.removed.push(rel);
          await finish(row);
        } else {
          result.kept.push(rel);
          failed(`${rel}: edited since the mirror wrote it — kept`);
        }
      } else {
        const current = st?.isSymbolicLink() ? readlinkSync(abs) : null;
        if (st && current === null) {
          failed(`${rel}: no longer a link — left alone`);
          continue;
        }
        const untouched = current !== null && current === row.valueHash;
        if (row.preexisted) {
          const original = await readBackup(linkRef(harnessId, rel));
          if (!original) {
            failed(`${rel}: the saved original link is missing — left alone`);
          } else if (st && !untouched) {
            result.kept.push(rel);
            failed(`${rel}: link changed since the mirror wrote it — kept, original not restored`);
          } else {
            ensurePlainDirUnder(root, path.dirname(abs));
            sweepStaleTempFiles(path.dirname(abs));
            const tmp = path.join(path.dirname(abs), `.agetor-tmp-${randomUUID()}`);
            symlinkSync(original.toString("utf8"), tmp);
            renameSync(tmp, abs);
            result.restored.push(rel);
            await finish(row);
          }
        } else if (!st) {
          await finish(row);
        } else if (untouched) {
          unlinkSync(abs);
          result.removed.push(rel);
          await finish(row);
        } else {
          result.kept.push(rel);
          failed(`${rel}: link changed since the mirror wrote it — kept`);
        }
      }
    } catch (err) {
      failed(`${rel}: could not restore — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (pluginFilesLeft > 0) failed(`plugins: ${pluginFilesLeft} file${pluginFilesLeft === 1 ? "" : "s"} left in place, because what still uses them could not be read`);
  await restoreFiles((rel) => !registries.includes(rel));

  // A created-file marker whose file has no key rows left has nothing more to
  // say (its file was removed, or the account keeps it).
  for (const marker of rows) {
    if (!isCreatedFileMarker(marker)) continue;
    if (!(await mirrorProvenance.listForPath(harnessId, marker.path)).some((r) => r.scope === "key")) {
      await mirrorProvenance.remove(harnessId, marker.path, marker.key);
    }
  }

  if (undone.size === 0 && (await mirrorProvenance.list(harnessId)).length === 0) {
    await removeMirrorBackups(harnessId);
    // Back to its own originals: the next mirror starts from scratch, and
    // records the primary's folder afresh.
    await mirrorSources.deleteForHarness(harnessId);
  }
  return result;
}

/** A merged file's text that holds nothing: a JSON object with nothing but empty ones in it, or a
 *  TOML file of blank and comment lines only. */
function isEmptyDocument(rel: string, text: string): boolean {
  if (rel === "config.toml") return text.split(/\r?\n/).every((l) => l.trim() === "" || l.trim().startsWith("#"));
  const isEmpty = (value: unknown): boolean => isPlainObject(value) && Object.values(value).every(isEmpty);
  return isEmpty(parseJsonObject(text));
}

interface KeyRestore {
  /** The new text, or null when nothing changed. */
  text: string | null;
  /** Rows fully handled (their saved originals can go). */
  done: MirrorProvenanceRow[];
  /** Entries taken out whose own part could not stand alone, with it: {@link isTakenOut}. */
  takenOut: ReadonlyMap<string, unknown>;
}

/** True for an on/off entry whose server `doc` has in the pair's other list. */
function switchedTheOtherWay(doc: Record<string, unknown>, entry: JsonEntry): boolean {
  if (entry.member === undefined) return false;
  const list = entry.segs[entry.segs.length - 1]!;
  return getEntry(doc, { ...entry, segs: [...entry.segs.slice(0, -1), oppositeToggleList(list)] }).found;
}

/**
 * The merged file `rel` of the account `target` was mirrored from, to tell its parts from the account's in a value an earlier
 * version left ({@link ownGuessed}). Null when there is no such account, or its file cannot be read safely.
 */
async function primaryDocOf(target: Harness, recordedId: string | undefined, rel: string): Promise<Record<string, unknown> | null> {
  const id = recordedId ?? (await harnessStacks.getByMember(target.id))?.members[0]?.harnessId;
  const primary = id === undefined || id === target.id ? null : await harnesses.getByIdOrKind(id);
  if (!primary || primary.kind !== target.kind || primary.kind !== "claude-code") return null;
  const fromRoot = mirrorRootFor(primary);
  const fromJson = claudeJsonDirFor(primary);
  if (rootsRedirectRefusal([[fromRoot, "the primary's config directory"], [fromJson, "the primary's .claude.json directory"]])) return null;
  return readPrimaryDoc({ fromRoot, fromJson, toRoot: mirrorRootFor(target), guard: linkGuardOf(primary.kind, primary, target) }, rel);
}

/** Put the merged JSON file `rel` back: each entry is what the account has of its own in it ({@link ownIn}), and what is saved. */
async function restoreJsonKeys(
  at: KeyRecords,
  rel: string,
  text: string,
  primary: (rel: string) => Promise<Record<string, unknown> | null>,
  plugins: () => Record<string, unknown> | null,
  result: MirrorRestoreResult,
  failed: (m: string) => void,
): Promise<KeyRestore | null> {
  const doc = parseJsonObject(text);
  const enumerate = enumeratorFor(rel);
  if (!doc || !enumerate) {
    failed(`${rel}: not a JSON object — left alone`);
    return null;
  }
  const index = new Map(enumerate(doc).map((e) => [e.key, e] as const));
  const entryOf = (key: string) => index.get(key) ?? entryForKey(rel, key, doc);
  await settleRecords(at, rel, (key) => getEntry(doc, entryOf(key)), (row) => mirrorProvenance.upsert(row));
  const rows = [...at.rows.values()].filter((r) => r.path === rel && r.scope === "key");
  const done: MirrorProvenanceRow[] = [];
  const takenOut = new Map<string, unknown>();
  let changed = false;
  let theirs: Record<string, unknown> | null | undefined;
  // What the mirror added goes first: a server it switched the other way must
  // be out of one on/off list before the original goes back into the other.
  for (const row of inTurn([...rows.filter((r) => !r.preexisted), ...rows.filter((r) => r.preexisted)])) {
    const { key } = row;
    const entry = entryOf(key);
    const now = getEntry(doc, entry);
    const name = `${rel}:${key}`;
    if (saysHowToRead(rel, key, doc)) {
      done.push(row);
      continue;
    }
    let own = await ownIn(at, rel, key, undefined, now);
    if (own.wrote === null) {
      if (theirs === undefined) theirs = await primary(rel);
      const their = theirs ? getEntry(theirs, entry) : { found: false };
      if (their.found) own = await ownIn(at, rel, key, their.value, now);
    }
    if (own.unreadable) {
      failed(`${name}: the saved original is missing — left alone`);
      continue;
    }
    if (now.found && entry.member !== undefined && row.preexisted) {
      // The account put the name back itself: the original is in place.
      done.push(row);
      continue;
    }
    const back = own.original;
    const there = now.found && back !== undefined && sameEntry(rel, back, now.value);
    const kept = now.found && back !== undefined && (own.changed || own.guess !== undefined);
    const keep = (why: string) => {
      result.kept.push(name);
      failed(`${name}${why}`);
    };
    const keepOwn = () => {
      if (own.guess) keep(` ${UNSURE} — kept${own.guess === "over" ? ", in place of what was saved" : ""}`);
      else keep(`: edited since the mirror wrote it — kept${there && row.preexisted ? ", original not restored" : own.overtaken ? ", in place of what was saved" : ""}`);
    };
    if (there) {
      if (kept) keepOwn();
      else done.push(row);
      continue;
    }
    if (rel === MARKETPLACES_FILE && now.found && !(back !== undefined && stands(rel, key, back))) {
      const registry = plugins();
      const installed = isPlainObject(registry?.plugins) ? Object.entries(registry.plugins) : [];
      if (!registry || installed.some(([id, value]) => pluginMarketplace(id) === key && !(Array.isArray(value) && value.length === 0))) {
        keep(registry ? ": a plugin this account has of its own comes from it — kept" : `: ${INSTALLED_FILE} could not be read, so it is not known what comes from it — kept`);
        if (!registry) continue;
        const left = mergedParts(rel, key, back ?? {}, coreIn(rel, key, now.value));
        if (!sameEntry(rel, now.value, left)) {
          setEntry(doc, entry, left);
          changed = true;
        }
        done.push(row);
        continue;
      }
    }
    if (back !== undefined && !stands(rel, key, back)) {
      keep(`: what this account had added to it means nothing without a ${coreOf(rel, key)!.needs}, so it is not in the file; it is still saved`);
      takenOut.set(key, back);
    } else if (back !== undefined) {
      if (!now.found && switchedTheOtherWay(doc, entry)) {
        keep(": this account has since switched the server the other way — kept, original not restored");
        continue;
      }
      if (kept) keepOwn();
      else result.restored.push(name);
      setEntry(doc, entry, back);
      done.push(row);
      changed = true;
      continue;
    } else {
      done.push(row);
      if (now.found) result.removed.push(name);
    }
    if (now.found) {
      deleteEntry(doc, entry);
      changed = true;
    }
  }
  return { text: changed ? renderJsonLike(doc, text) : null, done, takenOut };
}

async function restoreTomlKeys(
  at: KeyRecords,
  rel: string,
  text: string,
  result: MirrorRestoreResult,
  failed: (m: string) => void,
): Promise<KeyRestore | null> {
  // Split once: keys are independent, so the values to compare against are the
  // ones the file holds now.
  const { blocks } = splitToml(text);
  const values = collectTomlValues(
    blocks,
    splitTopLevelAssignments(blocks.filter((b) => b.header === "").map((b) => b.text).join("\n")).assignments,
  );
  await settleRecords(at, rel, (key) => (values.has(key) ? { found: true, value: values.get(key) } : { found: false }), (row) => mirrorProvenance.upsert(row));
  const takenOut = new Map<string, unknown>();
  let current = text;
  const done: MirrorProvenanceRow[] = [];
  /** What goes back, once everything that only the mirror added is out: what was taken out last, so that its place is free. */
  const back: [MirrorProvenanceRow, string, string][] = [];
  for (const row of inTurn([...at.rows.values()].filter((r) => r.path === rel && r.scope === "key"))) {
    const value = values.get(row.key);
    const name = `${rel}:${row.key}`;
    const own = await ownIn(at, rel, row.key, undefined, value === undefined ? { found: false } : { found: true, value });
    if (own.unreadable) {
      failed(`${name}: the saved original is missing — left alone`);
    } else if (value !== undefined && own.value === value) {
      // All of it is the account's own.
      if (own.changed) {
        result.kept.push(name);
        failed(`${name}: edited since the mirror wrote it — kept${row.preexisted ? ", original not restored" : ""}`);
      } else done.push(row);
    } else if (own.original !== undefined) {
      back.push([row, name, String(own.original)]);
    } else {
      if (value !== undefined) {
        current = replaceTomlKey(current, row.key, null);
        result.removed.push(name);
      }
      done.push(row);
    }
  }
  const fits = await putTomlBack(current, back.map(([row, , original]) => [row.key, original] as const), { lastYield: Date.now() });
  current = fits.text;
  for (const [row, name] of back) {
    if (!fits.back.has(row.key)) {
      failed(`${name}: it does not fit into the file as it is now — left alone, the saved original is kept`);
      continue;
    }
    result.restored.push(name);
    done.push(row);
  }
  return { text: current === text ? null : current, done, takenOut };
}

/** Remove empty plain directories from `start` upwards below `root` (never an
 *  allowlist entry's own top directory). */
function pruneEmptyDirsUnder(root: string, start: string): void {
  let cur = path.resolve(start);
  const base = path.resolve(root);
  for (;;) {
    const rel = path.relative(base, cur);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel) || !rel.includes(path.sep)) return;
    const st = lstatOrNull(cur);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
    try {
      if (readdirSync(cur).length > 0) return;
      rmdirSync(cur);
    } catch {
      return;
    }
    cur = path.dirname(cur);
  }
}

/**
 * Merge two `installed_plugins.json` documents. The top level is
 * `{ version, plugins: { "plugin@marketplace": InstallRecord[] } }`; a plugin
 * normally has one record per install scope (`user`, `project`, `local`) and
 * a `project`/`local` record also names the `projectPath` it was installed
 * for — so one plugin can hold several project records at once.
 *
 * The primary wins on an install identity it defines, the backup keeps the
 * identities the primary does not. A record without a `scope` (an older or
 * unexpected shape) falls back to full-record identity so it is still deduped
 * rather than duplicated. Exported for the merge unit tests.
 */
export function mergeInstalledPluginsJson(
  primary: Record<string, unknown>,
  backup: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...backup };
  for (const [key, value] of Object.entries(primary)) {
    const existing = merged[key];
    if (key === "plugins" && isPlainObject(value) && isPlainObject(existing)) {
      const plugins: Record<string, unknown> = { ...existing };
      for (const [pluginKey, pluginValue] of Object.entries(value)) {
        const backupValue = plugins[pluginKey];
        plugins[pluginKey] = Array.isArray(pluginValue) && Array.isArray(backupValue)
          ? mergeInstallRecords(pluginValue, backupValue)
          : pluginValue;
      }
      merged[key] = plugins;
    } else if (Array.isArray(value) && Array.isArray(existing)) {
      merged[key] = mergeInstallRecords(value, existing);
    } else if (isPlainObject(value) && isPlainObject(existing)) {
      merged[key] = deepMerge(value, existing);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function installIdentity(record: unknown): string {
  if (isPlainObject(record) && typeof record.scope === "string") {
    const projectPath = typeof record.projectPath === "string" ? record.projectPath : "";
    return `scope:${record.scope}\u0000project:${projectPath}`;
  }
  try {
    return `record:${JSON.stringify(record)}`;
  } catch {
    return `record:${String(record)}`;
  }
}

/** Primary-first union of install records keyed by install identity —
 *  `scope` plus `projectPath` when present (full-record identity when the
 *  scope is missing).
 *
 *  Keying by scope alone collapsed a plugin's several `project` records (real
 *  registries carry one per `projectPath`) AND dropped the backup's own
 *  project records whenever both accounts had the plugin (R17-M1). The
 *  `projectPath` is the identity of a project-scope install, so it must be
 *  part of the key; a `user` record has no `projectPath` and therefore still
 *  dedupes to one. */
export function mergeInstallRecords(primary: unknown[], backup: unknown[]): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const record of [...primary, ...backup]) {
    const key = installIdentity(record);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(record);
  }
  return out;
}

/** Deep-copy `value`, replacing the `from` path prefix on every string. Used
 *  only for the plugin registries, whose `installPath`/`installLocation`
 *  values are absolute paths into the source account. A string outside the
 *  prefix is left byte-identical. */
export function rewritePathPrefixes(value: unknown, from: string, to: string): unknown {
  if (typeof value === "string") {
    if (value === from) return to;
    if (value.startsWith(`${from}${path.sep}`)) return `${to}${value.slice(from.length)}`;
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => rewritePathPrefixes(item, from, to));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = rewritePathPrefixes(item, from, to);
    }
    return out;
  }
  return value;
}

/** Re-exported so the security review's paths list has one source. */
export { MIRROR_SPECS, isNeverCopyPath };
