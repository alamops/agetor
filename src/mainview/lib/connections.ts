/** The MCP servers the user connected (docs/architecture/connections.md): one list for every surface that shows them. */
import { useEffect, useState } from "react";
import type { Connection, ConnectionInput } from "../../shared/connections.ts";
import { api } from "./api";

interface State {
  connections: Connection[];
  loaded: boolean;
  /** Why they can't be read. */
  error: string | null;
}

let state: State = { connections: [], loaded: false, error: null };
const subscribers = new Set<() => void>();
/** Only the newest read may publish, and none that began before a write. */
let readSeq = 0;
const RETRY_MS = 2_000;

function publish(next: Partial<State>): void {
  state = { ...state, ...next };
  for (const fn of subscribers) fn();
}

export async function refreshConnections(): Promise<void> {
  const seq = ++readSeq;
  try {
    const connections = await api.listConnections();
    if (seq === readSeq) publish({ connections, loaded: true, error: null });
  } catch (e) {
    if (seq !== readSeq) return;
    publish({ error: e instanceof Error ? e.message : String(e) });
    if (subscribers.size > 0) setTimeout(() => {
      if (seq === readSeq) void refreshConnections();
    }, RETRY_MS);
  }
}

/** On the event of the server: nobody shows them, so nobody reads them. */
export const connectionsMayHaveChanged = (): void => {
  if (subscribers.size > 0) void refreshConnections();
};

function put(connection: Connection): Connection {
  const at = state.connections.some((c) => c.id === connection.id);
  publish({ connections: at ? state.connections.map((c) => (c.id === connection.id ? connection : c)) : [...state.connections, connection].sort((a, b) => a.name.localeCompare(b.name)) });
  // The core goes on looking at it, and what it found may have been read just before this answer came.
  void refreshConnections();
  return connection;
}

export const addConnection = async (input: ConnectionInput): Promise<Connection> => put(await api.addConnection(input));
export const updateConnection = async (id: string, patch: Partial<ConnectionInput>): Promise<Connection> => put(await api.updateConnection(id, patch));
export const checkConnection = async (id: string): Promise<Connection> => put(await api.checkConnection(id));
export const signOutConnection = async (id: string): Promise<Connection> => put(await api.signOutConnection(id));

export async function removeConnection(id: string): Promise<void> {
  await api.removeConnection(id);
  readSeq += 1;
  publish({ connections: state.connections.filter((c) => c.id !== id) });
}

/** Opens the page of the service in the user's browser. How it went comes with the list. */
export async function signInConnection(id: string): Promise<void> {
  const { url } = await api.beginConnectionSignIn(id);
  if (!(await api.openExternal(url)).opened) throw new Error("Your browser could not be opened.");
}

export function useConnections(): State {
  const [, bump] = useState(0);
  useEffect(() => {
    const listener = () => bump((n) => n + 1);
    subscribers.add(listener);
    void refreshConnections();
    const onFocus = () => void refreshConnections();
    window.addEventListener("focus", onFocus);
    return () => {
      subscribers.delete(listener);
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  return state;
}
