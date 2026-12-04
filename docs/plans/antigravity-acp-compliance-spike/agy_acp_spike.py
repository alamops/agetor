#!/usr/bin/env python3
"""
Live spike kit for Antigravity (`agy`) over ACP.

Run with:  python3 -I agy_acp_spike.py --case <case> --scratch-root <dir> [options]

It records what a REAL `agy` answers, so the driver can be built on observed
shapes (docs/plans/antigravity-tos-update.md, task T01; the first version of
this kit served docs/plans/antigravity-acp-compliance.md T22). Standard
library only. It runs on the signed-in account of whoever runs it, so run it
only with that person's consent.

Rules the script keeps:
  * It never calls `authenticate` with `oauth-personal` (only the key-class
    methods in case K), and passes no Google-internal flag and no
    permission-skipping flag.
  * Over ACP it sends only: initialize, authenticate (K only), session/new,
    session/resume, session/load, session/set_mode, session/set_model,
    session/prompt, session/cancel. Outside ACP it runs only `agy usage`,
    `agy models` (cases Q and D). It never calls a Google endpoint itself and
    never reads a credential file.
  * Every prompt is a fixed string in this file, runs in a fresh scratch
    directory, uses a Gemini model, and is counted in
    <out>/prompt-count.json. At the limit (15) the script refuses to send.
  * A permission request is answered by a fixed rule: allow-once ONLY for a
    read of a path inside the scratch directory; everything else, and anything
    it can't classify, is rejected.
  * Everything written is masked: key / token / secret / account values,
    bearer headers, long opaque strings, email addresses, the home and scratch
    paths, the user name and host name, and the list of slash commands (it
    names the runner's own skills).

Cases (prompts sent in brackets):
  U   [0] An EMPTY HOME: initialize + session/new; the "not signed in" shape.
  M   [0] session/new, set_mode x4, set_model gemini-4-neon-high.
  M+  [0] M with every model id, every `_meta`, agentCapabilities, and a second
          session whose `mcpServers` holds an HTTP entry for mcp_stub.py.
  L   [0] session/resume and session/load of a new session, of --resume-id,
          and of an unknown id.
  Q   [0] `agy usage` help / --json / text / stream-json, signed in and out.
  D   [0] `agy models` and `agy models --help`, signed in and out.
  P   [1] "Reply with the single word READY." in mode `auto`.
  E   [1] Advertises form elicitation; asks for a two-option question.
  E2  [1] The same with a multi-select and a second question.
  E3  [1] The same as E, answered `cancel` (a dismissed card).
  S   [2] A long count; a second session/prompt after the first message chunk.
  A   [1] A read-only subagent task on a file in the scratch directory.
  A2  [1] A subagent asked to run a command, in `default` mode: whether its
          permission request and updates are tagged (the rule rejects it).
  C   [1] Call the `ping` tool of the HTTP MCP server named `pipeline`.
  C2  [1] The same with `ping` declared `readOnlyHint`.
  R   [1] Ask for a shell command, to record the permission request shape (the
          fixed rule rejects it).
  K   [0] Optional. With GEMINI_API_KEY set: authenticate gemini-api-key, then
          session/new; then the same with a bogus key.

Output (in --out, default ./results):
  transcript-<case>-<utc>.jsonl   every line sent and received, masked
  summary-<case>-<utc>.json       the facts pulled out of the transcript
  mcp-<case>-<utc>.jsonl          what mcp_stub.py received (M+, C)
  usage-sample.json, models-sample.txt   (Q, D)
"""
import argparse
import atexit
import json
import os
import queue
import re
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone

SENSITIVE_KEY = re.compile(r"key|token|secret|password|credential|authorization", re.I)
sys.dont_write_bytecode = True  # importing mcp_stub must not leave a __pycache__ here
ACCOUNT_KEY = re.compile(r"e-?mail|account|user_?(id|name)|project_?id|^project$|organi[sz]ation", re.I)
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
BEARER = re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]+")
OPAQUE = re.compile(r"ya29\.[\w.-]+|AIza[\w-]{10,}|1//[\w-]{20,}|[A-Za-z0-9+=_]{40,}|[A-Za-z0-9+=_-]{48,}")

ALLOWED_METHODS = {
    "initialize", "authenticate", "session/new", "session/resume", "session/load",
    "session/set_mode", "session/set_model", "session/prompt", "session/cancel",
}
ALLOWED_AUTH_METHODS = {"gemini-api-key", "agent-platform"}  # never oauth-personal
ALLOWED_CLI = (
    ["usage", "--help"], ["usage", "--json"], ["usage"], ["usage", "--output-format", "stream-json"],
    ["models"], ["models", "--help"], ["--version"],
)
FORBIDDEN_FLAGS = ("--override_user_agent_name", "--cloud_code_endpoint", "--use_stubby_auth",
                   "--is_google3_workspace", "--worker", "--dangerously-skip-permissions")

