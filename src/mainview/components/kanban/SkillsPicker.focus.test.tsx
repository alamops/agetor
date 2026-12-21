// The suggestions a focus reads, on the mounted picker (the bare host of `servers-test-host.ts`: `bun test` has no DOM).
import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test";
import { api } from "@/lib/api";
import { __forTest, publishClaudeExtChanged } from "@/lib/claude-ext-store";
import { mount, until, type Screen } from "../claude-ext/servers-test-host.ts";
import { SkillsPicker, __skillSuggestionsForTest } from "./SkillsPicker";

type Caps = Awaited<ReturnType<typeof api.listAgentCapabilities>>;
const caps = (...skills: string[]): Caps => ({
  commands: [],
  extensions: skills.map((name) => ({ name, insert: `/${name}`, description: "", source: "user", kind: "skill" }) as Caps["extensions"][number]),
});

let reads: { agent: string; answer: (c: Caps) => void }[];
let spy: Mock<typeof api.listAgentCapabilities>;
let screen: Screen | null = null;
let page: PropertyDescriptor | undefined;
beforeEach(() => {
  __forTest.reset();
  __skillSuggestionsForTest.reset();
  reads = [];
  spy = spyOn(api, "listAgentCapabilities").mockImplementation(((o: { agent: string }) => new Promise<Caps>((answer) => void reads.push({ agent: o.agent, answer }))) as never);
  page = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: { addEventListener() {}, removeEventListener() {} } });
});
afterEach(async () => {
  await screen?.unmount();
  screen = null;
  spy.mockRestore();
  if (page) Object.defineProperty(globalThis, "document", page);
  else delete (globalThis as { document?: unknown }).document;
  __forTest.reset();
  __skillSuggestionsForTest.reset();
});

const picker = (harnessId: string) => <SkillsPicker value={[]} onChange={() => {}} harnessId={harnessId} />;
const focus = (s: Screen): void => (s.get("skills-picker-input").props.onFocus as () => void)();
const offered = (s: Screen) => s.all("skills-picker-row").map((r) => r.props["data-skill"]);
const landed = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
};

test("a list read at a focus for one account is not offered for the account picked since", async () => {
  const s = (screen = await mount(picker("focus-a")));
  focus(s);
  await s.render(picker("focus-b"));
  expect(reads.map((r) => r.agent)).toEqual(["focus-a", "focus-b"]);
  reads[1]!.answer(caps("of-b"));
  await until("the second account's list is offered", () => offered(s).length === 1);
  reads[0]!.answer(caps("of-a"));
  await landed();
  expect(offered(s)).toEqual(["of-b"]);
});

test("nor one that was read before the skills changed", async () => {
  const s = (screen = await mount(picker("focus-c")));
  focus(s);
  publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "focus-c" });
  await until("it is read again", () => reads.length === 2);
  reads[1]!.answer(caps("new"));
  await until("the new list is offered", () => offered(s).length === 1);
  reads[0]!.answer(caps("old"));
  await landed();
  expect(offered(s)).toEqual(["new"]);
});
