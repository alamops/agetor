import { useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, KeyRound } from "lucide-react";
import { toast } from "sonner";
import { copyText } from "@/components/handoff/HandoffArtifactChips";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Notice } from "@/components/ui/notice";
import { api as realApi, ClaudeExtApiError } from "@/lib/api";
import {
  isClaudeExtBusy,
  isClaudeExtDeclined,
  runClaudeExtAction,
  useClaudeExt,
  useClaudeExtRead,
  type ClaudeExtReadState,
  type ClaudeExtTabProps,
} from "@/lib/claude-ext-store";
import { intentConfirm, RESTART_SESSION_NOTE, type IntentConfirm } from "@/lib/claude-ext-view";
import type { AccountResponse, AccountSignInResponse, AccountSignInState, ExtOk, ExtScope, StatusSection } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { webLinkAddress } from "../../../shared/tmux-choice-class.ts";
import { errorText, failureTitle, freeText, readErrorText, RESTART_KEY, toastFailure, useMountedRef, type ChangeSubject } from "./common.tsx";
import { ExtTextField } from "./fields.tsx";
import { accountSummary, hasStackStrip, StackStrip } from "./StackStrip.tsx";

/*
 * The account of the manager's scope: what Claude's status screen says, signing in without a terminal, and the other accounts of
 * its stack. It is always answered by the account's own helper session (`src/bun/claude-ext/account.ts`), so all of it works
 * also for a task whose session is from an older build (`overview.supported: false`).
 */

export type AccountTabProps = ClaudeExtTabProps;

const SIGN_IN_KEY = "account-sign-in";

/** What each step of the tab is about, for when nobody knows whether it was done. */
const SUBJECT = {
  start: { what: "The sign-in", done: "started" },
  code: { what: "The code", done: "sent" },
  page: { what: "The sign-in page", done: "opened in your browser" },
  terminal: { what: "The terminal", done: "opened" },
  restart: { what: "The session", done: "restarted" },
} satisfies Record<string, ChangeSubject>;

/** A heading as a sentence, with one full stop. */
const sentence = (title: string): string => (title.endsWith(".") ? title : `${title}.`);
const SIGN_IN_CODE_KEY = "account-sign-in-code";

/** The read's failure in words. An old `claude` is named with its version, so the user knows what to update. */
export function readProblem(e: unknown): string {
  const old = e instanceof ClaudeExtApiError ? e.extra("ext-cli-too-old") : null;
  return old?.version ? `${readErrorText(e)} This account has ${escapeControlChars(old.version)}.` : readErrorText(e);
}

/* ── Signing in ─────────────────────────────────────────────────────────── */

/** A sign-in started from this tab. Its addresses are kept nowhere else: a tab that comes back has the code box only. */
interface Started extends AccountSignInResponse {
  /** The account was read again after the start, so its `signIn` is about this one. */
  reread: boolean;
}

/** Until the account was read after the start, its answer is about the sign-in before. */
export function signInPhase(started: Pick<Started, "reread"> | null, read: Pick<ClaudeExtReadState<AccountResponse>, "data" | "error">): AccountSignInState {
  if (started && (!started.reread || read.error !== null)) return "open";
  return read.data?.signIn ?? "none";
}

export interface SignInProblem {
  title: string;
  message: string;
  /** This `claude` cannot sign in from here. */
  terminal: boolean;
}

export type AccountTabApi = Pick<
  typeof realApi,
  "startClaudeExtAccountSignIn" | "submitClaudeExtAccountCode" | "openExternal" | "openHarnessTerminal" | "getTask"
>;

export interface AccountSignInInput {
  scope: ExtScope;
  read: ClaudeExtReadState<AccountResponse> & { reload: () => Promise<void> };
  intent: ClaudeExtTabProps["intent"];
  onIntentDone: () => void;
  confirm: (ask: IntentConfirm) => Promise<boolean>;
  api?: AccountTabApi;
}

