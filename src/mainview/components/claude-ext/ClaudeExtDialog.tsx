import { useEffect, useId, useRef, type ComponentType, type Ref } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, hasDialogKeyboard } from "@/components/ui/dialog";
import { TabPanel, Tabs, type TabItem } from "@/components/ui/tabs";
import {
  CLAUDE_EXT_POLL_MS,
  answerClaudeExtReplace,
  claudeExtScopeKey,
  closeClaudeExt,
  finishClaudeExtIntent,
  selectClaudeExtTab,
  setClaudeExtVisible,
  tickClaudeExtPoll,
  useClaudeExt,
  useClaudeExtOverview,
  type ClaudeExtOpen,
  type ClaudeExtReplaceQuestion,
  type ClaudeExtTabProps,
} from "@/lib/claude-ext-store";
import { MANAGER_TABS, type ManagerTab, type StackReplacement } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { AccountTab } from "./AccountTab.tsx";
import { focusHomeRef } from "./focus-home.ts";
import { HooksTab } from "./HooksTab.tsx";
import { PermissionsTab } from "./PermissionsTab.tsx";
import { PluginsTab } from "./PluginsTab.tsx";
import { ScopeHeader } from "./ScopeHeader.tsx";
import { ServersTab } from "./ServersTab.tsx";
import { SkillsTab } from "./SkillsTab.tsx";

/*
 * The manager of Claude Code's MCP servers, plugins, skills, permissions, hooks and account, for a task or an account
 * (docs/plans/claude-mcp-plugins-parity.md §3.15). What it shows is the store's `open`; it keeps no state of its own.
 */

const TABS: Record<ManagerTab, { label: string; Content: ComponentType<ClaudeExtTabProps> }> = {
  servers: { label: "Servers", Content: ServersTab },
  plugins: { label: "Plugins", Content: PluginsTab },
  skills: { label: "Skills", Content: SkillsTab },
  permissions: { label: "Permissions", Content: PermissionsTab },
  hooks: { label: "Hooks", Content: HooksTab },
  account: { label: "Account", Content: AccountTab },
};

const TAB_ITEMS: readonly TabItem<ManagerTab>[] = MANAGER_TABS.map((value) => ({ value, label: TABS[value].label, testId: `claude-ext-tab-${value}` }));

/**
 * Reads the active tab again while the window is open. The store skips a tick while a request is in flight and while the app
 * cannot be seen, and reads once when it can be again.
 */
function usePolling(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(tickClaudeExtPoll, CLAUDE_EXT_POLL_MS);
    const seen = (): void => setClaudeExtVisible(document.visibilityState !== "hidden");
    seen();
    document.addEventListener("visibilitychange", seen);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [open]);
}

/* ── What a change on a stack would replace ─────────────────────────────── */

const KIND_WORD: Record<StackReplacement["kind"], string> = { rule: "Rule", folder: "Folder", hook: "Hook", setting: "Setting", skill: "Skill" };

/** The accounts of a question, each with what it would lose, in the order the core listed them. */
export function replacementsByAccount(replaces: readonly StackReplacement[]): { harnessId: string; label: string; items: StackReplacement[] }[] {
  const out: { harnessId: string; label: string; items: StackReplacement[] }[] = [];
  for (const r of replaces) {
    const group = out.find((g) => g.harnessId === r.harnessId);
    if (group) group.items.push(r);
    else out.push({ harnessId: r.harnessId, label: r.label, items: [r] });
  }
  return out;
}

