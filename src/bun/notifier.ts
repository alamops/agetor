/**
 * Resolves and builds argv for AgetorNotifier.app — our own native arm64
 * helper (native/notifier/, built by scripts/build-notifier.ts) that posts a
 * notification whose click opens `agetor://task/<id>` (see deep-link.ts).
 * Electrobun's own `Utils.showNotification` cannot carry a click URL and has
 * no identifier control, so we ship our own signed arm64
 * UNUserNotificationCenter helper. No third-party binary, no Rosetta.
 *
 * Task notifications post under one fixed id per task
 * (`taskNotificationId`), so a newer event replaces the task's entry and
 * shows on top; the helper decides the sound from what is still delivered
 * (see src/shared/os-notification.ts and the helper's header comment for the
 * CLI contract, including the `--remove` and `--list` modes).
 *
 * Pure and side-effect-free at import time so every function is trivially
 * unit-testable without spawning anything.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { buildTaskDeepLink } from "./deep-link.ts";
import { IS_WINDOWS } from "./platform.ts";
import { WINDOWS_NOTIFIER_SCRIPT } from "./windows-notifier-script.ts";
import { launchedBy } from "./daemon-mode.ts";
import {
  notificationUrgency,
  remoteDeviceNotificationId,
  soundOverUrgencies,
  taskNotificationId,
  type DeliveredUrgency,
  type NotificationKind,
  type RemovableNotificationKind,
  type NotificationUrgency,
} from "../shared/os-notification.ts";

/**
 * The helper's executable path inside the packaged .app: binaries are copied under
 * `Contents/Resources/app/bin` at build time (electrobun.config.ts build.copy
 * maps `vendor/notifier` there, giving `bin/AgetorNotifier.app`).
 */
function bundledNotifierExe(): string {
  const bin = path.join(path.dirname(process.execPath), "..", "Resources", "app", "bin");
  if (IS_WINDOWS) return path.join(bin, "notifier.ps1");
  return path.join(bin, "AgetorNotifier.app", "Contents", "MacOS", "notifier");
}

/**
 * The locally-built helper, used when running from source (`bun run dev`)
 * rather than the packaged .app. Resolved relative to this module's location
 * inside the repo (src/bun/ -> repo root -> vendor/notifier/...).
 */
function devNotifierExe(): string {
  if (IS_WINDOWS) {
    return path.join(import.meta.dir, "..", "..", "vendor", "notifier", "notifier.ps1");
  }
  return path.join(
    import.meta.dir, "..", "..",
    "vendor", "notifier", "AgetorNotifier.app", "Contents", "MacOS", "notifier",
  );
}

/**
 * Single source of truth for the notifier helper path. Precedence:
 *   1. AGETOR_NOTIFIER_BIN env override (tests + power users) — returned
 *      as-is.
 *   2. The helper bundled inside the packaged app.
 *   3. The locally-built helper under vendor/ (dev runs from source).
 *   4. The installed Agetor.app's helper (`resolveInstalledAppNotifier`), only
 *      for a core that is meant to act as the installed app's background host:
 *      one the login item launched (`AGETOR_LAUNCHED_BY=login-item`), or an
 *      explicit `AGETOR_NOTIFIER_USE_INSTALLED_APP=1` opt-in. A dev or
 *      worktree core running from source must NOT post through the release
 *      app's helper: the notification would carry the release bundle's
 *      identity and its click would open the release app, not this core.
 *
 * Returns `null` if nothing resolves. The deep-link notification is an
 * enhancement, so callers treat `null` (and a non-zero exit — e.g. the user
 * denied notification permission) as "post a plain Utils.showNotification
 * instead" (see task-notifier.ts).
 */
/**
 * Windows' notifier is a PowerShell script bundled inside the Bun main bundle
 * as text (no `.ps1` file on disk: a packaged `.ps1` under `Resources/app/bin`
 * is a common antivirus false positive target, and Windows can block creating
 * it). `resolveNotifier` returns this sentinel; `notifierArgv` turns it into a
 * `powershell.exe -EncodedCommand` invocation with the script and its args
 * embedded, so there is no file and no cmd.exe quoting surface.
 */
export const WINDOWS_INLINE_NOTIFIER = "agetor-inline-notifier";

export function resolveNotifier(
  opts: { env?: NodeJS.ProcessEnv; exists?: (p: string) => boolean; installedApp?: () => string | null } = {},
): string | null {
  const env = opts.env ?? process.env;
  const override = env.AGETOR_NOTIFIER_BIN;
  if (override) return override;
  if (IS_WINDOWS) return WINDOWS_INLINE_NOTIFIER;

  const exists = opts.exists ?? existsSync;
  for (const candidate of [bundledNotifierExe(), devNotifierExe()]) {
    if (exists(candidate)) return candidate;
  }
  if (!mayUseInstalledAppNotifier(env)) return null;
  return (opts.installedApp ?? resolveInstalledAppNotifier)();
}

