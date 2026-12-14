#!/usr/bin/env python3
import hmac
import json
import os
import re
import secrets
import subprocess
import threading
import time
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

S = os.environ.get("SB_SUB_DIR", "/etc/sing-box-sub")
CONF = os.environ.get("SB_CONF", "/etc/sing-box/config.json")
UPDATE = os.environ.get("SB_UPDATE", "/usr/local/bin/sb-update.sh")
LOG = os.environ.get("SB_LOG", "/var/log/sb-update.log")
PORT = int(os.environ.get("PANEL_PORT", "8088"))
BIND = os.environ.get("PANEL_BIND", "0.0.0.0")
DOMAIN_RE = re.compile(r"^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$")


def read(path, default=""):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except OSError:
        return default


def write(path, text, mode=0o600):
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def run(cmd, timeout=90, data=None):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, input=data)
        return r.returncode == 0, (r.stdout + r.stderr).strip()
    except (OSError, subprocess.TimeoutExpired) as e:
        return False, "Ошибка запуска: %s" % e


def parse_domains(text):
    good, bad = [], []
    for line in text.replace(",", "\n").splitlines():
        d = line.strip().lower()
        for pre in ("domain:", "*."):
            if d.startswith(pre):
                d = d[len(pre):]
        if not d:
            continue
        (good if DOMAIN_RE.match(d) and "." in d or d.isalpha() and DOMAIN_RE.match(d) else bad).append(d)
    return sorted(set(good)), bad


STATIC = Path(__file__).with_name("web")
SESSION_TTL = 8 * 60 * 60
SESSIONS = {}
SESSION_LOCK = threading.Lock()
SETTINGS_LOCK = threading.Lock()


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


CLASH = build_opener(ProxyHandler({}), NoRedirect())


def read_json(path):
    try:
        return json.loads(read(path, "{}"))
    except ValueError:
        return {}


def subscriptions():
    stored = read_json(os.path.join(S, "subscriptions.json"))
    if isinstance(stored, list):
        return stored
    url = read(os.path.join(S, "sub.url")).strip()
    if not url:
        return []
    entries = [{"tag": node["tag"], "label": node["tag"]}
               for node in read_json(CONF).get("outbounds", []) if node.get("type") == "vless"]
    return [{"id": "legacy", "name": "Основная подписка", "url": url, "entries": entries}]


def clash(method, path, body=None, timeout=4):
    cfg = read_json(CONF).get("experimental", {}).get("clash_api", {})
    listener = cfg.get("external_controller", "")
    _, sep, port = listener.rpartition(":")
    if not sep or not port.isdecimal() or not 1 <= int(port) <= 65535:
        return 503, {"message": "Clash API пока не настроен."}
    request = Request(f"http://127.0.0.1:{port}{path}", data=body, method=method,
                      headers={"Authorization": "Bearer " + cfg.get("secret", ""),
                               "Content-Type": "application/json"})
    try:
        with CLASH.open(request, timeout=timeout) as response:
            data = response.read(8 * 1024 * 1024 + 1)
            if len(data) > 8 * 1024 * 1024:
                return 502, {"message": "Ответ Clash API слишком велик."}
            return response.status, json.loads(data) if data else None
    except HTTPError as err:
        return err.code, {"message": f"Clash API вернул код {err.code}."}
    except (OSError, URLError, ValueError):
        return 503, {"message": "Clash API недоступен. Проверьте службу sing-box."}


def classified_connections(data):
    outbounds = {item["tag"]: item.get("type") for item in read_json(CONF).get("outbounds", [])}
    for connection in data.get("connections") or []:
        chain = connection.get("chains") or []
        server = next((name for name in chain if outbounds.get(name) == "vless"), "")
        if server or any(name in ("proxy", "auto") for name in chain):
            connection["sbgRoute"] = "Proxy"
        elif any(name.casefold() == "direct" or outbounds.get(name) == "direct" for name in chain):
            connection["sbgRoute"] = "Direct"
        else:
            connection["sbgRoute"] = ""
        connection["sbgServer"] = server
    return data


