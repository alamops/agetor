import { describe, expect, test } from "bun:test";
import { mcpFormOptions } from "./mcp-form.ts";

const titled = [{ const: "sm", title: "Small" }, { const: 2, title: "Two" }, { const: "xl" }];
const read = [{ label: "Small", value: "sm" }, { label: "Two", value: 2 }, { label: "xl", value: "xl" }];

describe("mcpFormOptions", () => {
  test("titled choices, one or several, under either name", () => {
    expect(mcpFormOptions({ type: "string", oneOf: titled })).toEqual(read);
    expect(mcpFormOptions({ type: "string", anyOf: titled })).toEqual(read);
    expect(mcpFormOptions({ type: "array", items: { anyOf: titled } })).toEqual(read);
    expect(mcpFormOptions({ type: "array", items: { oneOf: titled } })).toEqual(read);
  });

  test("entries that are not all constants are schemas, not choices", () => {
    expect(mcpFormOptions({ oneOf: [{ const: "a", title: "A" }, { type: "string", title: "Other" }] })).toEqual([]);
    expect(mcpFormOptions({ anyOf: [] })).toEqual([]);
  });

  test("the older enum and enumNames, and typed text", () => {
    expect(mcpFormOptions({ enum: ["a", "b"], enumNames: ["Alpha"] })).toEqual([{ label: "Alpha", value: "a" }, { label: "b", value: "b" }]);
    expect(mcpFormOptions({ type: "array", items: { enum: [1, 2] } }).map((o) => o.value)).toEqual([1, 2]);
    for (const p of [{ type: "string" }, { type: "array", items: { type: "string" } }, undefined, "x"]) expect(mcpFormOptions(p)).toEqual([]);
  });

  test("two choices with one title can be told apart", () => {
    expect(mcpFormOptions({ oneOf: [{ const: "eu", title: "Main" }, { const: "us", title: "Main" }] }).map((o) => o.label)).toEqual(["Main (eu)", "Main (us)"]);
  });
});
