import { describe, expect, test } from "bun:test";
import type { RemotePolicy } from "../route-policy.ts";
import { classifyRoute, type ClassifyLookups } from "./route-classes.ts";

const POLICY = (over: Partial<RemotePolicy> = {}): RemotePolicy => ({ level: "respond", stepUp: "signed", rate: "normal", since: 1, ...over });

const PLAN_MODAL = "Would you like to proceed?\n 1. Yes, and use auto mode\n 2. Yes, manually approve edits\n 3. Tell Claude what to change";

const lookups = (over: Partial<ClassifyLookups> = {}): ClassifyLookups => ({
  tmuxPrompt: async (id) => {
    const cards: Record<string, { taskId: string; paneText: string; choices: Array<{ key: string; label: string }>}> = {
      bash: { taskId: "t1", paneText: "Allow this command?", choices: [{ key: "1", label: "Yes" }, { key: "2", label: "Yes, and don't ask again for ls commands" }, { key: "3", label: "No, and tell Claude what to do differently" }, { key: "4", label: "Maybe" }] },
      plan: { taskId: "t1", paneText: PLAN_MODAL, choices: [{ key: "1", label: "Yes, and use auto mode" }, { key: "2", label: "Yes, manually approve edits" }, { key: "3", label: "Tell Claude what to change" }] },
    };
    return cards[id] ?? null;
  },
  fxPermission: async (id) =>
    id === "fx1"
      ? { taskId: "t1", harness: "fx", options: [{ optionId: "a", kind: "allow_once" }, { optionId: "b", kind: "allow_always" }, { optionId: "c", kind: "reject_once" }, { optionId: "d", kind: "reject_always" }] }
      : id === "oc1"
        ? { taskId: "t1", harness: "opencode", options: [{ optionId: "once", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }, { optionId: "reject", kind: "reject_once" }] }
        : null,
  runTask: async (id) => (id === "r1" ? "t1" : null),
  askQuestionTask: async (id) => (id === "q" ? "t1" : null),
  previewInScope: async (_t, path) => path.startsWith("/work/"),
  planApprovalFlipsToAuto: async (id) => id === "tplan",
  crewActionTask: async (crewId, id) => (crewId === "c1" && id === "a1" ? "t1" : null),
  crewOutsideTask: async (crewId, id) => (crewId === "c1" && id === "o1" ? "lead1" : null),
  taskWaitsForYes: async (id) => id === "theld",
  taskKind: async (id) => (id === "t1" ? "claude-code" : null),
  ...over,
});

const call = (method: string, route: string, params: Record<string, string>, body: unknown = null, query = "", policy = POLICY()) =>
  classifyRoute({ method, route, params, query: new URLSearchParams(query), body }, policy, lookups());

describe("reads and the preview scope (D15)", () => {
  test("a preview inside the task's folders stays at observe; outside it needs operate", async () => {
    const p = POLICY({ level: "observe", stepUp: "none", rate: "heavy" });
    expect((await call("GET", "/tasks/:id/files/preview", { id: "t1" }, null, "path=%2Fwork%2Fa.png", p)).level).toBe("observe");
    const out = await call("GET", "/tasks/:id/files/preview", { id: "t1" }, null, "path=%2Fetc%2Fhosts", p);
    expect(out).toMatchObject({ class: "read", level: "operate", stepUp: "none" });
    expect((await call("GET", "/tasks/:id/files/preview", { id: "t1" }, null, "", p)).level).toBe("operate");
  });

  test("a plain GET is a read at the route's level", async () => {
    expect(await call("GET", "/tasks/:id", { id: "t1" }, null, "", POLICY({ level: "observe", stepUp: "none" }))).toMatchObject({ class: "read", level: "observe", stepUp: "none" });
  });
});

describe("removals never need more than the session", () => {
  test("cancels and seen", async () => {
    for (const [m, r, params] of [["POST", "/runs/:id/cancel", { id: "r1" }], ["POST", "/tasks/:id/pipeline/cancel", { id: "t1" }], ["POST", "/tasks/:id/seen", { id: "t1" }], ["DELETE", "/tasks/:id/seen", { id: "t1" }], ["DELETE", "/tasks/:id/backlog/:itemId", { id: "t1", itemId: "i" }]] as const) {
      expect(await call(m, r, params, null, "", POLICY({ stepUp: "none", rate: "stop" })), `${m} ${r}`).toMatchObject({ class: "remove", stepUp: "none" });
    }
  });
  test("a cancel of a run names its task", async () => {
    expect((await call("POST", "/runs/:id/cancel", { id: "r1" })).taskId).toBe("t1");
  });
});

