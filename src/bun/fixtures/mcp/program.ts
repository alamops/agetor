// An MCP server that is a program: JSON lines on stdin and stdout. It greets first, as some do, and says which variables it got.
console.log("ready to serve");
const text = new TextDecoder();
let rest = "";
process.stdin.on("data", (chunk: Buffer) => {
  const lines = (rest + text.decode(chunk, { stream: true })).split("\n");
  rest = lines.pop()!;
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    const result =
      msg.method === "initialize" ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "program", version: "1" } }
      : msg.method === "tools/list" ? { tools: [{ name: "whoami", description: "Who it runs as.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] }
      : { content: [{ type: "text", text: `token ${process.env.TEST_TOKEN}, core token ${process.env.AGETOR_API_TOKEN ?? "none"}` }] };
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
  }
});
