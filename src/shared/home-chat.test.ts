import { describe, expect, test } from "bun:test";
import {
  DEFAULT_HOME_AGENT_INSTRUCTIONS,
  DEFAULT_HOME_AGENT_NAME,
  HOME_CHAT_TITLE_MAX,
  homeChats,
  homeChatTitle,
  isHiddenFromWorkViews,
  isHomeChat,
  pickHomeAgentProfile,
} from "./home-chat.ts";

describe("homeChatTitle", () => {
  test("takes the first non-empty line, whitespace collapsed", () => {
    expect(homeChatTitle("\n\n  Create a task   to fix\tlogin \nmore")).toBe("Create a task to fix login");
  });

  test("an empty message is a New chat", () => {
    expect(homeChatTitle("   \n \t")).toBe("New chat");
  });

  test("a long line is cut on a word boundary with an ellipsis, within the cap", () => {
    const title = homeChatTitle("Please build a workflow that plans, implements, reviews and ships every bug fix we file");
    expect(title.endsWith("…")).toBe(true);
    expect(title.length).toBeLessThanOrEqual(HOME_CHAT_TITLE_MAX);
    expect(title).not.toContain("  ");
  });

  test("a long word with no nearby space is cut hard", () => {
    const title = homeChatTitle("x".repeat(200));
    expect(title).toBe(`${"x".repeat(HOME_CHAT_TITLE_MAX - 1)}…`);
  });
});

describe("hidden tasks", () => {
  test("a Home chat and a pipeline step are hidden from work views; an ordinary task is not", () => {
    expect(isHiddenFromWorkViews({ pipelineParentId: null, homeChat: true })).toBe(true);
    expect(isHiddenFromWorkViews({ pipelineParentId: "p1", homeChat: false })).toBe(true);
    expect(isHiddenFromWorkViews({ pipelineParentId: null, homeChat: false })).toBe(false);
    expect(isHiddenFromWorkViews({ pipelineParentId: null })).toBe(false);
    expect(isHomeChat({})).toBe(false);
  });
});

describe("homeChats", () => {
  const t = (id: string, updatedAt: number, extra: { homeChat?: boolean; archivedAt?: number | null } = {}) => ({
    id,
    updatedAt,
    homeChat: extra.homeChat ?? true,
    archivedAt: extra.archivedAt ?? null,
  });

  test("keeps chats only, newest first, archived ones only on request", () => {
    const list = [t("a", 1), t("b", 3), t("c", 2, { homeChat: false }), t("d", 4, { archivedAt: 5 })];
    expect(homeChats(list).map((x) => x.id)).toEqual(["b", "a"]);
    expect(homeChats(list, true).map((x) => x.id)).toEqual(["d", "b", "a"]);
  });
});

describe("pickHomeAgentProfile", () => {
  const profiles = [
    { id: "p1", name: "Reviewer" },
    { id: "p2", name: DEFAULT_HOME_AGENT_NAME },
  ];

  test("the preferred profile wins when it still exists", () => {
    expect(pickHomeAgentProfile(profiles, "p1")?.id).toBe("p1");
  });

  test("a missing or stale preference falls back to the profile named Code", () => {
    expect(pickHomeAgentProfile(profiles, null)?.id).toBe("p2");
    expect(pickHomeAgentProfile(profiles, "gone")?.id).toBe("p2");
  });

  test("nothing to reuse answers null", () => {
    expect(pickHomeAgentProfile([{ id: "p1", name: "Reviewer" }], undefined)).toBeNull();
  });
});

test("the default instructions keep agents away from destructive commands", () => {
  expect(DEFAULT_HOME_AGENT_INSTRUCTIONS).toContain("Never delete");
  expect(DEFAULT_HOME_AGENT_INSTRUCTIONS).toContain("agetor add");
  expect(DEFAULT_HOME_AGENT_INSTRUCTIONS.length).toBeLessThan(20_000);
});
