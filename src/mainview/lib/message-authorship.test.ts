// Which app surfaces tell the core "the person typed this" (docs/architecture/agent-host.md, "Who typed a message").
// Claude gets such text as the person's own words, so a surface that sends text the app composed (Commit & push, Resolve
// conflicts, quoted diff lines, saved drafts, an issue) must not say it. Adding a place to this list is a decision.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..");

/** Every `typed` / `promptTyped` a file puts in an object, with the value it gives it (`promptTyped` alone: shorthand). Type declarations are left out. */
function claims(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "");
  return [...code.matchAll(/[{,]\s*(promptTyped|typed)\b\s*(?::\s*([^,}\n;]+)|(?=[,}]))/g)]
    .map((m) => (m[2] === undefined ? m[1]! : `${m[1]}: ${m[2].trim()}`))
    .filter((c) => !/: boolean$/.test(c));
}

test("the scan sees every way to write the claim", () => {
  expect(claims("f({ typed: true })")).toEqual(["typed: true"]);
  expect(claims("f({ a, promptTyped: !x.current, b })")).toEqual(["promptTyped: !x.current"]);
  expect(claims("f({ a,\n  typed })")).toEqual(["typed"]);
  expect(claims("type T = { typed?: boolean; promptTyped: boolean }; // { typed: true }")).toEqual([]);
});

test("only the message box, New Task and the task editor say text was typed, and the first two only when none of it was inserted", () => {
  const found: Record<string, string[]> = {};
  for (const rel of readdirSync(ROOT, { recursive: true }) as string[]) {
    if (!/\.tsx?$/.test(rel) || /\.test\.tsx?$/.test(rel)) continue;
    const file = rel.split(path.sep).join("/");
    if (file === "lib/api.ts") continue; // the client itself, which only passes it on
    const hits = claims(readFileSync(path.join(ROOT, rel), "utf8"));
    if (hits.length) found[file] = hits;
  }
  expect(found).toEqual({
    "components/kanban/EditTaskDialog.tsx": ["promptTyped: true"], // a plain field: nothing can be inserted into it
    "components/kanban/NewTaskForm.tsx": ["promptTyped: !insertedTextRef.current"],
    "components/kanban/RunPanel.tsx": ["typed: !insertedTextRef.current && sendReplies.length === 0"], // a reply carries the agent's words
  });
});