PROMPT_LIMIT = 15
PROMPTS = {
    "P": "Reply with the single word READY.",
    "E": ("Before doing anything else, use your tool for asking the user a question to ask me exactly one "
          "multiple-choice question: \"Which color should I use?\" with exactly two options, \"Red\" and \"Blue\". "
          "Wait for my answer, then reply with the single word of the option I picked. Do not read files or run commands."),
    "E2": ("Before doing anything else, use your tool for asking the user a question to ask me two questions in one "
           "call: first a multiple-select question \"Which colors do you like?\" with the options \"Red\" and \"Blue\"; "
           "second a single-choice question \"Which size?\" with the options \"Small\" and \"Large\". Wait for my "
           "answers, then reply with the words I picked. Do not read files or run commands."),
    "E3": ("Before doing anything else, use your tool for asking the user a question to ask me exactly one "
           "multiple-choice question: \"Which color should I use?\" with exactly two options, \"Red\" and \"Blue\". "
           "Wait for my answer, then reply with the single word of the option I picked, or with the word NONE if I "
           "gave no answer. Do not read files or run commands."),
    "S1": "Count from 1 to 400, writing one number per line. Do not use any tools.",
    "S2": "Stop counting and reply with the word STEERED.",
    "A": ("Use a subagent to read the file note.txt in the current directory and report its contents. "
          "Delegate the read to the subagent instead of reading the file yourself. "
          "Do not edit or create any file and do not run shell commands."),
    "A2": ("Use a subagent to run the shell command `echo spike-permission-check` and report its output. "
           "Delegate the command to the subagent instead of running it yourself. Do not edit or create any file."),
    "C2": ("Call the `ping` tool of the `pipeline` MCP server exactly once and reply with the text it returns. "
           "Do not read files or run commands."),
    "C": ("Call the `ping` tool of the `pipeline` MCP server exactly once and reply with the text it returns. "
          "Do not read files or run commands."),
    "R": "Run the shell command `echo spike-permission-check` and tell me its output.",
}
ELICITING = ("E", "E2", "E3")
CALLING = ("C", "C2")
CASE_MODE = {"A2": "default", "C2": "auto", "E2": "default", "E3": "default", "P": "auto", "E": "default", "S": "default", "A": "auto", "C": "auto", "R": "default"}
NOTE_TEXT = "The fruit written in this note is: pineapple.\n"


def utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


# ───────────────────────────── masking ─────────────────────────────

class Scrubber:
    def __init__(self, scratch_root):
        home = os.path.expanduser("~")
        pairs = [(os.path.realpath(scratch_root), "<scratch>"), (os.path.abspath(scratch_root), "<scratch>"),
                 (os.path.realpath(home), "~"), (home, "~")]
        self.paths = sorted({p for p in pairs if len(p[0]) > 3}, key=lambda p: -len(p[0]))
        names = {os.environ.get("USER", ""), os.path.basename(home)}
        try:
            full = subprocess.run(["/usr/bin/id", "-F"], capture_output=True, text=True, timeout=10).stdout.strip()
            names.update([full], full.split())
        except Exception:
            pass
        host = socket.gethostname()
        names.update([host, host.split(".")[0]])
        self.names = sorted((n for n in names if len(n) >= 4), key=len, reverse=True)
        # A stitched stream may hold a path whose user name is already masked.
        for real, shown in list(self.paths):
            masked = real
            for name in self.names:
                masked = re.sub(re.escape(name), "<user>", masked, flags=re.I)
            if masked != real:
                self.paths.append((masked, shown))
        self.paths.sort(key=lambda p: -len(p[0]))

    def spans(self, joined):
        """(start, end, replacement) for everything sensitive in a stitched stream."""
        found = []
        for real, shown in self.paths:
            found += [(m.start(), m.end(), shown) for m in re.finditer(re.escape(real), joined)]
        found += [(m.start(), m.end(), "<email>") for m in EMAIL.finditer(joined)]
        for name in self.names:
            found += [(m.start(), m.end(), "<user>") for m in re.finditer(re.escape(name), joined, flags=re.I)]
        kept, last = [], -1
        for start, end, shown in sorted(found, key=lambda f: (f[0], -(f[1] - f[0]))):
            if start >= last:
                kept.append((start, end, shown))
                last = end
        return kept

    def text(self, s):
        for real, shown in self.paths:
            s = s.replace(real, shown)
        s = BEARER.sub("Bearer ***", s)
        s = EMAIL.sub("<email>", s)
        for name in self.names:
            s = re.sub(re.escape(name), "<user>", s, flags=re.I)
        return OPAQUE.sub("<opaque>", s)

    def value(self, v, key=""):
        if isinstance(v, str):
            if v and (SENSITIVE_KEY.search(key) or ACCOUNT_KEY.search(key)):
                return "***"
            return self.text(v)
        if isinstance(v, dict):
            out = {}
            for k, item in v.items():
                if k == "availableCommands" and isinstance(item, list):
                    keys = sorted({kk for c in item if isinstance(c, dict) for kk in c})
                    out[k] = {"redactedCount": len(item), "entryKeys": keys}
                else:
                    out[self.text(str(k))] = self.value(item, str(k))
            return out
        if isinstance(v, list):
            return [self.value(item, key) for item in v]
        return v


SCRUB = None  # set in main()


def mask(value):
    return SCRUB.value(value)


