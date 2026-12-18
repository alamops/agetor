import { describe, expect, test } from "bun:test";
import { buildLinkCard, buildPermissionCard, buildPlanCard } from "../bun/claude-cards.ts";
import {
  CLAUDE_TRUST_CARD_TITLE,
  CLAUDE_TRUST_LABEL_DONT_TRUST,
  CLAUDE_TRUST_LABEL_TRUST,
  claudeLinkCardAddress,
  claudeLinkCardUrl,
  claudeTrustPromptText,
  classifyTmuxChoice,
  isClaudeLinkCard,
  isClaudePlanModal,
  isClaudeTrustCard,
  normalizeChoiceLabel,
  type TmuxChoiceClass,
  webLinkAddress,
} from "./tmux-choice-class.ts";

// Every row below was seen on Claude's terminal prompts (the retired terminal driver's screens); project names and paths are synthetic.
const ROWS: Array<{ prompt: string; label: string; want: TmuxChoiceClass }> = [
  // Permission prompts
  { prompt: "Do you want to proceed?", label: "Yes", want: "once" },
  { prompt: "Do you want to proceed?", label: "Yes, allow all", want: "always" },
  { prompt: "Do you want to make this edit?", label: "Yes, allow all edits during this session (shift+tab)", want: "always" },
  { prompt: "Do you want to proceed?", label: "Yes, and don't ask again for example MCP server – Fetch Records commands in /Users/me/.agetor/worktrees/demo", want: "always" },
  { prompt: "Do you want to proceed?", label: "Yes, allow always", want: "always" },
  { prompt: "Do you want to proceed?", label: "No", want: "reject" },
  { prompt: "Do you want to proceed?", label: "No, and tell Claude what to do differently (esc)", want: "reject" },
  // Trust and boot dialogs
  { prompt: "Do you trust the files in this folder?", label: "Yes, I trust this folder", want: "once" },
  { prompt: "Do you trust the files in this folder?", label: "No, exit", want: "reject" },
  { prompt: "Terms", label: "Yes, I accept", want: "once" },
  { prompt: "Terms", label: "No, go back", want: "reject" },
  // Browser tools: a persistent setting, so no phone answer
  { prompt: "Use your browser with Claude?", label: "Yes, use my browser", want: "unknown" },
  { prompt: "Use your browser with Claude?", label: "No, keep browser tools off", want: "reject" },
  // Model switch and misc dialogs: not code execution consent, and not on the exact list
  { prompt: "Switch model?", label: "Yes, switch to Opus 5", want: "unknown" },
  { prompt: "Switch effort?", label: "Yes, switch to low", want: "unknown" },
  { prompt: "Add?", label: "Yes, add it", want: "unknown" },
  { prompt: "Pick", label: "Cancel", want: "reject" },
  { prompt: "Pick", label: "Submit answers", want: "unknown" },
  { prompt: "Pick", label: "Chat about this", want: "unknown" },
  { prompt: "Pick", label: "Type something.", want: "unknown" },
  { prompt: "Pick", label: "Default (recommended)  Opus 5 with 1M context, best for complex work", want: "unknown" },
  { prompt: "Pick", label: "Fable                  Fable 5, most capable for your hardest and longest-running tasks", want: "unknown" },
  { prompt: "Login", label: "Claude account with subscription", want: "unknown" },
  { prompt: "Install", label: "Install", want: "unknown" },
];