describe("content", () => {
  test("a follow-up, a backlog write and a plain answer are content behind the unlock window", async () => {
    expect(await call("POST", "/runs/:id/input", { id: "r1" }, { text: "go" }, "", POLICY({ stepUp: "unlock" }))).toMatchObject({ class: "content", stepUp: "unlock", taskId: "t1" });
    expect(await call("POST", "/tasks/:id/backlog", { id: "t1" }, {}, "", POLICY({ stepUp: "unlock" }))).toMatchObject({ class: "content", stepUp: "unlock" });
    expect(await call("POST", "/ask-questions/:id/answer", { id: "q" }, { answers: [] }, "", POLICY({ stepUp: "unlock" }))).toMatchObject({ class: "content", stepUp: "unlock" });
  });
  test("a '!' or '/' follow-up on a Claude task needs operate and the unlock window whatever the mode; other kinds and plain text do not", async () => {
    const classify = (line: string, kind: string | null) =>
      classifyRoute({ method: "POST", route: "/runs/:id/input", params: { id: "r1" }, query: new URLSearchParams(), body: { line } }, POLICY({ stepUp: "unlock" }), lookups({ taskKind: async () => kind }));
    for (const line of ["!rm -rf build", "  /model opus", "\t!ls"]) {
      expect(await classify(line, "claude-code")).toMatchObject({ class: "content", level: "operate", stepUp: "unlock", alsoUnlock: "always", taskId: "t1" });
    }
    // An unknown kind fails closed.
    expect(await classify("!ls", null)).toMatchObject({ level: "operate", alsoUnlock: "always" });
    // Another kind sends the line to its model, and plain text keeps the base rule.
    const codex = await classify("!ls", "codex");
    expect(codex).toMatchObject({ level: "respond", stepUp: "unlock" });
    expect(codex.alsoUnlock).toBeUndefined();
    const plain = await classify("fix the ! in the title / header", "claude-code");
    expect(plain).toMatchObject({ level: "respond", stepUp: "unlock" });
    expect(plain.alsoUnlock).toBeUndefined();
  });
  test("a follow-up into a run that is gone is refused as gone", async () => {
    expect(await call("POST", "/runs/:id/input", { id: "nope" }, {}, "", POLICY({ stepUp: "unlock" }))).toMatchObject({ class: "never", reason: "gone" });
  });
  test("D10: a Skip with a message is content, a bare Skip removes", async () => {
    const p = POLICY({ stepUp: "unlock" });
    expect(await call("POST", "/ask-questions/:id/answer", { id: "q" }, { skip: true, message: "do X instead" }, "", p)).toMatchObject({ class: "content", stepUp: "unlock" });
    expect(await call("POST", "/ask-questions/:id/answer", { id: "q" }, { skip: true }, "", p)).toMatchObject({ class: "remove", stepUp: "none" });
    expect(await call("POST", "/ask-questions/:id/answer", { id: "q" }, { skip: true, message: "   " }, "", p)).toMatchObject({ class: "remove" });
  });
  test("a plan edit is signed over the edited body AND needs the unlock window; dropping the edit removes", async () => {
    const c = await call("PATCH", "/tasks/:id/plans/:planId", { id: "t1", planId: "p1" }, { editedContent: "new text" });
    expect(c).toMatchObject({ class: "content", stepUp: "signed", alsoUnlock: true, target: { kind: "plan-edit", taskId: "t1", planId: "p1", body: "new text" } });
    expect(await call("PATCH", "/tasks/:id/plans/:planId", { id: "t1", planId: "p1" }, { editedContent: null })).toMatchObject({ class: "remove", stepUp: "none" });
    expect(await call("PATCH", "/tasks/:id/plans/:planId", { id: "t1", planId: "p1" }, {})).toMatchObject({ class: "never" });
  });
});

