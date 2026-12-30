// The terminals of a task or a project on one phone (docs/architecture/phone-terminal.md): which one it shows, how fast it hears of what is
// printed there, and what it does in it. It is one more panel over the same shells, which go on without it.

import type { TerminalAct, TerminalMessages, TerminalOwner } from "@agetor/remote-protocol/terminal";
import { crewFileScopes } from "../../../shared/crew-lead.ts";
import { isMultiRepoTask } from "../../../shared/multi-repo.ts";
import type { TerminalTab } from "../../../shared/types.ts";
import { crews, tasks } from "../../db-async.ts";
import { closeTerminal, createCrewTerminal, createTerminal, getTerminal, holdForPhone, listCrewTerminals, listTerminals, onTerminalsChange, type PhoneHold } from "../../terminals.ts";
import { Screen } from "./screen.ts";

/** Screens that the phone has not drawn yet. */
const MOST_UNDER_WAY = 2;
/** No new screen while this much still waits to leave. */
const MOST_QUEUED_BYTES = 64 * 1024;
const GAP_MS = 40;
/** What a program prints at once comes in several parts. */
const TOGETHER_MS = 4;

type Out = "terminal-state" | "terminal-screen" | "terminal-note" | "terminal-over";
export interface TerminalPhone {
  name: string;
  send<T extends Out>(type: T, body: Omit<TerminalMessages[T], "view">): void;
  queuedBytes(): number;
  /** Whether another terminal may come on the screen by itself. */
  mayTurn(): boolean;
  /** Nothing comes after it. */
  over(reason: TerminalMessages["terminal-over"]["reason"]): void;
}

type Place = TerminalMessages["terminal-state"]["places"][number];

/** Where a new shell can start, when there is a choice. Null when the owner is not there. */
async function placesOf(owner: TerminalOwner): Promise<Place[] | null> {
  if (owner.kind === "crew") {
    const crew = await crews.get(owner.id);
    return crew && crewFileScopes(crew.folders).map(({ dir, name }) => ({ id: dir, name }));
  }
  const task = await tasks.get(owner.id);
  if (!task) return null;
  return isMultiRepoTask(task) ? (task.repositories ?? []).map(({ name }) => ({ id: name, name })) : [];
}

export class TerminalView {
  shown: string | null = null;
  private hold: PhoneHold | null = null;
  private screen: Screen | null = null;
  private size: { cols: number; rows: number } | null = null;
  private n = 0;
  private drawnN = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sentAt = 0;
  private closed = false;
  private opening = false;
  private told = "";
  private readonly stopListening: () => void;

  private constructor(private readonly owner: TerminalOwner, private places: Place[], private readonly phone: TerminalPhone) {
    this.stopListening = onTerminalsChange(() => this.tell());
  }

  static async open(owner: TerminalOwner, phone: TerminalPhone): Promise<TerminalView | null> {
    const places = await placesOf(owner);
    return places && new TerminalView(owner, places, phone);
  }

  tabs(): TerminalTab[] {
    return this.owner.kind === "crew" ? listCrewTerminals(this.owner.id) : listTerminals(this.owner.id);
  }

  has = (tab: string): boolean => this.tabs().some((t) => t.id === tab);

  /** Says which terminals there are, when that is something new. */
  tell(): void {
    if (this.closed) return;
    const tabs = this.tabs().map(({ id, title, cwd, repoName }) => ({ id, title: (repoName ? `${title} · ${repoName}` : title).slice(0, 300), folder: cwd.slice(0, 4000) }));
    const state = { tabs, shown: this.shown, places: this.places };
    const key = JSON.stringify(state);
    if (key === this.told) return;
    this.told = key;
    this.phone.send("terminal-state", state);
  }

  /** The phone has this much room for the terminal. The first time it gets the newest one, or a new one. */
  show({ tab, cols, rows }: Pick<TerminalMessages["terminal-show"], "tab" | "cols" | "rows">): void {
    const isFirst = this.size === null;
    this.size = { cols, rows };
    if (tab !== null && tab !== this.shown) return this.turn(tab);
    if (isFirst && this.shown === null) {
      const newest = this.tabs().at(-1);
      if (newest) this.turn(newest.id);
      else void this.create(null);
      return;
    }
    // Before it reads what was printed for the size it had, it takes no other.
    if (this.screen && this.hold && this.ready) {
      this.screen.resize(this.size);
      this.hold.resize(this.size);
    }
  }

