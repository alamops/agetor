// T80b, OpenCode 2.x (docs/plans/agent-host-claude-sdk.md section 5, ledger K1 to K5, K10, K11): a core is killed with SIGKILL
// while a turn runs on the agetor-owned `opencode serve`, which lives on its own detached `server` host (src/bun/opencode-server.ts)
// and is the repo's fake OpenCode server (src/bun/fixtures/opencode/fake-serve.ts, behind stub-opencode.sh). A SEPARATE core process
// is started and killed as in kill.it.test.ts; the next core adopts the server, joins the turn over HTTP (3.3 row 3) and settles.
//
// The expectation is never written by hand: the same prompt is first run UNINTERRUPTED and the rows of the killed run (saved events
// with their dedup keys, run, messages) must equal it, apart from the one breadcrumb a reattach adds and with the ids the server makes
// up (ses_, msg_, call_ ...) named by first appearance. The fake's turns are as long as FAKE_OC_SPEED makes them; the file never
// sleeps to synchronise, it waits for rows, files and processes.

import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import path from "node:path";
import { launchMessageIdFor } from "../opencode-driver.ts";
import { setupKill2, type Kill2 } from "./kill2-test-util.ts";

export const OC_STUB = path.resolve(import.meta.dir, "..", "fixtures/opencode/stub-opencode.sh");
export const OC_MARKERS = {
  steer: "__agetor_fake_oc_steer__",
  permission: "__agetor_fake_oc_permission__",
  question: "__agetor_fake_oc_question__",
  slow: "__agetor_fake_oc_slow__",
} as const;
const RECONNECT = /reconnected to live session after agetor restart/;

/** The core writes its `started` line after the launch: a kill that lands before it loses that line, so a kill case that lands early compares without it. */
const withoutStarted = <V extends { events: Array<{ stream: string; data: string }> }>(v: V): V => ({ ...v, events: v.events.filter((e) => !(e.stream === "status" && /^started — /.test(e.data))) });
const HARNESS = "ock";

export type View = ReturnType<Kill2["snapshotOf"]>["view"];

/** The ids a server makes up are named by their first appearance, so two runs of the same turn compare equal. */
export function normalizeIds(view: View): View {
  const seen = new Map<string, string>();
  const name = (m: string): string => {
    const prefix = m.slice(0, m.indexOf("_"));
    if (!seen.has(m)) seen.set(m, `${prefix}#${[...seen.keys()].filter((x) => x.startsWith(`${prefix}_`)).length + 1}`);
    return seen.get(m)!;
  };
  const fix = (t: string | null): string | null => (t === null ? null : t.replace(/\b(ses|msg|prt|call|inb|frm|per|sh)_[0-9A-Za-z]{12,}/g, name));
  return { ...view, events: view.events.map((e) => ({ ...e, data: fix(e.data)!, key: fix(e.key) })) };
}

