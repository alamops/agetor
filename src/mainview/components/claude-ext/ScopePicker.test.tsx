import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExtConfigScope } from "../../../shared/claude-ext.ts";
import { ScopePicker, scopeChoice, type ScopePickerProps } from "./ScopePicker.tsx";

const ALL: ExtConfigScope[] = ["user", "local", "project"];
const html = (over: Partial<ScopePickerProps> = {}) => renderToStaticMarkup(<ScopePicker value={null} onChange={() => {}} allowed={ALL} {...over} />);
const radios = (markup: string) =>
  [...markup.matchAll(/<button[^>]*role="radio"[^>]*aria-checked="(\w+)"[^>]*data-value="([^"]+)".*?<span class="[^"]*truncate">([^<]+)<\/span><\/button>/g)].map((m) => ({ value: m[2], label: m[3], checked: m[1] === "true" }));

describe("ScopePicker", () => {
  test("a labelled radiogroup of the three scopes, with All my projects preselected", () => {
    const markup = html();
    expect(radios(markup)).toEqual([
      { value: "user", label: "All my projects", checked: true },
      { value: "local", label: "Only me, this repository", checked: false },
      { value: "project", label: "Shared with the project", checked: false },
    ]);
    const labelId = /role="radiogroup" aria-labelledby="([^"]+)"/.exec(markup)![1];
    expect(markup).toMatch(new RegExp(`<label[^>]* id="${labelId}"[^>]*>Where to keep it</label>`));
    expect(markup).toContain("Applies in every project you open with this account.");
  });
  test("offers the other two only when they are allowed, and All my projects always", () => {
    const offered = (allowed: ExtConfigScope[]) => radios(html({ allowed })).map((r) => r.value);
    expect(offered(["user"])).toEqual(["user"]);
    expect(offered(["user", "project"])).toEqual(["user", "project"]);
    expect(offered(["project", "local"])).toEqual(["user", "local", "project"]);
    expect(offered([])).toEqual(["user"]);
  });
  test("a worktree's own local file is never offered, whatever it is handed", () => {
    const markup = html({ allowed: ["user", "local-worktree" as ExtConfigScope], value: "local-worktree" as ExtConfigScope });
    expect(radios(markup)).toEqual([{ value: "user", label: "All my projects", checked: true }]);
    expect(markup).not.toContain("local-worktree");
  });
  test("a picked scope is selected and explained; the caller's own explanation wins", () => {
    const markup = html({ value: "project" });
    expect(radios(markup).filter((r) => r.checked).map((r) => r.value)).toEqual(["project"]);
    expect(markup).toMatch(/<p[^>]*>Written to a file in this repository\./);
    expect(html({ value: "project", description: "Goes to .mcp.json" })).toMatch(/<p[^>]*>Goes to \.mcp\.json<\/p>/);
  });
  test("a pick that is no longer allowed shows, and submits, All my projects", () => {
    expect(radios(html({ value: "local", allowed: ["user"] }))).toEqual([{ value: "user", label: "All my projects", checked: true }]);
    expect(scopeChoice("local", ["user"])).toBe("user");
    expect(scopeChoice("local", ALL)).toBe("local");
    expect(scopeChoice(null, ALL)).toBe("user");
    expect(scopeChoice("local-worktree" as ExtConfigScope, ["user", "local-worktree" as ExtConfigScope])).toBe("user");
  });
  test("disabled turns every choice off, and the test ids follow the group's", () => {
    const markup = html({ disabled: true, testId: "where" });
    expect(markup.match(/<button[^>]*disabled=""/g)).toHaveLength(3);
    for (const s of ALL) expect(markup).toContain(`data-testid="where-${s}"`);
  });
});
