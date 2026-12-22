"""Local browser/chat bridge. Supports multiple AI agents and actions:
floorplan, routing, reverse_import, and generate_oa (with optional independent review).
"""
import argparse
import hashlib
import struct
import json
import math
import os
import re
import sqlite3
import subprocess
import threading
import sys
import time
import uuid
from functools import lru_cache, partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent

LEASE = 600
MAX_BYTES = 2_000_000
VALID_ACTIONS = {"floorplan", "routing", "reverse_import", "generate_oa"}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def finite(v):
    return type(v) in (int, float) and math.isfinite(v) and abs(v) < 1e10


def current_chat_id(explicit=None):
    if explicit:
        return str(explicit).strip()
    for key in ("FLOORPLAN_CHAT_ID", "CODEX_THREAD_ID", "ANTIGRAVITY_CONVERSATION_ID", "CLAUDE_SESSION_ID"):
        val = os.environ.get(key)
        if val and val.strip():
            return val.strip()
    return None


def detect_agent_name(explicit=None):
    if explicit:
        return str(explicit).strip()
    env_name = os.environ.get("FLOORPLAN_AGENT_NAME")
    if env_name and env_name.strip():
        return env_name.strip()
    if os.environ.get("ANTIGRAVITY_CONVERSATION_ID"):
        return "Antigravity"
    if os.environ.get("CODEX_THREAD_ID"):
        return "Codex"
    if os.environ.get("CLAUDE_SESSION_ID"):
        return "Claude"
    return "AI"


@lru_cache(maxsize=4)
def _load_design_meta(path_str, mtime_ns, size):
    script = Path(path_str).read_text(encoding="utf-8").strip()
    model = json.loads(script.removeprefix("globalThis.FLOORPLAN_DATA = ").removesuffix(";"))
    return model["top"].split("/")[-1], model["revision"]


def active_design():
    p = HERE / "dist/design.js"
    st = p.stat()
    return _load_design_meta(str(p), st.st_mtime_ns, st.st_size)


active_design.cache_clear = _load_design_meta.cache_clear


def read_routing_plan():
    rt_file = HERE / "dist/routing-plan.js"
    if not rt_file.exists():
        return {"revision": active_design()[1], "edition": "empty", "masters": {}}
    raw = rt_file.read_text(encoding="utf-8").strip()
    start = raw.index("{")
    end = raw.rindex("}") + 1
    return json.loads(raw[start:end])


def validate(snapshot):
    require(isinstance(snapshot, dict), "invalid snapshot")
    root, revision = active_design()
    parent = snapshot.get("layer")
    require(isinstance(parent, str) and parent.split("/")[0] == root, "invalid layer")
    require(snapshot.get("design") == revision, "obsolete design revision")
    action = snapshot.get("action", "floorplan")
    require(action in VALID_ACTIONS, f"unsupported action: {action}")
    opts = snapshot.get("actionOptions", {})
    require(isinstance(opts, dict), "invalid actionOptions")
    blocks = snapshot.get("blocks")
    require(isinstance(blocks, list) and len(blocks) <= 4096, "invalid blocks")
    if action != "reverse_import":
        require(len(blocks) > 0, "invalid blocks")
    paths = set()
    for b in blocks:
        require(isinstance(b, dict), "invalid block")
        path = b.get("path")
        require(isinstance(path, str) and path.rpartition("/")[0] == parent and path not in paths, "invalid block path")
        require(all(finite(b.get(k)) for k in ("x", "y", "w", "h")), "invalid geometry")
        require(min(b["w"], b["h"]) > 0 and type(b.get("orientation")) is int and 0 <= b["orientation"] < 8, "invalid pose")
        paths.add(path)


