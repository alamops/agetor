import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Notice } from "@/components/ui/notice";
import { intentConfirm } from "@/lib/claude-ext-view";
import { cn } from "@/lib/utils";
import type { ExtConfigScope, ExtContext } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { ExactText, subjectText } from "./common.tsx";
import { ScopePicker, scopeChoice } from "./ScopePicker.tsx";
import { RequestError } from "./ServerForm.tsx";

/** A command Claude wants confirmed before it installs or updates a plugin. `hash` accepts exactly this command. */
export interface PluginCommand {
  command: string;
  hash: string;
  /** Why it is asked, in the core's words. */
  message: string;
}

/**
 * What `claude plugin details` said, while it is read and when it could not be. `description` is the marketplace's own words
 * about the plugin, shown as theirs.
 */
export type PluginContents =
  | { state: "loading" }
  | { state: "ready"; text: string; source: string | null; description?: string }
  | { state: "failed"; error: string };

/**
 * When a session that is in a turn takes a change of plugins. One that changes the tools of a conversation that has started is
 * held for the user's choice instead, which only a session with a conversation can need.
 */
export function afterTurnText(what: string, hasConversation: boolean): string {
  return hasConversation
    ? `Claude is working. ${what} applies in this session when its turn ends, unless it changes the tools of this conversation: then you choose when.`
    : `Claude is working. ${what} applies in this session when its turn ends.`;
}

export interface PluginInstallConfirmProps {
  kind: "install" | "update";
  id: string;
  /** The open list's, null until it was read. */
  context: ExtContext | null;
  allowed: readonly ExtConfigScope[];
  /** Null for an update, which shows its command only. */
  contents: PluginContents | null;
  command: PluginCommand | null;
  /** The scope the command was asked for. */
  scope: ExtConfigScope | null;
  /** It is installed already, for another scope maybe. */
  installed: boolean;
  busy: boolean;
  /** What the last try failed with; null when it did not. */
  error: unknown;
  onInstall: (scope: ExtConfigScope) => void;
  /** Runs what is shown: the hash goes with it. */
  onAccept: (hash: string) => void;
  onReadAgain: () => void;
  onClose: () => void;
}

/** The inside of the dialog. First what the plugin is and where it goes, then, when Claude asks, the command it would run. */
export function PluginInstallConfirmBody(p: PluginInstallConfirmProps & { titleId: string; descriptionId: string }) {
  const [picked, setPicked] = useState<ExtConfigScope | null>(p.scope);
  const commandRef = useRef<HTMLPreElement>(null);
  const hash = p.command?.hash;
  // The button that was pressed is gone or means something else now. Never on the button that runs the command.
  useEffect(() => {
    if (hash !== undefined) commandRef.current?.focus();
  }, [hash]);

  const name = escapeControlChars(p.id);
  const text = intentConfirm({ kind: "install", argument: p.id }, p.context);
  const verb = p.kind === "install" ? "Install" : "Update";
  return (
    <div data-testid="claude-ext-plugins-confirm" data-step={p.command ? "command" : "contents"} className="space-y-3">
      <h2 id={p.titleId} title={name} className="line-clamp-3 break-all text-sm font-semibold">
        {p.command ? `${verb} “${name}” by running a command?` : (text?.title ?? `${verb} “${name}”?`)}
      </h2>
      {p.command ? (
        <>
          <p id={p.descriptionId} className="break-words text-xs text-muted-foreground">
            {escapeControlChars(p.command.message, true)}
          </p>
          <ExactText focusRef={commandRef} text={p.command.command} label="The command" strict testId="claude-ext-plugins-command" />
          <Notice tone="warning">It runs on this computer with your permissions. Go on only if you trust where this plugin comes from.</Notice>
        </>
      ) : (
        <>
          <p id={p.descriptionId} className="text-xs text-muted-foreground">{text?.description}</p>
          {p.installed ? <p className="text-xs text-muted-foreground">It is installed already. Installing it again can add it for another place.</p> : null}
          <Contents contents={p.contents ?? { state: "loading" }} onReadAgain={p.onReadAgain} />
          <ScopePicker value={picked} onChange={setPicked} allowed={p.allowed} disabled={p.busy} testId="claude-ext-plugins-install-scope" />
          {p.context?.turnOpen ? <p className="text-xs text-muted-foreground" data-testid="claude-ext-plugins-confirm-turn">{afterTurnText("The plugin", p.context.hasConversation)}</p> : null}
        </>
      )}
      {p.error != null ? (
        <RequestError
          title={p.kind === "install" ? "It was not installed" : "It was not updated"}
          error={p.error}
          subject={{ what: `The plugin “${subjectText(p.id)}”`, done: p.kind === "install" ? "installed" : "updated" }}
          testId="claude-ext-plugins-confirm-error"
        />
      ) : null}
      <p role="status" data-testid="claude-ext-plugins-confirm-progress" className={cn("text-xs text-muted-foreground", !p.busy && "sr-only")}>
        {p.busy ? `${p.kind === "install" ? "Installing" : "Updating"}… This can take a few minutes. You can close this: it goes on, and you are told how it ended.` : ""}
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="outline" onClick={p.onClose} data-testid="claude-ext-plugins-confirm-cancel">
          {p.busy ? "Close" : "Cancel"}
        </Button>
        {p.command ? (
          <Button key="accept" type="button" size="sm" blocked={p.busy} onClick={() => p.onAccept(p.command!.hash)} data-testid="claude-ext-plugins-confirm-accept">
            Run it and {p.kind}
          </Button>
        ) : (
          <Button
            key="install"
            type="button"
            size="sm"
            blocked={p.busy || p.contents === null || p.contents.state === "loading"}
            onClick={() => p.onInstall(scopeChoice(picked, p.allowed))}
            data-testid="claude-ext-plugins-confirm-install"
          >
            Install
          </Button>
        )}
      </div>
    </div>
  );
}

