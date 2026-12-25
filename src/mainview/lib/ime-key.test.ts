import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isImeKey } from "./ime-key.ts";

describe("isImeKey (R7-S4)", () => {
  test("Chromium: isComposing; WebKit: keyCode 229 with isComposing false; a React event: nativeEvent", () => {
    expect(isImeKey({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeKey({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeKey({ keyCode: 13, nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeKey({ keyCode: 13, nativeEvent: { keyCode: 229 } })).toBe(true);
  });

  test("an ordinary Enter is not an input method's", () => {
    expect(isImeKey({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeKey({ keyCode: 13, nativeEvent: { isComposing: false } })).toBe(false);
    expect(isImeKey({})).toBe(false);
  });
});

/**
 * The class, not the instance: every handler under `src/mainview` that does something on Enter asks `isImeKey` first, or is on this
 * list with the reason it is not a text field's Enter. A new Enter handler fails here until it does one or the other.
 */
const NOT_A_TEXT_FIELD: Record<string, string> = {
  "components/kanban/TaskCard.tsx": "a task card's Enter opens it; a card is not a text target",
  "lib/board-keyboard.ts": "a board card's Enter opens it; a card is not a text target",
  "lib/browser-input.ts": "a key on its way to a page; PageView, which reads the field, asks isImeKey first",
  "lib/submit-shortcut.ts": "the Cmd/Ctrl+Enter chord of a launch form, never typed by an input method",
  "components/pipelines/PipelineEditor.tsx": "a canvas node",
  "components/pipelines/PipelineRunView.tsx": "a canvas node",
  "components/kanban/MdImage.tsx": "an image link",
  "components/ui/tooltip.tsx": "the trigger of a tooltip",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

describe("every Enter handler that acts guards the input method's Enter (R7-S4)", () => {
  const root = path.resolve(import.meta.dir, "..");
  const files = walk(root).filter((f) => !f.includes(`${path.sep}lib${path.sep}dictation${path.sep}`));

  test("the scan sees the handlers it is meant to guard", () => {
    const hits = files.filter((f) => /key\s*[!=]==\s*"Enter"/.test(readFileSync(f, "utf8")));
    expect(hits.length).toBeGreaterThanOrEqual(12);
  });

  test("each is guarded or on the list", () => {
    const unguarded: string[] = [];
    for (const f of files) {
      const rel = path.relative(root, f).split(path.sep).join("/");
      if (rel in NOT_A_TEXT_FIELD) continue;
      const lines = readFileSync(f, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (!/key\s*[!=]==\s*"Enter"/.test(line)) return;
        const near = lines.slice(Math.max(0, i - 3), i + 4).join("\n");
        if (!/isImeKey\(/.test(near)) unguarded.push(`${rel}:${i + 1}`);
      });
    }
    expect(unguarded).toEqual([]);
  });
});
