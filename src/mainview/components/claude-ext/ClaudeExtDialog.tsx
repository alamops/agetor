import { useEffect, useId, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { TabPanel, Tabs, type TabItem } from "@/components/ui/tabs";
import {
  CLAUDE_EXT_POLL_MS,
  claudeExtScopeKey,
  closeClaudeExt,
  finishClaudeExtIntent,
  selectClaudeExtTab,
  tickClaudeExtPoll,
  useClaudeExt,
  useClaudeExtOverview,
  type ClaudeExtOpen,
  type ClaudeExtTabProps,
} from "@/lib/claude-ext-store";
import { MANAGER_TABS, type ManagerTab } from "../../../shared/claude-ext.ts";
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

/** Reads the active tab again while the window is open. The store skips a tick while a request is in flight. */
function usePolling(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(tickClaudeExtPoll, CLAUDE_EXT_POLL_MS);
    return () => clearInterval(timer);
  }, [open]);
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
 * was opened from there, and below the confirmations it asks for.
 */
export function ClaudeExtDialog() {
  const { open } = useClaudeExt();
  const titleId = useId();
  const descriptionId = useId();
  usePolling(open !== null);
  return createPortal(
    <Dialog
      open={open !== null}
      onClose={closeClaudeExt}
      className="flex max-h-[85vh] w-full max-w-4xl flex-col p-0"
      labelledBy={titleId}
      describedBy={descriptionId}
      // A click beside the window would throw away a half-filled form.
      closeOnBackdrop={false}
    >
      {open ? <ClaudeExtWindow open={open} titleId={titleId} descriptionId={descriptionId} /> : null}
    </Dialog>,
    document.body,
  );
}
