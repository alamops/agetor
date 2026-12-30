/** An MCP server that is a program on this computer, as a transport of the SDK. Its own one starts processes past `coreSpawn`. */
import { homedir } from "node:os";
import { type JSONRPCMessage, ReadBuffer, serializeMessage, type Transport } from "@modelcontextprotocol/client";
import { childEnv, coreSpawn } from "../core-spawn.ts";

/** How long a program has to end by itself once nobody talks to it, and then after it was told to. Both fit into a quit (`quit-budget.ts`). */
const LEAVE_MS = 800;
const STDERR_CHARS = 2_000;

async function* chunks(from: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = from.getReader();
  for (let got = await reader.read(); !got.done; got = await reader.read()) yield got.value;
}

export class ProgramTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: Transport["onmessage"];
  /** The end of what it wrote about itself. */
  said = "";
  private child: ReturnType<typeof coreSpawn> | null = null;
  private readonly buffer = new ReadBuffer();

  constructor(private readonly command: string[], private readonly env: Record<string, string>) {}

  start(): Promise<void> {
    const child = coreSpawn(this.command, { cwd: homedir(), env: childEnv(this.env), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    this.child = child;
    void this.read(child.stdout as ReadableStream<Uint8Array>);
    void this.listen(child.stderr as ReadableStream<Uint8Array>);
    void child.exited.then(() => {
      this.child = null;
      this.onclose?.();
    });
    return Promise.resolve();
  }

  private async read(from: ReadableStream<Uint8Array>): Promise<void> {
    try {
      for await (const chunk of chunks(from)) {
        this.buffer.append(Buffer.from(chunk));
        for (;;) {
          let message: JSONRPCMessage | null;
          try {
            message = this.buffer.readMessage();
          } catch (e) {
            // A line that is not a message, such as a greeting: the next one can be.
            this.onerror?.(e as Error);
            continue;
          }
          if (message === null) break;
          this.onmessage?.(message);
        }
      }
    } catch (e) {
      this.onerror?.(e as Error);
      void this.close();
    }
  }

  private async listen(from: ReadableStream<Uint8Array>): Promise<void> {
    const text = new TextDecoder();
    try {
      for await (const chunk of chunks(from)) this.said = (this.said + text.decode(chunk, { stream: true })).slice(-STDERR_CHARS);
    } catch {
      // It ended.
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin || typeof stdin === "number") throw new Error("the program has ended");
    void stdin.write(serializeMessage(message));
    await stdin.flush();
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    const { stdin } = child;
    if (stdin && typeof stdin !== "number") await Promise.resolve(stdin.end()).catch(() => {});
    const over = () => Promise.race([child.exited.then(() => true), Bun.sleep(LEAVE_MS).then(() => false)]);
    if (await over()) return;
    child.kill();
    if (!(await over())) child.kill("SIGKILL");
  }
}
