/**
 * The Account tab (docs/plans/claude-mcp-plugins-parity.md §3.5, §7.3): an account's status, its place in a stack, and signing in
 * to it. Always answered by the account's own child in the neutral folder, also for a task, so a sign-in never depends on a
 * task's session living on.
 *
 * Claude keeps the credentials it gets. Agetor passes the pasted code on to the child and keeps no copy of it, and it logs
 * neither the code nor an address.
 */

import {
  scrubSecrets,
  type AccountResponse,
  type AccountSignInCodeRequest,
  type AccountSignInResponse,
  type AccountSignInState,
  type AccountStackMember,
  type CapabilitiesResult,
  type ClaudeExtOpResult,
  type ExtStackView,
  type InfoOpResult,
} from "../../shared/claude-ext.ts";
import { cutTo, stripControls } from "../../shared/terminal-text.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { ExtError, type Census, type ExtScope, type ExtSession, type ExtSessions, type Notices } from "./types.ts";

/** How long the user has to finish in the browser. After it the child is not used again and the sign-in starts from nothing. */
const SIGN_IN_MS = 10 * 60_000;
/** How long the outcome of a sign-in is reported. Later ones may have happened outside Agetor, so it would mislead. */
const OUTCOME_KEPT_MS = 10 * 60_000;
const CALL_TIMEOUT_MS = 15_000;
const MESSAGE_MAX_CHARS = 500;

export interface AccountDeps {
  sessions: Pick<ExtSessions, "accountChild" | "live" | "holdOpen" | "staleChildren">;
  notices: Pick<Notices, "setRestart" | "changed">;
  census: Pick<Census, "scheduleRefresh">;
  getTask(taskId: string): Promise<Task | null | undefined>;
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** `makeStackView()` of `account-write.ts`, so the first account is the one changes are written to. */
  stackView(harnessId: string): Promise<ExtStackView | null>;
  /** `claudeExt.seen`, every repository. */
  seenServers(harnessId: string): Promise<{ serverName: string }[]>;
  /** The address of the account Claude's own files name; null when nobody is signed in. Never a credential. */
  emailOnDisk(harness: Harness): string | null;
  /** Tests only. */
  now?: () => number;
}

export interface Account {
  get(scope: ExtScope): Promise<AccountResponse>;
  /** Replaces a sign-in that is already open for the account; two starts at the same moment get the same addresses. */
  startSignIn(scope: ExtScope): Promise<AccountSignInResponse>;
  /** The code of `manualUrl`. Answers when Claude has taken it; whether the sign-in worked shows in `get`. */
  submitCode(scope: ExtScope, request: AccountSignInCodeRequest): Promise<void>;
}

interface SignIn {
  /** The child whose `claude` runs it: no other one can take its code. */
  session: ExtSession;
  state: Exclude<AccountSignInState, "none">;
  error?: string;
  endedAt?: number;
}

const showable = (text: string, secrets: readonly string[] = []): string =>
  cutTo(stripControls(scrubSecrets(text, secrets), true).trim(), MESSAGE_MAX_CHARS);

const hasCode = (err: unknown, ...codes: ExtError["code"][]): err is ExtError => err instanceof ExtError && codes.includes(err.code);

/** What a failed sign-in request answers: a `claude` without the request offers a terminal, and no message holds a secret. */
function signInError(err: unknown, secrets: readonly string[] = []): ExtError {
  if (hasCode(err, "ext-signin-unsupported", "ext-cli-too-old")) {
    return new ExtError("ext-signin-unsupported", "This version of Claude Code can only be signed in from a terminal.", { terminal: true });
  }
  if (err instanceof ExtError) return new ExtError(err.code, showable(err.message, secrets), err.extra);
  return new ExtError("ext-claude-failed", "Claude Code could not sign in.");
}

function failureText(err: unknown): string {
  if (hasCode(err, "ext-no-session")) return "The sign-in ended before it was finished. Start it again.";
  if (hasCode(err, "ext-not-confirmed")) return "The sign-in was not finished in time. Start it again.";
  return signInError(err).message || "The sign-in failed. Start it again.";
}

function webAddress(value: unknown): string | null {
  return typeof value === "string" && /^https?:\/\//i.test(value) && URL.canParse(value) ? value : null;
}

/** The code and its state, from two fields or from one pasted `<code>#<state>`. */
function parseCode(request: AccountSignInCodeRequest): { code: string; state: string } {
  const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  const [code = "", ...rest] = text(request.code).split("#").map((part) => part.trim());
  const pasted = rest.join("#");
  const given = text(request.state);
  const state = given || pasted;
  if (code === "" || state === "" || (pasted !== "" && pasted !== state)) {
    throw new ExtError("invalid", "Paste the whole code, with the part after the # sign");
  }
  return { code, state };
}