/**
 * Whether this process may post through the installed Agetor.app's helper:
 * the login item's background core (which is the installed app's host), or an
 * explicit `AGETOR_NOTIFIER_USE_INSTALLED_APP=1`. Everything else — a dev
 * core, an agetor worktree, a test — resolves only its own bundle/vendor
 * helper.
 */
export function mayUseInstalledAppNotifier(env: NodeJS.ProcessEnv = process.env): boolean {
  return launchedBy(env) === "login-item" || env.AGETOR_NOTIFIER_USE_INSTALLED_APP === "1";
}

/**
 * The resolved helper's `.app` bundle path (the parent of Contents/MacOS/…),
 * or null when the helper isn't a real bundle (e.g. an `AGETOR_NOTIFIER_BIN`
 * override pointing at a bare binary, or nothing resolved). Used to register
 * the bundle with LaunchServices so a notification click can relaunch it — we
 * spawn the inner Mach-O directly, which doesn't guarantee LS registration.
 */
export function resolveNotifierApp(): string | null {
  const exe = resolveNotifier();
  if (!exe) return null;
  const suffix = path.join("AgetorNotifier.app", "Contents", "MacOS", "notifier");
  if (!exe.endsWith(suffix)) return null;
  // <app>/Contents/MacOS/notifier -> <app>
  return path.dirname(path.dirname(path.dirname(exe)));
}

export interface NotifierOptions {
  title: string;
  body?: string;
  subtitle?: string;
  /**
   * The helper plays the default sound unless muted. Only an explicit
   * `silent === true` passes `--silent`; `false`/`undefined` let the sound
   * play (the normal case — the /notifications route sends a real boolean).
   */
  silent?: boolean;
  /** Deep-link URL to open on click, e.g. buildTaskDeepLink(taskId). */
  url?: string;
  /**
   * Fixed Notification Center request id (`taskNotificationId(taskId)`).
   * Without one the helper posts under a random id (the pre-dedupe
   * behavior) and never reads the delivered list.
   */
  id?: string;
  /** Event kind, stored on the entry so a conditional removal can match it. */
  kind?: NotificationKind;
  /** Stored on the entry so a later post can decide whether it escalates. */
  urgency?: NotificationUrgency;
  /** Delivered urgencies this post plays its sound over (`soundOverUrgencies`). */
  soundOver?: readonly DeliveredUrgency[];
}

/**
 * Builds the argv to pass to the notifier helper AFTER its path. Flag order is
 * fixed (title, message, subtitle, url, silent, id, kind, urgency, then one
 * `--sound-over` per entry) so output is deterministic and easy to assert on
 * in tests; the newer flags come last so the original order is unchanged. The
 * helper requires `--message` (empty allowed). Identity/icon come from the
 * helper's own signed bundle ("Agetor"), so there is no `--sender`.
 */
/**
 * The full argv for a helper call. The macOS helper is a bare Mach-O; the
 * Windows helper is a PowerShell script (no compiler/build toolchain needed),
 * so it runs under `powershell.exe -File`. Other platforms return the binary
 * plus args unchanged.
 */
export function notifierArgv(bin: string, args: readonly string[]): string[] {
  if (IS_WINDOWS) {
    if (bin === WINDOWS_INLINE_NOTIFIER) return windowsInlineNotifierArgv(args);
    if (/\.ps1$/i.test(bin)) {
      return [windowsPowershellExe(), "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", bin, ...args];
    }
  }
  return [bin, ...args];
}

function windowsPowershellExe(): string {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/**
 * The argv that runs the inline Windows helper under `powershell.exe -EncodedCommand`. Every arg is data, never
 * expression text, and some are written by an agent (the title and the body). So none is put into the command as a
 * string literal at all: PowerShell treats U+2018, U+2019, U+201A and U+201B as quote characters too, and doubling only
 * `'` let a typographic quote close the literal and run what followed. Each arg goes as base64 (letters, digits, `+/=`:
 * nothing that can end a literal, open a subexpression or break a line) and is decoded inside the script. Exported for
 * its test, which runs on every platform.
 */
export function windowsInlineNotifierArgv(args: readonly string[]): string[] {
  const argsB64 = args.map((a) => `'${Buffer.from(a, "utf8").toString("base64")}'`).join(",");
  const scriptB64 = Buffer.from(WINDOWS_NOTIFIER_SCRIPT, "utf8").toString("base64");
  const command =
    `$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${scriptB64}'));`
    + `$a=@(@(${argsB64}) | ForEach-Object { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($_)) });`
    + `& ([ScriptBlock]::Create($s)) @a`;
  return [
    windowsPowershellExe(), "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass",
    "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64"),
  ];
}

export function buildNotifierArgs(o: NotifierOptions): string[] {
  const args: string[] = ["--title", o.title, "--message", o.body ?? ""];

  if (o.subtitle) args.push("--subtitle", o.subtitle);
  if (o.url) args.push("--url", o.url);
  if (o.silent === true) args.push("--silent");
  if (o.id) args.push("--id", o.id);
  if (o.kind) args.push("--kind", o.kind);
  if (o.urgency) args.push("--urgency", o.urgency);
  for (const u of o.soundOver ?? []) args.push("--sound-over", u);

  return args;
}