class TrafficMonitor:
    def __init__(self):
        self.lock = threading.Lock()
        self.status = (503, {"message": "Ожидание данных sing-box."})
        self.previous = None
        self.totals = self.empty_totals()

    @staticmethod
    def empty_totals():
        return dict(total=0, direct=0, proxy=0)

    @staticmethod
    def snapshot(data):
        totals = tuple(data[key] for key in ("downloadTotal", "uploadTotal"))
        connections = {
            item["id"]: item.get("download", 0) + item.get("upload", 0)
            for item in data.get("connections") or []
        }
        return totals, connections

    def accumulate(self, data):
        current, connections = self.snapshot(data)
        if self.previous is not None:
            previous, old_connections = self.previous
            restarted = any(a < b for a, b in zip(current, previous))
            if restarted:
                self.totals["total"] += sum(current)
                old_connections = {}
            else:
                self.totals["total"] += sum(current) - sum(previous)
            for item in data.get("connections") or []:
                route = item["sbgRoute"].lower()
                if route in ("proxy", "direct"):
                    counter = connections[item["id"]]
                    self.totals[route] += max(0, counter - old_connections.get(item["id"], 0))
        self.previous = current, connections

    def collect(self):
        while True:
            started = time.monotonic()
            code, data = clash("GET", "/connections")
            if code == 200 and isinstance(data, dict):
                data = classified_connections(data)
                data["sbgSample"] = time.monotonic()
                with self.lock:
                    if all(isinstance(data.get(key), int) for key in ("downloadTotal", "uploadTotal")):
                        self.accumulate(data)
                    self.status = code, data
            else:
                with self.lock:
                    self.status = code, data
            time.sleep(max(0.1, 1 - (time.monotonic() - started)))

    def response(self):
        with self.lock:
            code, data = self.status
            if code == 200:
                data = {**data, "sbgTraffic": self.totals.copy()}
            return code, data

    def reset(self):
        with self.lock:
            self.totals = self.empty_totals()
            return self.totals.copy()


TRAFFIC = TrafficMonitor()


