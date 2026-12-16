import { expect, test } from "bun:test";
import { redactSecrets } from "./redact-secrets.ts";

// Ported from claude-prompt-screens.test.ts ("matchPasteCodeScreen + redactPaneSecrets"): the cases that call the
// redactor itself. The matcher cases of that suite read a terminal screen and went with the terminal driver.

test("redactSecrets masks the remainder of the line and nothing else", () => {
  expect(redactSecrets("Paste code here if prompted > abc123")).toBe("Paste code here if prompted > ••••");
  const untouched = "line one\n  Paste code here if prompted > \nthe end\n";
  expect(redactSecrets(untouched)).toBe(untouched);
  const multi = "a\nPaste code here if prompted > secret-1\n\nb\nPaste code here if prompted >secret-2\n\nc";
  expect(redactSecrets(multi)).toBe("a\nPaste code here if prompted > ••••\n\nb\nPaste code here if prompted > ••••\n\nc");
  expect(redactSecrets("nothing to mask here")).toBe("nothing to mask here");
});

test("a code typed in a card's text never survives, and the text around it does", () => {
  const typed = [
    " Browser didn't open? Use the url below to sign in",
    "",
    " https://claude.ai/oauth/authorize?code=true&client_id=00000000-0000-0000-0000-000000000000",
    "",
    " Paste code here if prompted > abc123-synthetic-code#xyz",
  ].join("\n");
  const out = redactSecrets(typed);
  expect(out).not.toContain("abc123");
  expect(out).toContain("Paste code here if prompted > ••••");
  expect(out).toContain("Browser didn't open?");
});

test("a code wrapped onto the lines below the prompt is masked too", () => {
  const wrapped = [
    " Paste code here if prompted > wrapped-secret-part-one-abcdefghijklmnop",
    "qrstuvwxyz-wrapped-secret-part-two#state-value",
    "",
    " Esc to cancel",
  ].join("\n");
  const out = redactSecrets(wrapped);
  expect(out).not.toContain("wrapped-secret");
  expect(out).not.toContain("state-value");
  expect(out).toContain("Paste code here if prompted > ••••");
  expect(out).toContain("Esc to cancel");
});

test("a code that starts on the row under a bare marker is masked, prose under an empty prompt is not", () => {
  const code = `${"a".repeat(80)}${"b".repeat(80)}#state-value`;
  const text = ` Welcome\n Paste code here if prompted >\n${code.slice(0, 80)}\n${code.slice(80)}\n\n Esc to cancel`;
  const out = redactSecrets(text);
  expect(out).not.toContain("aaaa");
  expect(out).not.toContain("bbbb");
  expect(out).not.toContain("state-value");
  expect(out).toContain("Paste code here if prompted > ••••");
  expect(out).toContain("Esc to cancel");
  expect(redactSecrets(out)).toBe(out);
});

test("a code with characters outside the usual alphabet is masked from the row under a bare marker", () => {
  const text = " Paste code here if prompted >\nab!cd&ef?gh:ij*kl@mn$op^q(r)s[t]u{v}w|x<y>z\n\nthe end\n";
  const out = redactSecrets(text);
  expect(out).not.toContain("ab!cd");
  expect(out).toContain("Paste code here if prompted > ••••");
  expect(out).toContain("the end");
});

test("redaction is idempotent", () => {
  const once = redactSecrets("Paste code here if prompted > abc");
  expect(redactSecrets(once)).toBe(once);
});