export function makeAccount(deps: AccountDeps): Account {
  const now = deps.now ?? Date.now;
  const { sessions, notices, census } = deps;
  /** The last sign-in of each account. Its answer is the only one reported. */
  const signIns = new Map<string, SignIn>();
  const starting = new Map<string, Promise<AccountSignInResponse>>();
  /** How often the children of an account were retired: an answer that was under way then is the old account's. */
  const retired = new Map<string, number>();
  /** The last difference between the files and a child that was acted on. It can be there for good: an API key has no address. */
  const settledDifference = new Map<string, string>();

  /** A child goes on reporting the account it was started with. It may hold a server's sign-in, so it is not closed from here. */
  function retireChildren(harnessId: string): void {
    retired.set(harnessId, (retired.get(harnessId) ?? 0) + 1);
    sessions.staleChildren([harnessId]);
  }

  async function harnessFor(scope: ExtScope): Promise<Harness> {
    let id: string;
    if ("task" in scope) {
      const task = await deps.getTask(scope.task);
      if (!task) throw new ExtError("not-found", "That task no longer exists");
      // A live session keeps the account it was started on when the task is moved to another one.
      id = sessions.live().find((s) => s.taskId === task.id)?.harnessId ?? task.agent;
    } else {
      id = scope.harness;
    }
    const harness = await deps.getHarness(id);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    if (harness.kind !== "claude-code") throw new ExtError("invalid", "That account is not a Claude Code account");
    return harness;
  }

  async function readStatus(harnessId: string): Promise<{ info: InfoOpResult; capabilities: CapabilitiesResult }> {
    for (let retried = false; ;) {
      const asked = retired.get(harnessId);
      const child = await sessions.accountChild(harnessId);
      try {
        const [info, capabilities] = await Promise.all([
          child.call<InfoOpResult>("info", undefined, { timeoutMs: CALL_TIMEOUT_MS }),
          child.call<CapabilitiesResult>("capabilities", undefined, { timeoutMs: CALL_TIMEOUT_MS }),
        ]);
        if (retired.get(harnessId) === asked) return { info, capabilities };
      } catch (err) {
        // The child closed under the read. The next one is a new child.
        if (retried || !hasCode(err, "ext-no-session")) throw err;
        retried = true;
      }
    }
  }

  /** As `readStatus`, also after a `/login` or `/logout` outside Agetor: the children of before still report the old account. */
  async function readCurrentStatus(harness: Harness): ReturnType<typeof readStatus> {
    const before = retired.get(harness.id) ?? 0;
    const status = await readStatus(harness.id);
    const onDisk = deps.emailOnDisk(harness)?.toLowerCase() ?? null;
    const reported = status.info.account.email?.toLowerCase() ?? null;
    if (onDisk === reported) {
      settledDifference.delete(harness.id);
      return status;
    }
    // Another read found the difference first and retired the child this answer is from.
    if ((retired.get(harness.id) ?? 0) !== before) return readStatus(harness.id);
    const difference = JSON.stringify([onDisk, reported]);
    // The end of a sign-in retires the children itself, and only the child it runs in can take its code.
    if (settledDifference.get(harness.id) === difference || signIns.get(harness.id)?.state === "open" || starting.has(harness.id)) return status;
    settledDifference.set(harness.id, difference);
    retireChildren(harness.id);
    census.scheduleRefresh(harness.id);
    return readStatus(harness.id);
  }

  async function stackOf(harnessId: string): Promise<AccountResponse["stack"]> {
    const view = await deps.stackView(harnessId);
    if (!view) return null;
    const members = await Promise.all(view.members.map(async (id) => {
      const [harness, seen] = await Promise.all([deps.getHarness(id), deps.seenServers(id)]);
      return { id, label: harness?.label ?? id, seen: new Set(seen.map((row) => row.serverName)) };
    }));
    const everywhere = [...new Set(members.flatMap((m) => [...m.seen]))].sort();
    const accounts = members.map((m): AccountStackMember => ({
      harnessId: m.id,
      label: m.label,
      isWriteAccount: m.id === view.writeAccount,
      neverConnected: everywhere.filter((name) => !m.seen.has(name)),
    }));
    return { ...view, accounts };
  }

  function lastSignIn(harnessId: string): SignIn | undefined {
    const signIn = signIns.get(harnessId);
    if (signIn?.endedAt === undefined || now() - signIn.endedAt < OUTCOME_KEPT_MS) return signIn;
    signIns.delete(harnessId);
    return undefined;
  }

  /** Waits for the end of one sign-in and records it. */
  async function watch(harnessId: string, signIn: SignIn): Promise<void> {
    let error: string | null = null;
    let expired = false;
    try {
      const { done } = await signIn.session.call<ClaudeExtOpResult<"login-wait">>("login-wait", undefined, { timeoutMs: SIGN_IN_MS });
      if (!done) error = "Claude Code did not confirm the sign-in. Start it again.";
    } catch (err) {
      expired = hasCode(err, "ext-not-confirmed");
      error = failureText(err);
    }
    const signedIn = error === null;
    // Every session that runs now was started with the account as it was before.
    const before = signedIn ? sessions.live({ harnessIds: [harnessId] }) : [];

    // A start under way ends this sign-in inside Claude, and only its answer says whether it took over.
    for (let start = starting.get(harnessId); start; start = starting.get(harnessId)) await start.catch(() => {});
    const current = signIns.get(harnessId) === signIn;
    if (current) {
      signIn.state = signedIn ? "done" : "failed";
      signIn.endedAt = now();
      if (error !== null) signIn.error = error;
      sessions.holdOpen(signIn.session, 0, "account");
    }
    if (signedIn) {
      retireChildren(harnessId);
      // Another account can have other connectors.
      census.scheduleRefresh(harnessId);
      for (const session of before) if (session.taskId) notices.setRestart(session.taskId, "signed-in");
    } else if (current && expired) {
      // Claude can still finish it in that child, where nobody would see it.
      retireChildren(harnessId);
    }
    // Last: whoever is told reads the account at once, and then a new child answers.
    if (current || signedIn) notices.changed(harnessId);
  }

  async function begin(harnessId: string): Promise<AccountSignInResponse> {
    const session = await sessions.accountChild(harnessId);
    const answer = await session.call<ClaudeExtOpResult<"login-start">>("login-start", undefined, { timeoutMs: CALL_TIMEOUT_MS }).catch((err: unknown) => {
      throw signInError(err);
    });
    const automaticUrl = webAddress(answer?.automaticUrl);
    const manualUrl = webAddress(answer?.manualUrl);
    if (automaticUrl === null || manualUrl === null) throw new ExtError("ext-claude-failed", "Claude Code gave no sign-in address");
    const replaced = signIns.get(harnessId);
    // Inside one child Claude ends the old one itself; a retired child would wait for it.
    if (replaced?.state === "open" && replaced.session !== session) sessions.holdOpen(replaced.session, 0, "account");
    const signIn: SignIn = { session, state: "open" };
    signIns.set(harnessId, signIn);
    sessions.holdOpen(session, now() + SIGN_IN_MS, "account");
    void watch(harnessId, signIn).catch((err: unknown) => {
      console.warn(`[agetor:claude-ext] recording the end of a sign-in failed: ${showable(err instanceof Error ? err.message : "unknown error")}`);
    });
    return { automaticUrl, manualUrl };
  }

  return {
    async get(scope) {
      const harness = await harnessFor(scope);
      const [{ info, capabilities }, stack] = await Promise.all([readCurrentStatus(harness), stackOf(harness.id)]);
      const signIn = lastSignIn(harness.id);
      return {
        harnessId: harness.id,
        label: harness.label,
        claudeVersion: capabilities.claudeVersion,
        // Nobody is signed in when there is nothing to say.
        account: Object.keys(info.account).length > 0 ? info.account : null,
        sections: info.sections,
        stack,
        signIn: signIn?.state ?? "none",
        ...(signIn?.error === undefined ? {} : { signInError: signIn.error }),
      };
    },

    async startSignIn(scope) {
      const { id } = await harnessFor(scope);
      const underWay = starting.get(id);
      if (underWay) return underWay;
      const start = begin(id).finally(() => starting.delete(id));
      starting.set(id, start);
      return start;
    },

    async submitCode(scope, request) {
      const { id } = await harnessFor(scope);
      const { code, state } = parseCode(request);
      const signIn = lastSignIn(id);
      if (signIn?.state !== "open") throw new ExtError("not-found", "No sign-in is open for this account. Start it again.");
      await signIn.session.call("login-code", { code, state }, { timeoutMs: CALL_TIMEOUT_MS }).catch((err: unknown) => {
        throw signInError(err, [code, state]);
      });
    },
  };
}
