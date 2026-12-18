/**
 * Event-loop-lag monitor (docs/plans/non-blocking-session-restore.md, T3 /
 * decision C).
 *
 * The Bun main process is ONE thread: a synchronous stretch of work (a
 * `bun:sqlite` query, a big `readFileSync` + `JSON.parse`, a `VACUUM`) stalls
 * every HTTP route, SSE stream, host call and pipeline runner at once. Before
 * this module existed such a stall was invisible — the only symptom was every
 * other task panel sitting on `Loading messages…` — so this is the breadcrumb
 * that names the operation responsible.
 *
 * How it works:
 *   - A `.unref()`'d `setTimeout` chain samples the loop every `sampleMs`.
 *     A tick that fires `lag = elapsed − sampleMs` late means something held
 *     the thread for about that long. A lag of at least `stallMs` is a stall.
 *   - Call sites bracket suspect work with `beginLagLabel(label, ctx?)`, which
 *     returns a disposer. The sampler only gets to run AFTER the blocking
 *     stretch ends — by which point the disposer has usually already run — so
 *     attribution can't just peek at the live stack. Every label records its
 *     `[begin, end]` interval, and a stall is attributed to the label whose
 *     interval overlaps the late period (expected fire time → actual fire
 *     time) the most, preferring the most recently begun of the near-ties
 *     (the innermost, for properly nested labels; for labels that interleave
 *     across `await`s — several tasks' watchers restoring at once — the one
 *     begun last is the work that actually reached the blocking call). A
 *     `beginLagLabel → Bun.sleepSync(1200) → dispose` sequence therefore still
 *     reports that label.
 *   - A stall logs exactly one `console.warn` line and calls the installed
 *     sink once with `{ lagMs, label, ctx }` (the orchestrator turns a labelled
 *     task's stall into a status line on its run). Back-to-back stalls under
 *     the same label collapse into the first report: a chunked job that blocks
 *     on every chunk is one problem, not forty log lines.
 *
 * Deliberately a leaf: ZERO imports from the rest of `src/bun`, so db.ts,
 * claude-subagents.ts, claude-session-tailer.ts, the orchestrator and the server can all
 * import it without a cycle.
 *
 * Enablement: on by default, EXCEPT under `bun test` (`NODE_ENV === "test"`)
 * where a sampler would add timers and noise to every suite. `AGETOR_LAG_MONITOR=1`
 * forces it on anywhere, `=0` forces it off anywhere; the `force` option of
 * `startLagMonitor` is the programmatic override for the unit test and wins
 * over both.
 */

/** Which task (and run, when known) a labelled operation is working for. */
export interface LagContext {
  taskId: string;
  runId?: string;
}

/** One reported stall. `label` is null when no labelled operation overlapped it. */
export interface LagStall {
  lagMs: number;
  label: string | null;
  ctx: LagContext | null;
}

/** Process resource counters, read with `process.resourceUsage()` at every tick
 *  (one `getrusage` call). Process-wide: they include the worker threads. */
export interface LagUsageSnapshot {
  /** User + system CPU time, in milliseconds. */
  cpuMs: number;
  /** Page faults that needed I/O: memory paged back in from swap or a file. */
  majorFaults: number;
  /** Times the kernel took the CPU away from a runnable thread. */
  involuntarySwitches: number;
}

/** What the process did during a stall, from the counters at the tick before it
 *  and at the tick that noticed it. Tells the three causes apart: CPU time close
 *  to the stall's length means real computation, many major faults mean the
 *  process was paging (memory pressure), and neither means the thread waited
 *  on I/O, a lock, or a CPU it was not given. */
export interface LagStallEvidence {
  cpuMs: number;
  majorFaults: number;
  involuntarySwitches: number;
  /** Resident memory of the process when the stall was noticed, in MB. */
  rssMb: number;
}

/** A label that overlapped a stall, with how long it did. */
export interface LagOverlap {
  label: string;
  overlapMs: number;
  taskId?: string;
  runId?: string;
}

interface LabelEntry {
  label: string;
  ctx: LagContext | null;
  /** Monotonic begin order — "most recently begun wins" among near-ties. */
  seq: number;
  startedAt: number;
  /** Set when the disposer runs; null while the label is still live. */
  endedAt: number | null;
}

const DEFAULT_SAMPLE_MS = 500;
const DEFAULT_STALL_MS = 1000;
/** Upper bound on ended labels remembered between two ticks. A hot loop that
 *  begins/ends thousands of labels per sample would otherwise grow without
 *  bound; past the cap the SHORTEST interval is dropped, since the long one is
 *  the stall suspect. */
const MAX_ENDED_PER_TICK = 256;
/** A label counts as "the" culprit when it overlaps the late period at least
 *  this fraction as much as the best-overlapping label; among those, the most
 *  recently begun wins (so an outer `boot reattach` label doesn't mask the inner
 *  `attach subagent watcher` label that actually held the thread, and a
 *  long-lived async label doesn't swallow a synchronous call — a native file
 *  dialog — begun inside it). Begin order rather than stack depth: labels that
 *  span `await`s interleave, so a label begun later can sit at a SHALLOWER
 *  depth than an earlier one still live (A, B, C begun; A and B end; a label
 *  begun now gets depth 1 while C keeps depth 2). For properly nested labels
 *  the two orders agree. */
