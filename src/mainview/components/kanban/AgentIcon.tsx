import { Antigravity, ClaudeCode, Codex, Cursor, GeminiCLI, GithubCopilot, OpenCode, Vercel } from "@lobehub/icons";
import type { ComponentType } from "react";
import { BotMessageSquare } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AgentKind } from "../../../shared/types.ts";

type IconProps = { size?: number | string; className?: string; "aria-hidden"?: boolean };

const ICONS: Record<AgentKind, ComponentType<IconProps>> = {
  "claude-code": ClaudeCode.Color,
  "codex": Codex.Color,
  // @lobehub/icons ships no `.Color` variant for Cursor (its mark is
  // monochrome by design) — the plain (Mono) export is the closest
  // equivalent to Claude/Codex's colored glyphs here.
  "cursor": Cursor,
  "gemini": GeminiCLI.Color,
  "antigravity": Antigravity.Color,
  // Same story as Cursor above — @lobehub/icons ships no `.Color` variant
  // for Vercel (fx's maker), so the plain (Mono) triangle glyph is the
  // closest equivalent.
  "fx": Vercel,
  // OpenCode's mark is monochrome too (no `.Color` export) — plain Mono glyph.
  "opencode": OpenCode,
  // @lobehub/icons ships only a monochrome GitHub Copilot mark — the default
  // export IS the Mono component (it has no `.Mono` property), same as
  // Cursor and Vercel above.
  "copilot": GithubCopilot,
  // The bundled brand set has no Rovo glyph.
  "rovo": BotMessageSquare,
};

/**
 * Renders the brand glyph for a CLI kind. Accepts any string so callers can
 * pass an unresolved harness id directly — anything other than a known
 * kind renders the claude-code glyph as a neutral default, which is
 * safer than throwing on an unknown alias mid-render.
 */
export function AgentIcon({ kind, className }: { kind: AgentKind | string; className?: string }) {
  const Icon = ICONS[kind as AgentKind] ?? ICONS["claude-code"];
  return <Icon size="1em" className={cn("size-3.5", className)} aria-hidden />;
}
