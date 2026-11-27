#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
split_proxy.py —— 按域名分流的本地 HTTP/HTTPS 代理。

用途：
    让单个应用（例如 ChatGPT 桌面版）经由本代理上网时，
    只有指定的境外域名走 FanVPN 节点，其余一律直连本机网络。

    典型场景：ChatGPT 桌面版的界面文案要从 chatgpt.com 拉，
    但模型请求已经指向 127.0.0.1 的本机网关；如果整体挂全局代理，
    既拖慢本机流量也没必要。

用法：
    python split_proxy.py                          # 默认监听 127.0.0.1:1082
    python split_proxy.py --port 1082
    python split_proxy.py --upstream fan.571589.xyz:443
    python split_proxy.py --auto jp                # 从 FanVPN 配置里挑节点
    python split_proxy.py --tunnel-domain a.com,b.com

    客户端设置：
        --proxy-server="http://127.0.0.1:1082"

只依赖 Python 标准库。--auto 模式额外读取 FANVPN_SCRIPT_DIR 下的 fanvpn_proxy.py
  （默认取同级的 ../FanVPN，可用环境变量 FANVPN_SCRIPT_DIR 覆盖）。
"""
import argparse
import os
import select
import socket
import ssl
import sys
import threading
import time

BUF = 65536
LOG_LOCK = threading.Lock()

# 默认走上游节点的域名后缀（OpenAI / ChatGPT 体系）
DEFAULT_TUNNEL_DOMAINS = [
    "chatgpt.com",
    "openai.com",
    "oaistatic.com",
    "oaiusercontent.com",
    "openai.org",
    "chatgpt.livekit.cloud",
    "openai.azure.com",
    "oaistatic.net",
]

FANVPN_SCRIPT_DIR = os.environ.get("FANVPN_SCRIPT_DIR") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "FanVPN"
)
DEFAULT_UPSTREAM = "fan.571589.xyz:443"

LOG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "split_proxy.log")


def log(msg):
    line = "[%s] %s" % (time.strftime("%H:%M:%S"), msg)
    with LOG_LOCK:
        # pythonw.exe 下 sys.stderr 是 None，必须先判空，否则整个进程直接崩掉
        if sys.stderr is not None:
            try:
                sys.stderr.write(line + "\n")
                sys.stderr.flush()
            except Exception:
                pass
        try:
            with open(LOG_PATH, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except Exception:
            pass


# ---------------------------------------------------------------- 节点解析

def pick_upstream(hint):
    """从 FanVPN 加密配置里挑一个节点，返回 host:port。"""
    if FANVPN_SCRIPT_DIR not in sys.path:
        sys.path.insert(0, FANVPN_SCRIPT_DIR)
    from fanvpn_proxy import fetch_and_decrypt

    data, url = fetch_and_decrypt()
    nodes = data.get("nodes") or data.get("list") or []
    log("配置源 %s，共 %d 个节点" % (url, len(nodes)))
    hint_l = str(hint).lower()
    for n in nodes:
        label = (str(n.get("name", "")) + " " + str(n.get("country", "")) + " " + str(n.get("flag", ""))).lower()
        if hint_l in label:
            up = "%s:%s" % (n["server"], n["port"])
            log("选中节点 %s -> %s" % (n.get("name"), up))
            return up
    raise SystemExit("没有匹配 %r 的节点" % hint)


# ---------------------------------------------------------------- 隧道

def open_direct(host, port, timeout=15):
    s = socket.create_connection((host, port), timeout=timeout)
    s.settimeout(None)
    return s


def open_via_upstream(up_host, up_port, dst_host, dst_port, timeout=20):
    """TLS 连到 FanVPN 节点，发 HTTP CONNECT 打洞。"""
    ctx = ssl.create_default_context()
    raw = socket.create_connection((up_host, up_port), timeout=timeout)
    raw.settimeout(timeout)
    s = ctx.wrap_socket(raw, server_hostname=up_host)

    target = "%s:%d" % (dst_host, dst_port)
    req = (
        "CONNECT %s HTTP/1.1\r\n"
        "Host: %s\r\n"
        "Proxy-Connection: Keep-Alive\r\n"
        "\r\n" % (target, target)
    ).encode()
    s.sendall(req)

    head = b""
    while b"\r\n\r\n" not in head:
        chunk = s.recv(4096)
        if not chunk:
            raise OSError("上游在 CONNECT 响应阶段断开")
        head += chunk
        if len(head) > 32768:
            raise OSError("CONNECT 响应头过长")

    first = head.split(b"\r\n", 1)[0].decode("latin-1", "replace")
    parts = first.split()
    if len(parts) < 2 or not parts[1].startswith("2"):
        raise OSError("CONNECT 被拒绝: %s" % first)

    leftover = head.split(b"\r\n\r\n", 1)[1]
    s.settimeout(None)
    return s, leftover


def pipe(a, b):
    try:
        while True:
            r, _, _ = select.select([a, b], [], [], 300)
            if not r:
                break
            for src in r:
                dst = b if src is a else a
                try:
                    data = src.recv(BUF)
                except (OSError, ssl.SSLError):
                    return
                if not data:
                    return
                try:
                    dst.sendall(data)
                except (OSError, ssl.SSLError):
                    return
    finally:
        for x in (a, b):
            try:
                x.close()
            except Exception:
                pass


# ---------------------------------------------------------------- 代理服务

def should_tunnel(host, domains):
    h = host.lower().strip(".")
    if h in ("localhost", "127.0.0.1", "::1"):
        return False
    for d in domains:
        d = d.lower()
        if h == d or h.endswith("." + d):
            return True
    return False


def read_head(conn, limit=65536):
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = conn.recv(4096)
        if not chunk:
            return None
        data += chunk
        if len(data) > limit:
            return None
    return data


def handle(conn, addr, up_host, up_port, domains):
    try:
        conn.settimeout(30)
        head = read_head(conn)
        if not head:
            conn.close()
            return
        head_part, _, _rest = head.partition(b"\r\n\r\n")
        lines = head_part.split(b"\r\n")
        first = lines[0].decode("latin-1", "replace")
        parts = first.split()
        if len(parts) < 2:
            conn.close()
            return
        method, target = parts[0].upper(), parts[1]

        # HTTPS：CONNECT host:port
        if method == "CONNECT":
            host, _, port_s = target.rpartition(":")
            if not host:
                host, port_s = target, "443"
            port = int(port_s or 443)
            tunnel = should_tunnel(host, domains)
            try:
                if tunnel:
                    upstream, leftover = open_via_upstream(up_host, up_port, host, port)
                    log("CONNECT %s:%d -> 隧道(%s)" % (host, port, up_host))
                else:
                    upstream = open_direct(host, port)
                    leftover = b""
                    log("CONNECT %s:%d -> 直连" % (host, port))
            except Exception as e:
                log("CONNECT 失败 %s:%d tunnel=%s err=%r" % (host, port, tunnel, e))
                try:
                    conn.sendall(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                except Exception:
                    pass
                conn.close()
                return

            conn.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            if leftover:
                conn.sendall(leftover)
            conn.settimeout(None)
            pipe(conn, upstream)
            return

        # 明文 HTTP：GET http://host/path HTTP/1.1
        if target.lower().startswith("http://"):
            rest = target[7:]
            slash = rest.find("/")
            if slash < 0:
                hostport, path = rest, "/"
            else:
                hostport, path = rest[:slash], rest[slash:]
            host, _, port_s = hostport.partition(":")
            port = int(port_s or 80)
            tunnel = should_tunnel(host, domains)

            # 重写请求：绝对 URI -> 相对路径，去掉代理专用头
            new_lines = ["%s %s %s" % (parts[0], path, parts[2] if len(parts) > 2 else "HTTP/1.1")]
            for ln in lines[1:]:
                low = ln.lower()
                if low.startswith(b"proxy-connection:"):
                    continue
                new_lines.append(ln.decode("latin-1", "replace"))
            body = "\r\n".join(new_lines).encode("latin-1", "replace") + b"\r\n\r\n"

            try:
                if tunnel:
                    upstream, leftover = open_via_upstream(up_host, up_port, host, port)
                    log("HTTP %s:%d -> 隧道(%s)" % (host, port, up_host))
                else:
                    upstream = open_direct(host, port)
                    leftover = b""
                    log("HTTP %s:%d -> 直连" % (host, port))
                upstream.sendall(body)
                conn.settimeout(None)
                if leftover:
                    conn.sendall(leftover)
                pipe(conn, upstream)
            except Exception as e:
                log("HTTP 失败 %s:%d err=%r" % (host, port, e))
                try:
                    conn.sendall(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                except Exception:
                    pass
                conn.close()
            return

        conn.sendall(b"HTTP/1.1 400 Bad Request\r\n\r\n")
        conn.close()
    except Exception as e:
        log("处理连接出错 %r" % (e,))
        try:
            conn.close()
        except Exception:
            pass


def serve(listen_host, listen_port, up_host, up_port, domains):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((listen_host, listen_port))
    srv.listen(128)
    log("分流代理已就绪 http://%s:%d  隧道域名=%s  上游=%s:%d"
        % (listen_host, listen_port, ",".join(domains), up_host, up_port))
    while True:
        try:
            conn, addr = srv.accept()
        except OSError:
            break
        conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        t = threading.Thread(target=handle, args=(conn, addr, up_host, up_port, domains), daemon=True)
        t.start()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1", help="监听地址")
    ap.add_argument("--port", type=int, default=1082, help="监听端口")
    ap.add_argument("--upstream", default=DEFAULT_UPSTREAM, help="上游 HTTPS 代理 host:port")
    ap.add_argument("--auto", metavar="HINT", help="从 FanVPN 配置里按名称/国家自动挑节点")
    ap.add_argument("--tunnel-domain", default="", help="额外走上游的域名，逗号分隔")
    args = ap.parse_args()

    upstream = pick_upstream(args.auto) if args.auto else args.upstream
    up_host, _, up_port = upstream.rpartition(":")
    if not up_host:
        up_host, up_port = upstream, "443"

    domains = list(DEFAULT_TUNNEL_DOMAINS)
    if args.tunnel_domain:
        domains += [d.strip() for d in args.tunnel_domain.split(",") if d.strip()]

    try:
        serve(args.host, args.port, up_host, int(up_port), domains)
    except KeyboardInterrupt:
        log("收到 Ctrl+C，退出")


if __name__ == "__main__":
    main()