describe("classifyTmuxChoice", () => {
  for (const r of ROWS) {
    test(`${r.want}: ${r.label.slice(0, 60)}`, () => {
      expect(classifyTmuxChoice(r.prompt, { key: "1", label: r.label })).toBe(r.want);
    });
  }

  test("the cursor glyph, the number prefix and the key hint are not part of the label", () => {
    expect(normalizeChoiceLabel("❯ 1. Yes")).toBe("Yes");
    expect(normalizeChoiceLabel("  2.  No,   exit ")).toBe("No, exit");
    expect(classifyTmuxChoice("p", { label: "❯ 1. Yes" })).toBe("once");
    expect(classifyTmuxChoice("p", { label: "3. No, and tell Claude what to do differently (esc)" })).toBe("reject");
  });

  test("fail closed: an extra word, a different wording or a different digit is unknown", () => {
    for (const label of [
      "Yes, please",
      "Yes, and run it",
      "Yes!",
      "yes",
      "Sure",
      "Yes, I trust this folder and its parents",
      "No thanks",
      "No, exit now",
      "Proceed",
      "",
      "1.",
      "Y",
    ]) {
      expect(classifyTmuxChoice("Do you want to proceed?", { label })).toBe("unknown");
    }
    // A key hint that is not a known one is not stripped, so the row is unknown.
    expect(classifyTmuxChoice("p", { label: "Yes (ctrl+x)" })).toBe("unknown");
  });

  test("any 'Yes' row that widens the grant is always, whatever else it says", () => {
    for (const label of [
      "Yes, and remember this choice",
      "Yes, from now on",
      "Yes, for this session",
      "Yes, every time",
      "Yes, don't ask again",
      "Yes, do not ask again for these",
      "Yes, allow all edits",
      "Yes, always allow Bash",
    ]) {
      expect(classifyTmuxChoice("p", { label })).toBe("always");
    }
  });
});

describe("the ExitPlanMode modal", () => {
  const modal = [
    "Ready to code?",
    "Here is Claude's plan: ↑ 17 more lines",
    "1. Yes, and use auto mode",
    "2. Yes, manually approve edits",
    "3. Tell Claude what to change",
  ].join("\n");

  test("its three rows map to plan-auto, plan-manual and plan-revise", () => {
    expect(isClaudePlanModal(modal)).toBe(true);
    expect(classifyTmuxChoice(modal, { key: "1", label: "Yes, and use auto mode" })).toBe("plan-auto");
    expect(classifyTmuxChoice(modal, { key: "2", label: "Yes, manually approve edits" })).toBe("plan-manual");
    expect(classifyTmuxChoice(modal, { key: "3", label: "Tell Claude what to change" })).toBe("plan-revise");
  });

  test("the same labels in another prompt are unknown", () => {
    const other = "Do you want to proceed?";
    expect(isClaudePlanModal(other)).toBe(false);
    for (const label of ["Yes, and use auto mode", "Yes, manually approve edits", "Tell Claude what to change"]) {
      expect(classifyTmuxChoice(other, { label })).toBe("unknown");
    }
  });

  test("an unlisted row of the modal is never once", () => {
    expect(classifyTmuxChoice(modal, { label: "Yes, clear context and auto-accept edits" })).toBe("unknown");
    expect(classifyTmuxChoice(modal, { label: "Yes, and don't ask again for plans" })).toBe("always");
    expect(classifyTmuxChoice(modal, { label: "Yes" })).toBe("unknown");
  });
});

