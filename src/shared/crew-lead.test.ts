import { expect, test } from "bun:test";
import { parseToolBlock, TOOLS_FOR_THE_USER } from "./crew-lead.ts";

const block = (body: string) => `<project_tools>${body}</project_tools>`;
const LIST = '[{"tool": "list_tasks", "arguments": {"limit": 3}}, {"tool": "list_setup"}]';
const CALLS = [{ tool: "list_tasks", arguments: { limit: 3 } }, { tool: "list_setup", arguments: {} }];

test("a block at the end of a reply is its calls, whatever fence stands around it", () => {
  const read = { before: "I look at the tasks.", calls: CALLS };
  expect(parseToolBlock(`I look at the tasks.\n\n${block(`\n${LIST}\n`)}`)).toEqual(read);
  expect(parseToolBlock(`I look at the tasks.\n\n${block(`\n\`\`\`json\n${LIST}\n\`\`\`\n`)}\n`)).toEqual(read);
  expect(parseToolBlock(`I look at the tasks.\n\n\`\`\`xml\n${block(LIST)}\n\`\`\``)).toEqual(read);
  expect(parseToolBlock(block('{"tool": "list_setup"}'))).toEqual({ before: "", calls: [CALLS[1]!] });
  expect(parseToolBlock(`No tools.\n${block("")}`)).toEqual({ before: "No tools.", calls: [] });
  // Of two, the last one counts.
  expect(parseToolBlock(`${block("[]")}\n${block('[{"tool": "list_setup"}]')}`)?.calls).toEqual([CALLS[1]!]);
});

test("a block that is only talked about is not one", () => {
  expect(parseToolBlock(`Write ${block(LIST)}`)).toBeNull();
  expect(parseToolBlock(`${block(LIST)}\nand then you wait.`)).toBeNull();
  expect(parseToolBlock("<project_tools>[]")).toBeNull();
  expect(parseToolBlock("Done.")).toBeNull();
});

test("calls that can't be read are null", () => {
  for (const body of ["list_tasks", "[1]", "[null]", '[{"arguments": {}}]', '[{"tool": "list_tasks", "arguments": []}]', JSON.stringify(Array(17).fill({ tool: "list_setup" }))]) {
    expect(parseToolBlock(block(body)), body).toEqual({ before: "", calls: null });
  }
});

test("the iPhone app keeps the same calls in an orchestrator's chat", async () => {
  const swift = await Bun.file(new URL("../../apps/ios/Packages/Sources/AgetorFeatures/Transcript.swift", import.meta.url)).text();
  const list = /toolsForTheUser: Set = \[([^\]]*)\]/.exec(swift)?.[1] ?? "";
  expect([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]!)).toEqual([...TOOLS_FOR_THE_USER]);
});