class Store:
    def __init__(self, path):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, timeout=5)
        self.db.row_factory = sqlite3.Row
        self.db.execute("""CREATE TABLE IF NOT EXISTS requests
            (id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, status TEXT NOT NULL,
             created REAL NOT NULL, lease REAL, claim TEXT, answer TEXT)""")
        self.db.execute("CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY, chat TEXT NOT NULL, agent TEXT)")
        cols = {r[1] for r in self.db.execute("PRAGMA table_info(workspace)").fetchall()}
        if "agent" not in cols:
            self.db.execute("ALTER TABLE workspace ADD COLUMN agent TEXT")

    def bind_worker(self, chat_id=None, agent_name=None):
        chat = current_chat_id(chat_id)
        require(bool(chat), "Run the worker from an active chat or pass --chat-id / FLOORPLAN_CHAT_ID")
        agent = detect_agent_name(agent_name)
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO workspace(id,chat,agent) VALUES(1,?,?)", (chat, agent))
            row = self.db.execute("SELECT chat, agent FROM workspace WHERE id=1").fetchone()
            require(row["chat"] == chat, "This project is bound to another chat")
            if agent_name or not row["agent"]:
                self.db.execute("UPDATE workspace SET agent=? WHERE id=1", (agent,))
        return {"bound": True, "chat": chat, "agentName": agent}

    def bound_agent(self):
        row = self.db.execute("SELECT agent FROM workspace WHERE id=1").fetchone()
        return row["agent"] if row and row["agent"] else detect_agent_name()

    def close(self):
        self.db.close()

    def require_owner(self, chat_id=None):
        owner = self.db.execute("SELECT chat FROM workspace WHERE id=1").fetchone()
        chat = current_chat_id(chat_id)
        require(owner and owner[0] == chat, "Bind this workspace in the active chat first")

    def release(self, chat_id=None):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self.require_owner(chat_id)
            self.db.execute("UPDATE requests SET status='queued', claim=NULL, lease=NULL WHERE status='thinking'")
            self.db.execute("DELETE FROM workspace WHERE id=1")

    def get(self, ident):
        row = self.db.execute("SELECT * FROM requests WHERE id=?", (ident,)).fetchone()
        if row is None:
            raise KeyError("unknown request")
        return row

    def submit(self, ident, snapshot):
        require(str(uuid.UUID(ident)) == ident, "invalid request id")
        validate(snapshot)
        data = json.dumps(snapshot, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO requests(id,snapshot,status,created) VALUES(?,?,'queued',?)",
                            (ident, data, time.time()))
            require(self.get(ident)["snapshot"] == data, "request ID already has a different snapshot")
        return self.public(ident)

    def public(self, ident):
        row = self.get(ident)
        status = row["status"]
        if status == "thinking" and row["lease"] < time.time():
            status = "queued"
        return dict(id=ident, status=status, answer=json.loads(row["answer"]) if row["answer"] else None)

    def claim_next(self, chat_id=None):
        now = time.time()
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self.require_owner(chat_id)
            row = self.db.execute("""SELECT * FROM requests WHERE
                (status='queued' OR (status='thinking' AND lease<=?))
                AND json_extract(snapshot,'$.design')=? ORDER BY created LIMIT 1""",
                (now, active_design()[1])).fetchone()
            if not row:
                return None
            token = uuid.uuid4().hex
            self.db.execute("UPDATE requests SET status='thinking',lease=?,claim=? WHERE id=?",
                            (now+LEASE, token, row["id"]))
            return dict(id=row["id"], claim=token, snapshot=json.loads(row["snapshot"]))

    def reply(self, ident, claim, answer):
        require(isinstance(answer, dict) and isinstance(answer.get("reason"), str) and
                0 < len(answer["reason"].strip()) <= 4000, "supply a short reason")
        moves = answer.get("moves", [])
        require(isinstance(moves, list), "moves must be a list")
        if "routing" in answer and answer["routing"] is not None:
            require(isinstance(answer["routing"], dict), "routing must be an object")
        if "reloadRouting" in answer:
            require(isinstance(answer["reloadRouting"], bool), "reloadRouting must be boolean")
        if "oaResult" in answer and answer["oaResult"] is not None:
            require(isinstance(answer["oaResult"], dict), "oaResult must be an object")
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.get(ident)
            require(row["status"] == "thinking" and row["claim"] == claim and row["lease"] > time.time(), "request cancelled, expired or already answered")
            blocks = {b["path"]: b for b in json.loads(row["snapshot"])["blocks"]}
            seen = set()
            for move in moves:
                require(isinstance(move, dict) and set(move) == {"path", "x", "y"}, "move must contain path, x, y")
                path = move["path"]
                require(path in blocks and path not in seen and finite(move["x"]) and finite(move["y"]), "invalid move")
                seen.add(path)
            orientations = answer.get("orientations", {})
            require(isinstance(orientations, dict) and all(path in seen and type(o) is int and 0 <= o < 8
                    for path, o in orientations.items()), "invalid move orientation")
            normalized = dict(answer, moves=moves)
            self.db.execute("UPDATE requests SET status='ready',answer=? WHERE id=?",
                            (json.dumps(normalized, ensure_ascii=False), ident))
        return self.public(ident)

    def cancel(self, ident):
        with self.db:
            self.get(ident)
            self.db.execute("UPDATE requests SET status='cancelled' WHERE id=?", (ident,))
        return self.public(ident)