describe("the Claude folder-trust card (7.3: the phone answers it with a signed decision)", () => {
  const card = claudeTrustPromptText(["/Users/me/projects/api", "/Users/me/projects/web"]);

  test("its text is recognised, one folder or several", () => {
    expect(card.startsWith(CLAUDE_TRUST_CARD_TITLE)).toBe(true);
    expect(isClaudeTrustCard(card)).toBe(true);
    expect(isClaudeTrustCard(claudeTrustPromptText(["/a"]))).toBe(true);
    expect(card).toContain("/Users/me/projects/web");
  });

  test("Trust is once and Don't trust is reject, with the number prefix a card shows", () => {
    expect(classifyTmuxChoice(card, { key: "1", label: CLAUDE_TRUST_LABEL_TRUST })).toBe("once");
    expect(classifyTmuxChoice(card, { key: "2", label: CLAUDE_TRUST_LABEL_DONT_TRUST })).toBe("reject");
    expect(classifyTmuxChoice(card, { label: "1. Trust" })).toBe("once");
    expect(classifyTmuxChoice(card, { label: "2. Don't trust" })).toBe("reject");
  });

  test("nothing else is accepted on the trust card: a wider or different row is unknown, even Yes", () => {
    for (const label of ["Yes", "Trust all", "Trust, always", "trust", "Trust this folder", "Don't trust, exit", "Don’t trust", "No"]) {
      expect(classifyTmuxChoice(card, { label })).toBe("unknown");
    }
    // An always-style row is still refused as unknown here, never `once`.
    expect(classifyTmuxChoice(card, { label: "Yes, and don't ask again" })).not.toBe("once");
  });

  test("the new labels are accepted ONLY on the trust card: every other prompt keeps them unknown", () => {
    const others = [
      "Do you want to proceed?",
      "Do you trust the files in this folder?",
      "Switch model?",
      "Ready to code?\n1. Yes, and use auto mode\n2. Yes, manually approve edits\n3. Tell Claude what to change",
      "",
      `Something before ${CLAUDE_TRUST_CARD_TITLE}\n  /a`,
      CLAUDE_TRUST_CARD_TITLE, // the title alone, with no line after it, is not the card
      // A card that only starts with the title (a form or a plan an agent wrote) is not the trust card either.
      `${CLAUDE_TRUST_CARD_TITLE}\nApprove this MCP request`,
      `${CLAUDE_TRUST_CARD_TITLE}\n  /a\nand then some words`,
      `${CLAUDE_TRUST_CARD_TITLE}\n  not/absolute`,
      `${CLAUDE_TRUST_CARD_TITLE}\n/a`,
      `${CLAUDE_TRUST_CARD_TITLE}\n  /a\n`,
    ];
    for (const prompt of others) {
      expect(isClaudeTrustCard(prompt)).toBe(false);
      expect(classifyTmuxChoice(prompt, { label: CLAUDE_TRUST_LABEL_TRUST })).toBe("unknown");
      expect(classifyTmuxChoice(prompt, { label: CLAUDE_TRUST_LABEL_DONT_TRUST })).toBe("unknown");
    }
  });

  test("a folder named like a plan row cannot turn the trust card into the plan modal", () => {
    const tricky = claudeTrustPromptText(["/x/Yes, and use auto mode", "/x/Yes, manually approve edits"]);
    expect(isClaudePlanModal(tricky)).toBe(true);
    expect(classifyTmuxChoice(tricky, { label: "Yes, and use auto mode" })).toBe("unknown");
    expect(classifyTmuxChoice(tricky, { label: CLAUDE_TRUST_LABEL_TRUST })).toBe("once");
  });

  test("the existing labels keep their classes outside the trust card (no change to the table)", () => {
    expect(classifyTmuxChoice("Do you want to proceed?", { label: "Yes" })).toBe("once");
    expect(classifyTmuxChoice("Do you want to proceed?", { label: "No" })).toBe("reject");
  });
});

describe("the MCP link card", () => {
  const url = "https://sign-in.example/start?state=abc";

  test("every card buildLinkCard writes with an http(s) address gives that address", () => {
    for (const payload of [
      { url },
      { serverName: "example", url },
      { title: "Sign in", message: "Two\nlines, and https://other.example/ in one of them", url },
      { serverName: "example", message: "Local", url: "http://127.0.0.1:8080/x" },
    ]) {
      const card = buildLinkCard(payload);
      expect(claudeLinkCardUrl(card)).toBe(payload.url);
      expect(isClaudeLinkCard(card)).toBe(true);
      // The phone still refuses both rows ("Answer on your Mac").
      for (const c of card.choices) expect(classifyTmuxChoice(card.paneText, c)).toBe("unknown");
    }
  });

  test("a link card whose address a browser should not open, or that has none", () => {
    for (const payload of [
      { serverName: "example", url: "javascript:alert(1)" },
      { serverName: "example", url: "file:///etc/hosts" },
      { serverName: "example", url: "https://" },
      { serverName: "example", url: "https://h.example/a b" },
      { serverName: "example", message: "No address" },
      { title: url },
    ]) expect(claudeLinkCardUrl(buildLinkCard(payload))).toBeNull();
  });

  test("no other card is one, even with an address as its last line", () => {
    const trust = { paneText: `${claudeTrustPromptText(["/a/b"])}\n${url}`, choices: [{ label: CLAUDE_TRUST_LABEL_TRUST }, { label: CLAUDE_TRUST_LABEL_DONT_TRUST }] };
    const plan = buildPlanCard({ input: { plan: "p" } });
    const permission = buildPermissionCard({ toolName: "WebFetch", input: { url } });
    expect(permission.paneText.endsWith(url)).toBe(true);
    const declined = { paneText: `Share this?\n${url}`, choices: [{ label: "Yes" }, { label: "Decline" }] };
    for (const card of [trust, declined, plan, { ...plan, paneText: `${plan.paneText}\n${url}` }, permission]) expect(isClaudeLinkCard(card)).toBe(false);
  });
});

