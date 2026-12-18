/**
 * Classifies one choice of a prompt card (`TmuxPromptChoice {key, label}`) for the phone router (grill D8, D9).
 *
 * FAIL CLOSED. Only EXACT known label shapes are `once` or `reject`; a label with an extra word, a different wording
 * or a missing "Yes" is `unknown`, and an always-style row ("don't ask again", "allow all", "during this session") is
 * `always`. The router refuses `always` and `unknown` from a phone ("Answer on your Mac"), signs `once`, and treats
 * `reject` as removal. The ExitPlanMode modal's three rows are `plan-auto`, `plan-manual` and `plan-revise`, but only
 * when the prompt text really is that modal.
 *
 * The labels come from rows seen on Claude's terminal prompts (the screens of the retired terminal driver). Extend the tables here (and add a fixture) when a new exact shape needs a phone answer.
 *
 * The one card Agetor writes itself is the Claude folder-trust card (docs/plans/agent-host-claude-sdk.md, 7.3, row "Phone":
 * a signed answer, like a permission card). Its two labels, "Trust" and "Don't trust", are accepted ONLY when the prompt text
 * is that card's (`isClaudeTrustCard`): on any other card they stay `unknown`. On the trust card nothing else is accepted,
 * not even "Yes": the card offers exactly two rows.
 *
 * The MCP link card (`claudeLinkCardAddress`) is recognised here too, for the webview's "Open link"; its rows stay `unknown` to a phone.
 * Pure: no imports from either process.
 */

export type TmuxChoiceClass = "once" | "reject" | "always" | "unknown" | "plan-auto" | "plan-manual" | "plan-revise";

/** Exact labels that run or accept something one time. */
const ONCE_LABELS: ReadonlySet<string> = new Set([
  "Yes",
  "Yes, proceed",
  "Yes, I trust this folder",
  "Yes, I accept",
]);

/** Exact labels that decline. */
const REJECT_LABELS: ReadonlySet<string> = new Set([
  "No",
  "No, exit",
  "No, go back",
  "No, keep browser tools off",
  "No, and tell Claude what to do differently",
  "No, cancel",
  "Cancel",
]);

/** Any "Yes" row that widens the grant beyond this one action. Checked before the exact tables. */
const ALWAYS_RE = /\b(?:don'?t ask again|do not ask again|allow all|always|for the rest of|during this session|for this session|every time|from now on|remember)\b/i;

/** The first line of the Claude folder-trust card's text: what makes a card the trust card (class `claude-trust`). */
export const CLAUDE_TRUST_CARD_TITLE = "Trust these folders for Claude Code?";
/** The trust card's two rows, exactly as the card (and the phone) shows them. */
export const CLAUDE_TRUST_LABEL_TRUST = "Trust";
export const CLAUDE_TRUST_LABEL_DONT_TRUST = "Don't trust";

/** The MCP link card's two rows, exactly as `buildLinkCard` (src/bun/claude-cards.ts) writes them. */
export const CLAUDE_LINK_LABEL_CONTINUE = "I opened the link";
export const CLAUDE_LINK_LABEL_DECLINE = "Decline";

const PLAN_AUTO = "Yes, and use auto mode";
const PLAN_MANUAL = "Yes, manually approve edits";
const PLAN_REVISE = "Tell Claude what to change";

/** Key hints Claude Code prints at the end of a row. Only these are stripped; anything else makes the label unknown. */
const TRAILING_HINT_RE = /\s+\((?:esc|shift\+tab|ctrl\+g|recommended)\)$/i;

/** The label as the row's own words: no cursor glyph, no "N." prefix, no key hint, single spaces. */
export function normalizeChoiceLabel(label: string): string {
  let s = label.replace(/\s+/g, " ").trim();
  s = s.replace(/^[❯>›▶●○◉]\s*/, "");
  s = s.replace(/^\d{1,2}[.)]\s+/, "");
  s = s.replace(TRAILING_HINT_RE, "");
  return s.trim();
}

/** The text of the trust card for `paths` (the repositories Claude has not worked in yet), one per line under the title. */
export function claudeTrustPromptText(paths: readonly string[]): string {
  return `${CLAUDE_TRUST_CARD_TITLE}\n${paths.map((p) => `  ${p}`).join("\n")}`;
}

/** An absolute path as the card prints one: POSIX, a drive letter, or a UNC share. */
const CARD_PATH_RE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)\S/;

/**
 * True when the prompt text is EXACTLY a Claude folder-trust card: the title
 * line, then one or more lines of two spaces and an absolute path, and nothing
 * else (what `claudeTrustPromptText` writes). A card that merely starts with
 * the title, or carries other text, is not the trust card, so a form or plan
 * written by an agent cannot borrow the phone's "Trust" row by echoing the
 * title. The text is the only thing the phone's class rule sees; the server
 * side adds no stronger binding without a field on the card descriptor, which
 * the router's lookup does not carry.
 */
