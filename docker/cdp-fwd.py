#!/usr/bin/env python3
"""Forward 9223 -> 127.0.0.1:9222. Only the gateway may connect; not published to the host.

Chromium's DevTools server answers 500 to any request whose Host header is not
an IP address or localhost, and it keeps a keep-alive socket open even when the
request says "Connection: close". A forwarder that rewrites only the first TCP
segment therefore lets a later request on the same socket — or a header split
across segments — through unrewritten (phoenix: "重新同步当前代理" failed at
random with "Host header is specified and is not an IP address or localhost").

So plain HTTP is handled one request at a time: read the complete head, rewrite
Host, use a fresh backend connection, forward the response, close both sockets.
WebSocket upgrades are pumped through unchanged after their head.
"""
import os
import re
import select
import socket
import threading

LISTEN = ("0.0.0.0", 9223)
TARGET = ("127.0.0.1", 9222)
HOST_RE = re.compile(br"(?i)host:\s*[^\r\n]+")
CONN_RE = re.compile(br"(?i)connection:\s*[^\r\n]+")
CONTENT_LENGTH_RE = re.compile(br"(?i)^content-length:\s*(\d+)\s*$")
ALLOWED_NAMES = ("gateway", "gpt-pro-cloud-gateway")

MAX_HEAD = 65536
HEAD_TIMEOUT = 15
BODY_TIMEOUT = 30


def peer_ip(addr):
    ip = addr[0] if addr else ""
    if ip.startswith("::ffff:"):
        return ip[7:]
    return ip


def allowed(peer):
    names = list(ALLOWED_NAMES)
    extra = os.environ.get("GPC_CDP_ALLOW", "")
    if extra:
        names.extend(x.strip() for x in extra.split(",") if x.strip())
    ips = set()
    for name in names:
        try:
            for item in socket.getaddrinfo(name, None):
                ips.add(item[4][0])
        except OSError:
            continue
    return peer in ips


def is_ws_upgrade(data: bytes) -> bool:
    return b"upgrade: websocket" in data.lower()


def rewrite_host(data: bytes) -> bytes:
    if not (data.startswith(b"GET ") or data.startswith(b"PUT ") or data.startswith(b"POST ") or data.startswith(b"HEAD ")):
        return data
    return HOST_RE.sub(b"Host: 127.0.0.1:9222", data, count=1)


def force_connection_close(data: bytes) -> bytes:
    """Stop HTTP keep-alive. Leftover ESTAB sockets to :9222 make /json/version 500."""
    if not (data.startswith(b"GET ") or data.startswith(b"PUT ") or data.startswith(b"POST ") or data.startswith(b"HEAD ") or data.startswith(b"HTTP/")):
        return data
    if CONN_RE.search(data):
        return CONN_RE.sub(b"Connection: close", data, count=1)
    if b"\r\n\r\n" in data:
        return data.replace(b"\r\n\r\n", b"\r\nConnection: close\r\n\r\n", 1)
    return data


def close_pair(*socks):
    for s in socks:
        try:
            s.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            s.close()
        except OSError:
            pass


def pump(a, b, idle=None):
    """Copy until either side EOFs, then close both. idle=None waits forever (WebSocket)."""
    pair = {a: b, b: a}
    try:
        while True:
            ready, _, _ = select.select([a, b], [], [], idle)
            if not ready:
                break
            for src in ready:
                try:
                    chunk = src.recv(65536)
                except OSError:
                    chunk = b""
                if not chunk:
                    return
                try:
                    pair[src].sendall(chunk)
                except OSError:
                    return
    finally:
        close_pair(a, b)


def read_head(sock, timeout=HEAD_TIMEOUT):
    """Read one complete HTTP head.

    Returns (head, bytes after the head) or (None, b"") when the peer closed
    first, the head is too large, or the read timed out.
    """
    sock.settimeout(timeout)
    buf = b""
    while b"\r\n\r\n" not in buf:
        if len(buf) > MAX_HEAD:
            return None, b""
        try:
            chunk = sock.recv(65536)
        except OSError:
            return None, b""
        if not chunk:
            return None, b""
        buf += chunk
    head, _, rest = buf.partition(b"\r\n\r\n")
    return head + b"\r\n\r\n", rest


def content_length(head: bytes) -> int:
    """Declared body size, or 0 when there is none or the body is chunked."""
    if b"transfer-encoding:" in head.lower():
        return 0
    for line in head.split(b"\r\n")[1:]:
        match = CONTENT_LENGTH_RE.match(line)
        if match:
            try:
                return max(0, int(match.group(1)))
            except ValueError:
                return 0
    return 0


def status_has_no_body(status_line: bytes) -> bool:
    parts = status_line.split()
    if len(parts) < 2 or not parts[1].isdigit():
        return False
    code = int(parts[1])
    return 100 <= code < 200 or code in (204, 304)


def copy_exact(src, dst, already: bytes, length: int, timeout=BODY_TIMEOUT) -> bool:
    """Send exactly `length` bytes from src to dst; `already` is the first part."""
    try:
        sent = already[:length]
        if sent:
            dst.sendall(sent)
        remaining = length - len(sent)
        src.settimeout(timeout)
        while remaining > 0:
            chunk = src.recv(min(65536, remaining))
            if not chunk:
                return False
            dst.sendall(chunk)
            remaining -= len(chunk)
    except OSError:
        return False
    return True


def forward_response(remote, client, head_only=False) -> bool:
    head, rest = read_head(remote)
    if head is None:
        return False
    head = force_connection_close(head)
    status = head.split(b"\r\n", 1)[0]
    length = content_length(head)
    try:
        client.sendall(head)
    except OSError:
        return False
    if head_only or status_has_no_body(status):
        return True
    if length:
        return copy_exact(remote, client, rest, length)
    # No Content-Length: the backend closes after the body because we asked it to.
    try:
        if rest:
            client.sendall(rest)
        remote.settimeout(BODY_TIMEOUT)
        while True:
            chunk = remote.recv(65536)
            if not chunk:
                return True
            client.sendall(chunk)
    except OSError:
        return False


def connect_backend():
    try:
        return socket.create_connection(TARGET, timeout=5)
    except OSError:
        return None


def handle(client):
    head, rest = read_head(client)
    if head is None:
        # Nothing usable arrived: never leave an ESTAB socket to :9222 (phoenix leak).
        close_pair(client)
        return
    head = rewrite_host(head)
    if is_ws_upgrade(head):
        remote = connect_backend()
        if remote is None:
            close_pair(client)
            return
        try:
            remote.sendall(head + rest)
        except OSError:
            close_pair(client, remote)
            return
        # The per-request timeouts must not apply to a long-lived DevTools socket.
        client.settimeout(None)
        remote.settimeout(None)
        pump(client, remote, idle=None)
        return

    method = head.split(b" ", 1)[0].upper()
    head = force_connection_close(head)
    remote = connect_backend()
    if remote is None:
        close_pair(client)
        return
    try:
        remote.sendall(head)
        if b"transfer-encoding:" in head.lower():
            # DevTools never sends a chunked request body; pass it through untouched.
            pump(client, remote, idle=15)
            return
        if not copy_exact(client, remote, rest, content_length(head)):
            return
        forward_response(remote, client, head_only=method == b"HEAD")
    except OSError:
        pass
    finally:
        close_pair(client, remote)


def main():
    srv = socket.socket()
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(LISTEN)
    srv.listen(16)
    while True:
        client, addr = srv.accept()
        if not allowed(peer_ip(addr)):
            close_pair(client)
            continue
        threading.Thread(target=handle, args=(client,), daemon=True).start()


if __name__ == "__main__":
    main()
