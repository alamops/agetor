// The "Extensions" button of an account row: for Claude accounts only, and it opens the manager for that account.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { __forTest, getClaudeExtState } from "../../lib/claude-ext-store.ts";
import { AGENT_OPTIONS, type AgentKind, type Harness } from "../../../shared/types.ts";
import { mount, type Screen } from "../claude-ext/servers-test-host.ts";
import { AccountRow, isExperimentalKind, type AccountRowProps } from "./HarnessAccountRow.tsx";

const nothing = () => {};
const props = (harness: Pick<Harness, "id" | "kind" | "label">): AccountRowProps => ({
  harness: { enabled: true, isBuiltin: false, home: null, ...harness } as Harness,
  status: undefined, homeDir: "/home/dev", position: null, showQuota: false, quota: undefined, now: 0, chips: [],
  pendingEnabled: undefined, pendingProfileMcp: undefined, restorable: false,
  onEdit: nothing, onDelete: nothing, onToggleEnabled: nothing, onOpenTerminal: nothing, onToggleProfileMcp: nothing, onClearCooldown: nothing, onRestore: nothing,
});

let screen: Screen | null = null;
beforeEach(() => __forTest.reset());
afterEach(async () => {
  await screen?.unmount();
  screen = null;
  __forTest.reset();
});

describe("Extensions button", () => {
  test("opens the manager for the row's own account", async () => {
    screen = await mount(<AccountRow {...props({ id: "claude-two", kind: "claude-code", label: "Second" })} />);
    expect(screen.get("harness-extensions").props["aria-label"]).toBe("Extensions of Second");
    await screen.press("harness-extensions");
    expect(getClaudeExtState().open).toEqual({ scope: { harness: "claude-two" }, tab: "servers", intent: null });
  });

  test("is not on an account of another agent", async () => {
    screen = await mount(<AccountRow {...props({ id: "codex", kind: "codex", label: "Codex" })} />);
    expect(screen.has("harness-extensions")).toBe(false);
  });
});

test("fx, Copilot and Rovo CLI are the experimental kinds", () => {
  const kinds = Object.keys(AGENT_OPTIONS) as AgentKind[];
  expect(kinds.filter(isExperimentalKind).sort()).toEqual(["copilot", "fx", "rovo"]);
});