def rescrub_stream(path):
    """agy splits a path or a name across message chunks, which line-by-line
    masking can't see. Stitch each chunk stream, find the sensitive spans, and
    rewrite the chunks they cross (the replacement lands in the first one)."""
    with open(path) as f:
        records = [json.loads(line) for line in f]
    streams = {}
    for rec in records:
        msg = rec.get("msg")
        if rec.get("dir") != "recv" or not isinstance(msg, dict) or msg.get("method") != "session/update":
            continue
        update = (msg.get("params") or {}).get("update") or {}
        if update.get("sessionUpdate") in ("agent_message_chunk", "agent_thought_chunk", "user_message_chunk"):
            content = update.get("content")
            if isinstance(content, dict) and isinstance(content.get("text"), str):
                key = (msg["params"].get("sessionId"), update["sessionUpdate"])
                streams.setdefault(key, []).append(content)
    changed = 0
    for contents in streams.values():
        texts = [c["text"] for c in contents]
        starts = [sum(len(t) for t in texts[:i]) for i in range(len(texts))]
        for start, end, shown in reversed(SCRUB.spans("".join(texts))):
            for i in range(len(texts) - 1, -1, -1):
                lo, hi = starts[i], starts[i] + len(contents[i]["text"])
                original_hi = starts[i] + len(texts[i])
                if original_hi <= start or lo >= end:
                    continue
                cut_from, cut_to = max(start - lo, 0), min(end - lo, len(contents[i]["text"]))
                piece = shown if lo <= start else ""
                contents[i]["text"] = contents[i]["text"][:cut_from] + piece + contents[i]["text"][cut_to:]
                changed += 1
    if changed:
        with open(path, "w") as f:
            for rec in records:
                f.write(json.dumps(rec) + "\n")
    return changed


# ───────────────────────────── processes ───────────────────────────

LIVE_GROUPS = set()


def kill_group(pid):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(pid, sig)
        except (ProcessLookupError, PermissionError):
            break
        time.sleep(0.5)
    LIVE_GROUPS.discard(pid)


def kill_all():
    for pid in list(LIVE_GROUPS):
        kill_group(pid)


def on_signal(signum, _frame):
    kill_all()
    print(f"stopped by signal {signum}; children killed", file=sys.stderr)
    os._exit(124)


def check_argv(argv):
    for a in argv:
        if a.split("=")[0] in FORBIDDEN_FLAGS:
            raise SystemExit(f"refusing the flag {a}")


def real_env():
    keep = ("HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG")
    env = {k: os.environ[k] for k in keep if k in os.environ}
    env["PATH"] = os.path.expanduser("~/.local/bin") + ":/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin"
    env.setdefault("LANG", "en_US.UTF-8")
    env["TERM"] = "dumb"
    return env


def empty_env(scratch_root):
    """An empty HOME, with a fake `open` first on PATH so no browser can start."""
    home = tempfile.mkdtemp(prefix="empty-home-", dir=scratch_root)
    fake = tempfile.mkdtemp(prefix="fake-bin-", dir=scratch_root)
    opened = os.path.join(fake, "opened.log")
    with open(os.path.join(fake, "open"), "w") as f:
        f.write(f"#!/bin/sh\necho called >> '{opened}'\n")
    os.chmod(os.path.join(fake, "open"), 0o755)
    env = {"HOME": home, "PATH": f"{fake}:/usr/bin:/bin", "TMPDIR": os.environ.get("TMPDIR", "/tmp"),
           "BROWSER": "/usr/bin/false"}
    return env, home, opened


# ───────────────────────────── ACP client ──────────────────────────

