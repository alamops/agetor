import { createPortal } from "react-dom";
import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { BookOpen, CheckCircle2, Copy, ExternalLink, KeyRound, Loader2, AlertCircle } from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { IDENTIFIER_INPUT_PROPS } from "@/lib/identifier-input";
import { GitHubSetupDialog } from "@/components/settings/GitHubSetupDialog";
import { classifyCredentialError } from "@/lib/credential-error";
import {
  DEFAULT_HOST,
  GITHUB_PREFILL_SCOPES,
  PROVIDER_LABEL,
  credentialFormProblem,
  credentialToSave,
  providerForHost,
  tokenCreateUrl,
} from "@/lib/git-credentials-fix";
import { cn } from "@/lib/utils";
import { isImeKey } from "@/lib/ime-key";
import type { GitProvider } from "../../../shared/types.ts";

/**
 * The "Connect <provider>" fix flow a credential error opens, so a missing or
 * refused token is a two-step detour instead of a dead end: open the
 * provider's token page with the right permissions pre-filled, paste the
 * token here, and Agetor saves it to the same store as Settings → Git host
 * tokens and checks it against the repository before the user goes back.
 * docs/architecture/git-workspace.md#credential-errors.
 */

/** What the surface around an error knows about the repository it failed
 *  on. Every field is optional: the error text fills what it can, and the
 *  dialog lets the user correct the host. */
export interface GitCredentialsScope {
  /** A project path to check the saved token against (`GET /github/viewer`). */
  path?: string | null;
  provider?: GitProvider | null;
  /** The raw remote host, the key the token is saved under (an ssh alias
   *  such as github-work.com, or the provider's own domain). */
  remoteHost?: string | null;
  /** Called after a token was saved and checked, so the surface reloads. */
  onFixed?: () => void;
}

const GitCredentialsContext = createContext<GitCredentialsScope>({});

/** Gives every `CredentialFixButton` below it the surrounding repository. */
export function GitCredentialsProvider({ value, children }: { value: GitCredentialsScope; children: ReactNode }) {
  return <GitCredentialsContext.Provider value={value}>{children}</GitCredentialsContext.Provider>;
}

/**
 * A "Fix access" control shown beside an error. Renders nothing unless the
 * error reads as a credential error (`classifyCredentialError`), so it can
 * sit next to every error line without changing the others. `scope`
 * overrides the surrounding `GitCredentialsProvider`.
 */
export function CredentialFixButton({
  error,
  scope,
  variant = "link",
  label,
  className,
}: {
  error: string | null | undefined;
  scope?: GitCredentialsScope;
  variant?: "link" | "button";
  label?: string;
  className?: string;
}) {
  const ctx = useContext(GitCredentialsContext);
  const [open, setOpen] = useState(false);
  const info = classifyCredentialError(error);
  if (!info) return null;
  const merged: GitCredentialsScope = { ...ctx, ...scope };
  const host = info.host ?? merged.remoteHost ?? null;
  const provider = info.provider ?? merged.provider ?? providerForHost(host) ?? "github";
  const text = label ?? (info.reason === "rejected" ? "Replace token" : "Fix access");
  return (
    <>
      {variant === "button" ? (
        <Button
          size="sm"
          className={className}
          data-testid="credential-fix-button"
          onClick={(e) => { e.stopPropagation(); setOpen(true); }}
        >
          <KeyRound className="size-3.5" />
          {text}
        </Button>
      ) : (
        <button
          type="button"
          data-testid="credential-fix-button"
          className={cn(
            "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            className,
          )}
          onClick={(e) => { e.stopPropagation(); setOpen(true); }}
        >
          <KeyRound className="size-3" />
          {text}
        </button>
      )}
      {/* Portaled: the button sits inside error lines (red, centered, inside a
          transformed pane), whose text styles and transform must not reach
          the dialog. */}
      {open && createPortal(
        <GitCredentialsFixDialog
          open={open}
          onClose={() => setOpen(false)}
          provider={provider}
          host={host ?? DEFAULT_HOST[provider]}
          hostKnown={host !== null}
          reason={info.reason}
          checkPath={merged.path ?? null}
          onFixed={merged.onFixed}
        />,
        document.body,
      )}
    </>
  );
}

