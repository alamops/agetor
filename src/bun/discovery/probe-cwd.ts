import { mkdirSync } from "node:fs";
import path from "node:path";
import { dataDir } from "../db-path.ts";

/**
 * The neutral folder: an empty directory of Agetor's own for a child that opens a session-like context with no task behind it
 * (model probes, the usage child, the Claude extensions manager), so nothing of a project is read and no session lands in a
 * project's history. Made when it is missing. Never throws: when it cannot be made, starting a child there fails instead, and
 * the child never runs in another folder.
 */
export function extProbeCwd(): string {
  const dir = path.join(dataDir, "discovery", "probe-cwd");
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* see above */
  }
  return dir;
}
