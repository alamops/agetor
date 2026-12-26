// The shell of an Android device, over one `adb shell` that stays open: a
// command takes some milliseconds in it, and a new one each time half a second.

import { coreSpawn } from "../core-spawn.ts";

export class ShellError extends Error {}

/** The first adb starts a server for all. The emulator starts one too, and of two at the same moment one gives up: nothing it was asked for was done, and the next one finds the other's. */
const NO_SERVER = /didn't ACK|cannot connect to daemon|failed to start daemon/;
const TRIES = 5;

/** In quotes, so that the shell takes it as it is. */
export const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

interface Open {
  write(line: string): void;
  end(): void;
}

export class AdbShell {
  #open: Open | null = null;
  #waiting: { line: string; mark: string; done: (said: string, code: number) => void; lost: (e: Error) => void }[] = [];
  #marks = 0;
  #failed = 0;
  #closed = false;

  constructor(
    private readonly adb: string,
    private readonly serial: string,
  ) {}

  /** What it says, or an error with it. Those that are asked at the same time run one after the other. */
  run(command: string): Promise<string> {
    if (this.#closed) return Promise.reject(new ShellError("the device is gone"));
    this.#open ??= this.#start();
    const mark = `done-${++this.#marks}:`;
    const line = `{ ${command}\n} 2>&1 </dev/null; echo "${mark}$?"\n`;
    return new Promise((resolve, reject) => {
      this.#waiting.push({ line, mark, done: (said, code) => (code === 0 ? resolve(said) : reject(new ShellError(said.trim().slice(0, 500) || `it ended with ${code}`))), lost: reject });
      this.#open!.write(line);
    });
  }

  #start(): Open {
    // For adb it is offline for some moments more after its system has started.
    const proc = coreSpawn([this.adb, "-s", this.serial, "wait-for-device", "shell"], { stdio: ["pipe", "pipe", "pipe"] });
    const stdin = proc.stdin as Bun.FileSink;
    const open: Open = {
      write: (line) => {
        // One that ended says so below.
        for (const sent of [stdin.write(line), stdin.flush()]) void Promise.resolve(sent).catch(() => {});
      },
      end: () => proc.kill(),
    };
    const listen = async () => {
      const decoder = new TextDecoder();
      let said = "";
      for await (const part of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
        said += decoder.decode(part, { stream: true });
        for (let next = this.#waiting[0]; next; next = this.#waiting[0]) {
          const at = said.indexOf(next.mark);
          const end = at < 0 ? -1 : said.indexOf("\n", at);
          if (end < 0) break;
          this.#waiting.shift();
          this.#failed = 0;
          next.done(said.slice(0, at), Number(said.slice(at + next.mark.length, end)));
          said = said.slice(end + 1);
        }
      }
    };
    void Promise.all([listen().catch(() => {}), new Response(proc.stderr as ReadableStream).text().catch(() => "")]).then(async ([, problem]) => {
      if (this.#open === open && NO_SERVER.test(problem) && ++this.#failed < TRIES) {
        // What is asked for meanwhile waits with the rest.
        open.write = () => {};
        await Bun.sleep(500);
        if (!this.#closed) {
          this.#open = this.#start();
          for (const { line } of this.#waiting) this.#open.write(line);
          return;
        }
      }
      if (this.#open === open) this.#open = null;
      for (const { lost } of this.#waiting.splice(0)) lost(new ShellError(problem.trim().slice(0, 500) || "the device is gone"));
    });
    return open;
  }

  close(): void {
    this.#closed = true;
    this.#open?.end();
  }
}
