// The core's heartbeat on the global event stream (docs/architecture/core-responsiveness.md,
// "Busy banner"). The webview opens `GET /events?beat=1`; the core then sends a
// small `ping` frame every CORE_HEARTBEAT_MS instead of every 15 s, carrying
// the database worker's backlog. The frames ride a connection that is already
// open, so they keep arriving when the webview's other connections are all
// taken, and stop exactly when the core's main thread stops. Without `beat=1`
// (the CLI, the TUI, an older webview) the stream is unchanged.

/** Interval between heartbeat frames. */
export const CORE_HEARTBEAT_MS = 1000;

/** The query parameter that asks `/events` for the heartbeat. */
export const CORE_HEARTBEAT_PARAM = "beat";

export interface CoreHeartbeatFrame {
  type: "ping";
  beat: true;
  /** Database requests not yet answered, and how long the oldest has waited. */
  db: { requests: number; oldestMs: number };
}

export function isCoreHeartbeatFrame(v: unknown): v is CoreHeartbeatFrame {
  if (typeof v !== "object" || v === null) return false;
  const f = v as Record<string, unknown>;
  if (f.type !== "ping" || f.beat !== true) return false;
  const db = f.db as Record<string, unknown> | undefined;
  return typeof db === "object" && db !== null && typeof db.requests === "number" && typeof db.oldestMs === "number";
}