const GH_LOGIN_COMMAND = "gh auth login";

type CheckState =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "checking" }
  /** Saved. `verified`: the provider accepted it for this repository
   *  (`login` is who it belongs to); otherwise nothing could check it. */
  | { kind: "done"; savedHost: string; verified: boolean; login: string | null; note?: string }
  /** `saved`: the token is stored but the check refused it. */
  | { kind: "failed"; message: string; saved: boolean };

/** One numbered step of the flow. */
function Step({ n, title, done, children }: { n: number; title: string; done?: boolean; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden
        className={cn(
          "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold",
          done ? "border-success/50 bg-success/15 text-success" : "border-primary/40 bg-primary/10 text-primary",
        )}
      >
        {done ? <CheckCircle2 className="size-3.5" /> : n}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="text-sm font-medium leading-6">{title}</div>
        {children}
      </div>
    </li>
  );
}

function createStepText(provider: GitProvider): ReactNode {
  switch (provider) {
    case "github":
      return (
        <>
          GitHub opens a new classic token with the permissions Agetor uses already ticked. Choose an expiration,
          click <span className="font-medium text-foreground">Generate token</span> at the bottom, and copy it.
        </>
      );
    case "gitlab":
      return (
        <>
          GitLab opens a new personal access token with the <code className="font-mono">api</code> scope ticked.
          Choose an expiration, click <span className="font-medium text-foreground">Create token</span>, and copy it.
        </>
      );
    case "bitbucket":
      return (
        <>
          Choose <span className="font-medium text-foreground">Create API token with scopes</span> (not the plain one),
          pick Bitbucket, and tick read and write for Repositories, Pull requests and Issues, and read for Account.
          Then copy the token.
        </>
      );
  }
}

/**
 * The focused fix dialog. Steps: create the token on the provider (one
 * button, pre-filled), paste it (host pre-filled from the error), then save
 * and check it. A GitHub user who is signed in to the `gh` CLI can skip the
 * token altogether: Agetor falls back to `gh auth token`.
 */