export function isClaudeTrustCard(promptText: string): boolean {
  const lines = promptText.split("\n");
  if (lines.length < 2 || lines[0] !== CLAUDE_TRUST_CARD_TITLE) return false;
  return lines.slice(1).every((l) => l.startsWith("  ") && CARD_PATH_RE.test(l.slice(2)));
}

/** An address a link card may open: `url` as it is opened, `host` as it is shown beside the button. */
export interface ClaudeLinkAddress {
  url: string;
  /** The host and port, in ASCII: a name with other letters is shown in its punycode form (`xn--…`), as the browser reaches it. */
  host: string;
}

/**
 * What an MCP link card's address is, or `null` when the card is not one or ends with no address. The card's title and message
 * are the server's own words, so it is known by its two rows, which no other card has, and the address is its last line. Only an
 * `http` or `https` address with no user name or password is opened: `https://accounts.example.com@other.example/` goes to
 * `other.example`, and the part before the `@` is there to mislead. Anything else is `refused`, with the reason to show.
 */
export function claudeLinkCardAddress(card: { paneText: string; choices: ReadonlyArray<{ label: string }> }): ClaudeLinkAddress | { refused: string } | null {
  const [yes, no] = card.choices;
  if (card.choices.length !== 2 || yes?.label !== CLAUDE_LINK_LABEL_CONTINUE || no?.label !== CLAUDE_LINK_LABEL_DECLINE) return null;
  const lines = card.paneText.split("\n");
  const last = lines[lines.length - 1]!;
  // Line 0 is always the title; a card with no address ends with that or with the message, which may end with a colon ("Continue:").
  if (lines.length < 2 || !/^[a-z][a-z0-9+.-]*:\S+$/i.test(last)) return null;
  return webLinkAddress(last);
}

/**
 * An address somebody else supplied (a server, an agent), as it may be opened in the browser: `http` or `https`, with no user
 * name or password, which only serve to make one host look like another. Else `refused`, with the reason to show.
 */
export function webLinkAddress(raw: string): ClaudeLinkAddress | { refused: string } {
  if (!/^https?:\/\//i.test(raw)) return { refused: "Only a web address (http or https) is opened from here." };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { refused: "This address cannot be read, so it is not opened from here." };
  }
  if (u.username !== "" || u.password !== "") {
    return { refused: "This address has a user name or a password in it, so it is not opened from here." };
  }
  return { url: u.href, host: u.host };
}

/** The address an MCP link card opens, or `null` when it is not one or has none that is opened (`claudeLinkCardAddress`). */
export function claudeLinkCardUrl(card: { paneText: string; choices: ReadonlyArray<{ label: string }> }): string | null {
  const address = claudeLinkCardAddress(card);
  return address !== null && "url" in address ? address.url : null;
}

/** True for an MCP server's link card with an address that can be opened. */
export function isClaudeLinkCard(card: { paneText: string; choices: ReadonlyArray<{ label: string }> }): boolean {
  return claudeLinkCardUrl(card) !== null;
}

/** True when the prompt text is the ExitPlanMode approval modal: its first two rows are both on screen. */
export function isClaudePlanModal(promptText: string): boolean {
  return promptText.includes(PLAN_AUTO) && promptText.includes(PLAN_MANUAL);
}

export function classifyTmuxChoice(promptText: string, choice: { key?: string; label: string }): TmuxChoiceClass {
  const label = normalizeChoiceLabel(choice.label);
  if (label.length === 0 || label.length > 200) return "unknown";

  // The trust card first: its text is Agetor's own, and a path in it must never make it look like the plan modal.
  if (isClaudeTrustCard(promptText)) {
    if (label === CLAUDE_TRUST_LABEL_TRUST) return "once";
    if (label === CLAUDE_TRUST_LABEL_DONT_TRUST) return "reject";
    return "unknown";
  }

  if (isClaudePlanModal(promptText)) {
    if (label === PLAN_AUTO) return "plan-auto";
    if (label === PLAN_MANUAL) return "plan-manual";
    if (label === PLAN_REVISE) return "plan-revise";
    // Any other row of the plan modal (a clear-context variant, say) is not on the allow list.
    return ALWAYS_RE.test(label) ? "always" : "unknown";
  }

  if (/^Yes\b/i.test(label) && ALWAYS_RE.test(label)) return "always";
  if (ONCE_LABELS.has(label)) return "once";
  if (REJECT_LABELS.has(label)) return "reject";
  if (/^Yes\b/i.test(label) || ALWAYS_RE.test(label)) return /\b(?:always|allow all|don'?t ask again)\b/i.test(label) ? "always" : "unknown";
  return "unknown";
}
