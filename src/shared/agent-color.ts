/**
 * Agent colours (docs/architecture/agent-profiles.md, "Colour"): a small
 * named palette an agent profile picks from, so an agent reads the same
 * everywhere it appears (cards, the run panel, the Tasks table, Home).
 *
 * Stored as the key (`agent_profiles.color`, migration 101); null means "no
 * choice", which renders as a stable colour derived from the profile id, so
 * every agent still has one. The webview maps a key to the CSS variable
 * `--agent-<key>` (an HSL triple defined in BOTH `:root` and `.dark` in
 * `src/mainview/index.css`, so it reads in either theme).
 *
 * Pure and dependency-free: both processes and the CLI import it.
 */

export const AGENT_COLORS = [
  "slate",
  "red",
  "orange",
  "amber",
  "lime",
  "green",
  "teal",
  "cyan",
  "blue",
  "indigo",
  "violet",
  "pink",
] as const;

export type AgentColor = (typeof AGENT_COLORS)[number];

export const AGENT_COLOR_LABELS: Record<AgentColor, string> = {
  slate: "Slate",
  red: "Red",
  orange: "Orange",
  amber: "Amber",
  lime: "Lime",
  green: "Green",
  teal: "Teal",
  cyan: "Cyan",
  blue: "Blue",
  indigo: "Indigo",
  violet: "Violet",
  pink: "Pink",
};

export function isAgentColor(value: unknown): value is AgentColor {
  return typeof value === "string" && (AGENT_COLORS as readonly string[]).includes(value);
}

/** The error for a colour that isn't in the palette, or null when it's fine
 *  (`undefined` = not sent, `null` = clear the choice). */
export function agentColorInputError(value: unknown): string | null {
  if (value === undefined || value === null || isAgentColor(value)) return null;
  return `color must be one of ${AGENT_COLORS.join(", ")}, or null`;
}

/** A stable palette entry for an id (FNV-1a), used when no colour was picked.
 *  Tolerates a missing id (a malformed snapshot): it then hashes "". */
export function derivedAgentColor(id: string | null | undefined): AgentColor {
  id = typeof id === "string" ? id : "";
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return AGENT_COLORS[(h >>> 0) % AGENT_COLORS.length]!;
}

/** The colour an agent shows: its own choice, else the one derived from its id. */
export function agentColorOf(profile: { id?: string | null; color?: string | null }): AgentColor {
  return isAgentColor(profile.color) ? profile.color : derivedAgentColor(profile.id);
}

/** CSS colour for a palette entry, optionally with alpha (0..1). */
export function agentColorCss(color: AgentColor, alpha?: number): string {
  return alpha === undefined ? `hsl(var(--agent-${color}))` : `hsl(var(--agent-${color}) / ${alpha})`;
}