/** The sign-in's state and steps, without what is drawn. */
export function useAccountSignIn({ scope, read, intent, onIntentDone, confirm, api = realApi }: AccountSignInInput) {
  const store = useClaudeExt();
  /** The addresses of the start made here, and the account's answer as it stood when they came. */
  const [started, setStarted] = useState<{ addresses: AccountSignInResponse; before: AccountResponse | null } | null>(null);
  const latest = useRef(read.data);
  latest.current = read.data;
  const [problem, setProblem] = useState<SignInProblem | null>(null);
  /** What to say when the browser did not open, or may not have. */
  const [openFailed, setOpenFailed] = useState<string | null>(null);
  const [code, setCodeText] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [codeSent, setCodeSent] = useState(false);
  const mounted = useMountedRef();

  // The read gives a new answer only when something changed, so a new one came after the start, which the core answers with
  // "open" from its beginning. One that was sent earlier, or a read that was replaced and ended with nothing, changes nothing.
  const reread = started !== null && read.data !== started.before;
  const addresses = useMemo<Started | null>(() => (started ? { ...started.addresses, reread } : null), [started, reread]);
  const phase = signInPhase(addresses, read);

  // Its addresses lead nowhere once it ended, and another sign-in may be opened elsewhere.
  const ended = addresses !== null && phase !== "open";
  useEffect(() => {
    if (ended) setStarted(null);
  }, [ended]);

  // An error of one of its steps (a code, the start) is old once the sign-in ended well.
  const phaseBefore = useRef(phase);
  useEffect(() => {
    if (phase === "done" && phaseBefore.current !== "done") setProblem(null);
    phaseBefore.current = phase;
  }, [phase]);

  const starting = isClaudeExtBusy(store, scope, SIGN_IN_KEY);
  const sendingCode = isClaudeExtBusy(store, scope, SIGN_IN_CODE_KEY);

  function fail(title: string, e: unknown, subject: ChangeSubject): void {
    setProblem({ title: failureTitle(title, e, subject), message: errorText(e), terminal: e instanceof ClaudeExtApiError && e.code === "ext-signin-unsupported" });
    // The user went to another tab or closed the window meanwhile.
    if (!mounted.current) toastFailure(title, e, undefined, subject);
  }

  /** The last page asked for: what became of an earlier one says nothing about the sign-in that is open now. */
  const pages = useRef(0);

  /** A core with no screen, or the system, can refuse; the link stays. */
  async function openPage(url: string): Promise<void> {
    const page = ++pages.current;
    const title = "Your browser did not open";
    let refused: unknown = null;
    /** The reason somebody gave. An answer that was lost has none, and its title says all there is to say. */
    let why: string | null = null;
    try {
      if (!(await api.openExternal(url)).opened) refused = new Error("Start the sign-in again from the Account tab.");
    } catch (e) {
      refused = e;
      if (failureTitle(title, e, SUBJECT.page) === title) why = errorText(e);
    }
    if (pages.current !== page) return;
    setOpenFailed(refused === null ? null : why === null ? failureTitle(title, refused, SUBJECT.page) : `${title}: ${why}`);
    if (refused !== null && !mounted.current) toastFailure(title, refused, undefined, SUBJECT.page);
  }

  async function start(): Promise<void> {
    setProblem(null);
    setCodeText("");
    setCodeError(null);
    setCodeSent(false);
    pages.current++;
    setOpenFailed(null);
    let given: AccountSignInResponse;
    try {
      given = await runClaudeExtAction<AccountSignInResponse>({ scope, key: SIGN_IN_KEY, run: () => api.startClaudeExtAccountSignIn(scope) });
    } catch (e) {
      if (isClaudeExtDeclined(e)) return;
      return fail("The sign-in was not started", e, SUBJECT.start);
    }
    setStarted({ addresses: { automaticUrl: given.automaticUrl, manualUrl: given.manualUrl }, before: latest.current });
    void read.reload();
    // One that is not opened is shown with the reason, beside the link.
    const page = webLinkAddress(given.automaticUrl);
    if ("url" in page) await openPage(page.url);
  }

  function setCode(text: string): void {
    setCodeText(text);
    setCodeError(null);
    setCodeSent(false);
  }

  async function sendCode(): Promise<void> {
    const given = code.trim();
    if (given === "" || sendingCode) return;
    setProblem(null);
    setCodeError(null);
    try {
      await runClaudeExtAction({ scope, key: SIGN_IN_CODE_KEY, run: () => api.submitClaudeExtAccountCode(scope, { code: given }) });
      setCodeText("");
      setCodeSent(true);
    } catch (e) {
      if (isClaudeExtDeclined(e)) return;
      if (mounted.current && e instanceof ClaudeExtApiError && e.code === "invalid") setCodeError(errorText(e));
      else fail("The code was not sent", e, SUBJECT.code);
    }
  }

  async function openTerminal(): Promise<void> {
    try {
      // An account that could not be read did not say which one it is.
      const harnessId = "harness" in scope ? scope.harness : (read.data?.harnessId ?? (await api.getTask(scope.task)).agent);
      await api.openHarnessTerminal(harnessId);
    } catch (e) {
      toastFailure("The terminal did not open", e, undefined, SUBJECT.terminal);
    }
  }

  // `/login` asks first. It waits for the read, so the question names the account.
  const asked = useRef<ClaudeExtTabProps["intent"]>(null);
  useEffect(() => {
    if (!intent || read.loading || asked.current === intent) return;
    asked.current = intent;
    onIntentDone();
    const question = intent.kind === "login" ? intentConfirm(intent, contextOf(read.data)) : null;
    if (!question) return;
    void confirm(question).then((yes) => {
      if (yes) void start();
    });
  }, [intent, read.loading]);

  return {
    phase,
    addresses,
    problem,
    openFailed,
    code,
    codeError,
    codeSent,
    starting,
    sendingCode,
    start,
    openPage,
    setCode,
    sendCode,
    openTerminal,
  };
}

