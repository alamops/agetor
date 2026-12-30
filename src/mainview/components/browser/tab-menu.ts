// What a right-click on a tab of Agetor's own browser offers, and one beside
// the tabs (docs/architecture/browser.md#the-menu-of-a-tab).

import { ArrowRightToLine, Copy, CopyPlus, CopyX, ExternalLink, Plus, RotateCw, Undo2, X } from "lucide-react";
import { copyText } from "@/components/handoff/HandoffArtifactChips";
import type { ContextMenuItem } from "@/components/ui/context-menu";
import { type BrowserClientMessage, type BrowserTab, browserUrl, TEST_PROFILE } from "../../../shared/browser.ts";

export interface TabActions {
  /** Beside this tab, or at the end. */
  newTab: (beside: string | null) => void;
  send: (message: BrowserClientMessage) => void;
  openOutside: (url: string) => void;
  canReopen: boolean;
}

const reopen = ({ send, canReopen }: TabActions): ContextMenuItem => ({ id: "reopen", label: "Reopen closed tab", icon: Undo2, disabled: !canReopen, onSelect: () => send({ t: "reopen" }) });

export const stripMenu = (actions: TabActions): ContextMenuItem[] => [{ id: "new", label: "New tab", icon: Plus, onSelect: () => actions.newTab(null) }, reopen(actions)];

export function tabMenu(tab: BrowserTab, tabs: BrowserTab[], actions: TabActions): ContextMenuItem[] {
  const { newTab, send, openOutside } = actions;
  const { id, url } = tab;
  const others = tabs.filter((t) => t.id !== id).map((t) => t.id);
  const right = tabs.slice(tabs.findIndex((t) => t.id === id) + 1).map((t) => t.id);
  // While a test has the page, the user only watches.
  const tested = tab.profile === TEST_PROFILE;
  return [
    { id: "new", label: "New tab to the right", icon: Plus, onSelect: () => newTab(id) },
    ...(tab.device
      ? []
      : [
          { type: "separator", id: "page" } as const,
          { id: "reload", label: "Reload", icon: RotateCw, disabled: !url || tested, onSelect: () => send({ t: "history", tab: id, to: "reload" }) },
          { id: "duplicate", label: "Duplicate", icon: CopyPlus, disabled: !browserUrl(url) || tested, onSelect: () => send({ t: "duplicate", tab: id }) },
          { id: "copy", label: "Copy address", icon: Copy, disabled: !url, onSelect: () => void copyText(url) },
          { id: "own", label: "Open in your browser", icon: ExternalLink, disabled: !browserUrl(url), onSelect: () => openOutside(url) },
        ]),
    { type: "separator", id: "closing" },
    { id: "close", label: "Close", icon: X, onSelect: () => send({ t: "close", tab: id }) },
    { id: "close-others", label: "Close other tabs", icon: CopyX, disabled: others.length === 0, onSelect: () => send({ t: "closeOthers", tab: id, others }) },
    { id: "close-right", label: "Close tabs to the right", icon: ArrowRightToLine, disabled: right.length === 0, onSelect: () => send({ t: "closeOthers", tab: id, others: right }) },
    reopen(actions),
  ];
}