describe("Claude host cards (D8, D9)", () => {
  const answer = (id: string, body: unknown) => call("POST", "/tmux-prompts/:id/answer", { id }, body);

  test("an exact 'Yes' is consent over the card; 'No' removes", async () => {
    expect(await answer("bash", { key: "1" })).toMatchObject({ class: "consent", stepUp: "signed", target: { kind: "tmux-card", taskId: "t1", promptId: "bash" } });
    expect(await answer("bash", { key: "3" })).toMatchObject({ class: "remove", stepUp: "none" });
    expect(await answer("bash", { reject: true })).toMatchObject({ class: "remove" });
  });
  test("an always-allow row and an unknown row are never", async () => {
    expect(await answer("bash", { key: "2" })).toMatchObject({ class: "never", reason: "answer this on your computer" });
    expect(await answer("bash", { key: "4" })).toMatchObject({ class: "never" });
    expect(await answer("bash", { key: "9" })).toMatchObject({ class: "never" });
  });
  test("a code or an Enter answer is never, whatever card it names", async () => {
    expect(await answer("bash", { code: "abc" })).toMatchObject({ class: "never", reason: "answer this on your computer" });
    expect(await answer("bash", { enter: true })).toMatchObject({ class: "never", reason: "answer this on your computer" });
    expect(await answer("plan", { enter: true })).toMatchObject({ class: "never", reason: "answer this on your computer" });
  });
  test("more than one answer field, or none, is refused", async () => {
    expect((await answer("bash", { key: "1", reject: true })).class).toBe("never");
    expect((await answer("bash", {})).class).toBe("never");
  });
  test("a card that is gone is gone", async () => {
    expect(await answer("missing", { key: "1" })).toMatchObject({ class: "never", reason: "gone" });
  });
  test("Claude's plan modal: row 1 is operate + signed over the plan + unlock; row 2 is consent; row 3 is content", async () => {
    expect(await answer("plan", { key: "1" })).toMatchObject({ class: "consent", level: "operate", stepUp: "signed", alsoUnlock: "always", target: { kind: "claude-plan", row: "auto" } });
    expect(await answer("plan", { key: "2" })).toMatchObject({ class: "consent", level: "respond", stepUp: "signed", target: { kind: "claude-plan", row: "manual" } });
    expect(await answer("plan", { key: "3" })).toMatchObject({ class: "content", stepUp: "unlock" });
  });
});

describe("fx and OpenCode permission cards (D10)", () => {
  const answer = (id: string, body: unknown) => call("POST", "/fx-permissions/:id/answer", { id }, body);
  test("allow once is consent; allow always is never", async () => {
    expect(await answer("fx1", { optionId: "a" })).toMatchObject({ class: "consent", stepUp: "signed", target: { kind: "fx-permission", permissionId: "fx1" } });
    expect(await answer("fx1", { optionId: "b" })).toMatchObject({ class: "never" });
    expect(await answer("fx1", { optionId: "d" })).toMatchObject({ class: "never" });
    expect(await answer("oc1", { optionId: "once" })).toMatchObject({ class: "consent" });
    expect(await answer("oc1", { optionId: "always" })).toMatchObject({ class: "never" });
  });
  test("a bare reject removes; a reject with words is content; a reason on an allow is refused; cancel is never", async () => {
    expect(await answer("fx1", { optionId: "c" })).toMatchObject({ class: "remove", stepUp: "none" });
    expect(await answer("oc1", { optionId: "reject", message: "use the other API" })).toMatchObject({ class: "content", stepUp: "unlock" });
    expect(await answer("oc1", { optionId: "once", message: "ok" })).toMatchObject({ class: "never" });
    expect(await answer("fx1", { cancel: true })).toMatchObject({ class: "never" });
    expect(await answer("fx1", { optionId: "zzz" })).toMatchObject({ class: "never" });
  });
});

describe("projects of v2", () => {
  const act = (body: unknown, params = { id: "c1", actionId: "a1" }) => call("POST", "/crews/:id/actions/:actionId", params, body);

  test("Stop all removes", async () => {
    expect(await call("POST", "/crews/:id/stop", { id: "c1" }, null, "", POLICY({ stepUp: "none", rate: "stop" }))).toMatchObject({ class: "remove", stepUp: "none", rate: "stop" });
  });
  test("a message to the orchestrator always needs the unlock window, and can't choose who leads", async () => {
    const p = POLICY({ stepUp: "unlock" });
    expect(await call("POST", "/crews/:id/messages", { id: "c1" }, { text: "go" }, "", p)).toMatchObject({ class: "content", stepUp: "unlock", alsoUnlock: "always" });
    for (const choice of [{ agent: "codex" }, { model: "x" }, { effort: "max" }]) {
      expect((await call("POST", "/crews/:id/messages", { id: "c1" }, { text: "go", ...choice }, "", p)).class).toBe("never");
    }
  });
  test("a yes to what waits is consent over it, a no removes, and other words or a yes from now on are never", async () => {
    expect(await act({ allow: true })).toMatchObject({ class: "consent", stepUp: "signed", target: { kind: "crew-action", taskId: "t1", crewId: "c1", actionId: "a1" } });
    expect(await act({ allow: false })).toMatchObject({ class: "remove", stepUp: "none", taskId: "t1" });
    for (const body of [{ allow: true, text: "other words" }, { allow: true, always: true }, {}]) expect((await act(body)).class).toBe("never");
    expect(await act({ allow: true }, { id: "c2", actionId: "a1" })).toMatchObject({ class: "never", reason: "gone" });
  });
});

