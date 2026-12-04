// A `//` or `/* */` line placed among JSX children is not a comment: React
// renders it as text. That happened once when a prop's JS expression (where a
// `//` comment is fine) was wrapped in a fragment, and a code comment showed
// up beside the chat's Send button. Comments among JSX children must be
// `{/* … */}`.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsxFiles(p));
    else if (p.endsWith(".tsx") && !p.endsWith(".test.tsx")) out.push(p);
  }
  return out;
}

test("no webview component renders a code comment as JSX text", () => {
  const root = path.join(import.meta.dir);
  const hits: string[] = [];
  for (const file of tsxFiles(root)) {
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (n: ts.Node) => {
      if (n.kind === ts.SyntaxKind.JsxText && /(^|\n)\s*\/\/|\/\*/.test(n.getText())) {
        const { line } = sf.getLineAndCharacterOfPosition(n.getStart());
        hits.push(`${path.relative(root, file)}:${line + 1}: ${n.getText().trim().slice(0, 80)}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  expect(hits).toEqual([]);
});
