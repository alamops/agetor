// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ENTER_HINT_FOOTER_RE,
  HELD_FOOTER_RE,
  OAUTH_CODE_MAX_LEN,
  matchAddDirAutoTrust,
  matchEnterOnlyScreen,
  matchPasteCodeScreen,
  matchThemePicker,
  parseAddDirDialog,
  redactPaneSecrets,
  validateOAuthCode,
} from "./claude-prompt-screens.ts";

const FIXTURE_DIR = join(import.meta.dir, "fixtures", "claude-prompts", "2.1.326");

/** A captured pane, minus the `# claude <version> · live|binary` provenance line. */
function pane(name: string): string {
  const text = readFileSync(join(FIXTURE_DIR, `${name}.txt`), "utf8");
  const [first, ...rest] = text.split("\n");
  if (!/^# claude 2\.1\.326 · (live|binary)/.test(first ?? "")) {
    throw new Error(`${name}: missing version/provenance header`);
  }
  return rest.join("\n");
}

const WT = "/Users/me/.agetor/worktrees/4c34cf8f-a6fd-4f75-865c-92d7dbafa101";
const REPO_E = `${WT}/repo-e`;
const REPO_F = `${WT}/repo-f`;
const DIRS = [
  { name: "repo-e", paths: [REPO_E] },
  { name: "repo-f", paths: [REPO_F] },
];

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseAddDirDialog", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("startup dialog, armed: title, path, labels, cursor on No", () => {
    const d = parseAddDirDialog(pane("add-dir-startup-armed"))!;
    expect(d.variant).toBe("startup");
    expect(d.title).toBe("Adding a new directory:");
    expect(d.path).toBe(REPO_E);
    expect(d.labels).toEqual(["No, exit", "Yes, add it"]);
    expect(d.cursorIndex).toBe(0);
    expect(d.yesIndex).toBe(1);
    expect(d.footer).toBe("armed");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cursor on Yes is read as 1, and the identity ignores the cursor", () => {
    const a = parseAddDirDialog(pane("add-dir-startup-armed"))!;
    const b = parseAddDirDialog(pane("add-dir-startup-cursor-yes"))!;
    expect(b.cursorIndex).toBe(1);
    expect(b.identity).toBe(a.identity);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("held footer is read as held with the cursor still readable", () => {
    const d = parseAddDirDialog(pane("add-dir-startup-held"))!;
    expect(d.footer).toBe("held");
    expect(d.cursorIndex).toBe(0);
    expect(d.path).toBe(REPO_E);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cut-off dialog: title scrolled off, a ~450-char path reassembled from a six-row Adding: trailer", () => {
    const raw = pane("add-dir-startup-cutoff");
    const trailerAt = raw.split("\n").findIndex((l) => l.startsWith(" Adding:"));
    const trailerRows = raw.split("\n").slice(trailerAt).filter((l) => l.trim().length > 0);
    expect(trailerRows.length).toBe(6);
    const d = parseAddDirDialog(raw)!;
    expect(d.footer).toBe("cutoff");
    expect(d.title).toBeNull();
    const expected = `/Users/me/.agetor/worktrees/long/ws/${"d".repeat(404)}/repo-long`;
    expect(expected.length).toBe(450);
    expect(d.path).toBe(expected);
    expect(d.cursorIndex).toBe(0);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("mid-session variants are parsed as their own variant", () => {
    expect(parseAddDirDialog(pane("add-dir-later"))!.variant).toBe("later");
    expect(parseAddDirDialog(pane("cd-move"))!.variant).toBe("move");
    expect(parseAddDirDialog(pane("add-dir-apply"))!.variant).toBe("apply");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("two repositories give two identities", () => {
    const a = parseAddDirDialog(pane("add-dir-startup-armed"))!;
    const b = parseAddDirDialog(pane("add-dir-startup-armed-repo-f"))!;
    expect(a.identity).not.toBe(b.identity);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a transcript quoting the dialog above an idle composer is not a dialog", () => {
    expect(parseAddDirDialog(pane("add-dir-quoted-in-transcript"))).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a title that disagrees with the labels is refused", () => {
    const swapped = pane("add-dir-startup-armed").replace("Adding a new directory:", "Moving to a new directory:");
    expect(parseAddDirDialog(swapped)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a footer with text other than a trailer below it is refused", () => {
    expect(parseAddDirDialog(`${pane("add-dir-startup-armed")}\nsome other output\n`)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("no cursor row is readable → cursorIndex null (never guessed)", () => {
    const noCursor = pane("add-dir-startup-armed").replace(" ❯ No, exit", "   No, exit");
    const d = parseAddDirDialog(noCursor)!;
    expect(d.cursorIndex).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("matchAddDirAutoTrust", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("startup fixture + listed path → accept index 1, cursor 0, armed", () => {
    const m = matchAddDirAutoTrust(pane("add-dir-startup-armed"), DIRS)!;
    expect(m.name).toBe("repo-e");
    expect(m.acceptIndex).toBe(1);
    expect(m.cursorIndex).toBe(0);
    expect(m.footer).toBe("armed");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("held and cut-off footers still match (the drive handles them)", () => {
    expect(matchAddDirAutoTrust(pane("add-dir-startup-held"), DIRS)!.footer).toBe("held");
    const long = parseAddDirDialog(pane("add-dir-startup-cutoff"))!.path!;
    const m = matchAddDirAutoTrust(pane("add-dir-startup-cutoff"), [{ name: "repo-long", paths: [long] }])!;
    expect(m.footer).toBe("cutoff");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the 'make the window taller' lock is never auto-confirmed (claude refuses every confirm there)", () => {
    const locked = pane("add-dir-startup-cutoff").replace(
      " Enter to confirm · Esc to cancel",
      " Esc to cancel · To add it, first make the window taller",
    );
    const d = parseAddDirDialog(locked)!;
    expect(d.footer).toBe("locked");
    expect(d.trailer).toBe(true);
    expect(matchAddDirAutoTrust(locked, [{ name: "repo-long", paths: [d.path!] }])).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a held dialog with an Adding: trailer stays held, and is still auto-confirmable", () => {
    const held = pane("add-dir-startup-cutoff").replace(
      " Enter to confirm · Esc to cancel",
      " Esc to exit · To add it, press ↓ to Yes, then Enter",
    );
    const d = parseAddDirDialog(held)!;
    expect(d.footer).toBe("held");
    expect(d.trailer).toBe(true);
    expect(d.title).toBeNull();
    expect(matchAddDirAutoTrust(held, [{ name: "repo-long", paths: [d.path!] }])!.footer).toBe("held");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the path must be one agetor passed", () => {
    expect(matchAddDirAutoTrust(pane("add-dir-startup-armed"), [{ name: "other", paths: ["/Users/me/other"] }])).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an empty list (setting off) never matches", () => {
    expect(matchAddDirAutoTrust(pane("add-dir-startup-armed"), [])).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a prefix of the path is not equality", () => {
    expect(matchAddDirAutoTrust(pane("add-dir-startup-armed"), [{ name: "x", paths: [`${REPO_E}/sub`] }])).toBeNull();
    expect(matchAddDirAutoTrust(pane("add-dir-startup-armed"), [{ name: "x", paths: [WT] }])).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a wrapped path is read whole: its first rows never stand in for a shorter trusted path", () => {
    // A path that wraps over eight 40-column rows, under the title as claude draws it.
    const long = `${WT}/` + "d".repeat(260) + "/repo-long";
    const rows = long.match(/.{1,40}/g)!;
    expect(rows.length).toBeGreaterThan(6);
    const armed = pane("add-dir-startup-armed").replace(` ${REPO_E}\n`, rows.map((r) => ` ${r}\n`).join(""));
    // The old six-row cap rejoined only the first six rows: a trusted path equal
    // to them must not match the longer directory on screen.
    const prefix = rows.slice(0, 6).join("");
    expect(matchAddDirAutoTrust(armed, [{ name: "x", paths: [prefix] }])).toBeNull();
    expect(matchAddDirAutoTrust(armed, [{ name: "repo-long", paths: [long] }])?.name).toBe("repo-long");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a path that runs into the choice rows (no end in sight) is unknown, never a prefix", () => {
    const lines = [" Adding a new directory:", ` ${REPO_E}`, " ❯ No, exit", "   Yes, add it", " Enter to confirm · Esc to cancel"];
    expect(parseAddDirDialog(lines.join("\n"))?.path).toBeNull();
    expect(matchAddDirAutoTrust(lines.join("\n"), DIRS)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a realpath spelling in paths[] matches", () => {
    const m = matchAddDirAutoTrust(pane("add-dir-startup-armed"), [{ name: "repo-e", paths: ["/elsewhere/repo-e", REPO_E] }]);
    expect(m?.name).toBe("repo-e");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("later / move / apply variants are never auto-trusted", () => {
    for (const f of ["add-dir-later", "cd-move", "add-dir-apply"]) {
      expect(matchAddDirAutoTrust(pane(f), DIRS)).toBeNull();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the transcript-quoted dialog is never auto-trusted", () => {
    expect(matchAddDirAutoTrust(pane("add-dir-quoted-in-transcript"), DIRS)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("different repositories → different fingerprints", () => {
    const a = matchAddDirAutoTrust(pane("add-dir-startup-armed"), DIRS)!;
    const b = matchAddDirAutoTrust(pane("add-dir-startup-armed-repo-f"), DIRS)!;
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the fingerprint tracks the cursor (a landed Down changes it)", () => {
    const a = matchAddDirAutoTrust(pane("add-dir-startup-armed"), DIRS)!;
    const b = matchAddDirAutoTrust(pane("add-dir-startup-cursor-yes"), DIRS)!;
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("matchEnterOnlyScreen", () => {
  if (!AGETOR_WINDOWS_SKIP) test.each(["login-successful", "security-notes", "press-enter-retry"])("%s is an enter-only screen", (name) => {
    const m = matchEnterOnlyScreen(pane(name));
    expect(m).not.toBeNull();
    expect(m!.paneText).toMatch(/Press Enter to (continue|retry)/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a press-Enter line quoted above an idle composer is not one", () => {
    expect(matchEnterOnlyScreen(pane("chrome-press-enter-quoted-above-composer"))).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a press-Enter line above choice rows is not one", () => {
    const withRows = `${pane("login-successful")}\n ❯ 1. Yes\n   2. No\n`;
    expect(matchEnterOnlyScreen(withRows)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a select with a cursor row is not one even with the words on screen", () => {
    expect(matchEnterOnlyScreen(" Press Enter to continue…\n ❯ No, exit\n   Yes, add it\n Enter to confirm · Esc to cancel\n")).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the fingerprint is stable and changes with the text", () => {
    const a = matchEnterOnlyScreen(pane("login-successful"))!;
    expect(matchEnterOnlyScreen(pane("login-successful"))!.fingerprint).toBe(a.fingerprint);
    expect(matchEnterOnlyScreen(pane("press-enter-retry"))!.fingerprint).not.toBe(a.fingerprint);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("matchPasteCodeScreen + redactPaneSecrets", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("matches the paste-code prompt, with and without a typed code", () => {
    expect(matchPasteCodeScreen(pane("paste-code"))).not.toBeNull();
    expect(matchPasteCodeScreen(pane("paste-code-typed"))).not.toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a code typed in the terminal never reaches the pane text", () => {
    const m = matchPasteCodeScreen(pane("paste-code-typed"))!;
    expect(m.paneText).not.toContain("abc123");
    expect(m.paneText).toContain("Paste code here if prompted > ••••");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("filled says whether the field already has text: typed after the marker, or wrapped under a bare one", () => {
    expect(matchPasteCodeScreen(pane("paste-code"))!.filled).toBe(false);
    expect(matchPasteCodeScreen(pane("paste-code-typed"))!.filled).toBe(true);
    const bare = pane("paste-code").replace(/Paste code here if prompted >\s*$/m, "Paste code here if prompted >\nabcdefghijklmnop");
    expect(matchPasteCodeScreen(bare)!.filled).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("typing a code does not change the fingerprint", () => {
    expect(matchPasteCodeScreen(pane("paste-code"))!.fingerprint).toBe(matchPasteCodeScreen(pane("paste-code-typed"))!.fingerprint);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("redactPaneSecrets masks the remainder of the line and nothing else", () => {
    expect(redactPaneSecrets("Paste code here if prompted > abc123")).toBe("Paste code here if prompted > ••••");
    const untouched = "line one\n  Paste code here if prompted > \nthe end\n";
    expect(redactPaneSecrets(untouched)).toBe(untouched);
    const multi = "a\nPaste code here if prompted > secret-1\n\nb\nPaste code here if prompted >secret-2\n\nc";
    expect(redactPaneSecrets(multi)).toBe("a\nPaste code here if prompted > ••••\n\nb\nPaste code here if prompted > ••••\n\nc");
    expect(redactPaneSecrets("nothing to mask here")).toBe("nothing to mask here");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a code wrapped onto the lines below the prompt is masked too, and the fingerprint is unchanged", () => {
    const wrapped = [
      " Paste code here if prompted > wrapped-secret-part-one-abcdefghijklmnop",
      "qrstuvwxyz-wrapped-secret-part-two#state-value",
      "",
      " ❯ ",
    ].join("\n").replace(" ❯ ", " Esc to cancel");
    const out = redactPaneSecrets(wrapped);
    expect(out).not.toContain("wrapped-secret");
    expect(out).not.toContain("state-value");
    expect(out).toContain("Paste code here if prompted > ••••");
    expect(out).toContain("Esc to cancel");
    const base = matchPasteCodeScreen(" Welcome\n Paste code here if prompted >\n Esc to cancel\n")!;
    const typed = matchPasteCodeScreen(" Welcome\n Paste code here if prompted > wrapped-secret-part-one-abcdefghijklmnop\nqrstuvwxyz-wrapped-secret-part-two#state-value\n Esc to cancel\n")!;
    expect(typed.paneText).not.toContain("wrapped-secret");
    expect(typed.paneText).not.toContain("state-value");
    expect(typed.fingerprint).toBe(base.fingerprint);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the fingerprint is stable on a full login screen when a wrapped code adds lines below the prompt", () => {
    const head = Array.from({ length: 14 }, (_, i) => ` Login screen line ${i + 1}`).join("\n");
    const base = matchPasteCodeScreen(`${head}\n Paste code here if prompted >\n Esc to cancel\n`)!;
    const typed = matchPasteCodeScreen(
      `${head}\n Paste code here if prompted > wrapped-secret-part-one-abcdefghijklmnop\nqrstuvwxyz-wrapped-secret-part-two\nmore-wrapped-secret-part-three#state-value\n Esc to cancel\n`,
    )!;
    expect(typed.fingerprint).toBe(base.fingerprint);
    expect(typed.paneText).not.toContain("wrapped-secret");
    expect(typed.paneText).not.toContain("state-value");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a code that starts on the row under a bare marker is masked, prose under an empty prompt is not", () => {
    const code = `${"a".repeat(80)}${"b".repeat(80)}#state-value`;
    const pane = ` Welcome\n Paste code here if prompted >\n${code.slice(0, 80)}\n${code.slice(80)}\n\n Esc to cancel`;
    const out = redactPaneSecrets(pane);
    expect(out).not.toContain("aaaa");
    expect(out).not.toContain("bbbb");
    expect(out).not.toContain("state-value");
    expect(out).toContain("Paste code here if prompted > ••••");
    expect(out).toContain("Esc to cancel");
    expect(redactPaneSecrets(out)).toBe(out);
    const m = matchPasteCodeScreen(pane)!;
    expect(m.paneText).not.toContain("aaaa");
    expect(m.fingerprint).toBe(matchPasteCodeScreen(" Welcome\n Paste code here if prompted >\n\n Esc to cancel")!.fingerprint);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a code with characters outside the usual alphabet is masked from the row under a bare marker", () => {
    const pane = " Paste code here if prompted >\nab!cd&ef?gh:ij*kl@mn$op^q(r)s[t]u{v}w|x<y>z\n\nthe end\n";
    const out = redactPaneSecrets(pane);
    expect(out).not.toContain("ab!cd");
    expect(out).toContain("Paste code here if prompted > ••••");
    expect(out).toContain("the end");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a full-length code wrapped past six rows still matches, with the same fingerprint", () => {
    const code = "c".repeat(500) + "#xyz";
    const rows = [` Paste code here if prompted > ${code.slice(0, 49)}`];
    for (let i = 49; i < code.length; i += 80) rows.push(code.slice(i, i + 80));
    expect(rows.length).toBeGreaterThan(6);
    const typed = matchPasteCodeScreen(` Welcome\n${rows.join("\n")}\n Esc to cancel\n`);
    expect(typed).not.toBeNull();
    expect(typed!.paneText).not.toContain("cccc");
    expect(typed!.fingerprint).toBe(matchPasteCodeScreen(" Welcome\n Paste code here if prompted >\n Esc to cancel\n")!.fingerprint);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an old prompt with unrelated output under it is not a paste-code screen", () => {
    const below = Array.from({ length: 6 }, (_, i) => ` some later output line ${i + 1}`).join("\n");
    expect(matchPasteCodeScreen(` Paste code here if prompted >\n${below}\n`)).toBeNull();
    const tokens = Array.from({ length: 20 }, () => "x".repeat(40)).join("\n");
    expect(matchPasteCodeScreen(` Paste code here if prompted > abc\n${tokens}\n${below}\n`)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("redaction is idempotent", () => {
    const once = redactPaneSecrets("Paste code here if prompted > abc");
    expect(redactPaneSecrets(once)).toBe(once);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a pane with a cursor row is not a paste-code screen", () => {
    expect(matchPasteCodeScreen(" Paste code here if prompted > \n ❯ 1. Yes\n   2. No\n")).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("matchThemePicker", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the logged-out first screen: rows, cursor, the saved ✔ is not the cursor", () => {
    const m = matchThemePicker(pane("theme-picker"))!;
    expect(m.choices.map((c) => c.label)).toEqual(["Auto (match terminal)", "Dark mode", "Light mode"]);
    expect(m.cursorIndex).toBe(0);
    expect(m.choices[0]!.key).toBe("1");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("other screens are not a theme picker", () => {
    expect(matchThemePicker(pane("login-method"))).toBeNull();
    expect(matchThemePicker(pane("add-dir-startup-armed"))).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the cursor moving changes the fingerprint", () => {
    const moved = pane("theme-picker").replace(" ❯ ✔ Auto (match terminal)", "   ✔ Auto (match terminal)").replace("     Dark mode", " ❯   Dark mode");
    const a = matchThemePicker(pane("theme-picker"))!;
    const b = matchThemePicker(moved)!;
    expect(b.cursorIndex).toBe(1);
    expect(b.fingerprint).not.toBe(a.fingerprint);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("footer vocabulary", () => {
  const MODAL_VERBS = ["confirm", "select", "continue", "continue anyway", "save", "choose", "apply", "add", "answer", "connect", "create"];
  if (!AGETOR_WINDOWS_SKIP) test.each(MODAL_VERBS)("modal verb %s is an Enter-hint footer", (verb) => {
    expect(ENTER_HINT_FOOTER_RE.test(` Enter to ${verb} · Esc to cancel`)).toBe(true);
    expect(ENTER_HINT_FOOTER_RE.test(` enter to ${verb}`)).toBe(true);
  });

  const CHROME = [
    "1 background session · enter to return · space to reply",
    "Enter to view",
    "Enter to open",
    "Enter to show all",
    "Enter to send",
    "Enter to review & send",
    "Enter to resume",
    "Enter to mark done",
    "Enter to copy link",
  ];
  if (!AGETOR_WINDOWS_SKIP) test.each(CHROME)("chrome hint %s is not a modal footer", (hint) => {
    expect(ENTER_HINT_FOOTER_RE.test(hint)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the chrome fixture is not a footer match", () => {
    expect(ENTER_HINT_FOOTER_RE.test(pane("chrome-background-sessions-bar"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("HELD_FOOTER_RE matches the held and window-too-short footers only", () => {
    expect(HELD_FOOTER_RE.test("Esc to exit · To add it, press ↓ to Yes, then Enter")).toBe(true);
    expect(HELD_FOOTER_RE.test("Esc to cancel · To add it, first make the window taller")).toBe(true);
    expect(HELD_FOOTER_RE.test("Enter to confirm · Esc to cancel")).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("validateOAuthCode", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("accepts a normal code and trims surrounding spaces", () => {
    expect(validateOAuthCode("  abc123#xyz  ")).toEqual({ ok: true, code: "abc123#xyz" });
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("512 chars ok, 513 too long", () => {
    expect(validateOAuthCode("a".repeat(OAUTH_CODE_MAX_LEN)).ok).toBe(true);
    expect(validateOAuthCode("a".repeat(OAUTH_CODE_MAX_LEN + 1)).ok).toBe(false);
    const r = validateOAuthCode("a".repeat(OAUTH_CODE_MAX_LEN + 1));
    expect(!r.ok && r.error).toBe("too-long");
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("newlines are multi-line", () => {
    for (const v of ["a\nb", "a\rb", "a\r\nb", "\n"]) {
      const r = validateOAuthCode(v);
      expect(!r.ok && r.error).toBe("multi-line");
    }
  });
  if (!AGETOR_WINDOWS_SKIP) test.each(["a\tb", "a\u001bb", "a\u007fb", "a\u0085b", "a\u009fb", "a\u0000b"])("control character %j is refused", (v) => {
    const r = validateOAuthCode(v);
    expect(!r.ok && r.error).toBe("control-char");
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("non-strings and whitespace-only", () => {
    for (const v of [undefined, null, 5, {}, ["a"]]) {
      const r = validateOAuthCode(v);
      expect(!r.ok && r.error).toBe("not-a-string");
    }
    for (const v of ["", "   "]) {
      const r = validateOAuthCode(v);
      expect(!r.ok && r.error).toBe("empty");
    }
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("the result never carries the submitted value on failure", () => {
    const secret = "super-secret-code\n";
    const r = validateOAuthCode(secret);
    expect(JSON.stringify(r)).not.toContain("super-secret-code");
  });
});