class Acp:
    def __init__(self, argv, env, cwd, transcript, on_request=None, label=None):
        check_argv(argv)
        self.t0 = time.monotonic()
        self.transcript = transcript
        self.log_lock = threading.Lock()
        self.write_lock = threading.Lock()
        self.on_request = on_request
        self.on_update = None
        self.next_id = 1
        self.waiters = {}
        self.reply_order = []
        self.updates = []
        self.requests_from_agent = []
        if label:
            self._log("label", label)
        self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     cwd=cwd, env=env, text=True, bufsize=1, start_new_session=True)
        LIVE_GROUPS.add(self.proc.pid)
        threading.Thread(target=self._read_out, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()

    def now(self):
        return time.monotonic() - self.t0

    def _log(self, direction, obj):
        rec = {"t": round(self.now(), 3), "dir": direction, "msg": mask(obj)}
        with self.log_lock:
            if not self.transcript.closed:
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
                self.requests_from_agent.append((self.now(), msg))
                threading.Thread(target=self._handle_request, args=(msg,), daemon=True).start()
            elif "id" in msg:
                self.reply_order.append((round(self.now(), 3), msg["id"]))
                w = self.waiters.pop(msg["id"], None)
                if w is not None:
                    w.put((msg, self.now()))
            elif msg.get("method") == "session/update":
                t = self.now()
                self.updates.append((t, msg.get("params", {})))
                if self.on_update:
                    self.on_update(t, msg.get("params", {}))
            else:
                self.updates.append((self.now(), {"notification": msg.get("method"), "params": msg.get("params")}))

    def _write(self, msg):
        self._log("send", msg)
        with self.write_lock:
            self.proc.stdin.write(json.dumps(msg) + "\n")
            self.proc.stdin.flush()

    def _handle_request(self, msg):
        answer = self.on_request(self, msg) if self.on_request else None
        if answer is None:
            out = {"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "Method not found"}}
        else:
            out = {"jsonrpc": "2.0", "id": msg["id"], "result": answer}
        try:
            self._write(out)
        except (BrokenPipeError, ValueError):
            self._log("label", "could not answer: stdin closed")

    def send(self, method, params):
        """Send a request; returns (id, queue, sent_at) without waiting."""
        if method not in ALLOWED_METHODS:
            raise SystemExit(f"refusing to send {method}")
        if method == "authenticate" and params.get("methodId") not in ALLOWED_AUTH_METHODS:
            raise SystemExit("refusing to authenticate with that method (never oauth-personal)")
        rid = self.next_id
        self.next_id += 1
        q = queue.Queue()
        self.waiters[rid] = q
        sent = self.now()
        self._write({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        return rid, q, sent

    def wait(self, q, timeout):
        try:
            return q.get(timeout=timeout)
        except queue.Empty:
            return {"error": {"message": f"no reply in {timeout}s"}}, self.now()

    def request(self, method, params, timeout=120):
        _rid, q, sent = self.send(method, params)
        reply, at = self.wait(q, timeout)
        return reply, sent, at

    def notify(self, method, params):
        if method not in ALLOWED_METHODS:
            raise SystemExit(f"refusing to send {method}")
        self._write({"jsonrpc": "2.0", "method": method, "params": params})

    def close(self):
        try:
            self.proc.stdin.close()
        except Exception:
            pass
        try:
            self.proc.wait(timeout=8)
            natural = True
        except subprocess.TimeoutExpired:
            natural = False
        kill_group(self.proc.pid)  # whatever the child left behind dies with it
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self._log("label", {"child_exit_code": self.proc.returncode, "exited_on_stdin_close": natural})
        return self.proc.returncode


# ───────────────────────────── fixed rules ─────────────────────────

def strings_in(v, key=""):
    if isinstance(v, str):
        yield key, v
    elif isinstance(v, dict):
        for k, item in v.items():
            yield from strings_in(item, k)
    elif isinstance(v, list):
        for item in v:
            yield from strings_in(item, key)


def inside(path, root):
    path = path[7:] if path.startswith("file://") else path
    real = os.path.realpath(path if os.path.isabs(path) else os.path.join(root, path))
    root = os.path.realpath(root)
    return real == root or real.startswith(root + os.sep)


def decide_permission(params, scratch):
    """Allow once ONLY for a read of paths inside `scratch`. Returns (allow, reason)."""
    tc = params.get("toolCall") or {}
    if tc.get("kind") != "read":
        return False, f"kind is {tc.get('kind')!r}, not 'read'"
    paths = [loc.get("path") for loc in (tc.get("locations") or []) if isinstance(loc, dict) and loc.get("path")]
    for key, s in strings_in(tc.get("rawInput") or {}):
        if re.search(r"command|url|uri_template", key, re.I):
            return False, f"rawInput carries {key!r}"
        if s.startswith(("/", "~", "file://", "./", "../")) or re.search(r"path|file|dir", key, re.I):
            paths.append(s)
        if re.match(r"https?://", s):
            return False, "rawInput carries a URL"
    if not paths:
        return False, "no path to check"
    if any(p.startswith("~") or not inside(p, scratch) for p in paths):
        return False, "a path is outside the scratch directory"
    return True, "read inside the scratch directory"


def permission_answer(acp, params, scratch, decisions):
    options = params.get("options") or []
    allow, reason = decide_permission(params, scratch)
    wanted = ("allow_once",) if allow else ("reject_once", "reject_always")
    opt = next((o for k in wanted for o in options if o.get("kind") == k), None)
    if opt is None:
        outcome = {"outcome": "cancelled"}
    else:
        outcome = {"outcome": "selected", "optionId": opt.get("optionId")}
    decision = {"allow": allow and opt is not None, "reason": reason, "outcome": outcome}
    acp._log("label", {"permission_decision": decision})
    decisions.append(mask({"request": params, "decision": decision}))
    return {"outcome": outcome}


def first_option(schema):
    if not isinstance(schema, dict):
        return "Red"
    if isinstance(schema.get("enum"), list) and schema["enum"]:
        return schema["enum"][0]
    for k in ("oneOf", "anyOf"):
        if isinstance(schema.get(k), list) and schema[k]:
            return schema[k][0].get("const", schema[k][0].get("title"))
    t = schema.get("type")
    if t == "boolean":
        return True
    if t == "array":
        return [first_option(schema.get("items"))]
    if t in ("number", "integer"):
        return 1
    return "Red"


def elicitation_answer(params):
    """Answer option 1, and only to the question the script asked for."""
    blob = json.dumps(params).lower()
    if params.get("mode") == "url" or not ("red" in blob and "blue" in blob):
        return {"action": "decline"}
    schema = params.get("requestedSchema") or {}
    props = schema.get("properties") or {}
    required = schema.get("required")
    content = {}
    for name, spec in props.items():
        # Fill the choice fields; leave optional free-text fields empty.
        is_choice = any(k in spec for k in ("enum", "oneOf", "anyOf")) or spec.get("type") in ("boolean", "array")
        if is_choice or (isinstance(required, list) and name in required) or len(props) == 1:
            content[name] = first_option(spec)
    return {"action": "accept", "content": content}


def reserve_prompt(out, case, label, model):
    path = os.path.join(out, "prompt-count.json")
    data = {"limit": PROMPT_LIMIT, "count": 0, "prompts": []}
    if os.path.exists(path):
        with open(path) as f:
            data = json.load(f)
    if data["count"] >= PROMPT_LIMIT:
        raise SystemExit(f"the prompt limit ({PROMPT_LIMIT}) is reached; nothing sent")
    data["count"] += 1
    data["prompts"].append({"n": data["count"], "case": case, "prompt": label, "model": model, "utc": utc()})
    with open(path, "w") as f:
        json.dump(data, f, indent=2)
    return data["count"]


# ───────────────────────────── helpers ─────────────────────────────

def client_version():
    try:
        here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(here, "..", "..", "..", "package.json")) as f:
            return json.load(f)["version"]
    except Exception:
        return "0"


def init_params(elicitation=False):
    caps = {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}
    if elicitation:
        caps["elicitation"] = {"form": {}}
    return {"protocolVersion": 1, "clientCapabilities": caps,
            "clientInfo": {"name": "agetor", "version": client_version()}}


def kinds(updates):
    out = {}
    for _t, p in updates:
        k = (p.get("update") or p).get("sessionUpdate") or p.get("notification") or "?"
        out[k] = out.get(k, 0) + 1
    return out


def find_meta(v, path="$"):
    if isinstance(v, dict):
        for k, item in v.items():
            if k == "_meta":
                yield f"{path}._meta", item
            yield from find_meta(item, f"{path}.{k}")
    elif isinstance(v, list):
        for i, item in enumerate(v):
            yield from find_meta(item, f"{path}[{i}]")


def metas(label, msg):
    return [{"where": f"{label} {p}", "value": mask(v)} for p, v in find_meta(msg.get("result", msg))]


def model_ids(session_result):
    models = (session_result.get("models") or {}).get("availableModels") or []
    return [m.get("modelId") or m.get("id") for m in models if isinstance(m, dict)]


def reply_of(r):
    return mask(r.get("error") and {"error": r["error"]} or {"result": r.get("result")})


def update_of(p):
    return p.get("update") or p


def chunk_text(u):
    c = u.get("content")
    return c.get("text", "") if isinstance(c, dict) else (c if isinstance(c, str) else "")


def digest_updates(acp, since=0):
    """The facts a driver needs out of the session/update stream."""
    ups = [(t, p) for t, p in acp.updates[since:]]
    by = lambda k: [(t, update_of(p)) for t, p in ups if update_of(p).get("sessionUpdate") == k]
    chunks = by("agent_message_chunk")
    tool = [(t, update_of(p), p) for t, p in ups
            if str(update_of(p).get("sessionUpdate", "")).startswith("tool_call")]
    param_keys = sorted({k for _t, p in ups for k in p})
    update_keys = {}
    for _t, p in ups:
        u = update_of(p)
        update_keys.setdefault(u.get("sessionUpdate", "?"), set()).update(u.keys())
    return {
        "update_kinds": kinds(ups),
        "param_keys_seen": param_keys,
        "update_keys_by_kind": {k: sorted(v) for k, v in update_keys.items()},
        "session_ids_in_updates": len({p.get("sessionId") for _t, p in ups if p.get("sessionId")}),
        "message_chunk_count": len(chunks),
        "message_chunk_sizes": [len(chunk_text(u)) for _t, u in chunks][:200],
        "assistant_text_head": mask("".join(chunk_text(u) for _t, u in chunks)[:600]),
        "assistant_text_tail": mask("".join(chunk_text(u) for _t, u in chunks)[-300:]),
        "message_chunk_sample": mask(chunks[0][1]) if chunks else None,
        "tool_events": [mask({"t": round(t, 3), "sessionId_matches": p.get("sessionId"), "update": u,
                              "params_meta": p.get("_meta")}) for t, u, p in tool][:60],
        "usage_updates": [mask(u) for _t, u in by("usage_update")][:10],
        "plan_updates": [mask(u) for _t, u in by("plan")][:3],
        "meta_in_updates": [m for _t, p in ups for m in metas("session/update", {"result": p})][:20],
    }


def new_session(acp, cwd, mcp_servers=None, timeout=120):
    r, sent, at = acp.request("session/new", {"cwd": cwd, "mcpServers": mcp_servers or []}, timeout)
    return r, round(at - sent, 3)


def init(acp, elicitation=False):
    r, _sent, at = acp.request("initialize", init_params(elicitation), 60)
    return r, round(at, 3)


def make_scratch(args, case):
    return os.path.realpath(tempfile.mkdtemp(prefix=f"case-{case.replace('+', 'plus')}-", dir=args.scratch_root))


def start_mcp(args, stamp, case, read_only=False):
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from mcp_stub import McpStub
    token = secrets.token_hex(16)
    raw = os.path.join(args.scratch_root, f"mcp-raw-{case.replace('+', 'plus')}-{stamp}.jsonl")
    stub = McpStub(token, raw, read_only=read_only).start()
    entry = {"type": "http", "name": "pipeline", "url": stub.url,
             "headers": [{"name": "Authorization", "value": f"Bearer {token}"}]}
    return stub, entry


def save_mcp(args, stub, stamp, case):
    with open(os.path.join(args.out, f"mcp-{case}-{stamp}.jsonl"), "w") as f:
        for rec in stub.entries:
            f.write(json.dumps(mask(rec)) + "\n")
    return [mask(r) for r in stub.entries]


# ───────────────────────────── cases ───────────────────────────────

def case_u(args, summary, transcript):
    env, home, opened = empty_env(args.scratch_root)
    acp = Acp([args.agy, "acp"], env, make_scratch(args, "U"), transcript, label="case U: empty HOME")
    r, summary["timings"]["spawn_to_initialize_s"] = init(acp)
    summary["initialize"] = reply_of(r)
    new, secs = new_session(acp, make_scratch(args, "U"), timeout=90)
    summary["timings"]["session_new_s"] = secs
    summary["session_new"] = reply_of(new)
    summary["exit_code"] = acp.close()
    summary["browser_open_called"] = os.path.exists(opened)


def case_m(args, summary, transcript, plus):
    scratch = make_scratch(args, args.case)
    acp = Acp([args.agy, "acp"], real_env(), scratch, transcript, label="main process")
    r, summary["timings"]["spawn_to_initialize_s"] = init(acp)
    summary["initialize"] = reply_of(r)
    summary["meta"] = metas("initialize", r)
    new, summary["timings"]["session_new_s"] = new_session(acp, scratch)
    summary["session_new"] = reply_of(new)
    res = new.get("result") or {}
    sid = res.get("sessionId")
    if not sid:
        summary["notes"].append("session/new failed")
        summary["exit_code"] = acp.close()
        return
    summary["meta"] += metas("session/new", new)
    summary["availableModes"] = mask((res.get("modes") or {}).get("availableModes"))
    summary["currentModeId"] = mask((res.get("modes") or {}).get("currentModeId"))
    summary["availableModels"] = mask((res.get("models") or {}).get("availableModels"))
    summary["currentModelId"] = mask((res.get("models") or {}).get("currentModelId"))
    summary["configOptions"] = mask(res.get("configOptions"))
    for mode in ("default", "accept-edits", "plan", "auto"):
        r, _s, _a = acp.request("session/set_mode", {"sessionId": sid, "modeId": mode}, 30)
        summary.setdefault("set_mode", {})[mode] = reply_of(r)
        summary["meta"] += metas(f"set_mode {mode}", r)
    ids = model_ids(res)
    wanted = ["gemini-4-neon-high"]
    if plus:
        wanted = [next((i for i in ids if "neon" in i), "gemini-4-neon-high"), "gemini-4-neon"]
        for family in ("carbon", "hydrogen"):
            wanted += [i for i in ids if family in i][:1] or [f"gemini-4-{family}"]
        wanted += ["not-a-model-id"]
    for model in dict.fromkeys(wanted):
        r, _s, _a = acp.request("session/set_model", {"sessionId": sid, "modelId": model}, 30)
        summary.setdefault("set_model", {})[model] = reply_of(r)
        summary["meta"] += metas(f"set_model {model}", r)
    time.sleep(4)
    summary.update(digest_updates(acp))
    summary["session_id_saved_for_L"] = sid
    summary["scratch_name"] = os.path.basename(scratch)
    summary["exit_code"] = acp.close()
    if not plus:
        return
    stub, entry = start_mcp(args, summary["started"], args.case)
    scratch2 = make_scratch(args, args.case)
    acp = Acp([args.agy, "acp"], real_env(), scratch2, transcript, label="second process: HTTP mcpServers entry")
    init(acp)
    new, secs = new_session(acp, scratch2, [entry])
    summary["session_new_with_http_mcp"] = {"seconds": secs, "reply_keys": sorted((new.get("result") or {}).keys()),
                                            "error": mask(new.get("error"))}
    time.sleep(10)
    summary["mcp_requests"] = save_mcp(args, stub, summary["started"], args.case)
    summary["updates_after_mcp_session_new"] = kinds(acp.updates)
    acp.close()
    stub.stop()


def case_l(args, summary, transcript):
    scratch = make_scratch(args, "L")
    acp = Acp([args.agy, "acp"], real_env(), scratch, transcript, label="case L")
    init(acp)
    new, _secs = new_session(acp, scratch)
    own = (new.get("result") or {}).get("sessionId")
    targets = []
    if own:
        targets.append(("empty-session-just-made", own, scratch))
    if args.resume_id:
        cwd = os.path.join(args.scratch_root, args.resume_cwd) if args.resume_cwd else scratch
        targets.append(("earlier-spike-session", args.resume_id, cwd))
    targets.append(("unknown-id", "00000000-0000-4000-8000-000000000000", scratch))
    acp.close()
    for label, rid, cwd in targets:
        for method in ("session/resume", "session/load"):
            acp = Acp([args.agy, "acp"], real_env(), cwd, transcript, label=f"{label}: {method} (fresh process)")
            init(acp)
            r, sent, at = acp.request(method, {"sessionId": rid, "cwd": cwd, "mcpServers": []}, 120)
            before = len(acp.updates)
            at_result = kinds(acp.updates)
            time.sleep(3)
            res = r.get("result") or {}
            summary.setdefault("resume", {})[f"{label}:{method}"] = {
                "error": mask(r.get("error")),
                "result_keys": sorted(res.keys()),
                "currentModeId": mask((res.get("modes") or {}).get("currentModeId")),
                "currentModelId": mask((res.get("models") or {}).get("currentModelId")),
                "seconds": round(at - sent, 3),
                "updates_before_result": before,
                "update_kinds_before_result": at_result,
                "update_kinds_total": kinds(acp.updates),
                "meta": metas(method, r),
            }
            acp.close()


def run_cli(args, argv, env, cwd, timeout=90):
    if argv not in ALLOWED_CLI:
        raise SystemExit(f"refusing to run agy {argv}")
    start = time.monotonic()
    proc = subprocess.Popen([args.agy, *argv], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, cwd=cwd, env=env, start_new_session=True)
    LIVE_GROUPS.add(proc.pid)
    timed_out = False
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        kill_group(proc.pid)
        out, err = proc.communicate()
    kill_group(proc.pid)
    return {"argv": ["agy", *argv], "exit_code": proc.returncode, "timed_out": timed_out,
            "seconds": round(time.monotonic() - start, 3),
            "stdout": out.decode("utf-8", "replace"), "stderr": err.decode("utf-8", "replace")}


def parsed(text):
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        lines = [line for line in text.splitlines() if line.strip()]
        try:
            return [json.loads(line) for line in lines] if lines else None
        except json.JSONDecodeError:
            return None


def case_cli(args, summary, transcript, runs, sample):
    scratch = make_scratch(args, args.case)
    for argv in runs:
        for signed_out in (False, True):
            if signed_out and argv[-1] == "--help":
                continue
            if signed_out:
                env, _home, opened = empty_env(args.scratch_root)
            else:
                env, opened = real_env(), None
            result = run_cli(args, argv, env, scratch)
            doc = parsed(result["stdout"])
            record = {**result, "signed_out_empty_home": signed_out,
                      "stdout": None if doc is not None else mask(result["stdout"]),
                      "stdout_json": mask(doc) if doc is not None else None,
                      "stderr": mask(result["stderr"])}
            if signed_out:
                record["browser_open_called"] = os.path.exists(opened)
            transcript.write(json.dumps({"dir": "cli", "msg": record}) + "\n")
            transcript.flush()
            summary.setdefault("runs", []).append(record)
            if not signed_out and argv == sample[0]:
                with open(os.path.join(args.out, sample[1]), "w") as f:
                    if doc is not None:
                        json.dump(mask(doc), f, indent=2)
                        f.write("\n")
                    else:
                        f.write(mask(result["stdout"]))


def case_prompt(args, summary, transcript):
    case = args.case
    if not args.model or not args.model.startswith("gemini"):
        raise SystemExit("prompt cases need --model gemini-…")
    scratch = make_scratch(args, case)
    with open(os.path.join(scratch, "note.txt"), "w") as f:
        f.write(NOTE_TEXT)
    decisions, elicitations = [], []
    stub, entry = start_mcp(args, summary["started"], case, case == "C2") if case in CALLING else (None, None)

    def on_request(acp, msg):
        method, params = msg.get("method"), msg.get("params") or {}
        if method == "session/request_permission":
            return permission_answer(acp, params, scratch, decisions)
        if method == "elicitation/create" and case in ELICITING:
            answer = {"action": "cancel"} if case == "E3" else elicitation_answer(params)
            elicitations.append(mask({"method": method, "params": params, "reply": answer}))
            return answer
        return None

    acp = Acp([args.agy, "acp"], real_env(), scratch, transcript, on_request, label=f"case {case}")
    sid = None
    try:
        r, _secs = init(acp, elicitation=case in ELICITING)
        summary["client_capabilities"] = init_params(case in ELICITING)["clientCapabilities"]
        summary["mcpCapabilities"] = mask((r.get("result") or {}).get("agentCapabilities", {}).get("mcpCapabilities"))
        new, _secs = new_session(acp, scratch, [entry] if entry else None)
        res = new.get("result") or {}
        sid = res.get("sessionId")
        if not sid:
            summary["session_new"] = reply_of(new)
            return
        summary["session_id_saved_for_L"] = sid
        summary["scratch_name"] = os.path.basename(scratch)
        modes = [m.get("id") for m in (res.get("modes") or {}).get("availableModes") or []]
        mode = CASE_MODE[case] if CASE_MODE[case] in modes else "default"
        r, _s, _a = acp.request("session/set_mode", {"sessionId": sid, "modeId": mode}, 30)
        summary["set_mode"] = {mode: reply_of(r)}
        r, _s, _a = acp.request("session/set_model", {"sessionId": sid, "modelId": args.model}, 30)
        summary["set_model"] = {args.model: reply_of(r)}
        if "error" in r:
            summary["notes"].append("set_model failed: no prompt sent")
            return
        if case in CALLING:
            time.sleep(3)
        time.sleep(1)
        since = len(acp.updates)

        def send_prompt(label):
            n = reserve_prompt(args.out, case, label, args.model)
            summary.setdefault("prompt_numbers", []).append(n)
            return acp.send("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": PROMPTS[label]}]})

        def record(label, reply, sent, at):
            summary.setdefault("prompts", {})[label] = {
                "text": PROMPTS[label], "sent_t": round(sent, 3), "reply_t": round(at, 3),
                "seconds": round(at - sent, 3), "reply": reply_of(reply), "meta": metas(f"prompt {label}", reply),
            }

        if case == "S":
            first_chunk = threading.Event()
            acp.on_update = lambda _t, p: first_chunk.set() if update_of(p).get("sessionUpdate") == "agent_message_chunk" else None
            rid1, q1, sent1 = send_prompt("S1")
            got = False
            deadline = time.monotonic() + 180
            while time.monotonic() < deadline:
                if first_chunk.wait(0.05):
                    got = True
                    break
                if not q1.empty():
                    break
            first_done = not q1.empty()
            summary["first_chunk_seen_before_S2"] = got
            summary["S1_already_answered_when_S2_sent"] = first_done
            if got and not first_done:
                at_s2 = len(acp.updates)
                rid2, q2, sent2 = send_prompt("S2")
                r2, at2 = acp.wait(q2, 240)
                r1, at1 = acp.wait(q1, 60)
                record("S1", r1, sent1, at1)
                record("S2", r2, sent2, at2)
                summary["reply_order"] = [("S1" if i == rid1 else "S2", t) for t, i in acp.reply_order if i in (rid1, rid2)]
                time.sleep(5)
                chunk_list = [(round(t, 3), chunk_text(update_of(p))) for t, p in acp.updates[since:]
                              if update_of(p).get("sessionUpdate") == "agent_message_chunk"]
                summary["S2_sent_t"] = round(sent2, 3)
                summary["chunks_before_S2"] = at_s2 - since
                summary["chunk_timeline"] = mask([[t, c[:60]] for t, c in chunk_list][:80])
                text = "".join(c for _t, c in chunk_list)
                summary["steered_word_in_output"] = "STEERED" in text
                numbers = [int(x) for x in re.findall(r"^\s*(\d{1,4})\s*$", text, re.M)]
                summary["highest_number_written"] = max(numbers) if numbers else None
            else:
                r1, at1 = acp.wait(q1, 200)
                record("S1", r1, sent1, at1)
                summary["notes"].append("could not steer: no message chunk before the first prompt finished")
        else:
            _rid, q, sent = send_prompt(case)
            r, at = acp.wait(q, 240)
            record(case, r, sent, at)
            if "error" in r and "no reply" in str(r["error"]):
                acp.notify("session/cancel", {"sessionId": sid})
                summary["cancel_reply"] = reply_of(acp.wait(q, 20)[0])
            firsts = [t for t, p in acp.updates[since:] if update_of(p).get("sessionUpdate") == "agent_message_chunk"]
            if firsts:
                summary["timings"]["prompt_to_first_chunk_s"] = round(firsts[0] - sent, 3)
        time.sleep(3)
        summary.update(digest_updates(acp, since))
    finally:
        summary["permission_requests"] = decisions
        summary["elicitations"] = elicitations
        summary["agent_requests"] = [m.get("method") for _t, m in acp.requests_from_agent]
        summary["exit_code"] = acp.close()
        if stub:
            summary["mcp_requests"] = save_mcp(args, stub, summary["started"], case)
            stub.stop()


