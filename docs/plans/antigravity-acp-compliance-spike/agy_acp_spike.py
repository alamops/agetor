#!/usr/bin/env python3
"""
Owner's hand-run spike kit for Antigravity over ACP (T01).

Run with:  python3 -I agy_acp_spike.py --case U|M|L|P|K [options]

It records what a REAL `agy acp` answers, so the driver can be calibrated to it
(docs/plans/antigravity-acp-compliance.md T22). Standard library only.

Rules this script keeps (a person runs it, on their own login):
  * It never calls `authenticate` with `oauth-personal` (only the key-class
    methods in case K), never sends text the person did not type, never answers
    a permission request on its own, and passes no Google-internal flag.
  * It sends only these methods: initialize, authenticate (K only),
    session/new, session/resume, session/load, session/set_mode,
    session/set_model, session/prompt (P only, with text YOU type),
    session/cancel. No tier, quota or usage call.
  * Every transcript line is written with any value whose key matches
    /key|token|secret/i masked.

Cases:
  U  Unauthenticated: an EMPTY HOME. initialize + session/new; records the
     error shape of "not signed in".
  M  Real login: session/new in a scratch dir; records availableModes,
     availableModels and configOptions, then session/set_mode for each of
     default / accept-edits / plan / auto and session/set_model for
     gemini-4-neon-high. No prompt is sent.
  L  Resume: session/resume and session/load of a session id. Pass the id of an
     earlier `agy -p` conversation with --resume-id; the script also tries the
     session id it just created itself, as a baseline.
  P  One prompt that YOU type at this terminal, in mode `default`. Each
     permission request is shown and YOU answer it (number, or n to reject).
     Records the update kinds, chunk sizes, option shapes, stopReason and any
     usage_update.
  K  Optional. With GEMINI_API_KEY set: authenticate gemini-api-key, then
     session/new; then the same with a bogus key, to record the failure shape.

Output (in --out, default ./spike-out):
  transcript-<case>-<utc>.jsonl   every line sent and received, masked
  summary-<case>-<utc>.json       timings (spawn->initialize, ->session/new,
                                  ->first chunk), update-kind counts, notes
Send those files back; they are what T22 calibrates against.
"""
import argparse
import json
import os
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone

SENSITIVE = re.compile(r"key|token|secret", re.I)
ALLOWED_METHODS = {
    "initialize", "authenticate", "session/new", "session/resume", "session/load",
    "session/set_mode", "session/set_model", "session/prompt", "session/cancel",
}
ALLOWED_AUTH_METHODS = {"gemini-api-key", "agent-platform"}  # never oauth-personal
INTERNAL_FLAGS = ("--override_user_agent_name", "--cloud_code_endpoint",
                  "--use_stubby_auth", "--is_google3_workspace", "--worker")


def utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def mask(value, key=""):
    if SENSITIVE.search(key or "") and isinstance(value, (str, int, float)):
        return "***"
    if isinstance(value, dict):
        return {k: mask(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [mask(v, key) for v in value]
    return value


class Acp:
    def __init__(self, argv, env, cwd, transcript, on_request):
        for a in argv:
            if a in INTERNAL_FLAGS:
                raise SystemExit(f"refusing a Google-internal flag: {a}")
        self.t0 = time.monotonic()
        self.transcript = transcript
        self.on_request = on_request
        self.next_id = 1
        self.waiters = {}
        self.updates = []
        self.lock = threading.Lock()
        self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, cwd=cwd, env=env, text=True, bufsize=1)
        threading.Thread(target=self._read_out, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()

    def _log(self, direction, obj):
        rec = {"t": round(time.monotonic() - self.t0, 3), "dir": direction, "msg": mask(obj)}
        self.transcript.write(json.dumps(rec) + "\n")
        self.transcript.flush()

    def _read_err(self):
        for line in self.proc.stderr:
            self._log("stderr", line.rstrip("\n"))

    def _read_out(self):
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                self._log("stdout-nonjson", line)
                continue
            self._log("recv", msg)
            if "id" in msg and "method" in msg:
                threading.Thread(target=self._handle_request, args=(msg,), daemon=True).start()
            elif "id" in msg:
                w = self.waiters.pop(msg["id"], None)
                if w is not None:
                    w.put((msg, time.monotonic() - self.t0))
            elif msg.get("method") == "session/update":
                with self.lock:
                    self.updates.append((time.monotonic() - self.t0, msg.get("params", {})))

    def _handle_request(self, msg):
        result = self.on_request(msg) if self.on_request else None
        if result is None:
            out = {"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "Method not found"}}
        else:
            out = {"jsonrpc": "2.0", "id": msg["id"], "result": result}
        self._log("send", out)
        self.proc.stdin.write(json.dumps(out) + "\n")
        self.proc.stdin.flush()

    def request(self, method, params, timeout=120):
        if method not in ALLOWED_METHODS:
            raise SystemExit(f"refusing to send {method}")
        if method == "authenticate" and params.get("methodId") not in ALLOWED_AUTH_METHODS:
            raise SystemExit("refusing to authenticate with that method (never oauth-personal)")
        rid = self.next_id
        self.next_id += 1
        q = queue.Queue()
        self.waiters[rid] = q
        msg = {"jsonrpc": "2.0", "id": rid, "method": method, "params": params}
        self._log("send", msg)
        sent = time.monotonic() - self.t0
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        try:
            reply, at = q.get(timeout=timeout)
        except queue.Empty:
            return {"error": {"message": f"no reply in {timeout}s"}}, sent, time.monotonic() - self.t0
        return reply, sent, at

    def notify(self, method, params):
        if method not in ALLOWED_METHODS:
            raise SystemExit(f"refusing to send {method}")
        msg = {"jsonrpc": "2.0", "method": method, "params": params}
        self._log("send", msg)
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()

    def close(self):
        try:
            self.proc.stdin.close()
        except Exception:
            pass
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        return self.proc.returncode


def init_params():
    return {
        "protocolVersion": 1,
        "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
        "clientInfo": {"name": "agetor-spike", "version": "0"},
    }


def kinds(updates):
    out = {}
    for _t, p in updates:
        k = (p.get("update") or p).get("sessionUpdate", "?")
        out[k] = out.get(k, 0) + 1
    return out


def run_case(args):
    stamp = utc()
    os.makedirs(args.out, exist_ok=True)
    tpath = os.path.join(args.out, f"transcript-{args.case}-{stamp}.jsonl")
    spath = os.path.join(args.out, f"summary-{args.case}-{stamp}.json")
    scratch = tempfile.mkdtemp(prefix="agy-spike-cwd-")
    summary = {"case": args.case, "started": stamp, "notes": [], "timings": {}}
    env = dict(os.environ)
    if args.case == "U":
        empty = tempfile.mkdtemp(prefix="agy-spike-home-")
        env = {"HOME": empty, "PATH": os.environ.get("PATH", "/usr/bin:/bin")}
        summary["notes"].append("unauthenticated: HOME is an empty directory")
    if args.case == "K" and not os.environ.get("GEMINI_API_KEY"):
        raise SystemExit("case K needs GEMINI_API_KEY in the environment")

    def on_request(msg):
        if msg.get("method") != "session/request_permission":
            return None
        p = msg.get("params", {})
        print("\n--- agy asks for permission ---")
        print(json.dumps(mask(p.get("toolCall", {})), indent=2)[:1500])
        opts = p.get("options", [])
        for i, o in enumerate(opts):
            print(f"  [{i}] {o.get('name')}  (id={o.get('optionId')}, kind={o.get('kind')})")
        choice = input("Your answer (number, or n to reject): ").strip().lower()
        if choice.isdigit() and int(choice) < len(opts):
            return {"outcome": {"outcome": "selected", "optionId": opts[int(choice)]["optionId"]}}
        rej = next((o for o in opts if str(o.get("kind", "")).startswith("reject")), None)
        if rej:
            return {"outcome": {"outcome": "selected", "optionId": rej["optionId"]}}
        return {"outcome": {"outcome": "cancelled"}}

    with open(tpath, "w") as transcript:
        acp = Acp([args.agy, "acp"], env, scratch, transcript, on_request if args.case == "P" else None)
        try:
            reply, sent, at = acp.request("initialize", init_params(), 60)
            summary["timings"]["spawn_to_initialize_s"] = round(at, 3)
            init = reply.get("result", {})
            summary["initialize"] = mask({"agentInfo": init.get("agentInfo"), "authMethods": init.get("authMethods"),
                                          "agentCapabilities": init.get("agentCapabilities")})
            if args.case == "K":
                for label, key in (("real", os.environ.get("GEMINI_API_KEY")), ("bogus", "AIza-not-a-real-key-0000")):
                    transcript.write(json.dumps({"dir": "label", "msg": f"case K run: {label} key"}) + "\n")
                    summary.setdefault("k", {})[label] = k_run(args, scratch, key, transcript)
                return finish(summary, spath, acp)
            if args.case in ("U", "M", "P", "L"):
                new, sent, at = acp.request("session/new", {"cwd": scratch, "mcpServers": []}, 120)
                summary["timings"]["initialize_to_session_new_s"] = round(at - summary["timings"]["spawn_to_initialize_s"], 3)
                summary["session_new"] = mask(new)
                res = new.get("result", {})
                sid = res.get("sessionId")
                print("session/new ->", "ERROR " + json.dumps(new.get("error")) if "error" in new else f"sessionId={sid}")
                if "error" in new:
                    summary["notes"].append("session/new failed: this is the not-signed-in / error shape to send back")
                    return finish(summary, spath, acp)
                if args.case == "M":
                    for mode in ("default", "accept-edits", "plan", "auto"):
                        r, _s, _a = acp.request("session/set_mode", {"sessionId": sid, "modeId": mode}, 30)
                        summary.setdefault("set_mode", {})[mode] = mask(r.get("error") or r.get("result"))
                    r, _s, _a = acp.request("session/set_model", {"sessionId": sid, "modelId": "gemini-4-neon-high"}, 30)
                    summary["set_model_gemini-4-neon-high"] = mask(r.get("error") or r.get("result"))
                if args.case == "L":
                    ids = [("own", sid)] + ([("agy-p", args.resume_id)] if args.resume_id else [])
                    for label, rid in ids:
                        for method in ("session/resume", "session/load"):
                            n0 = len(acp.updates)
                            r, s, a = acp.request(method, {"sessionId": rid, "cwd": scratch, "mcpServers": []}, 120)
                            summary.setdefault("resume", {})[f"{label}:{method}"] = {
                                "reply": mask(r.get("error") or r.get("result")),
                                "seconds": round(a - s, 3),
                                "updates_before_result": len(acp.updates) - n0,
                            }
                if args.case == "P":
                    r, _s, _a = acp.request("session/set_mode", {"sessionId": sid, "modeId": "default"}, 30)
                    summary["set_mode_default"] = mask(r.get("error") or r.get("result"))
                    text = input("\nType the prompt to send to agy (nothing is sent unless you type it): ").strip()
                    if not text:
                        raise SystemExit("no prompt typed; nothing sent")
                    t_send = time.monotonic() - acp.t0
                    r, _s, a = acp.request("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": text}]}, 600)
                    summary["prompt"] = {"stopReason": (r.get("result") or {}).get("stopReason"), "error": mask(r.get("error")),
                                         "seconds": round(a - t_send, 3)}
                    firsts = [t for t, p in acp.updates if (p.get("update") or p).get("sessionUpdate") == "agent_message_chunk"]
                    if firsts:
                        summary["timings"]["prompt_to_first_chunk_s"] = round(firsts[0] - t_send, 3)
                    sizes = []
                    for _t, p in acp.updates:
                        u = p.get("update") or p
                        if u.get("sessionUpdate") == "agent_message_chunk":
                            c = u.get("content")
                            sizes.append(len(c.get("text", "")) if isinstance(c, dict) else len(str(c)))
                    summary["message_chunk_sizes"] = sizes[:200]
            summary["update_kinds"] = kinds(acp.updates)
        finally:
            summary["exit_code"] = acp.close()
    return finish(summary, spath, None)


def k_run(args, scratch, key, transcript):
    env = dict(os.environ)
    env["GEMINI_API_KEY"] = key
    acp = Acp([args.agy, "acp"], env, scratch, transcript, None)
    try:
        acp.request("initialize", init_params(), 60)
        a, _s, _a = acp.request("authenticate", {"methodId": "gemini-api-key"}, 60)
        n, _s, _a = acp.request("session/new", {"cwd": scratch, "mcpServers": []}, 120)
        return {"authenticate": mask(a.get("error") or a.get("result")), "session_new": mask(n.get("error") or n.get("result"))}
    finally:
        acp.close()


def finish(summary, spath, acp):
    if acp is not None:
        summary["exit_code"] = acp.close()
    with open(spath, "w") as f:
        json.dump(summary, f, indent=2)
    print(f"\nWrote {spath}")
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--case", required=True, choices=["U", "M", "L", "P", "K"])
    ap.add_argument("--out", default="spike-out")
    ap.add_argument("--agy", default=os.environ.get("AGY_BIN", "agy"))
    ap.add_argument("--resume-id", help="case L: the id of an earlier `agy -p` conversation")
    return run_case(ap.parse_args())


if __name__ == "__main__":
    sys.exit(main())
