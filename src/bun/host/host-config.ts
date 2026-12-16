// Every clock of the host, in one place (docs/plans/agent-host-claude-sdk.md §3.1 rules 5
// and 6, §7.8). No other host file reads an `AGETOR_*` variable. The defaults are the plan's
// numbers; tests lower them through the environment, which is honoured only where the
// repository's other test seams are (`NODE_ENV=test` or `AGETOR_E2E_HARNESS_SEAMS=1`), and
// only inside the host: the agent's environment is exactly `launch.env` and never sees them.

export interface HostConfig {
  /** Rule 5: how often the host checks that `<id>.json` still exists. */
  stateCheckMs: number;
  /** Rule 6: an `acp` host with no core closes its agent this long after the last prompt got its
   *  reply, or after start or the last disconnect when no prompt was ever sent. */
  acpNoCoreCloseMs: number;
  /** Rule 5: how often the idle check looks at `isBusy()` (the idle time itself is `launch.idleMs`). */
  idlePollMs: number;
  /** `endVerified`: SIGTERM, then this long before SIGKILL (plan §3.5). */
  termWaitMs: number;
  /** `endVerified`: how long to wait for a pid whose checks failed (plan §3.5). */
  unverifiedWaitMs: number;
  /** Closing an agent's stdin and waiting this long for it to leave before it is signalled. */
  stdinCloseGraceMs: number;
  /** After the agent exits, how long its output pipes get to drain: a background child that
   *  inherited them must not stop the `exit` record. */
  pipeDrainMs: number;
  /** When the host exits, how long the connected core gets to receive the last records. */
  exitFlushMs: number;
  /** How long a connection may stay silent before `hello`. */
  handshakeMs: number;
  /** `unix` or `tcp`; unset means the platform's (tcp on Windows). */
  transport: "unix" | "tcp" | null;
  /** Where the fallback socket folder `agetor-<uid>` is made; null means `/tmp`. Tests only. */
  tmpBase: string | null;
}

export const DEFAULT_HOST_CONFIG: HostConfig = {
  stateCheckMs: 30_000,
  acpNoCoreCloseMs: 60_000,
  idlePollMs: 1_000,
  termWaitMs: 5_000,
  unverifiedWaitMs: 90_000,
  stdinCloseGraceMs: 2_000,
  pipeDrainMs: 2_000,
  exitFlushMs: 2_000,
  handshakeMs: 10_000,
  transport: null,
  tmpBase: null,
};

const ENV_KEYS: ReadonlyArray<[keyof HostConfig, string]> = [
  ["stateCheckMs", "AGETOR_HOST_STATE_CHECK_MS"],
  ["acpNoCoreCloseMs", "AGETOR_HOST_ACP_NO_CORE_CLOSE_MS"],
  ["idlePollMs", "AGETOR_HOST_IDLE_POLL_MS"],
  ["termWaitMs", "AGETOR_HOST_TERM_WAIT_MS"],
  ["unverifiedWaitMs", "AGETOR_HOST_UNVERIFIED_WAIT_MS"],
  ["stdinCloseGraceMs", "AGETOR_HOST_STDIN_CLOSE_GRACE_MS"],
  ["pipeDrainMs", "AGETOR_HOST_PIPE_DRAIN_MS"],
  ["exitFlushMs", "AGETOR_HOST_EXIT_FLUSH_MS"],
  ["handshakeMs", "AGETOR_HOST_HANDSHAKE_MS"],
];

/** Whether this process may take its timers from the environment. */
export function hostSeamsAllowed(env: Record<string, string | undefined>): boolean {
  return env.NODE_ENV === "test" || env.AGETOR_E2E_HARNESS_SEAMS === "1";
}

/**
 * The host's configuration: the defaults, then `env` when test seams are allowed, then
 * `overrides` (a host started in-process by a test). A value that isn't a positive integer
 * is ignored.
 */
export function resolveHostConfig(
  env: Record<string, string | undefined>,
  overrides: Partial<HostConfig> = {},
): HostConfig {
  const config: HostConfig = { ...DEFAULT_HOST_CONFIG };
  if (hostSeamsAllowed(env)) {
    for (const [key, name] of ENV_KEYS) {
      const raw = env[name];
      if (raw === undefined || !/^\d+$/.test(raw)) continue;
      const n = Number(raw);
      if (n > 0) (config[key] as number) = n;
    }
    const transport = env.AGETOR_HOST_TRANSPORT;
    if (transport === "unix" || transport === "tcp") config.transport = transport;
    if (env.AGETOR_HOST_TMP_BASE) config.tmpBase = env.AGETOR_HOST_TMP_BASE;
  }
  return { ...config, ...overrides };
}