function Contents({ contents, onReadAgain }: { contents: PluginContents; onReadAgain: () => void }) {
  if (contents.state === "loading") {
    return (
      <p role="status" className="text-xs text-muted-foreground" data-testid="claude-ext-plugins-contents-loading">
        Reading what it contains. You can install it after that…
      </p>
    );
  }
  if (contents.state === "failed") {
    return (
      <Notice
        tone="warning"
        data-testid="claude-ext-plugins-contents-failed"
        className="break-words"
        action={<Button type="button" size="sm" variant="ghost" onClick={onReadAgain}>Try again</Button>}
      >
        <p>Where this plugin comes from and what it contains could not be read: {contents.error}</p>
      </Notice>
    );
  }
  return (
    <dl className="space-y-2 text-xs">
      <div className="space-y-1">
        <dt className="font-medium text-muted-foreground">Comes from</dt>
        <dd className="break-all" data-testid="claude-ext-plugins-source">
          {contents.source ? escapeControlChars(contents.source) : "Claude Code does not say where it comes from."}
        </dd>
      </div>
      {contents.description ? (
        <div className="space-y-1">
          <dt className="font-medium text-muted-foreground">In the marketplace’s words</dt>
          <dd className="break-words" data-testid="claude-ext-plugins-description">
            The marketplace describes it as: “{escapeControlChars(contents.description, true)}”
          </dd>
        </div>
      ) : null}
      <div className="space-y-1">
        <dt className="font-medium text-muted-foreground">What Claude Code shows about it</dt>
        <dd>
          <ExactText text={contents.text} label="What Claude Code shows about the plugin" testId="claude-ext-plugins-contents" />
        </dd>
      </div>
    </dl>
  );
}

/** Portaled to the body, as the confirm dialog is, so it stacks above the manager and Escape closes it first. */
export function PluginInstallConfirm(props: PluginInstallConfirmProps) {
  const titleId = useId();
  const descriptionId = useId();
  return createPortal(
    <Dialog open onClose={props.onClose} closeOnBackdrop={false} className="max-h-[85vh] max-w-xl overflow-y-auto" labelledBy={titleId} describedBy={descriptionId}>
      <PluginInstallConfirmBody {...props} titleId={titleId} descriptionId={descriptionId} />
    </Dialog>,
    document.body,
  );
}