const NEAR_BEST_FRACTION = 0.5;
/** Most overlapping labels written into one stall line (longest overlap first),
 *  so a hot loop of labels can't turn a stall into a multi-kilobyte log line. */
const MAX_LOGGED_OVERLAPS = 10;

/** Live labels, outermost first. */
const stack: LabelEntry[] = [];
/** Labels that ended since the last tick (only tracked while the sampler runs). */
let ended: LabelEntry[] = [];
let seqCounter = 0;

let sink: ((stall: LagStall) => void) | null = null;

let running = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let sampleMs = DEFAULT_SAMPLE_MS;
let stallMs = DEFAULT_STALL_MS;
let nowFn: () => number = defaultNow;
let lastTickAt = 0;
let usageFn: () => LagUsageSnapshot | null = defaultUsage;
let rssFn: () => number | null = defaultRssMb;
let lastUsage: LagUsageSnapshot | null = null;
/** Previous tick was a stall — with `lastStallKey`, drives the collapse rule. */
let lastTickWasStall = false;
let lastStallKey: string | null = null;

function defaultNow(): number {
  return performance.now();
}

function defaultUsage(): LagUsageSnapshot | null {
  try {
    const r = process.resourceUsage();
    return {
      cpuMs: (r.userCPUTime + r.systemCPUTime) / 1000,
      majorFaults: r.majorPageFault,
      involuntarySwitches: r.involuntaryContextSwitches,
    };
  } catch {
    return null;
  }
}

function defaultRssMb(): number | null {
  try {
    return Math.round(process.memoryUsage.rss() / (1024 * 1024));
  } catch {
    return null;
  }
}

/** The counters' change between two snapshots, or null when either is missing. */
export function stallEvidence(
  before: LagUsageSnapshot | null,
  after: LagUsageSnapshot | null,
  rssMb: number | null,
): LagStallEvidence | null {
  if (!before || !after || rssMb === null) return null;
  return {
    cpuMs: Math.max(0, Math.round(after.cpuMs - before.cpuMs)),
    majorFaults: Math.max(0, after.majorFaults - before.majorFaults),
    involuntarySwitches: Math.max(0, after.involuntarySwitches - before.involuntarySwitches),
    rssMb,
  };
}

function lagMonitorEnabled(force: boolean | undefined): boolean {
  if (force !== undefined) return force;
  const env = process.env.AGETOR_LAG_MONITOR;
  if (env === "0") return false;
  if (env === "1") return true;
  return process.env.NODE_ENV !== "test";
}

/**
 * Start the sampler. Idempotent (a second call while running is ignored, even
 * with different options — call `stopLagMonitor()` first to reconfigure) and a
 * no-op when the monitor is disabled for this environment.
 */
export function startLagMonitor(
  opts: {
    sampleMs?: number;
    stallMs?: number;
    now?: () => number;
    force?: boolean;
    /** Test seams for the stall evidence; default `process.resourceUsage()` and the RSS. */
    usage?: () => LagUsageSnapshot | null;
    rssMb?: () => number | null;
  } = {},
): void {
  if (running) return;
  if (!lagMonitorEnabled(opts.force)) return;
  sampleMs = opts.sampleMs !== undefined && opts.sampleMs > 0 ? opts.sampleMs : DEFAULT_SAMPLE_MS;
  stallMs = opts.stallMs !== undefined && opts.stallMs > 0 ? opts.stallMs : DEFAULT_STALL_MS;
  nowFn = opts.now ?? defaultNow;
  usageFn = opts.usage ?? defaultUsage;
  rssFn = opts.rssMb ?? defaultRssMb;
  running = true;
  lastTickAt = nowFn();
  lastUsage = usageFn();
  lastTickWasStall = false;
  lastStallKey = null;
  ended = [];
  schedule();
}

/** Stop the sampler and forget per-tick history. Labels still in flight stay on
 *  the stack (their disposers remain valid); the installed sink is untouched. */
export function stopLagMonitor(): void {
  running = false;
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  ended = [];
  lastTickWasStall = false;
  lastStallKey = null;
}

/** Install (or clear with `null`) the callback invoked once per reported stall. */
export function setLagStallSink(fn: ((stall: LagStall) => void) | null): void {
  sink = fn;
}

/**
 * Mark the start of a potentially blocking stretch of work. Returns a disposer
 * that ends the label; it is idempotent and removes exactly its own entry, so
 * out-of-order disposal of nested labels is safe. Labels may span `await`s —
 * the interval bookkeeping, not the live stack, is what attributes a stall.
 */
export function beginLagLabel(label: string, ctx?: LagContext): () => void {
  const entry: LabelEntry = {
    label,
    ctx: ctx ?? null,
    seq: seqCounter++,
    startedAt: nowFn(),
    endedAt: null,
  };
  stack.push(entry);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    entry.endedAt = nowFn();
    const at = stack.lastIndexOf(entry);
    if (at !== -1) stack.splice(at, 1);
    if (running) rememberEnded(entry);
  };
}

