"""Tests for discord-presence.py against a fake Discord IPC server.

Run: python3 -m unittest -v test_discord_presence.py
"""
import fcntl
import json
import os
import queue
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HELPER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "discord-presence.py")
RATE_LIMIT = 2.0
# Runs the helper's main() in a child process with shortened timings.
LAUNCH = (
    "import importlib.util, sys\n"
    "spec = importlib.util.spec_from_file_location('discord_presence', sys.argv[1])\n"
    "m = importlib.util.module_from_spec(spec)\n"
    "spec.loader.exec_module(m)\n"
    f"m.RATE_LIMIT, m.POLL, m.RETRY, m.REPLY_TIMEOUT = {RATE_LIMIT}, 0.1, 0.5, 2.0\n"
    "sys.argv = sys.argv[1:]\n"
    "m.main()\n"
)


def frame(op, payload):
    data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    return struct.pack("<II", op, len(data)) + data


def recv_exact(conn, n):
    buf = b""
    while len(buf) < n:
        chunk = conn.recv(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


class FakeDiscord:
    """Serves clients concurrently and records every frame it receives as (op, raw payload).

    Concurrent, so that a second helper connecting while the first is connected shows up as a second handshake.
    """

    def __init__(self, directory, refuse=False):
        self.refuse = refuse
        self.events = queue.Queue()
        self.conn = None
        self.listener = socket.socket(socket.AF_UNIX)
        self.listener.bind(os.path.join(directory, "discord-ipc-0"))
        self.listener.listen()
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                self.conn, _ = self.listener.accept()
            except OSError:
                return
            threading.Thread(target=self.handle, args=(self.conn,), daemon=True).start()

    def handle(self, conn):
        try:
            self.exchange(conn)
        except OSError:
            pass
        conn.close()

    def exchange(self, conn):
        while (header := recv_exact(conn, 8)) is not None:
            op, length = struct.unpack("<II", header)
            data = recv_exact(conn, length) if length else b""
            self.events.put((op, data))
            if op == 0 and self.refuse:
                conn.sendall(frame(2, {"code": 4000, "message": "Invalid Client ID"}))
                return
            if op == 0:
                conn.sendall(frame(1, {"cmd": "DISPATCH", "evt": "READY", "data": {"v": 1}}))
            elif op == 1:
                msg = json.loads(data)
                conn.sendall(frame(1, {"cmd": msg["cmd"], "evt": None, "nonce": msg["nonce"], "data": {}}))

    def drop(self):
        self.conn.shutdown(socket.SHUT_RDWR)

    def close(self):
        self.listener.close()
        if self.conn:
            self.conn.close()


class DiscordPresenceTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.state = os.path.join(self.dir, "presence-s.json")
        self.env = {k: v for k, v in os.environ.items() if k not in ("XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP")}
        self.env["XDG_RUNTIME_DIR"] = self.env["TMPDIR"] = self.dir
        self.proc = None

    def serve(self, refuse=False):
        self.server = FakeDiscord(self.dir, refuse)
        self.addCleanup(self.server.close)

    def write_activity(self, activity, state=None):
        with open(state or self.state, "w") as f:
            json.dump({"activity": activity}, f)

    def command(self, client_id="123", state=None):
        return [sys.executable, "-c", LAUNCH, HELPER, client_id, state or self.state]

    def start(self, client_id="123", state=None):
        self.proc = subprocess.Popen(
            self.command(client_id, state), env=self.env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        self.addCleanup(self.stop, self.proc)
        return self.proc

    def stop(self, proc=None):
        proc = proc or self.proc
        if proc.poll() is None:
            proc.terminate()
        return proc.communicate(timeout=5)[0]

    def start_two_sessions(self):
        """Starts two helpers on state files in one directory; returns {pid: (proc, activity)}."""
        helpers = {}
        for name in ("a", "b"):
            state, activity = os.path.join(self.dir, f"presence-{name}.json"), {"details": name}
            self.write_activity(activity, state)
            proc = self.start(state=state)
            helpers[proc.pid] = (proc, activity)
        return helpers

    def hold(self, path):
        """Takes a shared lock on path, as another live session's helper does."""
        f = open(path, "rb")
        fcntl.flock(f, fcntl.LOCK_SH)
        self.addCleanup(f.close)

    def write_two_sessions(self):
        """Writes presence-a.json and a newer presence-b.json; returns their paths."""
        now = time.time()
        paths = []
        for name, age in (("a", 20), ("b", 10)):
            path = os.path.join(self.dir, f"presence-{name}.json")
            self.write_activity({"details": name}, path)
            os.utime(path, (now - age, now - age))
            paths.append(path)
        return paths

    def frames_within(self, wait):
        time.sleep(wait)
        frames = []
        while not self.server.events.empty():
            frames.append(self.server.events.get_nowait())
        return frames

    def expect(self, op, timeout=5.0):
        deadline = time.monotonic() + timeout
        while (left := deadline - time.monotonic()) > 0:
            try:
                got, data = self.server.events.get(timeout=left)
            except queue.Empty:
                break
            if got == op:
                return data
        self.fail(f"no op {op} frame within {timeout}s")

    def expect_activity(self, activity):
        msg = json.loads(self.expect(1))
        self.assertEqual(msg["cmd"], "SET_ACTIVITY")
        self.assertEqual(msg["args"]["activity"], activity)
        return msg

    def test_handshake_then_set_activity(self):
        self.serve()
        activity = {"details": "Editing", "state": "main.py", "timestamps": {"start": 1}}
        self.write_activity(activity)
        self.start(client_id="4242")
        self.assertEqual(json.loads(self.expect(0)), {"v": 1, "client_id": "4242"})
        msg = self.expect_activity(activity)
        self.assertIsInstance(msg["args"]["pid"], int)
        self.assertTrue(msg["nonce"])

    def test_rewrites_inside_rate_window_coalesce_into_one_send_of_newest(self):
        self.serve()
        self.write_activity({"details": "v1"})
        self.start()
        self.expect_activity({"details": "v1"})
        first_send = time.monotonic()
        for version in ("v2", "v3", "v4"):
            self.write_activity({"details": version})
            time.sleep(0.3)
        self.expect_activity({"details": "v4"})
        self.assertGreaterEqual(time.monotonic() - first_send, RATE_LIMIT - 0.2)
        time.sleep(RATE_LIMIT + 0.5)
        later = []
        while not self.server.events.empty():
            later.append(self.server.events.get_nowait()[0])
        self.assertNotIn(1, later)

    def test_refused_handshake_is_reported_once_and_retried(self):
        self.serve(refuse=True)
        self.write_activity({"details": "x"})
        self.start()
        for _ in range(3):
            self.expect(0)
        self.assertIsNone(self.proc.poll(), "helper exited after a refusal")
        output = self.stop()
        self.assertEqual(output.count("Invalid Client ID"), 1, output)
        self.assertIn("4000", output)

    def test_reconnects_and_resends_after_server_drops_connection(self):
        self.serve()
        activity = {"details": "persist"}
        self.write_activity(activity)
        self.start()
        self.expect(0)
        self.expect_activity(activity)
        self.server.drop()
        self.expect(0)
        self.expect_activity(activity)
        self.assertIsNone(self.proc.poll())

    def test_exits_when_parent_dies(self):
        self.serve()
        self.write_activity({"details": "x"})
        # The intermediate parent waits on stdin, so the helper records it as its parent before it exits.
        spawner = subprocess.Popen(
            [sys.executable, "-c",
             "import subprocess, sys\n"
             "p = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL,"
             " stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
             "print(p.pid, flush=True)\n"
             "sys.stdin.read()\n",
             *self.command()],
            env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        pid = int(spawner.stdout.readline())
        self.addCleanup(lambda: os.kill(pid, 9) if alive(pid) else None)
        self.expect(0)
        spawner.stdin.close()
        spawner.wait(timeout=5)
        spawner.stdout.close()
        deadline = time.monotonic() + 5
        while alive(pid) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertFalse(alive(pid), "helper kept running after its parent died")

    def test_ping_is_answered_with_pong_carrying_same_payload(self):
        self.serve()
        self.write_activity({"details": "x"})
        self.start()
        self.expect(1)
        payload = b'{"ping": 42}'
        self.server.conn.sendall(frame(3, payload))
        self.assertEqual(self.expect(4), payload)

    def test_only_lock_holder_talks_to_discord_until_it_is_killed(self):
        self.serve()
        helpers = self.start_two_sessions()
        frames = self.frames_within(1.5)
        self.assertEqual([op for op, _ in frames].count(0), 1, frames)
        holder, = {json.loads(data)["args"]["pid"] for op, data in frames if op == 1}
        os.kill(holder, signal.SIGKILL)
        (waiter, (_, activity)), = [(pid, h) for pid, h in helpers.items() if pid != holder]
        self.expect(0)
        msg = self.expect_activity(activity)
        self.assertEqual(msg["args"]["pid"], waiter)

    def test_waiting_helper_reports_waiting_once(self):
        self.serve()
        helpers = self.start_two_sessions()
        self.expect(0)
        holder = json.loads(self.expect(1))["args"]["pid"]
        time.sleep(1.0)  # about ten poll ticks
        (waiter, _), = [h for pid, h in helpers.items() if pid != holder]
        output = self.stop(waiter)
        self.assertEqual(output.count("waiting: another session holds the presence"), 1, output)

    def test_sends_the_newest_live_session(self):
        self.serve()
        a, b = self.write_two_sessions()
        self.hold(b)
        self.start(state=a)
        self.expect_activity({"details": "b"})
        self.write_activity({"details": "a2"}, a)
        self.expect_activity({"details": "a2"})

    def test_ended_session_gives_way_to_the_next_most_recent(self):
        self.serve()
        a, b = self.write_two_sessions()
        self.hold(b)
        self.start(state=a)
        self.expect_activity({"details": "b"})
        os.remove(b)
        self.expect_activity({"details": "a"})

    def test_skips_a_newer_file_that_no_session_holds(self):
        self.serve()
        a, _ = self.write_two_sessions()
        self.start(state=a)
        self.expect_activity({"details": "a"})

    def test_skips_the_file_of_a_killed_session(self):
        self.serve()
        a, b = self.write_two_sessions()
        killed = self.start(state=b)
        self.expect_activity({"details": "b"})
        self.start(state=a)
        os.kill(killed.pid, signal.SIGKILL)  # b's file stays, as when a session is killed
        self.expect(0)
        self.expect_activity({"details": "a"})

    def test_missing_socket_is_reported_once_and_retried(self):
        self.write_activity({"details": "x"})
        self.start()
        time.sleep(1.6)  # about three connect retries
        self.assertIsNone(self.proc.poll(), "helper exited without a Discord socket")
        output = self.stop()
        self.assertEqual(output.count("no Discord IPC socket found"), 1, output)


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


if __name__ == "__main__":
    unittest.main()
