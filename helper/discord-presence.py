#!/usr/bin/env python3
"""Relay the newest live session's presence-*.json beside the state file to the local Discord client.

Usage: discord-presence.py <client_id> <state_file>
"""
import fcntl
import glob
import json
import os
import select
import socket
import struct
import sys
import time
import uuid

RATE_LIMIT = 15.0  # Discord accepts about one SET_ACTIVITY per 15 s
POLL = 2.0
RETRY = 15.0
REPLY_TIMEOUT = 5.0
HANDSHAKE, FRAME, CLOSE, PING, PONG = range(5)
_last_line = None


class Disconnected(Exception):
    pass


def say(line):
    global _last_line
    if line != _last_line:  # a refusal repeats on every retry; log it once
        print(f"discord-presence: {line}", flush=True)
        _last_line = line


def socket_paths():
    bases = [os.environ.get(v) for v in ("XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP")] + ["/tmp"]
    for base in filter(None, bases):
        for sub in ("", "app/com.discordapp.Discord", "snap.discord"):
            for i in range(10):
                yield os.path.join(base, sub, f"discord-ipc-{i}")


def write(sock, op, data):
    sock.sendall(struct.pack("<II", op, len(data)) + data)


def recv_exact(sock, n):
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise Disconnected("socket closed")
        buf += chunk
    return buf


def read_frame(sock):
    op, length = struct.unpack("<II", recv_exact(sock, 8))
    data = recv_exact(sock, length)
    if op == PING:
        write(sock, PONG, data)
        return {}
    payload = json.loads(data)
    if op == CLOSE:
        raise Disconnected(f"code {payload.get('code')}: {payload.get('message')}")
    return payload


def until(sock, match):
    deadline = time.monotonic() + REPLY_TIMEOUT
    while time.monotonic() < deadline:
        if match(reply := read_frame(sock)):
            return reply
    raise Disconnected("no reply from Discord")


def open_connection(client_id):
    for path in socket_paths():
        sock = socket.socket(socket.AF_UNIX)
        sock.settimeout(REPLY_TIMEOUT)
        try:
            sock.connect(path)
        except OSError:
            sock.close()
            continue
        try:
            write(sock, HANDSHAKE, json.dumps({"v": 1, "client_id": client_id}).encode())
            until(sock, lambda m: m.get("evt") == "READY")
            return sock
        except (Disconnected, OSError, ValueError) as e:
            sock.close()
            say(f"handshake refused: {e}")
            return None
    say("no Discord IPC socket found")
    return None


def set_activity(sock, activity):
    nonce = str(uuid.uuid4())
    args = {"pid": os.getpid(), "activity": activity}
    write(sock, FRAME, json.dumps({"cmd": "SET_ACTIVITY", "args": args, "nonce": nonce}).encode())
    reply = until(sock, lambda m: m.get("nonce") == nonce)
    if reply.get("evt") == "ERROR":
        say(f"SET_ACTIVITY rejected: {reply.get('data')}")


def read_state(path):
    try:
        with open(path, "rb") as f:
            state = json.load(f)
    except (OSError, ValueError):
        return None
    return state if isinstance(state, dict) and "activity" in state else None


def alive(path):
    try:
        with open(path, "rb") as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return True  # a helper holds it
    except OSError:
        return False  # e.g. the session's end removed the file
    return False  # nobody held it; closing the file released our lock at once


# The mod rewrites a session's file only when its text changes, so the newest
# file is the session that moved last, not the one that started first.
# A file no helper holds has no session that can keep it current, e.g. one killed without cleanup; skip it.
def read_newest_state(folder):
    entries = []
    for path in glob.glob(os.path.join(folder, "presence-*.json")):
        try:
            entries.append((os.stat(path).st_mtime_ns, path))
        except OSError:
            pass  # a session's end can remove its file between the listing and this stat
    for _, path in sorted(entries, reverse=True):
        if alive(path):
            return read_state(path)
    return None


def main():
    client_id, path = sys.argv[1], sys.argv[2]
    folder = os.path.dirname(os.path.abspath(path))
    # Marks this session live: the kernel drops the lock when this helper dies, even by SIGKILL,
    # so a killed session's file reads as dead to the other helpers. Blocking, because
    # another helper's alive() probe holds LOCK_EX on it for an instant.
    own = open(path, "a")
    fcntl.flock(own, fcntl.LOCK_SH)
    parent = os.getppid()
    sock, sent, last_send, next_connect = None, None, float("-inf"), 0.0
    lock, locked = open(os.path.join(folder, "presence.lock"), "a"), False
    # A changed ppid means Claude Code died and we were reparented; leaving would clear the presence.
    while os.getppid() == parent:
        if not locked:
            # flock, not a lock file's existence: the kernel drops it when the holder dies, even by SIGKILL.
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
            except BlockingIOError:
                say("waiting: another session holds the presence")
                time.sleep(POLL)
                continue
        state = read_newest_state(folder)
        try:
            if sock is None and time.monotonic() >= next_connect:
                next_connect = time.monotonic() + RETRY
                sock = open_connection(client_id)
                if sock:
                    say("connected")
                    sent, last_send = None, float("-inf")
            if sock:
                # Drain while idle so PINGs get answered and a closed Discord is noticed without a send.
                while select.select([sock], [], [], 0)[0]:
                    read_frame(sock)
                if state is not None and state != sent and time.monotonic() - last_send >= RATE_LIMIT:
                    set_activity(sock, state["activity"])
                    sent, last_send = state, time.monotonic()
        except (Disconnected, OSError, ValueError) as e:
            if sock:
                sock.close()
            sock, next_connect = None, time.monotonic() + RETRY
            say(f"disconnected: {e}")
        time.sleep(POLL)


if __name__ == "__main__":
    main()
