// Minimal client for the Agent Arena (Agetor) core API, using the CLI token the core writes to its
// data dir. Defaults to the dev data dir (~/.agetor-dev).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const dataDir = process.env.AGETOR_DATA_DIR ?? path.join(homedir(), ".agetor-dev");
const creds = JSON.parse(readFileSync(path.join(dataDir, "agetor-core.json"), "utf8")) as { port: number; token: string };
const base = `http://127.0.0.1:${creds.port}`;

export async function api<T>(method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(base + route, {
    method,
    headers: { Authorization: `Bearer ${creds.token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} → ${res.status}: ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

export const target = { dataDir, base };
