// A tiny fake agent for the host's tests: `bun fake-agent.ts <mode> [args]`. Test fixture only.
//
//   oneshot <exitCode> [gate]  read stdin to EOF, print `got:<text>` and a line on stderr, exit; with `gate`, wait for that
//                              file before exiting (at most two minutes; `-` is no gate)
//   acp [perm] [delay=<ms>]    JSON-RPC lines on stdio: initialize, session/new, session/prompt (with
//                              an optional permission request first), debug/env; exits on EOF.
//                              slow-setup delays setup replies; session/load never replies.
//   spam <bytes> <lineBytes> [gate] [startGate]  write that much output in lines of that size, then exit 0; with `gate`,
//                              wait for that file before exiting, and with `startGate`, wait for that one before writing
//                              (each at most two minutes, so a failed test leaves nothing behind; `-` is no gate)
//   bigline <bytes> [char] [tail]  one line of that size (of `char`, default y), then `after` if tail is given; exit 0
//   sleep                      print `ready` and wait; SIGTERM ends it
//   stubborn                   print `ready`, ignore SIGTERM

const [mode = "", ...args] = process.argv.slice(2);

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Wait for `file` to exist, at most two minutes. Nothing to wait for when it is missing or `-`. */
async function waitForFile(file: string | undefined): Promise<void> {
  if (!file || file === "-") return;
  for (let i = 0; i < 6000 && !(await Bun.file(file).exists()); i += 1) await Bun.sleep(20);
}

async function writeBig(total: number, lineBytes: number): Promise<void> {
  // Lines of exactly `lineBytes` (newline included), the last one shorter, `total` bytes in all.
  const full = `${"x".repeat(Math.max(0, lineBytes - 1))}\n`;
  const perChunk = Math.max(1, Math.floor(262144 / full.length));
  let left = total;
  while (left > 0) {
    const n = Math.min(perChunk, Math.floor(left / full.length));
    let piece = full.repeat(n);
    const rest = left - piece.length;
    if (rest > 0 && rest < full.length && n < perChunk) piece += `${"x".repeat(rest - 1)}\n`;
    await Bun.write(Bun.stdout, piece);
    left -= piece.length;
  }
}

if (mode === "oneshot") {
  const text = await readAllStdin();
  out(`got:${text}`);
  process.stderr.write("warn-line\n");
  await waitForFile(args[1]);
  process.exit(Number(args[0] ?? 0));
} else if (mode === "acp") {
  const perm = args.includes("perm");
  const delay = Number(args.find((a) => a.startsWith("delay="))?.slice(6) ?? 0);
  const waiting = new Map<string, (r: unknown) => void>();
  let buf = "";
  const handle = async (line: string): Promise<void> => {
    const m = JSON.parse(line) as { id?: number | string; method?: string; params?: { sessionId?: string }; result?: unknown };
    if (m.method === undefined && m.id !== undefined) {
      waiting.get(String(m.id))?.(m.result);
      return;
    }
    if (args.includes("slow-setup") && ["initialize", "session/new", "session/load"].includes(m.method ?? "")) {
      await new Promise((r) => setTimeout(r, 1_200));
    }
    if (m.method === "initialize") out(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }));
    else if (m.method === "session/new") out(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } }));
    else if (m.method === "debug/env") out(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { env: process.env, cwd: process.cwd() } }));
    else if (m.method === "session/prompt") {
      out(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", text: "token=SECRET123 here" } }));
      if (perm) {
        const answer = new Promise((r) => waiting.set("perm1", r));
        out(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "perm1",
            method: "session/request_permission",
            params: { sessionId: "s1", options: [{ optionId: "rej", kind: "reject_once" }, { optionId: "once", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }] },
          }),
        );
        const r = await answer;
        out(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", text: `permission:${JSON.stringify(r)}` } }));
      }
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      out(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }));
    }
  };
  process.stdin.on("data", (d: Buffer) => {
    buf += d.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) void handle(line);
    }
  });
  process.stdin.on("end", () => process.exit(0));
} else if (mode === "spam") {
  await waitForFile(args[3]);
  await writeBig(Number(args[0]), Number(args[1] ?? 100));
  await waitForFile(args[2]);
  process.exit(0);
} else if (mode === "bigline") {
  const n = Number(args[0]);
  const ch = args[1] || "y";
  for (let left = n; left > 0; left -= 8 * 1024 * 1024) await Bun.write(Bun.stdout, ch.repeat(Math.min(left, 8 * 1024 * 1024)));
  await Bun.write(Bun.stdout, "\n");
  if (args[2] === "tail") await Bun.write(Bun.stdout, "after\n");
  process.exit(0);
} else if (mode === "sleep") {
  out("ready");
  setInterval(() => {}, 1000);
} else if (mode === "stubborn") {
  process.on("SIGTERM", () => {});
  out("ready");
  setInterval(() => {}, 1000);
} else {
  process.stderr.write(`unknown mode ${mode}\n`);
  process.exit(64);
}