class H(BaseHTTPRequestHandler):
    server_version = "SBG"

    def send_data(self, code, data=b"", content_type="application/json", headers=None):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        self.send_header("Referrer-Policy", "no-referrer")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)

    def json(self, code, payload):
        self.send_data(code, b"" if code == 204 else json.dumps(payload).encode())

    def session_token(self):
        try:
            cookie = SimpleCookie(self.headers.get("Cookie", ""))
            return cookie["sbg_session"].value if "sbg_session" in cookie else ""
        except CookieError:
            return ""

    def authenticated(self):
        with SESSION_LOCK:
            return SESSIONS.get(self.session_token(), 0) > time.monotonic()

    def authorize(self):
        if self.authenticated():
            return True
        self.json(401, {"message": "Войдите в панель SBG."})
        return False

    def redirect_home(self, token="", lifetime=0):
        self.send_data(303, headers={"Location": "/", "Set-Cookie":
            f"sbg_session={token}; Max-Age={lifetime}; Path=/; HttpOnly; SameSite=Strict"})

    def static(self, name, mime):
        self.send_data(200, (STATIC / name).read_bytes(), mime)

    def form(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 65536:
                raise ValueError()
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                raise ValueError()
            return data
        except ValueError:
            self.json(400, {"message": "Некорректные данные запроса."})
            return None

    def same_origin(self):
        origin = self.headers.get("Origin", "")
        if self.headers.get("X-SBG-Request") == "1" and (
            not origin or urlsplit(origin).netloc == self.headers.get("Host")
        ):
            return True
        self.json(403, {"message": "Запрос отклонён."})
        return False

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/":
            return self.static("index.html" if self.authenticated() else "login.html", "text/html; charset=utf-8")
        if path == "/app.css":
            return self.static("app.css", "text/css; charset=utf-8")
        if path == "/app.js":
            return self.static("app.js", "text/javascript; charset=utf-8")
        if re.fullmatch(r"/flags/[a-z]{2}\.png", path):
            flag = "flags/" + path.rsplit("/", 1)[-1]
            if (STATIC / flag).is_file():
                return self.static(flag, "image/png")
            return self.send_data(404)
        if not self.authorize():
            return
        if path == "/api/proxies":
            return self.json(*clash("GET", "/proxies"))
        if path == "/api/connections":
            return self.json(*TRAFFIC.response())
        if path == "/api/settings":
            return self.json(200, {
                "subscriptions": [
                    {key: source[key] for key in ("id", "name", "entries", "error") if key in source}
                    for source in subscriptions()
                ],
                "proxy": read(os.path.join(S, "proxy.txt")),
                "direct": read(os.path.join(S, "direct.txt")),
                "rules": read_json(CONF).get("route", {}).get("rules", []),
            })
        if path == "/api/logs":
            _, journal = run(["journalctl", "-u", "sing-box", "-n", "80", "--no-pager"], 8)
            log = "\n".join(read(LOG).splitlines()[-30:])
            return self.json(200, {"update": self.redact(log), "service": self.redact(journal)})
        self.json(404, {"message": "Страница не найдена."})

    def redact(self, text):
        urls = [source["url"] for source in subscriptions()]
        urls.append(read(os.path.join(S, "sub.url")).strip())
        for url in sorted(set(filter(None, urls)), key=len, reverse=True):
            text = text.replace(url, "[ссылка подписки]")
        return text

    def login(self, data):
        pw = read(os.path.join(S, "panel.pass")).strip()
        given = data.get("password")
        if not pw or data.get("username") != "admin" or not isinstance(given, str) or not hmac.compare_digest(
            given.encode(), pw.encode()
        ):
            time.sleep(0.5)
            return self.json(401, {"message": "Неверный логин или пароль."})
        now = time.monotonic()
        token = secrets.token_urlsafe(32)
        with SESSION_LOCK:
            for old, expires in list(SESSIONS.items()):
                if expires <= now or old == self.session_token():
                    del SESSIONS[old]
            SESSIONS[token] = now + SESSION_TTL
        self.redirect_home(token, SESSION_TTL)

    def update_settings(self, path, data):
        with SETTINGS_LOCK:
            payload = None
            if path == "/api/subscription":
                url = data.get("url")
                if not isinstance(url, str) or not re.fullmatch(r"https?://[^\s]+", url, re.IGNORECASE):
                    return self.json(400, {"message": "Введите ссылку подписки с http:// или https://."})
                try:
                    name = data.get("label") or urlsplit(url).hostname or "Подписка"
                except ValueError:
                    return self.json(400, {"message": "Некорректная ссылка подписки."})
                if not isinstance(name, str) or not name.strip() or len(name) > 80:
                    return self.json(400, {"message": "Введите название до 80 символов."})
                payload = json.dumps({"name": name.strip(), "url": url})
            elif path == "/api/subscription-delete":
                payload = data.get("id")
                if not isinstance(payload, str) or not re.fullmatch(r"legacy|[0-9a-f]{12}", payload):
                    return self.json(400, {"message": "Некорректный ID подписки."})
            if path == "/api/rules":
                lists = {}
                for key in ("proxy", "direct"):
                    value = data.get(key)
                    if not isinstance(value, str):
                        return self.json(400, {"message": "Заполните списки доменов."})
                    good, bad = parse_domains(value)
                    if bad:
                        return self.json(400, {"message": "Некорректные домены: " + ", ".join(bad[:10])})
                    lists[key] = good
                for key, good in lists.items():
                    write(os.path.join(S, key + ".txt"), "\n".join(good) + ("\n" if good else ""), 0o644)
            if path == "/api/restart":
                cmd = ["systemctl", "restart", "sing-box"]
            elif path == "/api/rules":
                cmd = [UPDATE, "--rules-only"]
            elif path == "/api/subscription":
                cmd = [UPDATE, "--subscription-add"]
            elif path == "/api/subscription-delete":
                cmd = [UPDATE, "--subscription-delete"]
            else:
                cmd = [UPDATE]
            ok, msg = run(cmd, timeout=300, data=payload)
        self.json(200 if ok else 422, {"message": self.redact(msg) or
                  ("Готово." if ok else "Операция завершилась ошибкой.")})

    def do_POST(self):
        if not self.same_origin():
            return
        path = urlsplit(self.path).path
        if path == "/api/login":
            data = self.form()
            if data is not None:
                self.login(data)
            return
        if not self.authorize():
            return
        if path == "/api/logout":
            with SESSION_LOCK:
                SESSIONS.pop(self.session_token(), None)
            return self.redirect_home()
        data = self.form()
        if data is None:
            return
        if path in ("/api/subscription", "/api/subscription-delete", "/api/rules", "/api/update", "/api/restart"):
            return self.update_settings(path, data)
        if path == "/api/traffic-reset":
            return self.json(200, TRAFFIC.reset())
        if path == "/api/disconnect-all":
            return self.json(*clash("DELETE", "/connections"))
        if path in ("/api/select", "/api/delay", "/api/disconnect"):
            name = data.get("name")
            if not isinstance(name, str) or not name or len(name) > 256 or name in (".", ".."):
                return self.json(400, {"message": "Некорректное имя или идентификатор."})
            if path == "/api/select":
                return self.json(*clash("PUT", "/proxies/proxy", json.dumps({"name": name}).encode()))
            if path == "/api/delay":
                return self.json(*clash("GET", "/proxies/" + quote(name, safe="") +
                                        "/delay?timeout=5000&url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204",
                                        timeout=7))
            if not re.fullmatch(r"[a-zA-Z0-9-]+", name):
                return self.json(400, {"message": "Некорректный идентификатор соединения."})
            return self.json(*clash("DELETE", "/connections/" + name))
        self.json(404, {"message": "Действие не найдено."})


if __name__ == "__main__":
    server = ThreadingHTTPServer((BIND, PORT), H)
    threading.Thread(target=TRAFFIC.collect, daemon=True).start()
    server.serve_forever()