describe("consent routes", () => {
  test("a plan approval, an fx resume and a switch of account", async () => {
    expect(await call("POST", "/tasks/:id/plans/:planId/approve", { id: "t1", planId: "p1" })).toMatchObject({ class: "consent", stepUp: "signed", target: { kind: "plan", planId: "p1" } });
    // M1: a plan approval that flips a Plan-mode task to Auto is operate-level and needs the unlock window, like a Claude plan card's row 1.
    const flips = await call("POST", "/tasks/:id/plans/:planId/approve", { id: "tplan", planId: "p1" });
    expect(flips).toMatchObject({ class: "consent", stepUp: "signed", alsoUnlock: "always", level: "operate" });
    expect((await call("POST", "/tasks/:id/plans/:planId/approve", { id: "t1", planId: "p1" })).alsoUnlock).toBeUndefined();
    expect(await call("POST", "/tasks/:id/fx-resume", { id: "t1" })).toMatchObject({ class: "consent", target: { kind: "fx-resume", taskId: "t1" } });
    expect(await call("POST", "/tasks/:id/switch-account", { id: "t1" }, {}, "", POLICY({ level: "operate", stepUp: "none" }))).toMatchObject({ class: "action", level: "operate", stepUp: "none" });
  });
  test("a gate review binds the decision, the comment and the picked steps, and refuses a resume mode", async () => {
    const body = { stepId: "g", seq: 2, decision: "return", comment: "redo the tests" };
    expect(await call("POST", "/tasks/:id/pipeline/review", { id: "t1" }, body)).toMatchObject({
      class: "consent", stepUp: "signed", target: { kind: "gate", taskId: "t1", stepId: "g", seq: 2 }, bound: { decision: "return", comment: "redo the tests" },
    });
    expect((await call("POST", "/tasks/:id/pipeline/review", { id: "t1" }, { ...body, decision: "accept", nextStepIds: ["s2", "s3"] })).bound).toEqual({
      decision: "accept", comment: "redo the tests", nextStepIds: ["s2", "s3"],
    });
    // Sending back goes to the step before, and a pick is a list of steps.
    for (const bad of [{ nextStepIds: ["s2"] }, { decision: "accept", nextStepIds: [] }, { decision: "accept", nextStepIds: "s2" }, { decision: "accept", nextStepIds: [2] }])
      expect((await call("POST", "/tasks/:id/pipeline/review", { id: "t1" }, { ...body, ...bad })).class).toBe("never");
    expect((await call("POST", "/tasks/:id/pipeline/review", { id: "t1" }, { ...body, mode: "resume" })).class).toBe("never");
    expect((await call("POST", "/tasks/:id/pipeline/review", { id: "t1" }, { ...body, decision: "maybe" })).class).toBe("never");
    expect((await call("POST", "/tasks/:id/pipeline/review", { id: "t1" }, { stepId: "g", seq: 1.5, decision: "accept" })).class).toBe("never");
  });
});

describe("fail closed", () => {
  test("a write route with no class rule is never; the base level is never lowered", async () => {
    expect(await call("POST", "/brand/new", { id: "x" })).toMatchObject({ class: "never", reason: "no class rule for this route" });
    expect((await call("POST", "/tasks/:id/switch-account", { id: "t1" }, {}, "", POLICY({ level: "configure", stepUp: "none" }))).level).toBe("configure");
  });
});

