import { useEffect, useMemo, useState } from "react";
import { OctagonX, TriangleAlert, Wrench } from "lucide-react";
import { cn } from "@/lib/utils";
import { AgentIcon } from "@/components/kanban/AgentIcon";
import { api } from "@/lib/api";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { buildHeatmap, compactNumber, type HeatCell, type HeatmapMetric, type UsageHourRow } from "@/lib/usage-heatmap";
import { workingAgents, type AgentActivityCard } from "@/lib/working-agents";
import { agentColorCss } from "../../../shared/agent-color.ts";
import type { AgentProfile, Harness, Task } from "../../../shared/types.ts";

/**
 * The Home page (docs/architecture/home-page.md): the week's token usage as a
 * day × hour heat map, and every agent as an avatar (its harness icon on its
 * colour) with what it is doing now: a spinning ring while it runs, and a
 * wrench (working), alert (needs you) or stop (error) badge.
 */
export function HomeDashboard({
  tasks,
  profiles,
  harnesses,
  onOpenTask,
}: {
  tasks: readonly Task[];
  profiles: readonly AgentProfile[];
  harnesses: readonly Harness[];
  onOpenTask: (task: Task) => void;
}) {
  const cards = useMemo(() => workingAgents(tasks, profiles, harnesses), [tasks, profiles, harnesses]);
  const workingCount = cards.filter((c) => c.running).length;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-testid="home-dashboard">
      <div className="mx-auto max-w-6xl space-y-8 px-6 py-6">
        <header>
          <h1 className="text-xl font-semibold tracking-tight">Home</h1>
          <p className="text-sm text-muted-foreground">
            {workingCount === 0 ? "No agents are working right now." : `${workingCount} ${workingCount === 1 ? "agent is" : "agents are"} working.`}
          </p>
        </header>
        <TokenHeatmap />
        <AgentsPanel cards={cards} onOpenTask={onOpenTask} />
      </div>
    </div>
  );
}

// ── Token heat map ────────────────────────────────────────────────────────────

const LEVEL_ALPHA = [0, 0.22, 0.45, 0.7, 1];

function TokenHeatmap() {
  const [rows, setRows] = useState<UsageHourRow[] | null>(null);
  const [accounts, setAccounts] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [metric, setMetric] = useState<HeatmapMetric>("io");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      api
        .getUsageHeatmap(7)
        .then((r) => {
          if (cancelled) return;
          setRows(r.hours);
          setAccounts(r.accounts);
          setError(null);
          setNow(Date.now());
        })
        .catch((e: unknown) => {
          if (!cancelled) setError(e instanceof Error ? e.message : String(e));
        });
    };
    load();
    // The rollup is fed by a throttled transcript scan; a minute is plenty.
    const t = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, []);

  const heat = useMemo(() => buildHeatmap(rows ?? [], now, metric), [rows, now, metric]);

  return (
    <section aria-labelledby="home-usage-heading" data-testid="home-heatmap" className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="home-usage-heading" className="text-base font-semibold">Token usage · last 7 days</h2>
          <p className="text-xs text-muted-foreground" data-testid="home-heatmap-summary">
            {rows === null && !error
              ? "Loading…"
              : `${compactNumber(heat.total)} tokens · ${compactNumber(heat.messages)} responses${
                  heat.peak ? ` · busiest hour ${hourLabel(heat.peak.start)} (${compactNumber(heat.peak.tokens)})` : ""
                }`}
          </p>
        </div>
        <SegmentedControl
          size="xs"
          aria-label="Tokens counted"
          value={metric}
          onChange={(v) => setMetric(v as HeatmapMetric)}
          items={[
            { value: "io", label: "Input + output", title: "Input, output and cache-write tokens" },
            { value: "all", label: "Incl. cache reads", title: "Also count cache reads, which are usually far larger" },
          ]}
        />
      </div>

      {error ? (
        <p className="rounded-md border border-border p-4 text-sm text-danger" role="alert">
          Couldn't load usage: {error}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-card p-4">
          <div className="grid min-w-[640px] gap-1" style={{ gridTemplateColumns: "4.5rem repeat(24, minmax(0, 1fr))" }}>
            {heat.days.map((d) => (
              <DayRow key={d.start} label={d.label} isToday={d.isToday} total={d.total} cells={d.cells} />
            ))}
            <span />
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} className="text-center text-3xs text-muted-foreground">
                {h % 3 === 0 ? String(h).padStart(2, "0") : ""}
              </span>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-3xs text-muted-foreground">
            <span>
              {accounts === 0
                ? "No Claude Code account scanned yet. Usage appears after the first scan of its local transcripts."
                : `From ${accounts} Claude Code ${accounts === 1 ? "account" : "accounts"}' local transcripts, in your time zone. Other harnesses aren't counted.`}
            </span>
            <span className="flex items-center gap-1" aria-hidden>
              Less
              {LEVEL_ALPHA.map((a, i) => (
                <span key={i} className={cn("size-3 rounded-sm", i === 0 && "bg-muted")} style={i === 0 ? undefined : { backgroundColor: `hsl(var(--info) / ${a})` }} />
              ))}
              More
            </span>
          </div>
        </div>
      )}
    </section>
  );
}

