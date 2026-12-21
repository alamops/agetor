import { useState } from "react";
import { Button } from "@/components/ui/button";
import { isImeKey } from "@/lib/ime-key";
import type { ExtConfigScope, MarketplaceRow } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { errorText, failureTitle, subjectText } from "./common.tsx";
import { FOCUS_HOME } from "./focus-home.ts";
import { ScopePicker, scopeChoice } from "./ScopePicker.tsx";
import { ExtTextField } from "./fields.tsx";

/** What is under way on a marketplace's row. */
export type MarketplaceBusy = "update" | "remove" | null;

export interface MarketplacesSectionProps {
  marketplaces: readonly MarketplaceRow[];
  allowed: readonly ExtConfigScope[];
  /** Lists only: no session of this task can take a change. */
  readOnly: boolean;
  busyOf: (name: string) => MarketplaceBusy;
  /** The address typed so far. The tab holds it: a slash command can fill it in. */
  source: string;
  onSourceChange: (source: string) => void;
  adding: boolean;
  /** What the last one was refused with; null when it was not. */
  addError: unknown;
  /** Asks first, showing the address. */
  onAdd: (source: string, scope: ExtConfigScope) => void;
  onUpdate: (name: string) => void;
  /** Asks first. */
  onRemove: (name: string) => void;
}

/** Why the address was not added, as one sentence before the core's words; one whose answer was lost names the marketplace. */
function addErrorText(source: string, error: unknown): string {
  const title = failureTitle("It was not added", error, { what: `The marketplace “${subjectText(source)}”`, done: "added" });
  return `${title.endsWith(".") ? title : `${title}.`} ${errorText(error)}`;
}

const dateText = (at: number): string => new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** Where plugins come from: the marketplaces of the account and of the repository, and the form that adds one. */
export function MarketplacesSection(p: MarketplacesSectionProps) {
  const [picked, setPicked] = useState<ExtConfigScope | null>(null);
  const source = p.source.trim();
  const add = () => {
    if (source !== "" && !p.adding) p.onAdd(source, scopeChoice(picked, p.allowed));
  };
  return (
    <section aria-label="Marketplaces" data-testid="claude-ext-plugins-marketplaces" className="space-y-2">
      <h3 className="text-sm font-medium">Marketplaces <span className="font-normal text-muted-foreground">{p.marketplaces.length}</span></h3>
      {p.marketplaces.length === 0 ? (
        <p className="text-xs text-muted-foreground">No marketplace was added yet. Plugins are installed from one.</p>
      ) : (
        <ul className="divide-y divide-border/60 rounded-md border border-border">
          {p.marketplaces.map((m) => <Row key={m.name} row={m} busy={p.busyOf(m.name)} readOnly={p.readOnly} onUpdate={p.onUpdate} onRemove={p.onRemove} />)}
        </ul>
      )}
      {p.readOnly ? null : (
        <div className="space-y-3 rounded-md border border-border p-3">
          <ExtTextField
            label="Add a marketplace"
            mono
            value={p.source}
            onChange={p.onSourceChange}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || isImeKey(e)) return;
              e.preventDefault();
              add();
            }}
            placeholder="owner/repository"
            description="A Git address, a GitHub owner/repository, or the full path of a folder."
            // Typing clears it, so the address is still the one that was sent.
            error={p.addError == null ? null : addErrorText(source, p.addError)}
            locked={p.adding}
            testId="claude-ext-plugins-marketplace-source"
          />
          <ScopePicker value={picked} onChange={setPicked} allowed={p.allowed} disabled={p.adding} testId="claude-ext-plugins-marketplace-scope" />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" blocked={p.adding || source === ""} onClick={add} data-testid="claude-ext-plugins-marketplace-add">
              Add marketplace…
            </Button>
            <p role="status" className="min-w-0 text-2xs text-muted-foreground">
              {p.adding ? "Adding… This can take a minute." : source === "" ? "Type its address first." : ""}
            </p>
          </div>
        </div>
      )}
    </section>
  );
}

function Row({ row, busy, readOnly, onUpdate, onRemove }: { row: MarketplaceRow; busy: MarketplaceBusy; readOnly: boolean } & Pick<MarketplacesSectionProps, "onUpdate" | "onRemove">) {
  const name = escapeControlChars(row.name);
  const source = escapeControlChars(row.source);
  return (
    <li {...FOCUS_HOME} data-testid={`claude-ext-plugins-marketplace-${row.name}`} className="flex flex-wrap items-center gap-2 p-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
      <div className="min-w-0 flex-1 basis-48">
        <p className="truncate text-xs font-medium" title={name}>{name}</p>
        {source ? <p className="truncate font-mono text-2xs text-muted-foreground" title={source}>{source}</p> : null}
        {row.updatedAt === undefined ? null : <p className="text-2xs text-muted-foreground">Updated {dateText(row.updatedAt)}</p>}
      </div>
      {readOnly ? null : (
        <div className="flex shrink-0 gap-1">
          {row.actions.includes("update") ? (
            <Button type="button" size="sm" variant="ghost" blocked={busy !== null} aria-label={`Update the marketplace ${name}`} onClick={() => onUpdate(row.name)} data-testid={`claude-ext-plugins-marketplace-update-${row.name}`}>
              {busy === "update" ? "Updating…" : "Update"}
            </Button>
          ) : null}
          {row.actions.includes("remove") ? (
            <Button type="button" size="sm" variant="ghost" blocked={busy !== null} aria-label={`Remove the marketplace ${name}`} onClick={() => onRemove(row.name)} data-testid={`claude-ext-plugins-marketplace-remove-${row.name}`}>
              {busy === "remove" ? "Removing…" : "Remove"}
            </Button>
          ) : null}
        </div>
      )}
    </li>
  );
}