describe("the folder-trust card (7.3: a phone answers only the card Agetor registered)", () => {
  const TRUST_TEXT = "Trust these folders for Claude Code?\n  /Users/me/projects/api";
  const trustLookups = (trustCard: boolean | undefined) =>
    lookups({ tmuxPrompt: async () => ({ taskId: "t1", paneText: TRUST_TEXT, choices: [{ key: "1", label: "Trust" }, { key: "2", label: "Don't trust" }], ...(trustCard === undefined ? {} : { trustCard }) }) });
  const answer = (key: string, l: ClassifyLookups) => classifyRoute({ method: "POST", route: "/tmux-prompts/:id/answer", params: { id: "c1" }, query: new URLSearchParams(), body: { key } }, POLICY(), l);

  test("on the registered card Trust is a signed consent bound to the card, and Don't trust removes", async () => {
    expect(await answer("1", trustLookups(true))).toMatchObject({ class: "consent", stepUp: "signed", taskId: "t1", target: { kind: "tmux-card", taskId: "t1", promptId: "c1" } });
    expect(await answer("2", trustLookups(true))).toMatchObject({ class: "remove", stepUp: "none" });
  });

  test("the same text under a card the lookup does not mark as the trust card, or one that cannot tell, is answered on the Mac", async () => {
    for (const mark of [false, undefined]) {
      for (const key of ["1", "2"]) expect(await answer(key, trustLookups(mark)), `${mark} ${key}`).toMatchObject({ class: "never", reason: "answer this on your computer" });
    }
  });
});

