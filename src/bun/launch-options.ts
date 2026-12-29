/** What a task, an Agent or an orchestrator can be started with, for a phone (`GET /launch-options`): the tables and catalogs of the desktop's pickers in one answer. */
import { NEW_PROJECT_LEAD_PREF } from "../shared/crew.ts";
import { buildModelOptions, effortOptionsFor, resolveDefaultEffort, resolveDefaultModel } from "../shared/model-catalog.ts";
import type { LaunchHarness, LaunchOptions, PhoneChoice } from "../shared/phone.ts";
import { SPEED_OPTIONS, supportedSpeeds } from "../shared/speed.ts";
import { AGENT_OPTIONS, defaultModeForHarness, type AgentOption, type Harness, type HarnessStatus, type Speed } from "../shared/types.ts";
import { checkAllHarnesses } from "./agent-status.ts";
import { harnesses, preferences } from "./db-async.ts";
import { harnessStacks } from "./harness-stacks.ts";
import { getHarnessModelMap } from "./model-discovery.ts";
import { runsWithoutAsking } from "./remote/autonomy.ts";

const choice = (o: Pick<AgentOption, "id" | "label" | "hint">): PhoneChoice => ({ id: o.id, label: o.label, hint: o.hint ?? null });

export function launchHarness(h: Harness, status: HarnessStatus | undefined, discovered: Parameters<typeof resolveDefaultModel>[1], stack: string | null, showAccount = false): LaunchHarness {
  const loggedIn = status?.loggedIn ?? null;
  const rows = buildModelOptions(h.kind, { discovered, loggedIn });
  return {
    id: h.id, kind: h.kind, label: h.label, builtIn: h.isBuiltin, enabled: h.enabled !== false,
    installed: status?.available ?? false, loggedIn, version: status?.version ?? null,
    problem: status?.reason ?? null, account: showAccount ? (status?.account?.email ?? null) : null, stack,
    profileMcpServers: h.kind === "fx" ? h.profileMcpServers !== false : null,
    modes: AGENT_OPTIONS[h.kind].modes.map((m) => ({ ...choice(m), runsWithoutAsking: runsWithoutAsking({ agent: h.kind, mode: m.id }) })),
    defaultMode: defaultModeForHarness(h),
    models: rows.map((m) => {
      const defaultEffort = resolveDefaultEffort(h.kind, m.id, rows);
      const speeds = supportedSpeeds(h.kind, m.id, defaultEffort, m);
      return {
        ...choice(m), efforts: effortOptionsFor(h.kind, m.id, rows).map(choice), defaultEffort,
        speeds: speeds.length > 1 ? SPEED_OPTIONS.filter((s) => speeds.includes(s.id as Speed)).map(choice) : [],
      };
    }),
    defaultModel: resolveDefaultModel(h.kind, discovered, loggedIn),
  };
}

/** `showAccounts`: with the address that each account is signed in with, for whoever may set them up. */
export async function launchOptions(showAccounts = false): Promise<LaunchOptions> {
  const [list, statuses, { byHarness }, stacks, chosen, lead] = await Promise.all([
    harnesses.list(), checkAllHarnesses(), getHarnessModelMap(), harnessStacks.list(), preferences.get("defaultHarness"), preferences.get(NEW_PROJECT_LEAD_PREF),
  ]);
  const usable = list.filter((h) => h.enabled !== false);
  return {
    harnesses: list.map((h) =>
      launchHarness(h, statuses.find((s) => s.harnessId === h.id), byHarness[h.id] ?? [], stacks.find((s) => s.members.some((m) => m.harnessId === h.id))?.label ?? null, showAccounts)),
    defaultHarness: (usable.find((h) => h.id === chosen) ?? usable.find((h) => h.id === "claude-code") ?? usable[0])?.id ?? null,
    newProjectsHaveLead: lead !== "off",
  };
}