/** "Account B", "Account B and Account C", "Account B, Account C and Account D". */
function accountsText(labels: readonly string[]): string {
  const shown = labels.map((l) => escapeControlChars(l));
  return shown.length <= 1 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

export function ReplaceQuestionBody({ question, titleId, descriptionId, cancelRef }: {
  question: ClaudeExtReplaceQuestion;
  titleId: string;
  descriptionId: string;
  cancelRef?: Ref<HTMLButtonElement>;
}) {
  const groups = replacementsByAccount(question.replaces);
  return (
    <div data-testid="claude-ext-replace-question" className="space-y-3">
      <h2 id={titleId} className="break-words text-sm font-semibold">This also replaces settings on {accountsText(groups.map((g) => g.label))}</h2>
      <div id={descriptionId} className="space-y-2 text-xs text-muted-foreground">
        <p>This change is made on every account of the stack. It replaces what these accounts have of their own:</p>
        <div className="max-h-64 space-y-2 overflow-y-auto">
          {groups.map((g) => (
            <section key={g.harnessId} aria-label={escapeControlChars(g.label)} data-testid="claude-ext-replace-account">
              <h3 className="break-words font-medium text-foreground">{escapeControlChars(g.label)}</h3>
              <ul className="space-y-0.5">
                {g.items.map((r, i) => (
                  <li key={`${r.kind} ${r.text} ${i}`} className="break-all">
                    {KIND_WORD[r.kind]}: <span className="font-mono text-foreground">{escapeControlChars(r.text)}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
        <p>Cancel changes nothing.</p>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button ref={cancelRef} type="button" variant="outline" onClick={() => answerClaudeExtReplace(question.id, false)} data-testid="claude-ext-replace-cancel">
          Cancel
        </Button>
        <Button type="button" variant="destructive" onClick={() => answerClaudeExtReplace(question.id, true)} data-testid="claude-ext-replace-accept">
          Replace and save
        </Button>
      </div>
    </div>
  );
}

/**
 * The first question waiting, above the manager or alone: a change made from the run panel can ask too. Each question is drawn
 * new (`key`) and starts on its Cancel, so the Enter that answered one does not accept the next. It stays above a dialog that is
 * opened or raised meanwhile, the manager too (`Dialog`'s `question`), and beneath the quit question (`topLayer`).
 */
function ReplaceQuestion() {
  const { replace } = useClaudeExt();
  const question = replace[0] ?? null;
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const questionId = question?.id ?? null;
  const shownId = useRef<number | null>(null);
  useEffect(() => {
    const before = shownId.current;
    shownId.current = questionId;
    // The first one is focused by `Dialog` when it opens; the next ones come in the dialog that is open already. One under a
    // dialog on top (the quit question) does not take the focus from it.
    if (questionId === null || before === null || before === questionId) return;
    if (cancelRef.current && hasDialogKeyboard(cancelRef.current)) cancelRef.current.focus();
  }, [questionId]);
  return createPortal(
    <Dialog
      open={question !== null}
      onClose={() => { if (question) answerClaudeExtReplace(question.id, false); }}
      className="max-w-md"
      labelledBy={titleId}
      describedBy={descriptionId}
      initialFocusRef={cancelRef}
      closeOnBackdrop={false}
      question
      frontKey={question?.id}
    >
      {question ? <ReplaceQuestionBody key={question.id} question={question} titleId={titleId} descriptionId={descriptionId} cancelRef={cancelRef} /> : null}
    </Dialog>,
    document.body,
  );
}

/** What is inside the window. */
export function ClaudeExtWindow({ open: { scope, tab, intent }, titleId, descriptionId }: { open: ClaudeExtOpen; titleId: string; descriptionId: string }) {
  const tabsId = useId();
  const overview = useClaudeExtOverview("task" in scope ? scope.task : null);
  const { Content } = TABS[tab];
  const scopeKey = claudeExtScopeKey(scope);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="claude-ext-dialog">
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border/60 p-4 pb-3">
        <ScopeHeader key={scopeKey} scope={scope} overview={overview} titleId={titleId} descriptionId={descriptionId} />
        <Button type="button" variant="ghost" size="icon" className="shrink-0" onClick={closeClaudeExt} aria-label="Close" data-testid="claude-ext-close">
          <X className="size-4" />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1">
        <Tabs
          id={tabsId}
          value={tab}
          onChange={selectClaudeExtTab}
          items={TAB_ITEMS}
          aria-label="Claude Code extensions"
          orientation="vertical"
          testId="claude-ext-tabs"
          className="w-32 shrink-0 overflow-y-auto border-r border-border/60 p-2 sm:w-44"
        />
        {/* Stays when the tab or the scope changes, so the focus that was in the old content has somewhere to go. */}
        <div ref={focusHomeRef} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 focus-visible:outline-none">
          <TabPanel key={`${scopeKey} ${tab}`} tabsId={tabsId} value={tab} className="min-h-0 min-w-0 flex-1 overflow-y-auto p-4">
            <Content scope={scope} overview={overview} intent={intent} onIntentDone={() => { if (intent) finishClaudeExtIntent(intent); }} />
          </TabPanel>
        </div>
      </div>
    </div>
  );
}

/**
 * Rendered once by `App.tsx`; `openClaudeExt` opens it. It portals to the end of `document.body`, so it is above Settings when it
 * was opened from there, and below the confirmations it asks for. Asked for again while another dialog came over it (Settings
 * opened from a toast, then an account's "Extensions" there), it comes to the front with what it shows now.
 */
export function ClaudeExtDialog() {
  const { open, opened } = useClaudeExt();
  const titleId = useId();
  const descriptionId = useId();
  usePolling(open !== null);
  return (
    <>
      {createPortal(
        <Dialog
          open={open !== null}
          onClose={closeClaudeExt}
          // A fixed height: a tab's list arrives late, and a centred window that grows with it moves Close away under the
          // pointer and puts a row's switch in its place.
          className="flex h-[85vh] w-full max-w-4xl flex-col p-0"
          labelledBy={titleId}
          describedBy={descriptionId}
          // A click beside the window would throw away a half-filled form.
          closeOnBackdrop={false}
          frontKey={opened}
        >
          {open ? <ClaudeExtWindow open={open} titleId={titleId} descriptionId={descriptionId} /> : null}
        </Dialog>,
        document.body,
      )}
      <ReplaceQuestion />
    </>
  );
}