describe("managing from a phone", () => {
  const p = (level: RemotePolicy["level"]) => POLICY({ level, stepUp: "unlock" });
  const always = { class: "content", stepUp: "unlock", alsoUnlock: "always" };

  test("a new task needs a project and the unlock window, and names nothing but itself", async () => {
    const make = (body: unknown) => call("POST", "/tasks", {}, body, "", p("operate"));
    expect(await make({ title: "a", prompt: "b", crewId: "c1", workdir: "/work/shop", agent: "codex" })).toMatchObject({ ...always, level: "operate" });
    expect(await make({ title: "a", prompt: "b" })).toMatchObject({ class: "never" });
    expect(await make({ title: "a", prompt: "b", crewId: " " })).toMatchObject({ class: "never" });
    // Earlier tasks takes any folder.
    expect(await make({ title: "a", prompt: "b", crewId: " earlier-tasks", workdir: "/etc" })).toMatchObject({ ...always, level: "configure" });
    for (const extra of [{ references: [{ path: "/etc/passwd" }] }, { issueSnapshot: "x" }, { opencodeServer: "shared" }, { crewReason: "x" }]) {
      expect(await make({ title: "a", prompt: "b", crewId: "c1", ...extra }), JSON.stringify(extra)).toMatchObject({ class: "never" });
    }
  });

  test("changing, deleting, retrying and skipping need the window whatever the task's mode is; another folder is refused", async () => {
    for (const [m, r] of [["PATCH", "/tasks/:id"], ["DELETE", "/tasks/:id"], ["POST", "/tasks/:id/pipeline/retry"], ["POST", "/tasks/:id/pipeline/advance"]] as const) {
      expect(await call(m, r, { id: "t1" }, { title: "x" }, "", p("operate")), r).toMatchObject({ ...always, taskId: "t1" });
    }
    expect(await call("PATCH", "/tasks/:id", { id: "t1" }, { title: "x", workdir: "/etc" }, "", p("operate"))).toMatchObject({ class: "never" });
  });

  test("a start is signed when the task waits for the user, and needs the window otherwise", async () => {
    for (const route of ["/tasks/:id/start", "/tasks/:id/pipeline/restart"]) {
      expect(await call("POST", route, { id: "t1" }, null, "", p("operate"))).toMatchObject(always);
      expect(await call("POST", route, { id: "theld" }, null, "", p("operate"))).toMatchObject({ class: "consent", stepUp: "signed", target: { kind: "task-start", taskId: "theld" } });
    }
  });

  test("leaving the line removes; archiving needs the window only when work can be lost", async () => {
    expect(await call("POST", "/tasks/:id/unqueue", { id: "t1" }, null, "", p("respond"))).toMatchObject({ class: "remove", stepUp: "none" });
    expect(await call("POST", "/tasks/:id/archive", { id: "t1" }, null, "", p("operate"))).toMatchObject({ class: "action", stepUp: "none" });
    for (const body of [{ force: true }, { stopRun: true }, { forceWorktree: true }]) expect(await call("POST", "/tasks/:id/archive", { id: "t1" }, body, "", p("operate"))).toMatchObject(always);
  });

  test("settings need the window, and the computer says that they changed", async () => {
    for (const [m, r] of [
      ["POST", "/projects"], ["POST", "/crews"], ["PATCH", "/crews/:id"], ["DELETE", "/crews/:id"], ["PUT", "/crews/:id/notes/:noteId"], ["DELETE", "/crews/:id/notes/:noteId"],
      ["POST", "/agent-profiles"], ["PATCH", "/agent-profiles/:id"], ["DELETE", "/agent-profiles/:id"], ["POST", "/pipelines"], ["PATCH", "/pipelines/:id"], ["DELETE", "/pipelines/:id"],
      ["PUT", "/tasks/:id/project"],
    ] as const) {
      expect(await call(m, r, { id: "x" }, {}, "", p("configure")), `${m} ${r}`).toMatchObject({ ...always, level: "configure", tell: "settings-changed" });
    }
  });

  test("a project, an Agent and a pipeline take only the fields that are named", async () => {
    const at = (route: string, body: unknown) => call("PATCH", route, { id: "x" }, body, "", p("configure"));
    expect(await at("/crews/:id", { name: "Shop", maxParallel: 2, archived: true })).toMatchObject(always);
    expect(await at("/agent-profiles/:id", { name: "Dev", harness: "codex", mode: "ask" })).toMatchObject(always);
    expect(await at("/pipelines/:id", { name: "Ship", graph: {}, maxSteps: 5 })).toMatchObject(always);
    for (const [route, body] of [
      ["/crews/:id", { browserProfile: "work" }], ["/crews/:id", { devices: {} }], ["/crews/:id", { connections: [] }], ["/crews/:id", { name: "Shop", trustedAuthors: [] }],
      ["/agent-profiles/:id", { maxMode: true }], ["/pipelines/:id", { name: "Ship", other: 1 }],
    ] as const) expect(await at(route, body), JSON.stringify(body)).toMatchObject({ class: "never" });
  });

  test("the computer hears of a task that goes away with its work", async () => {
    expect(await call("DELETE", "/tasks/:id", { id: "t1" }, null, "", p("operate"))).toMatchObject({ ...always, tell: "task-removed" });
    expect(await call("POST", "/tasks/:id/archive", { id: "t1" }, { forceWorktree: true }, "", p("operate"))).toMatchObject({ ...always, tell: "task-removed" });
  });

  test("of a harness a phone changes three things, never its program, folder or variables; of the preferences two", async () => {
    const patch = (body: unknown) => call("PATCH", "/harnesses/:id", { id: "codex" }, body, "", p("configure"));
    expect(await patch({ enabled: false, label: "Work" })).toMatchObject(always);
    expect(await patch({ profileMcpServers: false })).toMatchObject(always);
    for (const body of [{ bin: "/tmp/x" }, { home: "/tmp" }, { env: { A: "b" } }, { enabled: true, env: {} }, { confirmMirrorDrop: true }]) expect(await patch(body), JSON.stringify(body)).toMatchObject({ class: "never" });
    const set = (key: string) => call("PUT", "/preferences/:key", { key }, { value: "x" }, "", p("configure"));
    expect(await set("defaultHarness")).toMatchObject(always);
    expect(await set("newProjectOrchestrator")).toMatchObject(always);
    for (const key of ["disclaimSpawnedAgents", "remoteAccess", "remoteDeviceExpiry", "agentBrowser", "theme", "__proto__"]) expect(await set(key), key).toMatchObject({ class: "never" });
  });

  test("opening an orchestrator's chat is an action; choosing who leads needs operate and the window", async () => {
    const lead = (body: unknown) => call("POST", "/crews/:id/lead", { id: "c1" }, body, "", p("respond"));
    expect(await lead(null)).toMatchObject({ class: "action", stepUp: "none", level: "respond" });
    expect(await lead({})).toMatchObject({ class: "action", stepUp: "none" });
    for (const body of [{ agent: "codex" }, { model: "opus" }, { effort: null }]) expect(await lead(body)).toMatchObject({ ...always, level: "operate" });
  });

  test("trust in a text from outside is signed for one text, and never for everything somebody writes", async () => {
    const trust = (body: unknown) => call("POST", "/crews/:id/trust", { id: "c1" }, body);
    expect(await trust({ ids: ["o1"] })).toMatchObject({ class: "consent", stepUp: "signed", target: { kind: "crew-outside", taskId: "lead1", crewId: "c1", outsideId: "o1" } });
    expect(await trust({ ids: ["gone"] })).toMatchObject({ class: "never", reason: "gone" });
    for (const body of [{ ids: ["o1", "o2"] }, { ids: [] }, { authors: ["github.com/x"] }, { ids: ["o1"], authors: [] }, null]) expect(await trust(body), JSON.stringify(body)).toMatchObject({ class: "never", reason: "answer this on your computer" });
  });
});