export type AccountSignIn = ReturnType<typeof useAccountSignIn>;

/** The part of a list's context `intentConfirm` uses for a sign-in, which no turn and no conversation bears on. */
const contextOf = (data: AccountResponse | null) =>
  data && { turnOpen: false, hasConversation: false, harnessLabel: data.label, email: data.account?.email ?? null };

async function copyLink(url: string): Promise<void> {
  if (await copyText(url)) toast.success("Link copied");
}

/** What the user has to do while a sign-in is open. Without addresses it was started before this tab was opened. */
function OpenSignIn({ flow }: { flow: AccountSignIn }) {
  const { addresses } = flow;
  const canSend = flow.code.trim() !== "" && !flow.sendingCode;
  // Claude's addresses: where the browser goes is said beside the button, and one that hides it is not opened or copied.
  const page = addresses ? webLinkAddress(addresses.automaticUrl) : null;
  const manual = addresses ? webLinkAddress(addresses.manualUrl) : null;
  const refused = [...new Set([page, manual].flatMap((link) => (link && "refused" in link ? [link.refused] : [])))];
  return (
    <div data-testid="claude-ext-account-open-sign-in" className="min-w-0 space-y-3 rounded-md border p-3">
      <p role="status" className="text-xs">
        {flow.codeSent
          ? "The code was sent. Waiting for Claude to finish the sign-in…"
          : addresses
            ? "Finish signing in in your browser. This page follows by itself."
            : "A sign-in is open for this account. Finish it in your browser, paste its code here, or start again for a new link."}
      </p>
      {addresses ? (
        <>
          {flow.openFailed ? (
            <Notice tone="warning" role="alert" className="whitespace-pre-line break-words" data-testid="claude-ext-account-open-failed">
              {sentence(flow.openFailed)} Try “Open in browser” again, or use the link below.
            </Notice>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            {page && "url" in page ? (
              <Button type="button" size="sm" variant="outline" data-testid="claude-ext-account-open-browser" onClick={() => void flow.openPage(page.url)}>
                <ExternalLink aria-hidden className="size-3.5" />
                Open in browser
              </Button>
            ) : null}
            {manual && "url" in manual ? (
              <Button type="button" size="sm" variant="outline" data-testid="claude-ext-account-copy-link" onClick={() => void copyLink(manual.url)}>
                Copy link
              </Button>
            ) : null}
            {page && "url" in page ? (
              <span className="min-w-0 break-all text-2xs" data-testid="claude-ext-account-open-host">
                Opens <span className="font-mono font-medium text-foreground">{page.host}</span>
              </span>
            ) : null}
          </div>
          {refused.map((why) => <p key={why} role="alert" className="break-words text-2xs text-warning" data-testid="claude-ext-account-link-refused">{why}</p>)}
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">The link also works on another device or in another browser. It ends with a code to paste here.</p>
            <code data-testid="claude-ext-account-link" className="block max-h-20 select-all overflow-y-auto break-all rounded bg-muted px-2 py-1 text-2xs">
              {escapeControlChars(addresses.manualUrl)}
            </code>
            {manual && "url" in manual ? (
              <p className="break-all text-2xs text-muted-foreground" data-testid="claude-ext-account-link-host">
                Goes to <span className="font-mono font-medium text-foreground">{manual.host}</span>
              </p>
            ) : null}
          </div>
        </>
      ) : null}
      <form
        data-testid="claude-ext-account-code-form"
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          void flow.sendCode();
        }}
      >
        <ExtTextField
          label="Code from the sign-in page"
          description="Only needed when the page shows one. Paste all of it, with the part after the # sign."
          value={flow.code}
          onChange={flow.setCode}
          error={flow.codeError}
          mono
          testId="claude-ext-account-code"
        />
        <Button
          type="submit"
          size="sm"
          blocked={!canSend}
          title={flow.code.trim() === "" ? "Paste the code first" : undefined}
          data-testid="claude-ext-account-send-code"
        >
          {flow.sendingCode ? "Sending the code…" : "Finish sign-in"}
        </Button>
      </form>
    </div>
  );
}