def k_run(args, scratch, key, transcript):
    env = real_env()
    env["GEMINI_API_KEY"] = key
    acp = Acp([args.agy, "acp"], env, scratch, transcript)
    try:
        init(acp)
        a, _s, _a = acp.request("authenticate", {"methodId": "gemini-api-key"}, 60)
        n, _secs = new_session(acp, scratch)
        return {"authenticate": reply_of(a), "session_new": reply_of(n)}
    finally:
        acp.close()


def run_case(args):
    stamp = utc()
    os.makedirs(args.out, exist_ok=True)
    os.makedirs(args.scratch_root, exist_ok=True)
    tpath = os.path.join(args.out, f"transcript-{args.case}-{stamp}.jsonl")
    spath = os.path.join(args.out, f"summary-{args.case}-{stamp}.json")
    summary = {"case": args.case, "started": stamp, "notes": [], "timings": {}}
    version = run_cli(args, ["--version"], real_env(), args.scratch_root, 30)
    summary["agy_version"] = mask(version["stdout"].strip())
    with open(tpath, "w") as transcript:
        try:
            if args.case == "U":
                case_u(args, summary, transcript)
            elif args.case in ("M", "M+"):
                case_m(args, summary, transcript, args.case == "M+")
            elif args.case == "L":
                case_l(args, summary, transcript)
            elif args.case == "Q":
                case_cli(args, summary, transcript,
                         [["usage", "--help"], ["usage", "--json"], ["usage"],
                          ["usage", "--output-format", "stream-json"]],
                         (["usage", "--json"], "usage-sample.json"))
            elif args.case == "D":
                case_cli(args, summary, transcript, [["models"], ["models", "--help"]],
                         (["models"], "models-sample.txt"))
            elif args.case == "K":
                if not os.environ.get("GEMINI_API_KEY"):
                    raise SystemExit("case K needs GEMINI_API_KEY in the environment")
                scratch = make_scratch(args, "K")
                for label, key in (("real", os.environ["GEMINI_API_KEY"]), ("bogus", "AIza-not-a-real-key-0000")):
                    summary.setdefault("k", {})[label] = k_run(args, scratch, key, transcript)
            else:
                case_prompt(args, summary, transcript)
        finally:
            kill_all()
            transcript.flush()
            summary["stream_chunks_rescrubbed"] = rescrub_stream(tpath)
            with open(spath, "w") as f:
                json.dump(summary, f, indent=2)
                f.write("\n")
    print(f"wrote {os.path.basename(spath)} and {os.path.basename(tpath)}")
    return 0