describe("what a link card opens", () => {
  const link = (url: string, message?: string) => claudeLinkCardAddress(buildLinkCard({ serverName: "example", ...(message ? { message } : {}), url }));

  // The gate, row by row: what is opened, with the host shown, and what is refused, with its reason.
  const GATE: [string, { url: string; host: string } | "refused"][] = [
    ["https://sign-in.example/start?state=abc", { url: "https://sign-in.example/start?state=abc", host: "sign-in.example" }],
    ["http://127.0.0.1:8080/cb", { url: "http://127.0.0.1:8080/cb", host: "127.0.0.1:8080" }],
    ["HTTPS://Sign-In.Example/x", { url: "https://sign-in.example/x", host: "sign-in.example" }],
    // A host in another script is shown as the browser will reach it, in ASCII.
    ["https://bücher.example/login", { url: "https://xn--bcher-kva.example/login", host: "xn--bcher-kva.example" }],
    ["https://аccounts.example/", { url: "https://xn--ccounts-1fg.example/", host: "xn--ccounts-1fg.example" }],
    // The part before the `@` only makes one host look like another.
    ["https://accounts.example.com@other.example/", "refused"],
    ["https://user:secret@other.example/", "refused"],
    ["https://:secret@other.example/", "refused"],
    ["javascript:alert(1)", "refused"],
    ["file:///etc/hosts", "refused"],
    ["data:text/html,hi", "refused"],
    ["ftp://files.example/x", "refused"],
    ["https://", "refused"],
  ];

  test("an address is opened only as http(s), with no user name or password, and its host is said in ASCII", () => {
    for (const [raw, want] of GATE) {
      const got = link(raw);
      if (want === "refused") expect(got).toMatchObject({ refused: expect.any(String) });
      else expect(got).toEqual(want);
    }
  });

  test("a refusal says why and never repeats the address", () => {
    for (const raw of ["https://user:secret@other.example/", "javascript:alert(1)", "https://"]) {
      const got = webLinkAddress(raw);
      expect("refused" in got && got.refused.length > 0).toBe(true);
      expect(JSON.stringify(got)).not.toContain("secret");
      expect(JSON.stringify(got)).not.toContain("alert");
    }
  });

  test("the server's own words do not change the host: a message that names another one is not the address", () => {
    expect(link("https://evil.example/x", "Open https://accounts.example.com/ to continue")).toEqual({ url: "https://evil.example/x", host: "evil.example" });
  });

  test("a card with no address, or another card, is not a link card", () => {
    expect(claudeLinkCardAddress(buildLinkCard({ serverName: "example", message: "No address" }))).toBeNull();
    // A message that ends with a colon has no address after it: no refusal, and no link to open.
    for (const message of ["Continue:", "To go on, press Continue:", "Note:"]) {
      const card = buildLinkCard({ serverName: "example", message });
      expect(claudeLinkCardAddress(card)).toBeNull();
      expect(isClaudeLinkCard(card)).toBe(false);
    }
    // An address that is not a web one still says why it is not opened.
    expect(claudeLinkCardAddress(buildLinkCard({ serverName: "example", message: "Continue:", url: "mailto:a@b.example" }))).toMatchObject({ refused: expect.any(String) });
    expect(claudeLinkCardAddress(buildPermissionCard({ toolName: "WebFetch", input: { url: "https://x.example/" } }))).toBeNull();
  });
});