/** Who is signed in, and everything about changing it. */
function SignInSection({ data, flow }: { data: AccountResponse | null; flow: AccountSignIn }) {
  const who = data ? accountSummary(data.account) : null;
  const open = flow.phase === "open";
  return (
    <section aria-labelledby="claude-ext-account-title" className="min-w-0 space-y-3">
      <div className="flex min-w-0 items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <h3 id="claude-ext-account-title" className="text-sm font-medium">Claude account</h3>
          {who ? (
            <p data-testid="claude-ext-account-who" data-signed-in={who.signedIn} className="truncate text-xs" title={who.text}>{who.text}</p>
          ) : null}
          {who?.plan ? <p className="truncate text-xs text-muted-foreground" title={who.plan}>{who.plan}</p> : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant={who?.signedIn || open ? "outline" : "default"}
          className="shrink-0"
          blocked={flow.starting}
          data-testid="claude-ext-account-sign-in"
          onClick={() => void flow.start()}
        >
          <KeyRound aria-hidden className="size-3.5" />
          {flow.starting ? "Starting…" : open ? "Start again" : who?.signedIn ? "Sign in again" : "Sign in"}
        </Button>
      </div>
      {flow.problem ? (
        <Notice
          tone="danger"
          data-testid="claude-ext-account-sign-in-error"
          action={flow.problem.terminal ? (
            <Button type="button" size="sm" variant="secondary" data-testid="claude-ext-account-terminal" onClick={() => void flow.openTerminal()}>
              Open a terminal on this account
            </Button>
          ) : undefined}
        >
          <p className="break-words font-medium">{flow.problem.title}</p>
          <p className="whitespace-pre-line break-words">{flow.problem.message}</p>
          {flow.problem.terminal ? <p>Type /login in the terminal to sign in.</p> : null}
        </Notice>
      ) : null}
      {open ? (
        <OpenSignIn flow={flow} />
      ) : (
        <>
          {flow.phase === "done" && !flow.problem ? (
            <p role="status" data-testid="claude-ext-account-sign-in-done" className="text-xs text-success">The sign-in is complete.</p>
          ) : null}
          {flow.phase === "failed" && !flow.problem ? (
            <Notice tone="danger" data-testid="claude-ext-account-sign-in-failed">
              <p className="whitespace-pre-line break-words">{data?.signInError ? freeText(data.signInError) : "The sign-in failed. Start it again."}</p>
            </Notice>
          ) : null}
          <p className="break-words text-xs text-muted-foreground">{intentConfirm({ kind: "login" }, contextOf(data))?.description}</p>
        </>
      )}
    </section>
  );
}

/* ── Status ─────────────────────────────────────────────────────────────── */

/** Claude's own status screen, as it gives it. A row can hold text from a file, so what hides or reorders text is written out. */
function StatusSections({ sections }: { sections: readonly StatusSection[] }) {
  if (sections.length === 0) {
    return <p data-testid="claude-ext-account-no-status" className="text-xs text-muted-foreground">Claude reported no status for this account.</p>;
  }
  return (
    <>
      {sections.map((section, i) => (
        // Claude may use one title, or one label, twice.
        <section key={i} aria-labelledby={`claude-ext-account-status-${i}`} data-testid="claude-ext-account-status" className="min-w-0 space-y-2">
          <h3 id={`claude-ext-account-status-${i}`} className="break-words text-sm font-medium">{freeText(section.title)}</h3>
          <dl className="divide-y rounded-md border text-xs">
            {section.rows.map((row, j) => (
              <div key={j} className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3 px-3 py-1.5">
                <dt className="break-words text-muted-foreground">{freeText(row.label)}</dt>
                <dd className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{freeText(row.value)}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </>
  );
}

/** A session that was running when the account was signed in keeps the old sign-in. */
function RestartForSignIn({ taskId }: { taskId: string }) {
  const scope: ExtScope = { task: taskId };
  const restarting = isClaudeExtBusy(useClaudeExt(), scope, RESTART_KEY);
  const confirm = useConfirm();
  async function restart(): Promise<void> {
    if (!(await confirm({ title: "Restart this session?", description: RESTART_SESSION_NOTE, confirmLabel: "Restart session" }))) return;
    try {
      await runClaudeExtAction<ExtOk>({ scope, key: RESTART_KEY, run: () => realApi.restartClaudeExtSession(taskId) });
      toast.success("The session has ended", { description: "Your next message continues the conversation in a new one." });
    } catch (e) {
      // `ext-busy` says itself that the turn has to end first.
      if (!isClaudeExtDeclined(e)) toastFailure("The session was not restarted", e, undefined, SUBJECT.restart);
    }
  }
  return (
    <Notice
      tone="warning"
      data-testid="claude-ext-account-restart"
      action={
        <Button type="button" size="sm" variant="secondary" blocked={restarting} data-testid="claude-ext-account-restart-button" onClick={() => void restart()}>
          {restarting ? "Restarting…" : "Restart session"}
        </Button>
      }
    >
      <p>This task’s session started before the account was signed in, and still uses the old sign-in.</p>
      <p>{RESTART_SESSION_NOTE}</p>
    </Notice>
  );
}

export function AccountTab({ scope, overview, intent, onIntentDone }: AccountTabProps) {
  const read = useClaudeExtRead(scope, "account", realApi.getClaudeExtAccount);
  const confirm = useConfirm();
  const flow = useAccountSignIn({ scope, read, intent, onIntentDone, confirm });
  return <AccountTabView scope={scope} overview={overview} read={read} flow={flow} />;
}

export interface AccountTabViewProps extends Pick<AccountTabProps, "scope" | "overview"> {
  read: AccountSignInInput["read"];
  flow: AccountSignIn;
}

export function AccountTabView({ scope, overview, read, flow }: AccountTabViewProps) {
  const { data, error } = read;
  if (read.loading) {
    return <p role="status" data-testid="claude-ext-account-loading" className="text-xs text-muted-foreground">Reading the account…</p>;
  }
  return (
    <div data-testid="claude-ext-account" className="min-w-0 space-y-5">
      {error ? (
        <Notice
          tone={data ? "warning" : "danger"}
          data-testid="claude-ext-account-error"
          action={
            <Button type="button" size="sm" variant="secondary" data-testid="claude-ext-account-retry" onClick={() => void read.reload()}>
              Try again
            </Button>
          }
        >
          <p>{data ? "The account could not be read again, so this may be out of date." : "The account could not be read."}</p>
          <p className="break-words">{readProblem(error)}</p>
        </Notice>
      ) : null}
      <SignInSection data={data} flow={flow} />
      {"task" in scope && overview?.session === "live" && overview.restart === "signed-in" ? <RestartForSignIn taskId={scope.task} /> : null}
      {data && hasStackStrip(data.stack) ? (
        <StackStrip accounts={data.stack.accounts} currentHarnessId={data.harnessId} onChecked={() => void read.reload()} />
      ) : null}
      {data ? <StatusSections sections={data.sections} /> : null}
    </div>
  );
}