export function GitCredentialsFixDialog({
  open,
  onClose,
  provider,
  host: initialHost,
  hostKnown = true,
  reason,
  checkPath,
  onFixed,
}: {
  open: boolean;
  onClose: () => void;
  provider: GitProvider;
  host: string;
  /** False when the host is only the provider's default guess: the
   *  repository's own remote host replaces it once it is known. */
  hostKnown?: boolean;
  reason: "missing" | "rejected";
  checkPath: string | null;
  onFixed?: () => void;
}) {
  const ids = useId();
  const titleId = `${ids}-title`;
  const descId = `${ids}-desc`;
  const tokenRef = useRef<HTMLInputElement>(null);
  const [host, setHost] = useState(initialHost);
  const [editHost, setEditHost] = useState(false);
  const [token, setToken] = useState("");
  const [email, setEmail] = useState("");
  const [opened, setOpened] = useState(false);
  const [state, setState] = useState<CheckState>({ kind: "idle" });
  const [guideOpen, setGuideOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const name = PROVIDER_LABEL[provider];

  // The repository's own remote host is the key its token is looked up by
  // (an ssh alias such as github-work.com included), so prefer it to a guess;
  // its web host is where a self-hosted GitLab's token page lives.
  const [repoHosts, setRepoHosts] = useState<{ remoteHost: string; webHost: string | null } | null>(null);
  useEffect(() => {
    if (!checkPath) return;
    let cancelled = false;
    api.getProviderInfo(checkPath).then((info) => {
      if (cancelled) return;
      const remoteHost = info.remoteHost.toLowerCase();
      setRepoHosts({ remoteHost, webHost: info.webHost ?? null });
      if (!hostKnown) setHost((h) => (h === initialHost ? remoteHost : h));
    }, () => { /* no remote: the token is saved without a check */ });
    return () => { cancelled = true; };
  }, [checkPath, hostKnown, initialHost]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const busy = state.kind === "saving" || state.kind === "checking";
  const done = state.kind === "done";
  const problem = credentialFormProblem(provider, host, token, email);

  const createUrl = tokenCreateUrl(provider, host, repoHosts?.webHost ?? null);
  const openProvider = () => {
    void api.openExternal(createUrl).then(
      (r) => {
        if (r.opened) {
          setOpened(true);
          // The user comes back with the token on the clipboard: be ready for it.
          tokenRef.current?.focus();
        } else {
          setState({ kind: "failed", saved: false, message: `Couldn't open the browser. Open ${createUrl} yourself.` });
        }
      },
      (e: unknown) => setState({ kind: "failed", saved: false, message: e instanceof Error ? e.message : String(e) }),
    );
  };

  /**
   * Ask the provider who the credential for `savedHost` belongs to. The check
   * reads the token the repository resolves to, so it only says something
   * about the saved one when it was saved under the repository's own host;
   * otherwise the token is reported as saved, not as working.
   */
  const check = async (savedHost: string): Promise<boolean> => {
    let hosts = repoHosts;
    if (checkPath && !hosts) {
      hosts = await api.getProviderInfo(checkPath).then(
        (info) => ({ remoteHost: info.remoteHost.toLowerCase(), webHost: info.webHost ?? null }),
        () => null,
      );
    }
    if (!checkPath || !hosts || hosts.remoteHost !== savedHost) {
      const note = checkPath && hosts
        ? `This repository uses ${hosts.remoteHost}, so the token for ${savedHost} wasn't checked against it.`
        : undefined;
      setState({ kind: "done", savedHost, verified: false, login: null, note });
      return false;
    }
    setState({ kind: "checking" });
    try {
      const res = await api.getGitHubViewer({ path: checkPath });
      if (res.login) {
        setState({ kind: "done", savedHost, verified: true, login: res.login });
        return true;
      }
      setState({ kind: "failed", saved: true, message: `The token is saved for ${savedHost}, but ${name} didn't accept it.` });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      setState({ kind: "failed", saved: true, message: `The token is saved for ${savedHost}, but ${name} didn't accept it: ${detail}` });
    }
    return false;
  };

  const save = async () => {
    if (problem || busy) return;
    const savedHost = host.trim().toLowerCase();
    const typed = token;
    setState({ kind: "saving" });
    try {
      await api.setGitHubToken({ host: savedHost, token: credentialToSave(provider, token, email), label: null });
    } catch (e) {
      setState({ kind: "failed", saved: false, message: e instanceof Error ? e.message : String(e) });
      return;
    }
    // Keep the token until it is known to work, so a refused one can be fixed
    // and saved again without pasting it twice.
    if (await check(savedHost)) setToken((t) => (t === typed ? "" : t));
  };

  /** After `gh auth login`: nothing is saved, the core reads `gh auth token`. */
  const checkCli = async () => {
    if (!checkPath) return;
    setState({ kind: "checking" });
    try {
      const res = await api.getGitHubViewer({ path: checkPath });
      if (res.login) setState({ kind: "done", savedHost: "github.com", verified: true, login: res.login });
      else setState({ kind: "failed", saved: false, message: "GitHub still doesn't see a sign-in. Run the command above, then check again." });
    } catch (e) {
      setState({ kind: "failed", saved: false, message: e instanceof Error ? e.message : String(e) });
    }
  };

  const lastSavedHost = state.kind === "done" ? state.savedHost : host.trim().toLowerCase();
  const verified = state.kind === "done" && state.verified;

  const finish = () => {
    onClose();
    // Only a token the provider accepted means the surface can try again.
    if (verified) onFixed?.();
  };

  // The `gh` fallback reads `gh auth token` with no hostname, which is the
  // github.com login, so it is offered only for github.com.
  const offerGhCli = provider === "github" && host.trim().toLowerCase() === "github.com";

  return (
    <>
      <Dialog
        open={open}
        onClose={finish}
        labelledBy={titleId}
        describedBy={descId}
        initialFocusRef={tokenRef}
        closeOnBackdrop={false}
        className="flex max-h-[calc(100vh-2rem)] max-w-lg flex-col p-0"
      >
        <div data-testid="credential-fix-dialog" className="contents">
          <DialogHeader>
            <div className="flex min-w-0 gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-warning/15 text-warning">
                <KeyRound className="size-4" />
              </span>
              <div className="min-w-0">
                <DialogTitle id={titleId}>Connect {name} to Agetor</DialogTitle>
                <DialogDescription id={descId}>
                  {done
                    ? verified
                      ? <>The token for <span className="font-mono text-foreground">{lastSavedHost}</span> works.</>
                      : <>The token is saved for <span className="font-mono text-foreground">{lastSavedHost}</span>.</>
                    : reason === "rejected"
                    ? <>{name} refused the token saved for <span className="font-mono text-foreground">{host}</span>. It may have expired, been revoked, or be missing a permission. Make a new one and replace it here.</>
                    : <>Agetor needs a token for <span className="font-mono text-foreground">{host}</span> to read and change pull requests and issues in this repository. It takes about a minute.</>}
                </DialogDescription>
              </div>
            </div>
            <DialogClose onClick={finish} />
          </DialogHeader>

          <DialogBody>
            {done ? (
              <div className="flex flex-col items-center gap-2 py-6 text-center" role="status" data-testid="credential-fix-done">
                <span className={cn("flex size-11 items-center justify-center rounded-full", verified ? "bg-success/15 text-success" : "bg-info/15 text-info")}>
                  <CheckCircle2 className="size-6" />
                </span>
                <div className="text-sm font-medium">
                  {verified && state.kind === "done" && state.login
                    ? <>Connected as <span className="font-mono">@{state.login}</span></>
                    : <>Token saved for <span className="font-mono">{lastSavedHost}</span></>}
                </div>
                {!verified && (
                  <p className="max-w-sm text-xs text-muted-foreground" data-testid="credential-fix-unverified">
                    {state.kind === "done" && state.note ? `${state.note} ` : ""}
                    It hasn&apos;t been checked yet: try again where the error appeared, and come back here if {name} still refuses it.
                  </p>
                )}
                <p className="max-w-sm text-xs text-muted-foreground">
                  You can change or remove it any time in Settings → Git host tokens.
                </p>
              </div>
            ) : (
              <ol className="space-y-5">
                <Step n={1} title={`Create a token on ${name}`} done={opened}>
                  <p className="text-xs leading-relaxed text-muted-foreground">{createStepText(provider)}</p>
                  {provider === "github" && (
                    <div className="flex flex-wrap gap-1" aria-label="Permissions">
                      {GITHUB_PREFILL_SCOPES.map((s) => (
                        <code key={s} className="rounded border border-border/60 bg-muted/50 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">{s}</code>
                      ))}
                    </div>
                  )}
                  <Button size="sm" variant={opened ? "outline" : "default"} onClick={openProvider} data-testid="credential-fix-open-provider">
                    <ExternalLink className="size-3.5" />
                    {opened ? `Open ${name} again` : `Open ${name}`}
                  </Button>
                </Step>

                <Step n={2} title="Paste it here">
                  <fieldset disabled={busy} className="space-y-2">
                    {provider === "bitbucket" && (
                      <Field controlId={`${ids}-email`}>
                        <FieldLabel>Atlassian account email</FieldLabel>
                        <Input
                          id={`${ids}-email`}
                          {...IDENTIFIER_INPUT_PROPS}
                          type="email"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          placeholder="you@example.com"
                        />
                      </Field>
                    )}
                    <Field controlId={`${ids}-token`}>
                      <FieldLabel>{provider === "bitbucket" ? "API token" : "Token"}</FieldLabel>
                      <Input
                        id={`${ids}-token`}
                        ref={tokenRef}
                        type="password"
                        autoComplete="off"
                        value={token}
                        onChange={(e) => { setToken(e.target.value); if (state.kind === "failed") setState({ kind: "idle" }); }}
                        onKeyDown={(e) => { if (e.key === "Enter" && !isImeKey(e)) { e.preventDefault(); void save(); } }}
                        placeholder={provider === "github" ? "ghp_…" : provider === "gitlab" ? "glpat-…" : "ATATT…"}
                        data-testid="credential-fix-token"
                      />
                    </Field>
                    {editHost ? (
                      <Field controlId={`${ids}-host`}>
                        <FieldLabel>Host</FieldLabel>
                        <Input id={`${ids}-host`} {...IDENTIFIER_INPUT_PROPS} value={host} onChange={(e) => setHost(e.target.value)} placeholder={DEFAULT_HOST[provider]} />
                      </Field>
                    ) : (
                      <p className="text-2xs text-muted-foreground">
                        Saved for <span className="font-mono text-foreground">{host}</span>.{" "}
                        <button type="button" className="text-primary underline-offset-4 hover:underline" onClick={() => setEditHost(true)}>
                          Change host
                        </button>
                      </p>
                    )}
                  </fieldset>
                </Step>
              </ol>
            )}

            {state.kind === "failed" && (
              <div role="alert" className="mt-4 flex items-start gap-2 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger" data-testid="credential-fix-error">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 break-words">{state.message}</span>
              </div>
            )}

            {!done && offerGhCli && (
              <details className="mt-5 rounded-md border border-border/60 px-3 py-2 text-xs">
                <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
                  Use the GitHub CLI instead
                </summary>
                <div className="mt-2 space-y-2 text-muted-foreground">
                  <p>
                    When no token is saved, Agetor uses the account you signed in to with <code className="font-mono">gh</code>.
                    Run this in a terminal, then check again.
                    {reason === "rejected" && " Remove the saved token in Settings → Git host tokens first, or it keeps being used."}
                  </p>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 truncate rounded border border-border/60 bg-muted/50 px-2 py-1 font-mono text-foreground">{GH_LOGIN_COMMAND}</code>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 px-2"
                      onClick={() => { void navigator.clipboard.writeText(GH_LOGIN_COMMAND).then(() => setCopied(true), () => undefined); }}
                    >
                      {copied ? <CheckCircle2 className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
                      {copied ? "Copied" : "Copy"}
                    </Button>
                    {checkPath && (
                      <Button size="sm" variant="outline" className="h-7 px-2" disabled={busy} onClick={() => { void checkCli(); }}>
                        Check again
                      </Button>
                    )}
                  </div>
                </div>
              </details>
            )}
          </DialogBody>

          <DialogFooter className="justify-between">
            <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setGuideOpen(true)}>
              <BookOpen className="size-3.5" />
              Full setup guide
            </Button>
            {done ? (
              <Button size="sm" onClick={finish} data-testid="credential-fix-continue">
                {verified && onFixed ? "Continue" : "Done"}
              </Button>
            ) : (
              <div className="flex items-center gap-2">
                <Button size="sm" variant="ghost" onClick={finish}>Not now</Button>
                {state.kind === "failed" && state.saved && checkPath && (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => { void check(lastSavedHost); }} data-testid="credential-fix-recheck">
                    Check again
                  </Button>
                )}
                <Button
                  size="sm"
                  disabled={!!problem || busy}
                  title={problem ?? undefined}
                  onClick={() => { void save(); }}
                  data-testid="credential-fix-save"
                >
                  {busy && <Loader2 className="size-3.5 animate-spin" />}
                  {state.kind === "checking" ? "Checking…" : state.kind === "saving" ? "Saving…" : checkPath ? "Save and check" : "Save token"}
                </Button>
              </div>
            )}
          </DialogFooter>
        </div>
      </Dialog>
      <GitHubSetupDialog open={guideOpen} onClose={() => setGuideOpen(false)} />
    </>
  );
}