  private ready = false;

  private turn(tab: string | null): void {
    this.letGo();
    if (tab !== null && this.size && getTerminal(tab) && this.has(tab)) {
      const hold = holdForPhone(tab, this.phone.name, {
        data: (chunk) => this.screen?.write(chunk),
        end: (reason) => {
          this.hold = null;
          if (reason === "gone") return this.next();
          this.close();
          this.phone.over(reason);
        },
      });
      if (hold) this.read(tab, hold);
    }
    this.tell();
  }

  private read(tab: string, hold: PhoneHold): void {
    this.shown = tab;
    this.hold = hold;
    const screen = new Screen(hold.size(), {
      recent: hold.recent,
      // A program that asks hears one answer.
      answer: (text) => void (hold.hasPanel() || hold.write(text)),
      changed: () => this.plan(),
    });
    this.screen = screen;
    // While it reads, more may be printed: that comes behind it.
    void screen.start(this.size!).then(() => {
      if (this.screen !== screen) return;
      this.ready = true;
      screen.resize(this.size!);
      hold.resize(this.size!);
      this.plan();
    });
  }

  /** The shell on the screen ended. */
  private next(): void {
    // Its last tab is out of the list by now.
    this.turn(this.phone.mayTurn() ? (this.tabs().at(-1)?.id ?? null) : null);
  }

  private letGo(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.ready = false;
    this.screen?.close();
    this.screen = null;
    const { hold } = this;
    this.hold = null;
    this.shown = null;
    hold?.release();
  }

  // ── What is printed there ───────────────────────────────────────────────────────────────────────────────────

  drawn(n: number): void {
    if (n <= this.n) this.drawnN = Math.max(this.drawnN, n);
    this.plan();
  }

  private plan(): void {
    if (this.timer || !this.ready || this.n - this.drawnN >= MOST_UNDER_WAY) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, Math.max(TOGETHER_MS, this.sentAt + GAP_MS - Date.now()));
  }

  private flush(): void {
    const { screen, shown } = this;
    if (!screen || !shown || !this.ready) return;
    if (screen.isDrawing || this.phone.queuedBytes() > MOST_QUEUED_BYTES) {
      this.sentAt = Date.now();
      return this.plan();
    }
    try {
      const update = screen.next();
      if (!update) return;
      this.sentAt = Date.now();
      this.phone.send("terminal-screen", { tab: shown, n: ++this.n, ...update });
    } catch (e) {
      // This is a timer: what isn't caught here ends the core. The message says which field was wrong, and nothing of what it holds.
      console.warn(`[agetor:terminal] a screen could not be sent to a phone: ${(e as Error).message}`);
      this.close();
      this.phone.over("failed");
    }
  }

  // ── What the user does ───────────────────────────────────────────────────────────────────────────────────────

  act(act: TerminalAct): void {
    if (act.kind === "new") return void this.create(act.place);
    if (act.kind === "close") return void (this.has(act.tab) && closeTerminal(act.tab));
    if (act.tab === this.shown && this.screen && this.ready) this.hold?.write(this.screen.encode(act));
  }

  private async create(place: string | null): Promise<void> {
    if (this.opening) return;
    this.opening = true;
    try {
      const { owner } = this;
      const made = await (owner.kind === "crew" ? createCrewTerminal(owner.id, { folder: place }) : createTerminal(owner.id, { repo: place }));
      if ("error" in made) this.note(made.error);
      else if (!this.closed) this.turn(made.id);
    } catch (e) {
      console.warn(`[agetor:terminal] a terminal did not open for a phone: ${(e as Error).message}`);
      this.note("The terminal could not be opened.");
    } finally {
      this.opening = false;
    }
  }

  private note(text: string): void {
    if (!this.closed) this.phone.send("terminal-note", { text: text.slice(0, 1000) });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopListening();
    this.letGo();
  }
}
