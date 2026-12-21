import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ExternalLink, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Disclosure } from "@/components/ui/disclosure";
import { copyText } from "@/components/handoff/HandoffArtifactChips";
import { ClaudeExtApiError, api } from "@/lib/api";
import { isClaudeExtBusy, isClaudeExtDeclined, runClaudeExtAction, useClaudeExt } from "@/lib/claude-ext-store";
import { CONVERSATION_COST_NOTE, RESTART_SESSION_NOTE } from "@/lib/claude-ext-view";
import type {
  ExtChangeResult,
  ExtContext,
  ExtOk,
  ExtReply,
  ExtScope,
  ReloadResponse,
  ServerRowStatus,
  ServerStatusResponse,
  SignInStartResponse,
} from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { webLinkAddress } from "../../../shared/tmux-choice-class.ts";
import { APPLY_KEY, BUSY_BUTTON_CLASS, errorText, freeText, RELOAD_KEY, RESTART_KEY, toastFailure, useMountedRef, type ChangeSubject } from "./common.tsx";
import { FOCUS_HOME } from "./focus-home.ts";
import { ExtTextField } from "./fields.tsx";
import { RequestError } from "./ServerForm.tsx";

/** "The sign-in to “docs”", for when nobody knows whether it was started. */
const startSubject = (name: string): ChangeSubject => ({ what: `The sign-in to “${escapeControlChars(name)}”`, done: "started" });

/** An MCP sign-in that was asked for, by server name. Closing the tab forgets it here only: the core keeps the session open for it. */
export interface SignInState {
  name: string;
  /** Null while the address is asked for, and after that failed. */
  start: SignInStartResponse | null;
  error: unknown;
}

export interface SignIns {
  of(name: string): SignInState | null;
  /** Asks for an address; a second call replaces the first one's, and a close drops it: its answer is not shown. */
  begin(name: string): Promise<void>;
  close(name: string): void;
}

/** The sign-ins open in this tab. */
export function useSignIns(scope: ExtScope): SignIns {
  const [open, setOpen] = useState<ReadonlyMap<string, SignInState>>(new Map());
  const mounted = useMountedRef();
  /** The start each name waits for now; an answer to another one is about a flow that was closed or started again. */
  const asked = useRef(new Map<string, object>());
  const put = (s: SignInState) => setOpen((m) => new Map(m).set(s.name, s));
  const close = useCallback((name: string) => {
    asked.current.delete(name);
    setOpen((m) => {
      if (!m.has(name)) return m;
      const next = new Map(m);
      next.delete(name);
      return next;
    });
  }, []);
  return {
    of: (name) => open.get(name) ?? null,
    close,
    async begin(name) {
      const mine = {};
      asked.current.set(name, mine);
      const current = (): boolean => asked.current.get(name) === mine;
      put({ name, start: null, error: null });
      try {
        const start = await runClaudeExtAction<SignInStartResponse>({
          scope,
          key: `sign-in:${name}`,
          run: () => api.startClaudeExtServerSignIn(scope, name),
        });
        if (!current()) return;
        if (!start.requiresUserAction) {
          toast.success(`“${escapeControlChars(name)}” is signed in already`);
          close(name);
        } else if (start.authUrl === undefined) {
          put({ name, start: null, error: new Error("Claude Code gave no address to sign in at.") });
        } else {
          put({ name, start, error: null });
        }
      } catch (error) {
        if (!current()) return;
        // Nothing was started, as the user chose: there is no address to wait for.
        if (isClaudeExtDeclined(error)) return close(name);
        if (mounted.current) put({ name, start: null, error });
        else toastFailure(`The sign-in to “${escapeControlChars(name)}” could not start`, error, undefined, startSubject(name));
      }
    },
  };
}

/** How far the hand-made end of a connector's sign-in got: nothing tells Claude about it, so each step tries a little more. */
type Step = "browser" | "reload" | "restart";

