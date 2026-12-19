/**
 * The launch hook's Antigravity picks (docs/architecture/harness-antigravity.md):
 * the default mode follows the harness's sign-in class, every class keeps any
 * mode and model, and a default nobody chose is never remembered. `bun test`
 * has no DOM, so the real hook is driven inside Ink's React renderer.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Text } from "ink";
import { cleanup, render } from "ink-testing-library";
import { api } from "@/lib/api";
import { useTaskLaunch, type LaunchSource, type TaskLaunch } from "./use-task-launch.ts";
import type { Harness } from "../../shared/types.ts";

const row = (id: string, kind: Harness["kind"], home: string | null, env: Record<string, string>): Harness =>
  ({ id, kind, label: id, isBuiltin: home === null, home, bin: null, env, enabled: true }) as Harness;
const harnesses = [
  row("claude-code", "claude-code", null, {}),
  row("antigravity", "antigravity", null, {}),
  row("agy-key", "antigravity", "/h", { GEMINI_API_KEY: "k" }),
];
const source: LaunchSource = {
  harnesses,
  agents: [],
  stacks: [],
  agentModels: { "claude-code": [], codex: [], cursor: [], gemini: [], antigravity: [], fx: [], opencode: [], copilot: [], rovo: [] },
  harnessModels: {},
  refreshModels: async () => {},
};

const real = {
  listPreferences: api.listPreferences,
  setPreference: api.setPreference,
  listHarnesses: api.listHarnesses,
  listAgentModels: api.listAgentModels,
  listHarnessModels: api.listHarnessModels,
};
let prefs: Record<string, string> = {};
let written: Array<[string, string]> = [];

beforeEach(() => {
  prefs = {};
  written = [];
  api.listPreferences = (async () => ({ ...prefs })) as typeof api.listPreferences;
  api.setPreference = (async (key: string, value: string) => {
    written.push([key, value]);
  }) as unknown as typeof api.setPreference;
  api.listHarnesses = (async () => ({ harnesses, statuses: [], stacks: [] })) as unknown as typeof api.listHarnesses;
  api.listAgentModels = (async () => source.agentModels) as typeof api.listAgentModels;
  api.listHarnessModels = (async () => ({ byHarness: {} })) as unknown as typeof api.listHarnessModels;
});
afterEach(() => cleanup());
afterAll(() => Object.assign(api, real));

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
  // Let the effects of the render that satisfied the check flush too.
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 2));
}

function mount(opts: Parameters<typeof useTaskLaunch>[1]) {
  const ref = {} as { launch: TaskLaunch };
  function Probe() {
    ref.launch = useTaskLaunch(true, { withProfiles: false, ...opts });
    return <Text>{ref.launch.mode}</Text>;
  }
  render(<Probe />);
  return ref;
}

async function mountPanel() {
  const ref = mount({ source });
  const wanted = prefs.defaultHarness ?? "claude-code";
  await until(() => ref.launch.agent === wanted, `the ${wanted} harness`);
  return ref;
}

async function switchTo(ref: { launch: TaskLaunch }, id: string) {
  ref.launch.switchAgent(id);
  await until(() => ref.launch.agent === id, `the switch to ${id}`);
}

async function pickMode(ref: { launch: TaskLaunch }, mode: string) {
  ref.launch.setMode(mode);
  await until(() => ref.launch.mode === mode, `mode ${mode}`);
}

describe("useTaskLaunch: Antigravity", () => {
  test("the untouched mode follows the harness's class, and every class is offered all five modes", async () => {
    const ref = await mountPanel();
    await switchTo(ref, "antigravity");
    expect(ref.launch.mode).toBe("auto");
    expect(ref.launch.codeMode).toBe("auto");
    expect(ref.launch.modes.map((m) => m.id)).toEqual(["auto", "ask", "askAll", "plan", "yolo"]);
    await switchTo(ref, "agy-key");
    expect(ref.launch.mode).toBe("yolo");
    expect(ref.launch.codeMode).toBe("yolo");
    await switchTo(ref, "antigravity");
    expect(ref.launch.mode).toBe("auto");
  });

  test("a non-Gemini model and Full access stay on a Google account", async () => {
    const ref = await mountPanel();
    await switchTo(ref, "antigravity");
    ref.launch.setModel("claude-opus-5-5");
    await until(() => ref.launch.model === "claude-opus-5-5", "the model pick");
    expect(ref.launch.model).toBe("claude-opus-5-5");
    await pickMode(ref, "yolo");
    expect(ref.launch.mode).toBe("yolo");
  });

  test("a hand-picked mode stays across accounts; Code after Plan keeps following the harness", async () => {
    const ref = await mountPanel();
    await switchTo(ref, "agy-key");
    await pickMode(ref, "askAll");
    await switchTo(ref, "antigravity");
    expect(ref.launch.mode).toBe("askAll");
    await pickMode(ref, "plan");
    await switchTo(ref, "agy-key");
    expect(ref.launch.mode).toBe("plan");
    await pickMode(ref, ref.launch.codeMode);
    await switchTo(ref, "antigravity");
    expect(ref.launch.mode).toBe("auto");
  });

  test("a remembered asking mode wins over the class default", async () => {
    prefs = { defaultHarness: "agy-key", "lastMode:antigravity": "askAll" };
    const ref = await mountPanel();
    expect(ref.launch.mode).toBe("askAll");
    await switchTo(ref, "antigravity");
    expect(ref.launch.mode).toBe("askAll");
  });

  // With a mode remembered, the account default Code lands on after Plan must
  // still not ride along to another account, nor replace what is remembered.
  test("Code after Plan on a key account carries no Full access over to a Google account when a mode is remembered", async () => {
    prefs = { defaultHarness: "agy-key", "lastMode:antigravity": "askAll" };
    const ref = await mountPanel();
    await pickMode(ref, "plan");
    await pickMode(ref, ref.launch.codeMode);
    expect(ref.launch.mode).toBe("yolo");
    ref.launch.rememberPicks();
    expect(written.map(([k]) => k)).not.toContain("lastMode:antigravity");
    await switchTo(ref, "antigravity");
    await until(() => ref.launch.mode === "askAll", "the remembered mode");
  });

  // Choosing Auto over Ask on a Google account is worth remembering on that
  // launch, but the choice stays with that account: the key account the panel
  // moves to shows its own default, which nobody chose.
  test("a default chosen on one account is not remembered after a move to another", async () => {
    const ref = await mountPanel();
    await switchTo(ref, "antigravity");
    await pickMode(ref, "ask");
    await pickMode(ref, "auto");
    await switchTo(ref, "agy-key");
    expect(ref.launch.mode).toBe("yolo");
    ref.launch.rememberPicks();
    expect(written.map(([k]) => k)).toContain("lastModel:antigravity");
    expect(written.map(([k]) => k)).not.toContain("lastMode:antigravity");
  });

  // `lastMode:antigravity` is shared by every sign-in class.
  test("a remembered Full access never preselects on a Google account", async () => {
    prefs = { defaultHarness: "antigravity", "lastMode:antigravity": "yolo" };
    const ref = await mountPanel();
    expect(ref.launch.mode).toBe("auto");
    ref.launch.rememberPicks();
    expect(written.map(([k]) => k)).not.toContain("lastMode:antigravity");
    await switchTo(ref, "agy-key");
    expect(ref.launch.mode).toBe("yolo");
    await switchTo(ref, "antigravity");
    expect(ref.launch.mode).toBe("auto");
  });

  test("a remembered Full access never preselects in a self-fetching dialog either", async () => {
    prefs = { defaultHarness: "antigravity", "lastMode:antigravity": "yolo" };
    const ref = mount({});
    await until(() => ref.launch.agent === "antigravity" && !ref.launch.loading, "the dialog's picks");
    expect(ref.launch.mode).toBe("auto");
  });

  test("a remembered Auto leaves a key account on its own Full access default", async () => {
    prefs = { defaultHarness: "agy-key", "lastMode:antigravity": "auto" };
    const ref = await mountPanel();
    expect(ref.launch.mode).toBe("yolo");
  });

  test("a key account as the default harness starts in Full access", async () => {
    prefs = { defaultHarness: "agy-key" };
    const ref = await mountPanel();
    expect(ref.launch.mode).toBe("yolo");
  });

  test("launching on the untouched default writes no lastMode; a chosen mode is written", async () => {
    const ref = await mountPanel();
    await switchTo(ref, "agy-key");
    ref.launch.rememberPicks();
    expect(written.map(([k]) => k)).toContain("lastModel:antigravity");
    expect(written.map(([k]) => k)).not.toContain("lastMode:antigravity");
    await switchTo(ref, "antigravity");
    expect(ref.launch.mode).toBe("auto");
    await pickMode(ref, "ask");
    ref.launch.rememberPicks();
    expect(written).toContainEqual(["lastMode:antigravity", "ask"]);
    await switchTo(ref, "agy-key");
    expect(ref.launch.mode).toBe("ask");
    // Once a mode is remembered, going back to the default is a change worth storing.
    await switchTo(ref, "antigravity");
    await pickMode(ref, "auto");
    ref.launch.rememberPicks();
    expect(written.filter(([k]) => k === "lastMode:antigravity").map(([, v]) => v)).toEqual(["ask", "auto"]);
  });

  test("preferences landing after a key account is already picked still leave its Full access default", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let loaded = false;
    api.listPreferences = (async () => {
      await gate;
      loaded = true;
      return { "lastModel:antigravity": "gemini-4-carbon" };
    }) as typeof api.listPreferences;
    const ref = mount({ source });
    await switchTo(ref, "agy-key");
    release();
    await until(() => loaded && ref.launch.model === "gemini-4-carbon", "the remembered picks");
    expect(ref.launch.mode).toBe("yolo");
  });

  test("a self-fetching dialog resolves the class default again on every open", async () => {
    prefs = { defaultHarness: "agy-key" };
    const ref = {} as { launch: TaskLaunch };
    function Probe({ open }: { open: boolean }) {
      ref.launch = useTaskLaunch(open, { withProfiles: false });
      return <Text>{ref.launch.mode}</Text>;
    }
    let fetches = 0;
    const list = api.listPreferences;
    api.listPreferences = (async () => {
      fetches++;
      return list();
    }) as typeof api.listPreferences;
    const view = render(<Probe open />);
    await until(() => ref.launch.agent === "agy-key" && !ref.launch.loading, "the first open");
    expect(ref.launch.mode).toBe("yolo");
    view.rerender(<Probe open={false} />);
    view.rerender(<Probe open />);
    await until(() => fetches === 2 && !ref.launch.loading, "the second open");
    expect(ref.launch.mode).toBe("yolo");
  });

  test("an edited record keeps its stored mode; a null one resolves the class default", async () => {
    const initial = { agent: "agy-key", model: "gemini-4-neon", effort: "high", speed: "off" as const, maxMode: false };
    const stored = mount({ initial: { ...initial, mode: "auto" } });
    await until(() => stored.launch.kind === "antigravity", "the stored record");
    expect(stored.launch.mode).toBe("auto");
    const unset = mount({ initial: { ...initial, mode: null } });
    await until(() => unset.launch.kind === "antigravity", "the null-mode record");
    expect(unset.launch.mode).toBe("yolo");
  });

  // The agent profile form edits a stored record and always sends its mode, so
  // the server's rule for a move that names none is applied here.
  test("a record's default Full access does not follow it onto a Google account", async () => {
    const record = { model: "gemini-4-neon", effort: "high", speed: "off" as const, maxMode: false };
    const edit = async (agent: string, mode: string) => {
      const ref = mount({ initial: { ...record, agent, mode } });
      await until(() => ref.launch.agent === agent && !ref.launch.loading && ref.launch.harnesses.length > 0, "the record");
      expect(ref.launch.mode).toBe(mode);
      return ref;
    };

    const key = await edit("agy-key", "yolo");
    await switchTo(key, "antigravity");
    expect(key.launch.mode).toBe("auto");

    // Through another kind, where the Antigravity picks are stashed and restored.
    const roundTrip = await edit("agy-key", "yolo");
    await switchTo(roundTrip, "claude-code");
    await switchTo(roundTrip, "antigravity");
    expect(roundTrip.launch.mode).toBe("auto");

    // Picked again on the Google account: it is the user's now.
    await pickMode(roundTrip, "yolo");
    await switchTo(roundTrip, "agy-key");
    await switchTo(roundTrip, "antigravity");
    expect(roundTrip.launch.mode).toBe("yolo");

    // A move never raises a stored asking mode, and a Google account's own Full access stays.
    const asking = await edit("antigravity", "auto");
    await switchTo(asking, "agy-key");
    expect(asking.launch.mode).toBe("auto");
    const own = await edit("antigravity", "yolo");
    await switchTo(own, "agy-key");
    await switchTo(own, "antigravity");
    expect(own.launch.mode).toBe("yolo");
  });
});