export async function defineOpencodeKillCases(o: { prefix: string; port: number; cases: Array<"K1" | "K2" | "K3" | "K4" | "K5" | "K10a" | "K10c" | "K11"> }): Promise<void> {
  const WINDOWS_SKIP = process.platform === "win32";
  const k = await setupKill2({ prefix: o.prefix, port: o.port });
  k.afterEachCase();
  afterAll(() => k.afterAllCase());

  k.coreExtra.AGETOR_OPENCODE_BIN = OC_STUB;
  k.coreExtra.AGETOR_OPENCODE_ARGS = "";
  k.coreExtra.AGETOR_HOST_STATE_CHECK_MS = "1500"; // a server host a quitting core let go of (its state file removed) ends itself soon

  let made: string | null = null;
  /** The harness these cases run on: an alias of the OpenCode kind with its own server, its env (the speed of the fake's turns) and saved sessions. Made once. */
  async function harness(speed: string): Promise<string> {
    if (made) return made;
    const id = HARNESS;
    const res = await k.api("POST", "/harnesses", {
      id, kind: "opencode", label: id, bin: OC_STUB,
      env: { FAKE_OC_BUN: process.execPath, FAKE_OC_SPEED: speed, FAKE_OC_HEARTBEAT_MS: "2000", FAKE_OC_STATE_FILE: path.join(k.ROOT, `${id}-sessions.json`) },
    });
    expect(res.status).toBe(200);
    await k.enableHarness(id);
    made = id;
    return id;
  }

  /** What the server's own state file says (url, password, host): the way a second core finds it. */
  function serverState(h: string): { url: string; password: string; hostId: string; hostPid?: number } {
    return JSON.parse(readFileSync(path.join(k.DATA, "opencode-servers", `${h}.json`), "utf8"));
  }
  async function serverApi(h: string, route: string): Promise<any> {
    const st = serverState(h);
    const res = await fetch(`${st.url}${route}`, { headers: { authorization: `Basic ${Buffer.from(`opencode:${st.password}`).toString("base64")}` }, signal: AbortSignal.timeout(5_000) });
    const body = (await res.json()) as { data?: unknown };
    return body.data ?? body;
  }


  async function serverPost(h: string, route: string, body: unknown): Promise<any> {
    const st = serverState(h);
    const res = await fetch(`${st.url}${route}`, {
      method: "POST",
      headers: { authorization: `Basic ${Buffer.from(`opencode:${st.password}`).toString("base64")}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    const json = (await res.json()) as { data?: unknown };
    return json.data ?? json;
  }

  async function newTask(h: string, prompt: string, mode?: string): Promise<string> {
    return await k.createTask(h, `oc ${prompt.slice(0, 8)}`, prompt, mode);
  }
  const reconnected = (id: string): boolean => k.snapshotOf(id).view.events.some((e) => RECONNECT.test(e.data));
  const toolOpen = (id: string): boolean => k.eventsRawOf(id).some((e) => e.stream === "tool_use");

  const baselines = new Map<string, View>();
  const want = (c: string): boolean => (o.cases as string[]).includes(c);
  const SPEED = "4"; // a steer turn lasts ~6 s of the fake's own clock times this: long enough for a kill and a boot inside it

  /** The same prompt on the same fake, no kill: what every killed run must equal. */
  async function baselineOf(key: string, prompt: string, mode: string | undefined, drive: (id: string) => Promise<void>): Promise<View> {
    const have = baselines.get(key);
    if (have) return have;
    const core = await k.startCore();
    const h = await harness(SPEED);
    const id = await newTask(h, prompt, mode);
    await k.startTask(id);
    await drive(id);
    await k.untilSettled(id, 120_000);
    expect((await k.runsOf(id)).map((r) => r.status)).toEqual(["succeeded"]);
    const view = normalizeIds(k.snapshotOf(id).view);
    await k.api("DELETE", `/tasks/${id}`);
    const servers = k.hostsOfServers();
    await k.quitCore(core);
    await k.stopServerHosts(servers); // the next case must not meet a server that is on its way out
    baselines.set(key, view);
    return view;
  }
  const noDrive = async (): Promise<void> => undefined;
  const withoutReconnect = (id: string, breadcrumbs: number): View => {
    const snap = k.snapshotOf(id, (d) => RECONNECT.test(d));
    expect(snap.dropped.length).toBe(breadcrumbs);
    return normalizeIds(snap.view);
  };


  /** SIGKILL for the server's host, after its identity is checked (it is a process this test's core started, named in this test's data folder). */
  function killServerHost(host: { id: string; hostPid: number }): void {
    const cmd = Bun.spawnSync(["/bin/ps", "-o", "command=", "-p", String(host.hostPid)]).stdout.toString();
    expect(cmd).toContain(`--data-dir ${k.DATA}`);
    expect(cmd).toContain(`--id ${host.id}`);
    process.kill(host.hostPid, "SIGKILL");
  }

  describe.skipIf(WINDOWS_SKIP)("a core killed with SIGKILL: OpenCode 2.x on its own server host", () => {
    if (want("K1")) test(
      "K1: kill mid-turn: the server and its turn keep running, the new core joins the same run over HTTP; the rows equal an uninterrupted run; one notification",
      async () => {
        const base = await baselineOf("steer", `go ${OC_MARKERS.steer}`, undefined, noDrive);
        const first = await k.startCore();
        const h = await harness(SPEED);
        const id = await newTask(h, `go ${OC_MARKERS.steer}`);
        await k.startTask(id);
        await k.until(() => toolOpen(id), 60_000, "the turn's tool step");
        const runs = await k.runsOf(id);
        const server = serverState(h);

        await k.killCore(first);
        expect(k.pidAlive(server.hostPid ?? -1)).toBe(true);
        expect(Object.keys(await serverApi(h, "/api/session/active")).length).toBe(1); // the turn goes on without a core
        expect(k.notifierPosts(id)).toEqual([]);

        await k.startCore();
        await k.until(() => reconnected(id), 60_000, "the reattach breadcrumb");
        expect((await k.runsOf(id)).map((r) => r.id)).toEqual(runs.map((r) => r.id));
        await k.untilSettled(id, 120_000);
        expect((await k.runsOf(id)).map((r) => r.status)).toEqual(["succeeded"]);
        expect(withoutReconnect(id, 1)).toEqual(base);
        expect((await k.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded"]);
        await k.api("DELETE", `/tasks/${id}`);
      },
      170_000,
    );

    if (want("K2")) test(
      "K2: the turn ends while no core is there: the new core settles it with the real result, once",
      async () => {
        const base = await baselineOf("steer", `go ${OC_MARKERS.steer}`, undefined, noDrive);
        const first = await k.startCore();
        const h = await harness(SPEED);
        const id = await newTask(h, `go ${OC_MARKERS.steer}`);
        await k.startTask(id);
        await k.until(() => toolOpen(id), 60_000, "the turn's tool step");
        const runId = (await k.runsOf(id))[0]!.id;

        await k.killCore(first);
        // nobody is listening: wait for the server to report the session finished
        await k.until(async () => Object.keys(await serverApi(h, "/api/session/active")).length === 0, 90_000, "the server's turn to end while the core is away");
        expect(k.notifierPosts(id)).toEqual([]);
        expect(k.runRowsOf(id)[0]!.status).toBe("running"); // nothing settled it

        await k.startCore();
        await k.untilSettled(id, 120_000);
        expect((await k.runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]); // the real result, not an orphan
        const snap = k.snapshotOf(id, (d) => RECONNECT.test(d));
        expect(snap.dropped.length).toBeLessThanOrEqual(1);
        expect(normalizeIds(snap.view)).toEqual(base);
        expect((await k.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded"]);
        await k.api("DELETE", `/tasks/${id}`);
      },
      170_000,
    );

    for (const flavor of ["permission", "question"] as const) {
      if (want("K3")) test(
        `K3 (${flavor}): an open ${flavor === "permission" ? "permission request" : "question"}: the new core raises the card again, the answer reaches the server once and continues the same turn`,
        async () => {
          const prompt = `do it ${OC_MARKERS[flavor]}`;
          const mode = flavor === "permission" ? "ask" : undefined;
          const cardKind = flavor === "permission" ? "fx_permission" : "ask_questions";
          const answer = async (card: { id: string }): Promise<void> => {
            const res = flavor === "permission"
              ? await k.api("POST", `/fx-permissions/${card.id}/answer`, { optionId: "once" })
              : await k.api("POST", `/ask-questions/${card.id}/answer`, { answers: [{ selected: ["Red"] }] });
            expect(res.status).toBe(200);
          };
          const waitCard = async (id: string) => {
            await k.until(async () => (await k.pendingOf(id)).some((p) => p.kind === cardKind), 60_000, "the card");
            return (await k.pendingOf(id)).find((p) => p.kind === cardKind)!;
          };
          const base = await baselineOf(`card-${flavor}`, prompt, mode, async (id) => answer(await waitCard(id)));
          const first = await k.startCore();
          const h = await harness(SPEED);
          const id = await newTask(h, prompt, mode);
          await k.startTask(id);
          await waitCard(id);
          const runId = (await k.runsOf(id))[0]!.id;

          await k.killCore(first);
          expect(k.pidAlive(serverState(h).hostPid ?? -1)).toBe(true); // the server holds the request open

          await k.startCore();
          await k.until(() => reconnected(id), 60_000, "the reattach breadcrumb");
          const again = await waitCard(id);
          expect((await k.pendingOf(id)).filter((p) => p.kind === cardKind).length).toBe(1); // one card, not two
          await answer(again);
          await k.untilSettled(id, 120_000);
          expect((await k.runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]); // the SAME run and turn
          expect((await k.pendingOf(id)).length).toBe(0);
          const snap = k.snapshotOf(id, (d) => RECONNECT.test(d));
          expect(snap.dropped.length).toBe(1);
          expect(normalizeIds(snap.view)).toEqual(base);
          expect((await k.settledPosts(id)).filter((p) => p.kind !== "waiting").map((p) => p.kind)).toEqual(["succeeded"]);
          await k.api("DELETE", `/tasks/${id}`);
        },
        170_000,
      );
    }

    // P20: the launch prompt of a server turn is a `queued_inputs` row, saved with the run row and delivered when the server accepts the prompt.
    // A core killed between the run row and the session leaves it `sending` with its run: boot starts the same run again once with the same message.
    // (Before that row existed, boot orphaned this run and the prompt was lost; this test was red then.)
    if (want("K4")) test(
      "K4: kill before the run has a session id (the server is still starting): boot starts the prompt again, once; one run, one turn, the rows of an uninterrupted run",
      async () => {
        const base = await baselineOf("steer", `go ${OC_MARKERS.steer}`, undefined, noDrive);
        const first = await k.startCore();
        const h = await harness(SPEED);
        const id = await newTask(h, `go ${OC_MARKERS.steer}`);
        const starting = k.startTask(id).catch(() => undefined);
        // The run row and the prompt's own row are saved before the server is up and before the session exists.
        await k.until(() => k.runRowsOf(id).length === 1 && k.eventsRawOf(id).some((e) => e.stream === "user"), 60_000, "the run row and the user's first row");
        expect(k.runRowsOf(id)[0]!.opencode_session_id ?? "").toBe("");
        expect(k.messagesOf(id).map((m) => m.state)).toEqual(["sending"]); // saved, not yet taken by a server
        await k.killCore(first);
        await starting;

        await k.startCore();
        await k.untilSettled(id, 150_000, ["review", "ready"]);
        const runs = await k.runsOf(id);
        expect(runs.length).toBe(1); // never two runs for one start
        expect(runs[0]!.status).toBe("succeeded");
        expect(k.messagesOf(id).map((m) => [m.state, m.attempts])).toEqual([["delivered", 2]]); // started again once, delivered once
        // The core's own `started` line is written after the launch: a kill before it loses it. The restart says so in its own line.
        const snap = k.snapshotOf(id, (d) => /starting it again/.test(d));
        expect(snap.dropped.length).toBe(1);
        const sameAttempts = { ...snap.view, messages: snap.view.messages.map((m) => ({ ...m, attempts: 1 })) }; // the one difference: it was launched twice
        expect(normalizeIds(withoutStarted(sameAttempts))).toEqual(normalizeIds(withoutStarted(base)));
        expect((await k.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded"]);
        await k.api("DELETE", `/tasks/${id}`);
      },
      175_000,
    );

    if (want("K5")) test(
      "K5 (launch prompt): the core is killed before it saved the server's acceptance of the prompt: the new core finds the turn on the server and marks the message delivered, never sending it again",
      async () => {
        const prompt = `go ${OC_MARKERS.steer}`;
        const base = await baselineOf("steer", prompt, undefined, noDrive);
        const first = await k.startCore();
        const h = await harness(SPEED);
        const id = await newTask(h, prompt);
        await k.startTask(id);
        await k.until(() => toolOpen(id), 60_000, "the turn's tool step");
        await k.until(() => k.messagesOf(id).every((m) => m.state === "delivered"), 30_000, "the launch prompt to be delivered");
        const [message] = k.messagesOf(id);
        const runId = (await k.runsOf(id))[0]!.id;
        await k.killCore(first);
        // What a kill between the server's acceptance and the write of "delivered" leaves behind: the message `sending` with its run.
        const db = new Database(path.join(k.DATA, "agetor.sqlite"));
        try {
          db.run("UPDATE queued_inputs SET state = 'sending', delivered_run_id = NULL WHERE id = ?", [message!.id]);
        } finally {
          db.close();
        }

        await k.startCore();
        await k.until(() => reconnected(id), 60_000, "the reattach breadcrumb");
        await k.untilSettled(id, 120_000);
        expect((await k.runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]); // the same run, not started again
        expect(k.messagesOf(id).map((m) => [m.state, m.attempts])).toEqual([["delivered", 1]]); // delivered once, never sent a second time
        expect(withoutReconnect(id, 1)).toEqual(base); // one turn: a second send would have added one
        expect((await k.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded"]);
        await k.api("DELETE", `/tasks/${id}`);
      },
      170_000,
    );

    if (want("K5")) test(
      "K5 (prompt never arrived): the session exists but the server does not hold the launch prompt: the new core sends the same message into that session once, with the same client id",
      async () => {
        const prompt = `go ${OC_MARKERS.steer}`;
        const first = await k.startCore();
        const h = await harness(SPEED);
        const id = await newTask(h, prompt);
        await k.startTask(id);
        await k.until(() => toolOpen(id), 60_000, "the turn's tool step");
        await k.until(() => k.messagesOf(id).every((m) => m.state === "delivered"), 30_000, "the launch prompt to be delivered");
        const [message] = k.messagesOf(id);
        const [run] = k.runRowsOf(id);
        const oldSession = (await serverApi(h, `/api/session/${run!.opencode_session_id}`)) as { location?: { directory?: string }; directory?: string };
        await k.killCore(first);
        // What a kill between the session's creation and the prompt's POST leaves behind: a session the server has, with nothing in it.
        const empty = (await serverPost(h, "/api/session", { location: { directory: oldSession.location?.directory ?? oldSession.directory }, title: "empty" })) as { id: string };
        expect(empty.id).toMatch(/^ses_/);
        const db = new Database(path.join(k.DATA, "agetor.sqlite"));
        try {
          // (The old session still holds the real prompt, and the server keeps client ids unique over all its sessions, so the id the
          // new core derives is made a different one by moving the run's start time: the empty session never saw this prompt.)
          db.run("UPDATE runs SET opencode_session_id = ?, started_at = started_at + 1000 WHERE id = ?", [empty.id, run!.id]);
          db.run("UPDATE queued_inputs SET state = 'sending', delivered_run_id = NULL WHERE id = ?", [message!.id]);
        } finally {
          db.close();
        }

        await k.startCore();
        await k.untilSettled(id, 150_000);
        expect((await k.runsOf(id)).map((r) => [r.id, r.status])).toEqual([[run!.id, "succeeded"]]); // the same run, not a new one
        expect(k.messagesOf(id).map((m) => [m.state, m.attempts])).toEqual([["delivered", 2]]); // sent again once, delivered
        const held = (await serverApi(h, `/api/session/${empty.id}/message?limit=50`)) as Array<{ id: string; type: string }>;
        const users = held.filter((m) => m.type === "user");
        expect(users.map((m) => m.id)).toEqual([launchMessageIdFor(run!.started_at + 1000, message!.id)]); // once, under the id every core derives
        expect((await k.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded"]);
        await k.api("DELETE", `/tasks/${id}`);
      },
      175_000,
    );

    if (want("K5")) test(
      "K5: kill between a steer's send and its delivery: it reaches the model once, never twice",
      async () => {
        const prompt = `go ${OC_MARKERS.steer}`;
        const sendSteer = async (id: string): Promise<void> => {
          await k.until(() => toolOpen(id), 60_000, "the turn's tool step");
          const runId = (await k.runsOf(id))[0]!.id;
          const sent = await k.api<{ delivered?: boolean }>("POST", `/runs/${runId}/input`, { line: "BANANA" });
          expect(sent.status).toBe(200);
        };
        const base = await baselineOf("steer+banana", prompt, undefined, sendSteer);
        const first = await k.startCore();
        const h = await harness(SPEED);
        const id = await newTask(h, prompt);
        await k.startTask(id);
        await sendSteer(id);
        // Sent: the server holds it in its inbox until the tool step reaches a boundary, so it is not delivered yet.
        await k.until(async () => {
          const sid = k.runRowsOf(id)[0]!.opencode_session_id;
          return sid ? (await serverApi(h, `/api/session/${sid}/inbox`)).length > 0 : false;
        }, 30_000, "the steer to wait in the server's inbox");
        // (A server turn's steer has no `queued_inputs` row: the server's inbox is where it waits. The launch prompt has one, delivered long ago.)
        expect(k.messagesOf(id).map((m) => [m.source, m.state])).toEqual([["launch", "delivered"]]);
        const sid = k.runRowsOf(id)[0]!.opencode_session_id!;
        expect((await serverApi(h, `/api/session/${sid}/inbox`)).length).toBe(1); // sent, held by the server, not delivered

        await k.killCore(first);
        await k.startCore();
        await k.untilSettled(id, 150_000);
        expect((await k.runsOf(id)).map((r) => r.status)).toEqual(["succeeded"]);
        const snap = k.snapshotOf(id, (d) => RECONNECT.test(d));
        expect(normalizeIds(snap.view)).toEqual(base);
        const text = k.eventsRawOf(id).filter((e) => e.stream === "assistant").map((e) => e.data).join("\n");
        expect(text.split("[steer: BANANA]").length).toBe(2); // once
        expect((await serverApi(h, `/api/session/${sid}/inbox`)).length).toBe(0); // delivered, nothing left
        expect((await k.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded"]);
        await k.api("DELETE", `/tasks/${id}`);
      },
      175_000,
    );

    if (want("K11")) test(
      "K11: quit with the tasks kept, then reopen: the busy server stays, the turn is joined, the rows equal an uninterrupted run",
      async () => {
        const base = await baselineOf("steer", `go ${OC_MARKERS.steer}`, undefined, noDrive);
        const first = await k.startCore();
        const h = await harness(SPEED);
        const id = await newTask(h, `go ${OC_MARKERS.steer}`);
        await k.startTask(id);
        await k.until(() => toolOpen(id), 60_000, "the turn's tool step");
        const runId = (await k.runsOf(id))[0]!.id;
        const server = serverState(h);

        await k.quitCore(first);
        expect(first.proc.exitCode).toBe(0);
        expect(k.pidAlive(server.hostPid ?? -1)).toBe(true);
        expect(k.runRowsOf(id)[0]!.status).toBe("running");

        await k.startCore();
        await k.until(() => reconnected(id), 60_000, "the reattach breadcrumb");
        await k.untilSettled(id, 120_000);
        expect((await k.runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]);
        const snap = k.snapshotOf(id, (d) => RECONNECT.test(d));
        expect(snap.dropped.length).toBe(1);
        expect(normalizeIds(snap.view)).toEqual(base);
        expect((await k.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded"]);
        await k.api("DELETE", `/tasks/${id}`);
      },
      175_000,
    );

    if (want("K10c")) test(
      "K10 (core closed): the core is killed, then the server's host: boot finds no server, orphans the run, the card goes to Ready",
      async () => {
        const first = await k.startCore();
        const h = await harness(SPEED);
        const id = await newTask(h, `go ${OC_MARKERS.slow}`);
        await k.startTask(id);
        await k.until(() => toolOpen(id), 60_000, "the turn's tool step");
        const [host] = k.hostsOfServers();
        expect(host).toBeDefined();
        await k.killCore(first);
        killServerHost(host!);
        await k.until(() => !k.pidAlive(host!.hostPid) && (host!.agentPid === null || !k.pidAlive(host!.agentPid)), 60_000, "the server host and the server to be gone");

        await k.startCore();
        await k.until(() => k.runRowsOf(id)[0]!.status !== "running", 90_000, "boot to settle the run");
        expect(k.runRowsOf(id)[0]!.status).toBe("orphaned");
        expect(await k.columnOf(id)).toBe("ready");
        expect((await k.runsOf(id)).length).toBe(1);
        await k.api("DELETE", `/tasks/${id}`);
      },
      170_000,
    );

    if (want("K10a")) test(
      "K10 (core alive): the server's host is killed: the core gives up on the server, the run fails, the next message starts a new server and resumes the session",
      async () => {
        await k.startCore();
        const h = await harness(SPEED);
        const id = await newTask(h, `go ${OC_MARKERS.slow}`);
        await k.startTask(id);
        await k.until(() => toolOpen(id), 60_000, "the turn's tool step");
        const sid = k.runRowsOf(id)[0]!.opencode_session_id!;
        const [host] = k.hostsOfServers();
        killServerHost(host!);
        await k.until(() => k.runRowsOf(id)[0]!.status !== "running", 240_000, "the run to settle after its server died");
        expect(k.runRowsOf(id)[0]!.status).toBe("failed");
        expect(await k.columnOf(id)).toBe("ready");
        expect(k.eventsRawOf(id).some((e) => e.stream === "status" && e.data.startsWith("OpenCode server connection lost"))).toBe(true);
        expect(sid).toMatch(/^ses_/);

        // The title's second half: the next message starts a new server and resumes THE SAME session (the run row's id, and the id the
        // new server holds), it does not open a fresh conversation.
        const firstRunId = (await k.runsOf(id))[0]!.id;
        const sent = await k.api<{ delivered?: boolean }>("POST", `/runs/${firstRunId}/input`, { line: "go on" });
        expect(sent.status).toBe(200);
        await k.until(async () => (await k.runsOf(id)).length === 2, 90_000, "the second run");
        await k.untilSettled(id, 150_000);
        const rows = k.runRowsOf(id);
        expect(rows.map((r) => r.status)).toEqual(["failed", "succeeded"]);
        expect(rows[1]!.opencode_session_id).toBe(sid);
        const [fresh] = k.hostsOfServers();
        expect(fresh, "a new server host").toBeDefined();
        expect(fresh!.hostPid).not.toBe(host!.hostPid);
        await k.api("DELETE", `/tasks/${id}`);
      },
      // S61: 110 to 125 s on a developer's machine. The unit's watchdog is 360 s by default and 480 s under CI's `--unit-timeout-ms 240000` (`ci.yml`, `test-ci.ts`), so a runner twice as slow still passes.
      300_000,
    );
  });
}
