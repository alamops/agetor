import { useState } from "react";
import { Button } from "@/components/ui/button";
import { api as realApi } from "@/lib/api";
import { isClaudeExtBusy, runClaudeExtAction, useClaudeExt } from "@/lib/claude-ext-store";
import { EXT_TONE_CLASS, type ExtTone } from "@/lib/claude-ext-view";
import { cn } from "@/lib/utils";
import type { AccountResponse, AccountStackMember, ClaudeAccountInfo, ServerRow } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { freeText, readErrorText } from "./common.tsx";

/*
 * The accounts of a stack and which of them still need a sign-in. The list itself starts nothing: it says which servers another
 * account of the stack connected and this one stores, signs in to through Claude and never connected. "Check" asks one account,
 * which starts a Claude helper for it.
 */

/**
 * Nobody is signed in on an account that says nothing, or only "none", about where its credentials come from. The words are
 * Claude's and the account's own, so what hides or reorders text is written out.
 */
export function accountSummary(account: ClaudeAccountInfo | null): { signedIn: boolean; text: string; plan: string } {
  const said = (value: string | undefined): string | null => (value && value !== "none" ? value : null);
  const plan = [said(account?.organization), said(account?.subscriptionType)].filter((part) => part !== null).map(freeText).join(" · ");
  const email = said(account?.email);
  const key = said(account?.apiKeySource);
  const provider = account?.apiProvider === "firstParty" ? null : said(account?.apiProvider);
  if (email) return { signedIn: true, text: `Signed in as ${escapeControlChars(email)}`, plan };
  if (key) return { signedIn: true, text: `Uses an API key (${escapeControlChars(key)})`, plan };
  if (provider) return { signedIn: true, text: `Uses another API provider (${escapeControlChars(provider)})`, plan };
  if (plan !== "" || said(account?.tokenSource)) return { signedIn: true, text: "Signed in", plan };
  return { signedIn: false, text: "Not signed in to Claude", plan };
}

/** What "Check" found on one account. */
export interface MemberCheck {
  signedIn: boolean;
  servers: Pick<ServerRow, "name" | "status">[];
}

export type StackStripApi = Pick<typeof realApi, "getClaudeExtAccount" | "listClaudeExtServers">;

/**
 * Asks the account itself, outside every repository. Listing its servers also records the ones that are connected. `signal` ends
 * the request under way: the read lane's, for a check it gave up.
 */
export async function checkMember(harnessId: string, api: StackStripApi, signal?: AbortSignal): Promise<MemberCheck> {
  const scope = { harness: harnessId };
  const opts = signal ? { signal } : undefined;
  const { account } = await api.getClaudeExtAccount(scope, opts);
  const { servers } = await api.listClaudeExtServers(scope, opts);
  return { signedIn: accountSummary(account).signedIn, servers: servers.map(({ name, status }) => ({ name, status })) };
}

export interface MemberLine {
  tone: ExtTone;
  text: string;
  /** The servers the line is about. */
  names: string[];
}

/** What to say about one account: before a check, what is known without asking; after it, what it answered. */
export function memberLines(member: Pick<AccountStackMember, "neverConnected">, check: MemberCheck | null): MemberLine[] {
  if (!check) {
    return member.neverConnected.length > 0
      ? [{ tone: "warning", text: "Likely needs a sign-in", names: member.neverConnected }]
      : [{ tone: "muted", text: "No missing sign-in is known", names: [] }];
  }
  const named = (...statuses: ServerRow["status"][]): string[] => check.servers.filter((s) => statuses.includes(s.status)).map((s) => s.name);
  // A server the helper did not load says nothing of its sign-in, as one it does not list.
  const listed = new Set(check.servers.filter((s) => s.status !== "not-loaded").map((s) => s.name));
  const lines: MemberLine[] = [
    { tone: "warning", text: "Needs a sign-in", names: named("needs-auth") },
    { tone: "danger", text: "Failed to connect", names: named("failed") },
    { tone: "muted", text: "Still connecting, check again in a moment", names: named("pending") },
    // A repository's servers are not listed for an account, so the check says nothing about them.
    { tone: "warning", text: "Connected on another account and never here", names: member.neverConnected.filter((name) => !listed.has(name)) },
  ];
  const found = lines.filter((line) => line.names.length > 0);
  if (!check.signedIn) return [{ tone: "warning", text: "Not signed in to Claude", names: [] }, ...found];
  if (found.length > 0) return found;
  return [named("connected").length > 0
    ? { tone: "success", text: "No sign-in is missing", names: [] }
    : { tone: "muted", text: "No server is connected, and none needs a sign-in", names: [] }];
}