export interface SignInFlowProps {
  scope: ExtScope;
  context: ExtContext;
  signIn: SignInState;
  /** The row's status now; `connected` ends the flow. */
  status: ServerRowStatus;
  /** Asks for a new address. */
  onBegin: () => void;
  /** `hadFocus`: the focus was in the flow, and goes with it. `signedIn`: so does the row's "Sign in", now or with the next list. */
  onClose: (hadFocus: boolean, signedIn: boolean) => void;
}

/** A button of one step. Not `disabled` while it cannot be used, because the focus would leave the flow with it. */
function StepButton({ off, onPress, testId, children }: { off: boolean; onPress?: () => void; testId: string; children: ReactNode }) {
  return (
    <Button type={onPress ? "button" : "submit"} size="sm" variant="outline" className={BUSY_BUTTON_CLASS} aria-disabled={off || undefined} onClick={() => !off && onPress?.()} data-testid={testId}>
      {children}
    </Button>
  );
}

/** Signing in to one MCP server: the address, whose account it is for, and what there is to do until it is connected. */
export function SignInFlow({ scope, context, signIn, status, onBegin, onClose }: SignInFlowProps) {
  const { name, start } = signIn;
  const shown = escapeControlChars(name);
  const root = useRef<HTMLDivElement>(null);
  const mounted = useMountedRef();
  const state = useClaudeExt();
  const confirm = useConfirm();
  const [notOpened, setNotOpened] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [expired, setExpired] = useState(false);
  const [step, setStep] = useState<Step>("browser");
  /** What the last step came to, in words. */
  const [outcome, setOutcome] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ title: string; error: unknown; subject: ChangeSubject } | null>(null);
  const [held, setHeld] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [address, setAddress] = useState("");
  const testId = "claude-ext-servers-sign-in-flow";

  const busy = (key: string) => isClaudeExtBusy(state, scope, key);
  const starting = busy(`sign-in:${name}`);
  const working = starting || busy(`reconnect:${name}`) || busy(`callback:${name}`) || busy(RELOAD_KEY) || busy(APPLY_KEY) || busy(RESTART_KEY);

  // A new address starts the flow again.
  useEffect(() => {
    setNotOpened(null);
    setCopied(false);
    setStep("browser");
    setOutcome(null);
    setFailure(null);
    setHeld(false);
    setPasteOpen(false);
    setAddress("");
    if (!start) return setExpired(false);
    const left = start.expiresAt - Date.now();
    setExpired(left <= 0);
    if (left <= 0) return;
    const timer = setTimeout(() => setExpired(true), left);
    return () => clearTimeout(timer);
  }, [start]);

  const focused = (): boolean => root.current?.contains(document.activeElement) ?? false;
  const close = (signedIn = false): void => onClose(focused(), signedIn);
  // A step that ends takes its button away; the focus stays in the flow then.
  const keepFocus = useRef(false);
  useEffect(() => {
    if (!keepFocus.current || focused()) return;
    keepFocus.current = false;
    if (!document.activeElement || document.activeElement === document.body) root.current?.focus({ preventScroll: true });
  });
  const again = (): void => {
    keepFocus.current = focused();
    onBegin();
  };
  const ended = useRef(false);
  const end = (): void => {
    if (ended.current) return;
    ended.current = true;
    toast.success(`Signed in to “${shown}”`);
    close(true);
  };
  // Claude's own callback connects the server, and the list says so. Switching the server off ends its sign-in.
  useEffect(() => {
    if (status === "connected" && start) end();
    else if (status === "disabled" || (status === "connected" && signIn.error)) close();
  });

  /** `subject` names what the step changes, for when nobody knows whether it did. */
  async function act<T>(key: string, title: string, subject: ChangeSubject, run: () => Promise<ExtReply<T>>, done: (result: T) => void): Promise<void> {
    keepFocus.current = focused();
    setFailure(null);
    setHeld(false);
    try {
      const result = await runClaudeExtAction<T>({ scope, key, run });
      keepFocus.current = focused();
      done(result);
    } catch (error) {
      // The user said no to what it would replace on the stack's other accounts: nothing failed.
      if (isClaudeExtDeclined(error)) return;
      if (!mounted.current) {
        // Signed in meanwhile, nothing is left to do about a step that failed.
        if (!ended.current) toastFailure(title, error, undefined, subject);
        return;
      }
      setHeld(error instanceof ClaudeExtApiError && error.code === "ext-held");
      setFailure({ title, error, subject });
    }
  }

  const openLink = async (url: string) => {
    setNotOpened(null);
    try {
      if (!(await api.openExternal(url)).opened) setNotOpened("The browser did not open. Open this link yourself:");
    } catch (e) {
      setNotOpened(`The browser did not open: ${errorText(e)}. Open this link yourself:`);
    }
  };
  const copyLink = async (url: string) => {
    if (await copyText(url)) setCopied(true);
  };

  const notYet = (r: ServerStatusResponse): void => {
    const says = r.error ? `“${shown}” is not connected: ${freeText(r.error)}` : r.status === "pending" ? `“${shown}” is connecting.` : `“${shown}” is not connected yet.`;
    if (mounted.current) setOutcome(says);
    else if (!ended.current) toast.info(says);
  };
  const finished = () =>
    act<ServerStatusResponse>(`reconnect:${name}`, "The server was not reconnected", { what: `“${shown}”`, done: "reconnected" }, () => api.reconnectClaudeExtServer(scope, name), (r) => {
      if (r.status === "connected") return end();
      notYet(r);
      setStep("reload");
    });
  const afterReload = () => {
    setOutcome(null);
    setStep("restart");
  };
  const reload = () =>
    act<ReloadResponse>(RELOAD_KEY, "Nothing was reloaded", { what: "Plugins, skills and MCP servers", done: "reloaded" }, () => api.reloadClaudeExt(scope), afterReload);
  const applyNow = () => {
    if (!("task" in scope)) return;
    const { task } = scope;
    void act<ExtChangeResult>(APPLY_KEY, "Nothing was applied", { what: "The waiting changes", done: "applied in this session" }, () => api.applyClaudeExtChanges(task, "now"), afterReload);
  };
  const restart = async () => {
    if (!("task" in scope)) return;
    const { task } = scope;
    if (!(await confirm({ title: "Restart this session?", description: RESTART_SESSION_NOTE, confirmLabel: "Restart session" }))) return;
    await act<ExtOk>(RESTART_KEY, "The session was not restarted", { what: "The session", done: "restarted" }, () => api.restartClaudeExtSession(task), () => {
      toast.success("The session has ended", { description: "Your next message continues the conversation in a new one." });
      close();
    });
  };
  const submitAddress = () =>
    act<ServerStatusResponse>(`callback:${name}`, "The address was not accepted", { what: `The address for “${shown}”`, done: "accepted" }, () => api.submitClaudeExtServerCallback(scope, name, address.trim()), (r) => {
      if (r.status === "connected") return end();
      setAddress("");
      notYet(r);
    });
  const cancel = () => {
    // A change, not a look: on the action lane it is sent after a start that is still under way, so it ends the sign-in that
    // start opens. Without a start there is nothing to end. It only lets go of the session kept for the sign-in, which is also
    // let go by itself after 10 minutes, so a failure leaves the user nothing to do.
    if (start || starting) void runClaudeExtAction<ExtOk>({ scope, key: `cancel:${name}`, run: () => api.cancelClaudeExtServerSignIn(scope, name) }).catch(() => {});
    close();
  };
  const openTerminal = async () => {
    try {
      await api.openHarnessTerminal(context.harnessId);
    } catch (e) {
      toastFailure("Could not open a terminal", e, undefined, { what: "The terminal", done: "opened" });
    }
  };

  const who = (
    <p className="break-words" data-testid={`${testId}-account`}>
      For the account <span className="font-medium">{escapeControlChars(context.harnessLabel)}</span>
      {context.email ? <> (<span className="font-medium">{escapeControlChars(context.email)}</span>)</> : null}.
      {start && !start.callbackExpected ? " Use the same account on claude.ai." : null}
    </p>
  );

  if (!start) {
    const inTerminal = signIn.error instanceof ClaudeExtApiError && signIn.error.code === "ext-signin-unsupported";
    return (
      <div ref={root} {...FOCUS_HOME} className="space-y-2 rounded-md border border-border p-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" role="group" aria-label={`Sign in to ${shown}`} data-testid={testId}>
        {signIn.error ? (
          <>
            <RequestError title="The sign-in could not start" error={signIn.error} subject={startSubject(name)} testId={`${testId}-error`} />
            {inTerminal ? <p>In the terminal, run <code className="font-mono">claude</code> and type <code className="font-mono">/mcp</code>.</p> : null}
            <div className="flex flex-wrap gap-2">
              {inTerminal ? (
                <Button type="button" size="sm" variant="outline" onClick={() => void openTerminal()} data-testid={`${testId}-terminal`}>Open a terminal on this account</Button>
              ) : (
                <Button type="button" size="sm" variant="outline" onClick={again} data-testid={`${testId}-again`}>Try again</Button>
              )}
              <Button type="button" size="sm" variant="ghost" onClick={cancel} data-testid={`${testId}-cancel`}>Close</Button>
            </div>
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <p role="status" className="flex min-w-0 items-center gap-2 text-muted-foreground">
              <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin" /> Asking for the sign-in address…
            </p>
            <Button type="button" size="sm" variant="ghost" onClick={cancel} data-testid={`${testId}-cancel`}>Cancel</Button>
          </div>
        )}
      </div>
    );
  }

  const url = start.authUrl!;
  // The address is Claude's and the server's: where it goes is said beside the button, and one that hides it is not opened.
  const link = webLinkAddress(url);
  // Claude's callback ended with the server failed: nothing comes any more to wait for. A connector's hand-made steps go on.
  const failed = status === "failed" && start.callbackExpected;
  const inTask = "task" in scope;
  return (
    <div ref={root} {...FOCUS_HOME} className="space-y-2 rounded-md border border-border p-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" role="group" aria-label={`Sign in to ${shown}`} data-testid={testId} data-step={expired ? "expired" : step}>
      {who}
      {expired ? (
        <>
          <p role="status">This sign-in has run out. Start it again to get a new link.</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" blocked={starting} onClick={again} data-testid={`${testId}-again`}>Start again</Button>
            <Button type="button" size="sm" variant="ghost" onClick={cancel} data-testid={`${testId}-cancel`}>Close</Button>
          </div>
        </>
      ) : (
        <>
          {notOpened ? <p role="alert" className="break-words text-warning" data-testid={`${testId}-not-opened`}>{notOpened}</p> : null}
          <code className="block max-h-20 select-all overflow-y-auto break-all rounded bg-muted/50 px-2 py-1 font-mono text-2xs" tabIndex={0} aria-label="Sign-in link" data-testid={`${testId}-link`}>
            {/* The address is the server's: a bidi or control character in it is shown, not obeyed. */}
            {escapeControlChars(url)}
          </code>
          <div className="flex flex-wrap items-center gap-2">
            {"url" in link ? (
              <>
                <Button type="button" size="sm" variant={step === "browser" ? "default" : "outline"} onClick={() => void openLink(link.url)} data-testid={`${testId}-open`}>
                  <ExternalLink aria-hidden className="size-3.5" /> Open in browser
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => void copyLink(link.url)} data-testid={`${testId}-copy`}>
                  {copied ? "Copied" : "Copy link"}
                </Button>
              </>
            ) : null}
            <Button type="button" size="sm" variant="ghost" onClick={cancel} data-testid={`${testId}-cancel`}>Cancel</Button>
            {"url" in link ? (
              <span className="min-w-0 break-all text-2xs" data-testid={`${testId}-host`}>
                Opens <span className="font-mono font-medium text-foreground">{link.host}</span>
              </span>
            ) : null}
          </div>
          {"refused" in link ? <p role="alert" className="break-words text-warning" data-testid={`${testId}-refused`}>{link.refused}</p> : null}

          {outcome ? <p role="status" className="break-words" data-testid={`${testId}-outcome`}>{outcome}</p> : null}

          {failed ? (
            <div className="space-y-1" data-testid={`${testId}-failed`}>
              <p role="status" className="break-words">“{shown}” did not connect. Start the sign-in again for a new link.</p>
              <Button type="button" size="sm" blocked={starting} onClick={again} data-testid={`${testId}-again`}>Start again</Button>
            </div>
          ) : start.callbackExpected ? (
            <>
              <p role="status" className="flex items-center gap-2 text-muted-foreground">
                <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin" /> Waiting until you finish in the browser. This closes by itself.
              </p>
              <Disclosure open={pasteOpen} onOpenChange={setPasteOpen} label="The browser ended on a page that does not load" testId={`${testId}-paste`}>
                <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (address.trim() !== "" && !working) void submitAddress(); }}>
                  <ExtTextField label="Address of that page" mono value={address} onChange={setAddress} description="Copy the whole address from the browser’s address bar." testId={`${testId}-address`} />
                  <StepButton off={working || address.trim() === ""} testId={`${testId}-submit-address`}>
                    {busy(`callback:${name}`) ? "Checking…" : "Finish with this address"}
                  </StepButton>
                </form>
              </Disclosure>
            </>
          ) : step === "browser" ? (
            <div className="flex flex-wrap items-center gap-2">
              <StepButton off={working} onPress={() => void finished()} testId={`${testId}-finished`}>
                {busy(`reconnect:${name}`) ? "Checking…" : "I finished"}
              </StepButton>
              <span className="min-w-0 text-muted-foreground">claude.ai does not tell this session when you are done.</span>
            </div>
          ) : step === "reload" ? (
            <div className="space-y-1">
              <p>Reload this session’s servers to pick the sign-in up.</p>
              <StepButton off={working || context.turnOpen} onPress={() => void reload()} testId={`${testId}-reload`}>
                {busy(RELOAD_KEY) ? "Reloading…" : "Reload"}
              </StepButton>
              {context.turnOpen ? <p className="text-muted-foreground">Claude is working. You can reload when this turn ends.</p> : null}
            </div>
          ) : inTask ? (
            <div className="space-y-1">
              <p>If it does not connect in a moment, restart the session.</p>
              <StepButton off={working || context.turnOpen} onPress={() => void restart()} testId={`${testId}-restart`}>
                {busy(RESTART_KEY) ? "Restarting…" : "Restart session"}
              </StepButton>
              <p className="text-muted-foreground">{context.turnOpen ? "Claude is working. You can restart when this turn ends." : RESTART_SESSION_NOTE}</p>
            </div>
          ) : (
            <p>If it does not connect in a moment, it will in the account’s next session.</p>
          )}
        </>
      )}
      {failure ? <RequestError title={failure.title} error={failure.error} subject={failure.subject} testId={`${testId}-error`} /> : null}
      {held && inTask ? (
        <div className="space-y-1">
          <p>{CONVERSATION_COST_NOTE}</p>
          <StepButton off={working || context.turnOpen} onPress={applyNow} testId={`${testId}-apply`}>
            {busy(APPLY_KEY) ? "Applying…" : "Apply now"}
          </StepButton>
        </div>
      ) : null}
    </div>
  );
}