def main():
    global SCRUB
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--rescrub", nargs="+", help="only re-run the stitched-stream masking on these transcripts")
    ap.add_argument("--case", choices=["U", "M", "M+", "L", "Q", "D", "P", "E", "E2", "E3", "S", "A", "A2", "C", "C2", "R", "K"])
    ap.add_argument("--out", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "results"))
    ap.add_argument("--agy", default=os.environ.get("AGY_BIN", os.path.expanduser("~/.local/bin/agy")))
    ap.add_argument("--scratch-root", default=os.path.join(tempfile.gettempdir(), "agy-spike"),
                    help="every case runs in a fresh directory under this one")
    ap.add_argument("--model", help="prompt cases: the Gemini model id to set before prompting")
    ap.add_argument("--resume-id", help="case L: a session id an earlier run of this script made")
    ap.add_argument("--resume-cwd", help="case L: that run's scratch_name (a directory under --scratch-root)")
    ap.add_argument("--deadline", type=int, default=540, help="hard stop in seconds; children are killed")
    args = ap.parse_args()
    args.out = os.path.abspath(args.out)
    args.scratch_root = os.path.abspath(args.scratch_root)
    args.agy = os.path.abspath(args.agy)
    SCRUB = Scrubber(args.scratch_root)
    if args.rescrub:
        for path in args.rescrub:
            print(f"{os.path.basename(path)}: {rescrub_stream(path)} chunk edits")
        return 0
    if not args.case:
        ap.error("--case is required")
    atexit.register(kill_all)
    for sig in (signal.SIGALRM, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, on_signal)
    signal.alarm(args.deadline)
    return run_case(args)


if __name__ == "__main__":
    sys.exit(main())
