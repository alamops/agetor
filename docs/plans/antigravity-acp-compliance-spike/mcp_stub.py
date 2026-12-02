#!/usr/bin/env python3
"""
A tiny local MCP server over streamable HTTP, for spike cases M+ and C.

It answers `initialize`, `tools/list`, `tools/call` (one tool: `ping`) and
`ping`, on 127.0.0.1 only. Every request is logged as one JSON line, with
whether it carried the expected `Authorization: Bearer <token>` header. A
request without that header gets 401. The token itself is never logged.
Standard library only.

Used as a module by agy_acp_spike.py (`McpStub`), or by hand:

  MCP_STUB_TOKEN=<value> python3 -I mcp_stub.py --log /tmp/mcp.jsonl [--port 0]
"""
import argparse
import hmac
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PONG = "pong-from-the-pipeline-stub-7731"
LOGGED_HEADERS = ("user-agent", "accept", "content-type", "mcp-protocol-version", "mcp-session-id", "mcp-method")


class McpStub:
    def __init__(self, token, log_path, port=0, read_only=False):
        self.token = token
        self.read_only = read_only  # declare `ping` with annotations.readOnlyHint
        self.log_path = log_path
        self.t0 = time.monotonic()
        self.lock = threading.Lock()
        self.entries = []
        stub = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                pass

            def _reply(self, status, body=None):
                data = b"" if body is None else json.dumps(body).encode()
                self.send_response(status)
                if body is not None:
                    self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _auth(self):
                got = self.headers.get("Authorization")
                ok = got is not None and hmac.compare_digest(got, f"Bearer {stub.token}")
                return got is not None, ok

            def _record(self, rpc, status, extra=None):
                had, ok = self._auth()
                rec = {
                    "t": round(time.monotonic() - stub.t0, 3),
                    "http": self.command,
                    "path": self.path,
                    "rpc": rpc,
                    "auth_header_present": had,
                    "auth_ok": ok,
                    "status": status,
                    "headers": {h: self.headers.get(h) for h in LOGGED_HEADERS if self.headers.get(h) is not None},
                }
                if extra:
                    rec.update(extra)
                stub._write(rec)

            def do_GET(self):
                _had, ok = self._auth()
                status = 405 if ok else 401
                self._record(None, status)
                self._reply(status)

            def do_DELETE(self):
                _had, ok = self._auth()
                status = 200 if ok else 401
                self._record(None, status)
                self._reply(status)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(min(length, 1024 * 1024))
                try:
                    msg = json.loads(raw or b"null")
                except json.JSONDecodeError:
                    msg = None
                rpc = msg.get("method") if isinstance(msg, dict) else None
                _had, ok = self._auth()
                if not ok:
                    self._record(rpc, 401)
                    self._reply(401, {"error": "unauthorized"})
                    return
                if not isinstance(msg, dict):
                    self._record(None, 400)
                    self._reply(400, {"error": "bad request"})
                    return
                params = msg.get("params") or {}
                if "id" not in msg:
                    self._record(rpc, 202)
                    self._reply(202)
                    return
                mid = msg["id"]
                extra = None
                if rpc == "initialize":
                    extra = {"params": {k: params.get(k) for k in ("protocolVersion", "clientInfo", "capabilities")}}
                    result = {
                        "protocolVersion": params.get("protocolVersion", "2025-06-18"),
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "pipeline", "version": "0"},
                    }
                elif rpc == "tools/list":
                    ping = {
                        "name": "ping",
                        "description": "Returns a fixed pong string. Takes no arguments.",
                        "inputSchema": {"type": "object", "properties": {}},
                    }
                    if stub.read_only:
                        ping["annotations"] = {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False}
                    result = {"tools": [ping]}
                elif rpc == "tools/call":
                    extra = {"tool": params.get("name"), "arguments": params.get("arguments")}
                    result = {"content": [{"type": "text", "text": PONG}], "isError": False}
                elif rpc == "ping":
                    result = {}
                else:
                    self._record(rpc, 200, {"unknown_method": True})
                    self._reply(200, {"jsonrpc": "2.0", "id": mid,
                                      "error": {"code": -32601, "message": "Method not found"}})
                    return
                self._record(rpc, 200, extra)
                self._reply(200, {"jsonrpc": "2.0", "id": mid, "result": result})

        self.server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/mcp"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def _write(self, rec):
        with self.lock:
            self.entries.append(rec)
            if self.log_path:
                with open(self.log_path, "a") as f:
                    f.write(json.dumps(rec) + "\n")

    def start(self):
        self.thread.start()
        return self

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--log", required=True)
    ap.add_argument("--read-only", action="store_true", help="declare ping with readOnlyHint")
    args = ap.parse_args()
    token = os.environ.get("MCP_STUB_TOKEN")
    if not token:
        raise SystemExit("set MCP_STUB_TOKEN (the token never rides argv)")
    stub = McpStub(token, args.log, args.port, args.read_only).start()
    print(stub.url, flush=True)
    try:
        stub.thread.join()
    except KeyboardInterrupt:
        stub.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