function DayRow({ label, isToday, total, cells }: { label: string; isToday: boolean; total: number; cells: HeatCell[] }) {
  return (
    <>
      <span
        className={cn("flex items-center truncate pr-2 text-2xs", isToday ? "font-semibold text-foreground" : "text-muted-foreground")}
        title={`${label}: ${total.toLocaleString()} tokens`}
      >
        {isToday ? "Today" : label}
      </span>
      {cells.map((c) => (
        <span
          key={c.start}
          data-testid="home-heatmap-cell"
          data-level={c.level}
          title={cellTitle(c)}
          className={cn("aspect-square min-h-3 rounded-sm", c.level === 0 && "bg-muted")}
          style={c.level === 0 ? undefined : { backgroundColor: `hsl(var(--info) / ${LEVEL_ALPHA[c.level]})` }}
        />
      ))}
    </>
  );
}

function hourLabel(start: number): string {
  return new Date(start).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

function cellTitle(c: HeatCell): string {
  if (c.messages === 0) return `${hourLabel(c.start)} · no usage`;
  return `${hourLabel(c.start)} · ${c.tokens.toLocaleString()} tokens · ${c.messages} responses\nin ${compactNumber(c.input)} · out ${compactNumber(c.output)} · cache write ${compactNumber(c.cacheWrite)} · cache read ${compactNumber(c.cacheRead)}`;
}

// ── Working agents ────────────────────────────────────────────────────────────

const STATUS_META: Record<AgentActivityCard["status"], { label: string; tone: string; Icon: typeof Wrench | null }> = {
  error: { label: "Error", tone: "text-danger", Icon: OctagonX },
  waiting: { label: "Needs you", tone: "text-warning", Icon: TriangleAlert },
  working: { label: "Working", tone: "text-success", Icon: Wrench },
  idle: { label: "Idle", tone: "text-muted-foreground", Icon: null },
};

function AgentsPanel({ cards, onOpenTask }: { cards: AgentActivityCard[]; onOpenTask: (t: Task) => void }) {
  const counts = (["working", "waiting", "error"] as const)
    .map((st) => [st, cards.filter((c) => c.status === st).length] as const)
    .filter(([, n]) => n > 0);
  return (
    <section aria-labelledby="home-agents-heading" className="space-y-3">
      <div className="flex items-baseline gap-3">
        <h2 id="home-agents-heading" className="text-base font-semibold">Agents</h2>
        <span className="text-xs text-muted-foreground">
          {counts.length === 0 ? "all idle" : counts.map(([st, n]) => `${n} ${STATUS_META[st].label.toLowerCase()}`).join(" · ")}
        </span>
      </div>
      {cards.length === 0 ? (
        <p className="text-sm text-muted-foreground">No agents yet. Create one in Settings → Agents.</p>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4" data-testid="home-agents">
          {cards.map((c) => (
            <AgentCard key={c.key} card={c} onOpenTask={onOpenTask} />
          ))}
        </div>
      )}
    </section>
  );
}

/** The agent's avatar: its harness icon on its colour, a spinning colour ring
 *  while anything runs, and a status badge (wrench / alert / stop). */
export function AgentAvatar({ card, size = 36 }: { card: Pick<AgentActivityCard, "color" | "kind" | "status" | "running">; size?: number }) {
  const color = agentColorCss(card.color);
  const meta = STATUS_META[card.status];
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }} data-testid="agent-avatar" data-running={card.running ? "" : undefined}>
      {card.running && (
        <span
          aria-hidden
          className="absolute -inset-[3px] rounded-full motion-safe:animate-spin"
          style={{ background: `conic-gradient(from 0deg, ${color}, ${agentColorCss(card.color, 0)} 70%)`, animationDuration: "1.4s" }}
        />
      )}
      <span
        className="relative flex size-full items-center justify-center rounded-full bg-card"
        style={{ boxShadow: `inset 0 0 0 2px ${color}` }}
      >
        <span className="absolute inset-0 rounded-full" style={{ backgroundColor: agentColorCss(card.color, 0.16) }} />
        <AgentIcon kind={card.kind} className="relative size-[45%]" />
      </span>
      {meta.Icon && (
        <span
          className={cn("absolute -bottom-1 -right-1 flex size-4 items-center justify-center rounded-full bg-card ring-2 ring-card", meta.tone)}
          title={meta.label}
          data-testid={`agent-status-${card.status}`}
        >
          <meta.Icon className={cn("size-3", card.status === "working" && "motion-safe:animate-pulse")} aria-label={meta.label} />
        </span>
      )}
    </span>
  );
}

