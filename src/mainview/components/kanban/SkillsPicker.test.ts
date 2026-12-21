// The skill suggestions are cached per account, and only until the Claude extensions change.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { api } from "@/lib/api";
import { fetchSkillSuggestions } from "./SkillsPicker";

type Caps = Awaited<ReturnType<typeof api.listAgentCapabilities>>;
const caps = (...skills: string[]): Caps => ({
  commands: [],
  extensions: skills.map((name) => ({ name, insert: `/${name}`, description: "", source: "user", kind: "skill" }) as Caps["extensions"][number]),
});

let spy: { mockRestore: () => void } | null = null;
afterEach(() => {
  spy?.mockRestore();
  spy = null;
});

const names = async (p: Promise<{ name: string }[]>) => (await p).map((s) => s.name);

describe("fetchSkillSuggestions", () => {
  test("one read per version: a changed version reads again, the same one does not", async () => {
    let answer = caps("old");
    const s = spyOn(api, "listAgentCapabilities").mockImplementation(async () => answer);
    spy = s;
    expect(await names(fetchSkillSuggestions("acc", 101))).toEqual(["old"]);
    answer = caps("old", "new");
    expect(await names(fetchSkillSuggestions("acc", 101))).toEqual(["old"]);
    expect(s).toHaveBeenCalledTimes(1);
    expect(await names(fetchSkillSuggestions("acc", 102))).toEqual(["old", "new"]);
    expect(s).toHaveBeenCalledTimes(2);
  });

  test("a read that was under way when the version changed is not kept for the new one", async () => {
    const waiting: ((c: Caps) => void)[] = [];
    const s = spyOn(api, "listAgentCapabilities").mockImplementation(() => new Promise<Caps>((r) => void waiting.push(r)));
    spy = s;
    const before = fetchSkillSuggestions("acc", 201);
    const after = fetchSkillSuggestions("acc", 202);
    expect(waiting).toHaveLength(2);
    waiting[1]!(caps("new"));
    expect(await names(after)).toEqual(["new"]);
    waiting[0]!(caps("old"));
    await before;
    expect(await names(fetchSkillSuggestions("acc", 202))).toEqual(["new"]);
    expect(s).toHaveBeenCalledTimes(2);
  });

  test("a late call for an older version takes nothing from the newer one", async () => {
    let answer = caps("new");
    const s = spyOn(api, "listAgentCapabilities").mockImplementation(async () => answer);
    spy = s;
    expect(await names(fetchSkillSuggestions("acc", 252))).toEqual(["new"]);
    answer = caps("later");
    // The one that asks late gets the newer list too, not one of its own.
    expect(await names(fetchSkillSuggestions("acc", 251))).toEqual(["new"]);
    expect(await names(fetchSkillSuggestions("acc", 252))).toEqual(["new"]);
    expect(s).toHaveBeenCalledTimes(1);
  });

  test("a failed read keeps the list this account had, gives another account nothing, and is tried again", async () => {
    let answer: () => Promise<Caps> = async () => caps("old");
    const s = spyOn(api, "listAgentCapabilities").mockImplementation(() => answer());
    spy = s;
    await fetchSkillSuggestions("kept", 301);
    answer = async () => { throw new Error("offline"); };
    expect(await names(fetchSkillSuggestions("kept", 302))).toEqual(["old"]);
    expect(await names(fetchSkillSuggestions("other", 302))).toEqual([]);
    answer = async () => caps("new");
    expect(await names(fetchSkillSuggestions("kept", 302))).toEqual(["new"]);
  });
});
