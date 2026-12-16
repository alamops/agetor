/**
 * `bun run dev:hmr` runs two children, the Vite dev server and Electrobun. They live and die together (what
 * `concurrently -k` did before this launcher): when the app exits, for instance on Cmd+Q, Vite is ended and the
 * launcher exits with the app's code; when Vite dies first, the app is ended and the launcher exits with Vite's
 * code (never 0: a dev server that left is a failure).
 */

/** A child this launcher started and holds the handle of. */
export interface DevChild {
  /** Resolves with the exit code (null when a signal ended it) once, when the child has exited. */
  exited: Promise<number | null>;
  kill(): void;
}

export async function superviseDev(vite: DevChild, app: DevChild): Promise<number> {
  const first = await Promise.race([
    app.exited.then((code) => ({ who: "app" as const, code })),
    vite.exited.then((code) => ({ who: "vite" as const, code })),
  ]);
  for (const child of [vite, app]) {
    try { child.kill(); } catch { /* already gone */ }
  }
  if (first.who === "app") return first.code ?? 0;
  return first.code === null || first.code === 0 ? 1 : first.code;
}