/**
 * The full post argv for a task notification: the task's deep link, its
 * fixed id, the kind (when known), the kind's urgency and the escalation
 * table the helper applies against the delivered entry.
 */
export function buildTaskNotifierPostArgs(n: {
  title: string;
  body?: string;
  subtitle?: string;
  silent?: boolean;
  taskId: string;
  kind?: NotificationKind;
}): string[] {
  const urgency = notificationUrgency(n.kind);
  return buildNotifierArgs({
    title: n.title,
    body: n.body,
    subtitle: n.subtitle,
    silent: n.silent,
    url: buildTaskDeepLink(n.taskId),
    id: taskNotificationId(n.taskId),
    kind: n.kind,
    urgency,
    soundOver: soundOverUrgencies(urgency),
  });
}

/**
 * Every delivered urgency: a device alert plays its sound over whatever entry the device still has on screen. Each one is
 * a security event (a phone paired or revoked, an approval sent from it), so a revoke that replaces an unread "paired"
 * banner must not arrive silently (N2).
 */
const DEVICE_SOUND_OVER: readonly DeliveredUrgency[] = ["needs-you", "quiet", "unknown"];

/**
 * The post argv for a device notification (paired, revoked, a session ended): one fixed id per device, so a newer one
 * replaces the device's entry. No deep link (nothing to open) and no kind; urgency `needs-you` and every urgency in
 * `--sound-over`, so the replacement still plays its sound. The helper takes any `--id`.
 */
export function buildDeviceNotifierPostArgs(n: { title: string; body?: string; deviceId: string }): string[] {
  return buildNotifierArgs({
    title: n.title,
    body: n.body,
    id: remoteDeviceNotificationId(n.deviceId),
    urgency: "needs-you",
    soundOver: DEVICE_SOUND_OVER,
  });
}

/**
 * Argv for the helper's remove mode: drops the entry with `id` plus any
 * old-style entry carrying `url`; with `ifKinds`, only entries whose stored
 * kind is listed. Never asks for notification permission.
 */
export function buildNotifierRemoveArgs(o: {
  id: string;
  url: string;
  ifKinds?: readonly RemovableNotificationKind[];
}): string[] {
  const args = ["--remove", "--id", o.id, "--url", o.url];
  for (const k of o.ifKinds ?? []) args.push("--if-kind", k);
  return args;
}

/** Argv for the helper's list mode: prints each delivered `agetor://` url, one per line. */
export function buildNotifierListArgs(): string[] {
  return ["--list"];
}

// Acks. A helper built before the per-task id existed (a stale
// vendor/notifier under `bun run dev`) ignores `--id`, `--remove` and
// `--list`: posts still go out under random ids, and `--remove`/`--list` read
// as a click relaunch that waits ten seconds and exits 0 with no output. The
// helper prints these lines so agetor can tell it apart from a real success.

/** The first stdout line of the helper's `--list` mode. */
export const NOTIFIER_LIST_HEADER = "agetor-notifier list";

/** Whether `--list` stdout starts with {@link NOTIFIER_LIST_HEADER}. */
export function notifierListAcked(stdout: string): boolean {
  return stdout.split("\n", 1)[0]?.trim() === NOTIFIER_LIST_HEADER;
}

/** Whether `--remove` stdout carries the helper's `removed <n>` line. */
export function notifierRemoveAcked(stdout: string): boolean {
  return /^removed \d+$/m.test(stdout);
}

/** Whether a post's stdout confirms it was delivered under `id`. */
export function notifierPostAcked(stdout: string, id: string): boolean {
  return stdout.split("\n").some((line) => line.trim() === `posted ${id}`);
}

/** The helper's path under an Agetor.app bundle. */
const APP_NOTIFIER_SUFFIX = path.join(
  "Contents", "Resources", "app", "bin", "AgetorNotifier.app", "Contents", "MacOS", "notifier",
);

/**
 * The installed Agetor.app's helper, for processes that aren't the app (the
 * CLI, a background core): `AGETOR_NOTIFIER_BIN` wins (returned as-is), else
 * the helper in `/Applications/Agetor.app`, else in `~/Applications/Agetor.app`
 * (the two places the login item may be registered from), else null. Posting
 * through the same signed helper keeps these posts in the app's Notification
 * Center scope, so they share the per-task id with the app's own posts.
 * `home` and `exists` are test seams; the home is read at call time.
 */
export function resolveInstalledAppNotifier(
  opts: { home?: string; exists?: (p: string) => boolean } = {},
): string | null {
  const override = process.env.AGETOR_NOTIFIER_BIN;
  if (override) return override;
  const exists = opts.exists ?? existsSync;
  const home = opts.home ?? homedir();
  for (const root of ["/Applications", path.join(home, "Applications")]) {
    const candidate = path.join(root, "Agetor.app", APP_NOTIFIER_SUFFIX);
    if (exists(candidate)) return candidate;
  }
  return null;
}