def preview_environment():
    env = os.environ.copy()
    if "FLOORPLAN_INDEX_FILE" not in env:
        try:
            directory = Path.home() / ".cache" / "virtuoso-floorplan"
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            slot = hashlib.sha256(os.fsencode(HERE)).hexdigest()
            env["FLOORPLAN_INDEX_FILE"] = str(directory / (slot + ".idx"))
        except (OSError, RuntimeError):
            pass
    return env


def decode_preview(data, mime):
    if mime != "application/octet-stream":
        return json.loads(data)
    require(len(data) == 56 and data[:4] == b"FPD1", "invalid preview delta")
    token, base, *coords = struct.unpack_from("<16sI4d", data, 4)
    require(all(map(math.isfinite, coords)), "nonfinite preview delta")
    return dict(token=token.hex(), base=base, coords=coords)


class WirePreview:
    """One isolated drag per bridge. A new drag supersedes the previous token."""
    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.clock = threading.Condition()
        self.deadline = None

    def close(self):
        with self.clock:
            self.deadline = None
            self.clock.notify_all()
        if self.proc:
            self.proc.kill()
            self.proc.wait()
            self.proc.stdin.close()
            self.proc.stdout.close()
            self.proc = None

    def arm(self, seconds):
        with self.clock:
            self.deadline = time.monotonic() + seconds
            self.clock.notify_all()

    def watchdog(self, proc):
        # One timer thread per worker. The request lock may be blocked in
        # readline, so interrupt the child before acquiring that lock.
        with self.clock:
            while self.proc is proc and self.deadline is not None:
                remaining = self.deadline - time.monotonic()
                if remaining <= 0:
                    proc.kill()
                    break
                self.clock.wait(remaining)
            else:
                return
        with self.lock:
            if self.proc is proc:
                self.close()

    def prewarm(self):
        try:
            self.run({"warm": True})
        except ValueError:
            pass  # The first explicit edit can retry after a failed start.

    def exchange(self, coords, expected=None):
        edit = dict(base=self.version, fingerprint=self.fingerprint,
                    index=self.index, coords=coords)
        if expected is not None:
            edit["expected"] = expected
        self.proc.stdin.write(json.dumps(edit, allow_nan=False).encode() + b"\n")
        self.proc.stdin.flush()
        frame = json.loads(self.proc.stdout.readline())
        self.version += 1
        require(frame["seq"] == self.version and frame["fingerprint"] == self.fingerprint,
                "stale preview")
        return frame

    def run(self, req):
        require(isinstance(req, dict), "invalid preview")
        with self.lock:
            warm = req == {"warm": True}
            start = "token" not in req
            if not start:
                require(self.proc and self.token and req["token"] == self.token and
                        req.get("base") == self.seq, "preview expired")
            try:
                if self.proc and self.proc.poll() is not None:
                    self.close()
                    require(start, "preview expired")
                cold = self.proc is None
                if cold:
                    self.version = self.seq = 0
                    self.index = self.token = None
                    self.proc = subprocess.Popen(
                        ["node", str(Path(__file__).with_name("check_routing.js")), str(HERE), "--preview-edits", "-"],
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=preview_environment())
                proc = self.proc
                self.arm(15)
                if cold:
                    threading.Thread(target=self.watchdog, args=(proc,), daemon=True).start()
                if cold:
                    initial = json.loads(proc.stdout.readline())
                    self.master = initial["report"]["root"]
                    self.fingerprint = initial["fingerprint"]
                    self.index_hit = initial.get("indexHit", False)
                if not warm:
                    expected = None
                    if start:
                        require(req["master"] == self.master, "wrong master")
                        # Node applies each preview to the disk baseline.
                        # Switching targets requires no intermediate undo RPC.
                        expected = req["expected"]
                        require(isinstance(expected, list), "invalid selection")
                        self.index = req["index"]
                        self.seq = 0
                        self.token = uuid.uuid4().hex
                    frame = self.exchange(req["coords"], expected)
                    self.seq += 1
                self.arm(30)
                if warm:
                    return {"ready": True}
                result = dict(indexHit=self.index_hit, reused=not cold, token=self.token, seq=self.seq, report=frame["report"])
                if "profile" in frame:
                    result["profile"] = frame["profile"]
                return result
            except (OSError, ValueError, KeyError, TypeError) as exc:
                self.close()
                raise ValueError("preview failed or workspace changed") from exc


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    disable_nagle_algorithm = True
    timeout = 30

    def reply_json(self, status, data, preview=False):
        payload = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if self.close_connection:
            self.send_header("Connection", "close")
        if preview and "report" in data:
            self.send_header("Server-Timing", f"audit;dur={self.audit_ms:.3f}")
            # Let the UI paint the counts without waiting for all findings.
            report = data["report"]
            summary = dict(token=data["token"], seq=data["seq"],
                           report=dict(ok=report["ok"], counts=report["counts"]))
            self.send_header("X-Floorplan-Preview", json.dumps(summary, separators=(",", ":")))
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def valid_host(self):
        return self.headers.get("Host") in {f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}"}

    def do_GET(self):
        if not self.valid_host():
            return self.reply_json(403, {"error": "local host required"})
        path = urlsplit(self.path).path
        if path == "/api/info":
            root, revision = active_design()
            store = Store(self.server.database)
            try:
                agent = store.bound_agent()
            finally:
                store.close()
            return self.reply_json(200, {
                "bridge": "floorplan-chat",
                "version": 2,
                "top": root,
                "design": revision,
                "agentName": agent,
                "actions": sorted(VALID_ACTIONS),
            })
        if path == "/api/routing":
            try:
                return self.reply_json(200, read_routing_plan())
            except Exception as e:
                return self.reply_json(500, {"error": str(e)})
        if path.startswith("/api/"):
            return self.api(path, False)
        return super().do_GET()

    def do_POST(self):
        # Do not reuse a socket with an unread or ambiguously framed body.
        reusable = not self.close_connection
        self.close_connection = True
        if self.headers.get("Transfer-Encoding") or len(self.headers.get_all("Content-Length", [])) != 1:
            self.send_error(400, "expected a single Content-Length")
            return
        origin = self.headers.get("Origin")
        if not self.valid_host() or (origin and origin != "http://" + self.headers["Host"]) or self.headers.get("X-Floorplan") != "1":
            return self.reply_json(403, {"error": "same-origin request required"})
        if urlsplit(self.path).path == "/api/wire-preview":
            try:
                size = int(self.headers.get("Content-Length", "0"))
                require(0 < size <= 8192, "invalid preview length")
                payload = self.rfile.read(size)
                require(len(payload) == size, "incomplete preview")
                request = decode_preview(payload, self.headers.get_content_type())
                started = time.perf_counter()
                result = self.server.preview.run(request)
                self.audit_ms = (time.perf_counter() - started) * 1000
                self.close_connection = not reusable
                return self.reply_json(200, result, preview=True)
            except (ValueError, TypeError) as exc:
                return self.reply_json(400, {"error": str(exc)})
        return self.api(urlsplit(self.path).path, True)

    def api(self, path, post):
        store = Store(self.server.database)
        try:
            match = re.fullmatch(r"/api/requests/([a-f0-9-]{36})(/cancel)?", path)
            if post and path == "/api/requests":
                size = int(self.headers.get("Content-Length", "0"))
                require(0 < size <= MAX_BYTES, "invalid request length")
                request = json.loads(self.rfile.read(size))
                data = store.submit(request["id"], request["snapshot"])
            elif match and post and match[2]:
                data = store.cancel(match[1])
            elif match and not post and not match[2]:
                data = store.public(match[1])
            else:
                raise KeyError("unknown route")
            self.reply_json(200, data)
        except KeyError as e:
            self.reply_json(404, {"error": str(e)})
        except (ValueError, TypeError) as e:
            self.reply_json(400, {"error": str(e)})
        finally:
            store.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", required=True, type=Path, help="generated design workspace")
    parser.add_argument("--chat-id", help="explicit chat/session id (overrides env)")
    parser.add_argument("--agent-name", help="display name for the bound AI assistant (e.g. Codex, Antigravity, Claude)")
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("bind", help="bind this project queue to the current chat")
    sub.add_parser("release", help="stop this chat from taking more work and release the binding")
    serve = sub.add_parser("serve")
    serve.add_argument("--port", type=int)
    serve.add_argument("--open", action="store_true", help="open the default browser")
    sub.add_parser("status", help="inspect binding, port, and queued/thinking request counts")
    wait = sub.add_parser("wait", help="claim the next request for this active chat")
    wait.add_argument("--seconds", type=float, default=45, help="wait timeout in seconds (0..3600)")
    wait.add_argument("--until-request", action="store_true", help="keep waiting silently until a request arrives")
    reply = sub.add_parser("reply")
    reply.add_argument("id")
    reply.add_argument("claim")
    reply.add_argument("--file", type=Path, help="read JSON from a file, otherwise stdin")
    global HERE
    args = parser.parse_args()
    HERE = args.work.resolve()
    active_design()
    args.db = HERE / ".local" / "floorplan.sqlite3"
    if args.action == "serve":
        Store(args.db).close()
        handler = partial(Handler, directory=str(HERE / "dist"))
        port_file = args.db.parent / "port"
        port = args.port if args.port is not None else (int(port_file.read_text()) if port_file.exists() else 0)
        with ThreadingHTTPServer(("127.0.0.1", port), handler) as server:
            server.database = args.db
            server.preview = WirePreview()
            plan = HERE / "dist/routing-plan.js"
            if plan.is_file() and plan.stat().st_size >= 1_000_000:
                threading.Thread(target=server.preview.prewarm, daemon=True).start()
            print(f"Virtuoso Floorplan http://127.0.0.1:{server.server_port}/", flush=True)
            port_file.write_text(str(server.server_port))
            if args.open:
                import webbrowser
                webbrowser.open(f"http://127.0.0.1:{server.server_port}/")
            try:
                server.serve_forever()
            finally:
                with server.preview.lock:
                    server.preview.close()
        return
    store = Store(args.db)
    try:
        if args.action == "bind":
            result = store.bind_worker(chat_id=args.chat_id, agent_name=args.agent_name)
        elif args.action == "release":
            store.release(chat_id=args.chat_id)
            result = {"bound": False}
        elif args.action == "status":
            row = store.db.execute("SELECT chat, agent FROM workspace WHERE id=1").fetchone()
            counts = {r[0]: r[1] for r in store.db.execute("SELECT status, COUNT(*) FROM requests GROUP BY status").fetchall()}
            port_file = args.db.parent / "port"
            result = {
                "bound": bool(row),
                "chat": row["chat"] if row else None,
                "agentName": row["agent"] if row else None,
                "port": int(port_file.read_text()) if port_file.exists() else None,
                "requests": counts,
            }
        elif args.action == "wait":
            until = None if args.until_request else time.monotonic() + min(3600, max(0, args.seconds))
            while True:
                result = store.claim_next(chat_id=args.chat_id)
                if result is not None or (until is not None and time.monotonic() >= until):
                    break
                time.sleep(0.4)
        else:
            store.require_owner(chat_id=args.chat_id)
            body = args.file.read_text(encoding="utf-8-sig") if args.file else sys.stdin.buffer.read().decode("utf-8-sig")
            result = store.reply(args.id, args.claim, json.loads(body))
        print(json.dumps(result, ensure_ascii=False))
    finally:
        store.close()


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
