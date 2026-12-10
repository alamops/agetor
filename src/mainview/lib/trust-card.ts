/**
 * Pure model of the folder-trust card (docs/plans/agent-host-claude-sdk.md §7.3). Before a Claude run starts in a
 * repository Agetor has not seen Claude work in, the core registers a `tmux_prompt` whose text is the card title and
 * one indented absolute path per repository still to trust, with two choices, "Trust" and "Don't trust". The card
 * lists every one of those repositories (a multi-repository task shows all the new ones in one card).
 */
import {
  CLAUDE_TRUST_CARD_TITLE,
  CLAUDE_TRUST_LABEL_DONT_TRUST,
  CLAUDE_TRUST_LABEL_TRUST,
  isClaudeTrustCard,
} from "../../shared/tmux-choice-class.ts";

export { CLAUDE_TRUST_CARD_TITLE, CLAUDE_TRUST_LABEL_DONT_TRUST, CLAUDE_TRUST_LABEL_TRUST };

/** What "Trust" means, under the list. Claude runs a project's hooks and MCP servers once it is trusted. */
export const TRUST_EXPLANATION =
  "Claude Code will run in these folders, and a project's hooks and MCP servers run without a further question. Trust only repositories you wrote or reviewed.";
/** What "Don't trust" does (§7.3). */
export const DONT_TRUST_EXPLANATION = "Don't trust stops this run and leaves the task in Ready; the next run asks again.";

export interface TrustCardView {
  title: string;
  /** Every repository the card asks about, in the order the core listed them. */
  paths: string[];
  /** The `choices[].key` the answer route takes for each button. */
  trustKey: string;
  dontTrustKey: string;
}

/**
 * The trust card a `tmux_prompt` is, or `null` for any other prompt. The card is recognised by its exact text (the
 * title, then only indented absolute paths: `isClaudeTrustCard`), so a prompt an agent wrote cannot borrow it, and by
 * its two exact choice labels.
 */
export function trustCardView(req: { paneText: string; choices: ReadonlyArray<{ key: string; label: string }> }): TrustCardView | null {
  if (!isClaudeTrustCard(req.paneText)) return null;
  const trust = req.choices.find((c) => c.label === CLAUDE_TRUST_LABEL_TRUST);
  const dont = req.choices.find((c) => c.label === CLAUDE_TRUST_LABEL_DONT_TRUST);
  if (!trust || !dont) return null;
  const paths = req.paneText.split("\n").slice(1).map((l) => l.slice(2));
  return { title: CLAUDE_TRUST_CARD_TITLE, paths, trustKey: trust.key, dontTrustKey: dont.key };
}