/** The innermost live label, or null when nothing labelled is in flight. */
export function currentLagLabel(): { label: string; ctx: LagContext | null } | null {
  const top = stack[stack.length - 1];
  return top ? { label: top.label, ctx: top.ctx } : null;
}

function rememberEnded(entry: LabelEntry): void {
  if (ended.length < MAX_ENDED_PER_TICK) {
    ended.push(entry);
    return;
  }
  const duration = (e: LabelEntry) => (e.endedAt ?? 0) - e.startedAt;
  let shortest = 0;
  for (let i = 1; i < ended.length; i++) {
    if (duration(ended[i]!) < duration(ended[shortest]!)) shortest = i;
  }
  if (duration(entry) > duration(ended[shortest]!)) ended[shortest] = entry;
}

function schedule(): void {
  timer = setTimeout(tick, sampleMs);
  // Never keep the process (or a `bun test` run) alive for the sampler.
  (timer as { unref?: () => void }).unref?.();
}

/**
 * Pick the label to blame for a stall. The late period is
 * `[lastTickAt + sampleMs, now]`: the tick WOULD have fired at its start, and
 * only fired at its end because something held the thread. Both live and
 * just-ended labels are candidates; the best overlap wins, near-ties go to the
 * most recently begun (see {@link NEAR_BEST_FRACTION}).
 */
function attribute(now: number): { pick: LabelEntry | null; overlapping: LagOverlap[] } {
  const lateStart = lastTickAt + sampleMs;
  const candidates = [...ended, ...stack];
  let best = 0;
  const overlaps = new Map<LabelEntry, number>();
  for (const entry of candidates) {
    const from = Math.max(entry.startedAt, lateStart);
    const to = Math.min(entry.endedAt ?? now, now);
    const overlap = to - from;
    if (overlap <= 0) continue;
    overlaps.set(entry, overlap);
    if (overlap > best) best = overlap;
  }
  if (best <= 0) return { pick: null, overlapping: [] };
  let pick: LabelEntry | null = null;
  for (const [entry, overlap] of overlaps) {
    if (overlap < best * NEAR_BEST_FRACTION) continue;
    if (pick === null || entry.seq > pick.seq) pick = entry;
  }
  // Every label that overlapped, so the persistent core log (core-log.ts tees
  // console.warn) shows the whole picture and not just the blamed one.
  const overlapping = [...overlaps]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_LOGGED_OVERLAPS)
    .map(([entry, overlap]) => ({
      label: entry.label,
      overlapMs: Math.round(overlap),
      ...(entry.ctx ? { taskId: entry.ctx.taskId, runId: entry.ctx.runId } : {}),
    }));
  return { pick, overlapping };
}

function tick(): void {
  timer = null;
  if (!running) return;
  const now = nowFn();
  const elapsed = now - lastTickAt;
  const lagMs = elapsed - sampleMs;
  const stalled = lagMs >= stallMs;
  const attributed = stalled ? attribute(now) : null;
  const culprit = attributed?.pick ?? null;
  const usage = usageFn();
  const evidence = stalled ? stallEvidence(lastUsage, usage, rssFn()) : null;
  lastUsage = usage;

  lastTickAt = now;
  ended = [];
  // Re-arm BEFORE reporting so a sink that itself blocks (or throws) can't
  // leave the sampler dead.
  schedule();

  if (!stalled) {
    lastTickWasStall = false;
    lastStallKey = null;
    return;
  }

  // Collapse consecutive over-threshold samples under one label: only the first
  // of a run is reported. The key is the label plus its task so two tasks'
  // identically named labels stay distinct.
  const key = culprit ? `${culprit.label}\u0000${culprit.ctx?.taskId ?? ""}` : "";
  const collapse = lastTickWasStall && lastStallKey === key;
  lastTickWasStall = true;
  lastStallKey = key;
  if (collapse) return;

  const stall: LagStall = {
    lagMs,
    label: culprit?.label ?? null,
    ctx: culprit?.ctx ?? null,
  };
  // Written for EVERY stall, labelled or not and with or without a runId: the
  // sink below only reaches a run's status line when a label carries a runId,
  // and stdio is /dev/null in the packaged app, so this line (teed into
  // `<dataDir>/logs/core.log` by core-log.ts) is the only trace of an idle or
  // unlabelled stall. The human-readable head is unchanged; the JSON tail adds
  // the detail.
  const detail = {
    lagMs: Math.round(lagMs),
    label: stall.label ?? "idle",
    ...(stall.ctx ? { taskId: stall.ctx.taskId, runId: stall.ctx.runId } : {}),
    overlaps: attributed?.overlapping ?? [],
    ...(evidence ? { process: evidence } : {}),
  };
  console.warn(
    `[agetor] core was unresponsive for ${(lagMs / 1000).toFixed(1)}s during ${stall.label ?? "idle"} ${JSON.stringify(detail)}`,
  );
  if (sink) {
    try {
      sink(stall);
    } catch (e) {
      console.warn("[agetor] lag stall sink threw:", e instanceof Error ? e.message : e);
    }
  }
}
