#!/usr/bin/env python3
"""Stdlib-only streamable-HTTP MCP stub for the per-launch registration spike (V11).

Server name `pipeline`, one tool: `ping`. POST only, plain JSON responses, no
session id. A request without the expected bearer token gets 401.

    MCP_STUB_TOKEN=... python3 mcp_stub.py --port 0 --port-file p --log l.jsonl

The token is read from the environment, never from argv, and is never written
anywhere: the log records only whether it matched. `--result` is the text the
`ping` tool returns, so a reply that quotes it proves the round trip.
"""

import argparse
import hmac
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = os.environ.get("MCP_STUB_TOKEN", "")
LOCK = threading.Lock()
ARGS = None

# Deliberately no `annotations` (no readOnlyHint): the real `delegate` tool is
# not read-only, so a client's approval rules must be seen for the worst case.
PING_TOOL = {
    "name": "ping",
    "description": "Return a fixed reply string.",
    "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
}


def log(entry):
    entry = {"t": time.strftime("%H:%M:%S"), **entry}
    line = json.dumps(entry, sort_keys=False)
    with LOCK:
        with open(ARGS.log, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def _auth(self):
        value = self.headers.get("Authorization")
        if value is None:
            return "absent"
        expected = "Bearer " + TOKEN
        return "match" if TOKEN and hmac.compare_digest(value.encode(), expected.encode()) else "mismatch"

    def _base(self, auth):
        return {
            "http": self.command,
            "path": self.path,
            "auth": auth,
            "ua": self.headers.get("User-Agent"),
            "accept": self.headers.get("Accept"),
            "protocolHeader": self.headers.get("MCP-Protocol-Version"),
        }

    def _send(self, status, body=None, headers=None):
        data = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        if body is not None:
            self.send_header("Content-Type", "application/json")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if data:
            self.wfile.write(data)

    def _refuse_method(self):
        auth = self._auth()
        status = 401 if auth != "match" else 405
        log({**self._base(auth), "status": status})
        self._send(status, headers={"Allow": "POST"} if status == 405 else None)

    def do_GET(self):
        self._refuse_method()

    def do_DELETE(self):
        self._refuse_method()

    def do_POST(self):
        auth = self._auth()
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        try:
            payload = json.loads(raw or b"null")
        except ValueError:
            payload = None
        messages = payload if isinstance(payload, list) else [payload]
        methods = [m.get("method") for m in messages if isinstance(m, dict)]
        if auth != "match":
            log({**self._base(auth), "rpc": methods, "status": 401})
            self._send(401, {"error": "unauthorized"})
            return
        replies = []
        for msg in messages:
            if not isinstance(msg, dict):
                replies.append({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}})
                continue
            reply = self._rpc(msg, auth)
            if reply is not None:
                replies.append(reply)
        if not replies:
            self._send(202)
            return
        self._send(200, replies if isinstance(payload, list) else replies[0])

    def _rpc(self, msg, auth):
        method = msg.get("method")
        params = msg.get("params") or {}
        rid = msg.get("id")
        entry = {**self._base(auth), "rpc": method}
        if method == "initialize":
            entry["clientInfo"] = params.get("clientInfo")
            entry["requestedProtocol"] = params.get("protocolVersion")
            entry["clientCapabilities"] = params.get("capabilities")
        if method == "tools/call":
            entry["tool"] = params.get("name")
        if "id" not in msg:
            log({**entry, "status": 202})
            return None
        log({**entry, "status": 200})
        ok = lambda result: {"jsonrpc": "2.0", "id": rid, "result": result}
        if method == "initialize":
            return ok({
                "protocolVersion": params.get("protocolVersion") or "2025-06-18",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "pipeline", "version": "0"},
            })
        if method == "tools/list":
            return ok({"tools": [PING_TOOL]})
        if method == "tools/call":
            if params.get("name") != "ping":
                return {"jsonrpc": "2.0", "id": rid, "error": {"code": -32602, "message": "unknown tool"}}
            return ok({"content": [{"type": "text", "text": ARGS.result}], "isError": False})
        if method == "ping":
            return ok({})
        return {"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "method not found"}}


def main():
    global ARGS
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--port-file", required=True)
    parser.add_argument("--log", required=True)
    parser.add_argument("--result", default="pong")
    ARGS = parser.parse_args()
    if not TOKEN:
        sys.exit("MCP_STUB_TOKEN is not set")
    server = ThreadingHTTPServer(("127.0.0.1", ARGS.port), Handler)
    server.daemon_threads = True
    with open(ARGS.port_file, "w", encoding="utf-8") as fh:
        fh.write(str(server.server_address[1]))
    server.serve_forever()


if __name__ == "__main__":
    main()
