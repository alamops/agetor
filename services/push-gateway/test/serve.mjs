// Runs the built gateway in workerd, under Node: Miniflare is made for Node, and older versions of Bun hang in it.
// `node test/serve.mjs <Miniflare options as JSON> <address that stands in for Apple>`: prints the gateway's address and that of a
// control server for the tests, and stops when its stdin ends.
import { createServer } from "node:http";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";

const [options, apple] = process.argv.slice(2);
const mf = new Miniflare({
  ...convertV4MiniflareOptions({
    ...JSON.parse(options),
    // Every request that the gateway makes. Local workerd has no HTTP/2, so it could not reach the real Apple anyway.
    outboundService: async (request) => {
      const { host, pathname } = new URL(request.url);
      const headers = new Headers([...request.headers, ["x-was-for", host]]);
      for (const name of ["host", "content-length"]) headers.delete(name); // they are about the other connection
      const answer = await fetch(apple + pathname, { method: request.method, headers, body: await request.text() });
      return new Response(await answer.text(), { status: answer.status });
    },
  }),
});
const gateway = await mf.ready;

const control = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    let result = null;
    if (req.url === "/sql") {
      const { sql, values } = JSON.parse(body);
      result = (await (await mf.getD1Database("DB")).prepare(sql).bind(...values).all()).results;
    } else await (await mf.getWorker()).scheduled({ cron: "*/10 * * * *" });
    res.end(JSON.stringify(result));
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
}).listen(0, "127.0.0.1", () => console.log(JSON.stringify({ gateway: gateway.origin, control: `http://127.0.0.1:${control.address().port}` })));

process.stdin.on("end", () => void mf.dispose().then(() => process.exit(0))).resume();