const CHECK_KEY = "account-check";

interface CheckFailure {
  title: string;
  message: string;
}

/** The checks made while the strip is shown, by account. A failed one keeps what an earlier one found. */
export function useMemberChecks(onChecked: () => void, api: StackStripApi = realApi) {
  const store = useClaudeExt();
  const [found, setFound] = useState<Record<string, MemberCheck>>({});
  const [errors, setErrors] = useState<Record<string, CheckFailure | null>>({});

  async function check(harnessId: string): Promise<void> {
    setErrors((all) => ({ ...all, [harnessId]: null }));
    try {
      const result = await runClaudeExtAction({ scope: { harness: harnessId }, key: CHECK_KEY, readOnly: true, run: (signal) => checkMember(harnessId, api, signal) });
      setFound((all) => ({ ...all, [harnessId]: result }));
      // The check may have recorded a first connection, which the account's answer reports.
      onChecked();
    } catch (e) {
      setErrors((all) => ({ ...all, [harnessId]: { title: "The account was not checked", message: readErrorText(e) } }));
    }
  }

  return {
    check,
    checkOf: (harnessId: string): MemberCheck | null => found[harnessId] ?? null,
    errorOf: (harnessId: string): CheckFailure | null => errors[harnessId] ?? null,
    isChecking: (harnessId: string): boolean => isClaudeExtBusy(store, { harness: harnessId }, CHECK_KEY),
  };
}

export interface StackStripProps {
  accounts: readonly AccountStackMember[];
  /** The account the tab is about. */
  currentHarnessId: string;
  /** A check ended: read the account again. */
  onChecked: () => void;
}

const PILL = "shrink-0 rounded-full px-2 py-0.5 text-3xs font-medium";

export function StackStrip({ accounts, currentHarnessId, onChecked }: StackStripProps) {
  const checks = useMemberChecks(onChecked);
  return (
    <section aria-labelledby="claude-ext-account-stack-title" data-testid="claude-ext-account-stack" className="min-w-0 space-y-2">
      <div className="space-y-1">
        <h3 id="claude-ext-account-stack-title" className="text-sm font-medium">Accounts in this stack</h3>
        <p className="text-xs text-muted-foreground">
          Each account keeps its own sign-ins, so a server that is connected on one can still need a sign-in on another. To sign in there,
          open that account from Settings, Harnesses, Extensions.
        </p>
      </div>
      <ul className="divide-y rounded-md border">
        {accounts.map((member) => {
          const id = member.harnessId;
          const label = escapeControlChars(member.label);
          const checking = checks.isChecking(id);
          const error = checks.errorOf(id);
          return (
            <li key={id} data-testid={`claude-ext-account-stack-${id}`} className="flex min-w-0 items-start gap-3 px-3 py-2">
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 max-w-full truncate text-xs font-medium" title={label}>{label}</span>
                  {id === currentHarnessId ? <span className={cn(PILL, EXT_TONE_CLASS.muted)}>This account</span> : null}
                  {member.isWriteAccount ? <span className={cn(PILL, EXT_TONE_CLASS.muted)}>Changes are made here</span> : null}
                </div>
                <div role="status" className="space-y-1.5">
                  {memberLines(member, checks.checkOf(id)).map((line) => (
                    <div key={line.text} className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span data-tone={line.tone} className={cn(PILL, EXT_TONE_CLASS[line.tone])}>{line.text}</span>
                      {line.names.map((name) => {
                        const shown = escapeControlChars(name);
                        return <span key={name} title={shown} className="max-w-full truncate font-mono text-2xs text-muted-foreground">{shown}</span>;
                      })}
                    </div>
                  ))}
                </div>
                {error ? (
                  <p role="alert" data-testid={`claude-ext-account-check-error-${id}`} className="whitespace-pre-line break-words text-2xs text-danger">
                    <span className="font-medium">{error.title}.</span> {error.message}
                  </p>
                ) : null}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0"
                blocked={checking}
                aria-label={checking ? `Checking ${label}` : `Check ${label}`}
                data-testid={`claude-ext-account-check-${id}`}
                onClick={() => void checks.check(id)}
              >
                {checking ? "Checking…" : "Check"}
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Nothing to compare for an account that is in no stack, or alone in one. */
export const hasStackStrip = (stack: AccountResponse["stack"]): stack is NonNullable<AccountResponse["stack"]> => stack !== null && stack.accounts.length > 1;
