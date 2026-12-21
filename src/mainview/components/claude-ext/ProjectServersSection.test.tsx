import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CONVERSATION_COST_NOTE } from "../../lib/claude-ext-view.ts";
import { NO_ENTRY, ProjectServersSection, approvalConfirm, approvalWhen, costsConversation, entryText } from "./ProjectServersSection.tsx";
import { context, pendingRow } from "./servers-test-host.ts";

const at = (answeredBy: "live" | "child", turnOpen: boolean, hasConversation: boolean) => ({ answeredBy, turnOpen, hasConversation });
const live = pendingRow("docs");
const later = pendingRow("docs", { liveConnect: false });

describe("when an approval starts the server, and what it costs", () => {
  // No session beats everything, then what cannot connect live, then the open turn.
  const rows: [string, typeof live, ReturnType<typeof at>, string, boolean][] = [
    ["nobody runs", live, at("child", false, true), "with the task’s next session", false],
    ["nobody runs, not live", later, at("child", false, false), "with the task’s next session", false],
    ["cannot connect live", later, at("live", true, true), "after “Restart session”", false],
    ["a turn runs", live, at("live", true, true), "when this turn ends", true],
    ["the first turn runs", live, at("live", true, false), "when this turn ends", true],
    ["idle with a conversation", live, at("live", false, true), "at once", true],
    ["idle and new", live, at("live", false, false), "at once", false],
  ];
  for (const [what, row, ctx, text, costs] of rows) {
    test(what, () => {
      expect(approvalWhen(row, ctx)).toContain(text);
      expect(approvalConfirm(row, ctx)?.cost ?? null).toBe(costs ? CONVERSATION_COST_NOTE : null);
      // The entry is on screen, so only the price is a reason to ask.
      expect(approvalConfirm(row, ctx) === null).toBe(!costs);
    });
  }
  test("a rejected one has its entry nowhere on screen, so it is always asked about", () => {
    const rejected = pendingRow("docs", { state: "rejected" });
    expect(rejected.project?.entry).toBeDefined();
    expect(approvalConfirm(rejected, at("live", false, false))).toMatchObject({ title: "Approve “docs”?", cost: null });
  });
  test("a helper session has no conversation to pay for", () => {
    expect(costsConversation(at("child", true, true))).toBe(false);
  });
});

describe("entryText", () => {
  test("keeps the whole entry, unknown keys included, and lays it out", () => {
    const entry = { command: "node", headersHelper: "./x.sh", env: { A: "1" } };
    expect(JSON.parse(entryText(entry))).toEqual(entry);
    expect(entryText(entry).split("\n").length).toBeGreaterThan(3);
  });
  test("takes anything a file can hold", () => {
    expect([entryText(null), entryText(undefined), entryText(3)]).toEqual(["null", "null", "3"]);
  });
});

describe("the section", () => {
  const html = (rows: ReturnType<typeof pendingRow>[], over: Parameters<typeof context>[0] = {}, holdOff = false) =>
    renderToStaticMarkup(
      <ProjectServersSection context={context(over)} holdOff={holdOff} rows={rows} isBusy={() => false} onApprove={() => {}} onReject={() => {}} renderRow={(r, decision) => <li key={r.name}>{decision}</li>} />,
    );
  test("is absent when the repository has no server and nothing is to say", () => {
    expect(html([])).toBe("");
    expect(html([], { project: "untrusted" })).toContain("Trust this folder first");
  });
  const NOT_YET = "not started before you approve it";
  test("what the card says about a server fits whether it runs", () => {
    expect(html([pendingRow("docs")])).toContain(NOT_YET);
    for (const state of ["new", "changed"] as const) {
      const violated = html([pendingRow("docs", { state }, { status: "connected", violation: true })]);
      expect(violated).toContain("Claude started it although Agetor held it back.");
      expect(violated).not.toContain(NOT_YET);
      const off = html([pendingRow("docs", { state })], {}, true);
      expect(off).toContain("It starts without your approval");
      expect(off).not.toContain(NOT_YET);
    }
    expect(html([pendingRow("docs", {}, { status: "connected" })])).toContain("It runs already, although you have not approved it.");
  });
  test("a server that does not run is never said to run or to keep running", () => {
    for (const status of ["failed", "needs-auth"] as const) {
      const changed = html([pendingRow("docs", { state: "changed" }, { status })]);
      expect(changed).toContain("Its entry in the file changed after you decided about it, so it is not started before you approve the new one.");
      expect(changed).not.toContain("keeps running");
      const added = html([pendingRow("docs", {}, { status })]);
      expect(added).toContain("Claude started it already, although you have not approved it.");
      expect(added).not.toContain("runs already");
    }
    for (const status of ["connected", "pending"] as const) {
      expect(html([pendingRow("docs", { state: "changed" }, { status })])).toContain("The approved one keeps running");
    }
  });
  test("the card says what the entry runs, also when an address runs a program", () => {
    expect(html([pendingRow("docs")])).toContain("It is a program that runs on this computer with your permissions.");
    expect(html([pendingRow("docs", { entry: { type: "http", url: "https://a.example", headersHelper: "./x.sh" } })])).toContain("runs the program in “headersHelper” on this computer");
  });
  test("a long entry says there is more to read, a short one does not", () => {
    expect(html([pendingRow("docs", { entry: { command: "x" } })])).not.toContain("Scroll to read all of it.");
    expect(html([pendingRow("docs", { entry: { command: "sh", args: Array.from({ length: 30 }, (_, i) => `a${i}`) } })])).toContain("Scroll to read all of it.");
  });
  test("a new one whose entry did not come keeps its card, says so, and can only be rejected", () => {
    const markup = html([pendingRow("docs", { entry: undefined })]);
    expect(markup).toContain(NO_ENTRY);
    expect(markup).not.toContain("claude-ext-servers-approve");
    expect(markup).toContain("claude-ext-servers-reject");
  });
  test("a decision the core does not offer has no button, and says so", () => {
    const markup = html([pendingRow("docs", {}, { actions: [] })]);
    expect(markup).not.toContain("claude-ext-servers-approve");
    expect(markup).toContain("It cannot be approved right now");
  });
});