function AgentCard({ card, onOpenTask }: { card: AgentActivityCard; onOpenTask: (t: Task) => void }) {
  const meta = STATUS_META[card.status];
  // The most urgent task first: what the card opens and names.
  const focus = card.errored[0]?.task ?? card.waiting[0] ?? card.working[0] ?? null;
  const total = card.errored.length + card.waiting.length + card.working.length;
  const detail =
    card.status === "error"
      ? card.errored[0]!.reason
      : focus
        ? focus.homeChat
          ? `Chat: ${focus.title}`
          : focus.title
        : card.subtitle;
  const body = (
    <>
      <AgentAvatar card={card} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-sm font-semibold">{card.name}</span>
          {total > 1 && <span className="shrink-0 rounded-full bg-muted px-1.5 text-3xs text-muted-foreground">{total}</span>}
          <span className={cn("ml-auto shrink-0 text-2xs font-medium", meta.tone)}>{meta.label}</span>
        </span>
        <span className="block truncate text-2xs text-muted-foreground" title={detail}>
          {detail}
        </span>
      </span>
    </>
  );
  const className = cn(
    "flex w-full min-w-0 items-center gap-3 rounded-lg border bg-card px-2.5 py-2 text-left transition-colors",
    card.status === "idle" ? "border-border" : "border-transparent",
    focus && "hover:bg-accent/60",
  );
  const style =
    card.status === "idle" ? undefined : { boxShadow: `inset 0 0 0 1px ${agentColorCss(card.color, 0.5)}`, backgroundColor: agentColorCss(card.color, 0.05) };
  return focus ? (
    <button type="button" data-testid="home-agent-card" data-status={card.status} className={className} style={style} onClick={() => onOpenTask(focus)} title={`Open ${focus.title}`}>
      {body}
    </button>
  ) : (
    <div data-testid="home-agent-card" data-status={card.status} className={className} style={style}>
      {body}
    </div>
  );
}
