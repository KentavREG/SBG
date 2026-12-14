#!/usr/bin/env python3
import hmac
import html
import json
import os
import re
import secrets
import sqlite3
import sys
import subprocess
import threading
import time
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from accounts import Accounts, authenticator_key, otp_step, password_ok, password_record, valid_password
from history import DIMENSIONS, HISTORY_SECONDS, INTERVALS, MAX_REPORT_SECONDS, MEASURES, MetricHistory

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
    tmp = os.fspath(path) + ".tmp"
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
SESSION_LOCK = threading.RLock()
ACCOUNTS = Accounts(S, write)
PENDING_TOTP = {}
LOGIN_FAILURES = {}
ACCOUNT_FAILURES = {}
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
    REPORTS = ("sources", "destinations", "servers", "routes", "protocols")

    def __init__(self):
        self.lock = threading.Lock()
        self.status = (503, {"message": "Ожидание данных sing-box."})
        self.previous = None
        self.totals = self.empty_totals()
        self.minutes = {}
        self.history = MetricHistory(os.path.join(S, "metrics.sqlite3"))
        self.history_enabled = False
        self.pending = {}
        self.last_flush = 0

    @staticmethod
    def empty_totals():
        return dict(total=0, direct=0, proxy=0)

    def accumulate(self, data, now=None):
        now = time.time() if now is None else now
        current = tuple(data[key] for key in ("downloadTotal", "uploadTotal"))
        elapsed = 0
        old_connections = {}
        if self.previous is not None:
            previous, old_connections, last_sample = self.previous
            elapsed = max(0.001, data["sbgSample"] - last_sample)
            if any(a < b for a, b in zip(current, previous)):
                self.totals["total"] += sum(current)
                old_connections = {}
            else:
                self.totals["total"] += sum(current) - sum(previous)

        minute = int(now // 60)
        for expired in [key for key in self.minutes if key <= minute - 60]:
            del self.minutes[expired]
        bucket = self.minutes.setdefault(minute, {name: {} for name in self.REPORTS})
        connections = {}
        for item in data.get("connections") or []:
            conn_id = item["id"]
            download, upload = item.get("download", 0), item.get("upload", 0)
            old_down, old_up, first_seen = old_connections.get(conn_id, (0, 0, now))
            connections[conn_id] = download, upload, first_seen
            item["sbgFirstSeen"] = first_seen
            down = max(0, download - old_down) if elapsed else 0
            up = max(0, upload - old_up) if elapsed else 0
            item["sbgActivity"] = (down + up) / elapsed if elapsed else 0
            route = item["sbgRoute"]
            if route in ("Proxy", "Direct"):
                self.totals[route.lower()] += down + up
            first = int(conn_id not in old_connections)
            if not (first or down or up):
                continue
            meta = item.get("metadata") or {}
            labels = (meta.get("sourceIP"), meta.get("host") or meta.get("destinationIP"),
                      item["sbgServer"] or ("Direct" if route == "Direct" else ""),
                      route, meta.get("network"))
            if self.history_enabled:
                labels = tuple(str(label or "Не определено")[:253] for label in labels)
                historical = self.pending.setdefault(minute * 60, {})
                key = labels
                if key not in historical and len(historical) >= 5000:
                    key = ("Другие",) * len(DIMENSIONS)
                entry = historical.setdefault(key, [0, 0, 0])
                entry[0] += first
                entry[1] += down
                entry[2] += up
            for group, label in zip(self.REPORTS, labels):
                table = bucket[group]
                label = str(label or "Не определено")
                if label not in table and len(table) >= 500:
                    label = "Другие"
                entry = table.setdefault(label, [0, 0, 0])
                entry[0] += first
                entry[1] += down
                entry[2] += up
        self.previous = current, connections, data["sbgSample"]
        if self.history_enabled and now - self.last_flush >= 5:
            self.flush_history(now)

    def flush_history(self, now):
        for minute, rows in list(self.pending.items()):
            try:
                self.history.record(minute, rows)
            except sqlite3.Error as error:
                print(f"SBG metrics: {error}", file=sys.stderr)
                if minute < now - 3600:
                    del self.pending[minute]
                break
            else:
                del self.pending[minute]
        self.last_flush = now

    def reports(self, period, now=None):
        current = int((time.time() if now is None else now) // 60)
        combined = {name: {} for name in self.REPORTS}
        timeline = []
        with self.lock:
            for minute in range(current - period + 1, current + 1):
                bucket = self.minutes.get(minute, {})
                routes = bucket.get("routes", {})
                timeline.append({
                    "time": minute * 60,
                    "connections": sum(row[0] for row in routes.values()),
                    "download": sum(row[1] for row in routes.values()),
                    "upload": sum(row[2] for row in routes.values()),
                })
                for name, entries in bucket.items():
                    for label, (first, down, up) in entries.items():
                        entry = combined[name].setdefault(label, [0, 0, 0])
                        entry[0] += first
                        entry[1] += down
                        entry[2] += up
            active = len((self.status[1].get("connections") or [])) if self.status[0] == 200 else None
        return {
            "active": active,
            "timeline": timeline,
            "reports": {
                name: [{"label": label, "connections": row[0], "download": row[1], "upload": row[2]}
                       for label, row in sorted(entries.items(), key=lambda entry: (-(entry[1][1] + entry[1][2]),
                                                       -entry[1][0], entry[0]))[:50]]
                for name, entries in combined.items()
            },
        }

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

    def identity(self):
        with SESSION_LOCK:
            session = SESSIONS.get(self.session_token())
            if not session or session[1] <= time.monotonic():
                return None
            name = session[0]
            account = ACCOUNTS.load().get(name)
            return (name, account["role"]) if account else None

    def authorize(self):
        identity = self.identity()
        if identity:
            return identity
        self.json(401, {"message": "Войдите в панель SBG."})
        return None

    def forbidden(self):
        return self.json(403, {"message": "Требуются права администратора."})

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
            identity = self.identity()
            if not identity:
                return self.static("login.html", "text/html; charset=utf-8")
            version = read(STATIC / "VERSION", "—").strip()
            page = read(STATIC / "index.html").replace("{{PANEL_VERSION}}", html.escape(version))
            page = page.replace("{{PANEL_ROLE}}", html.escape(identity[1]))
            return self.send_data(200, page.encode(), "text/html; charset=utf-8")
        if path == "/logo.webp":
            return self.static("logo.webp", "image/webp")
        if path == "/github.svg":
            return self.static("github.svg", "image/svg+xml")
        if path == "/favicon.ico":
            return self.static("favicon.ico", "image/x-icon")
        if path == "/app.css":
            return self.static("app.css", "text/css; charset=utf-8")
        if path == "/app.js":
            return self.static("app.js", "text/javascript; charset=utf-8")
        if re.fullmatch(r"/flags/[a-z]{2}\.png", path):
            flag = "flags/" + path.rsplit("/", 1)[-1]
            if (STATIC / flag).is_file():
                return self.static(flag, "image/png")
            return self.send_data(404)
        identity = self.authorize()
        if not identity:
            return
        name, role = identity
        if path == "/api/account":
            with SESSION_LOCK:
                record = ACCOUNTS.load().get(name)
                if not record:
                    return self.json(401, {"message": "Сеанс завершён."})
                return self.json(200, {"username": name, "role": role, "totp": bool(record.get("totp"))})
        if path == "/api/users":
            if role != "admin":
                return self.forbidden()
            with SESSION_LOCK:
                users = [{"username": user, "role": account["role"], "totp": bool(account.get("totp"))}
                         for user, account in sorted(ACCOUNTS.load().items())]
            return self.json(200, {"users": users})
        if path in ("/api/report", "/api/report-details"):
            return self.report(urlsplit(self.path).query, details=path.endswith("-details"))
        if path == "/api/overview":
            code, snapshot = TRAFFIC.response()
            proxy_code, state = clash("GET", "/proxies")
            proxies = state.get("proxies", {}) if proxy_code == 200 and isinstance(state, dict) else {}
            selected = proxies.get("proxy", {}).get("now")
            active = proxies.get("auto", {}).get("now") if selected == "auto" else selected
            label = next((entry["label"] for source in subscriptions()
                          for entry in source.get("entries", []) if entry["tag"] == active), active)
            traffic = None
            if code == 200:
                traffic = {key: snapshot[key] for key in ("downloadTotal", "uploadTotal", "sbgSample", "sbgTraffic")
                           if key in snapshot}
                traffic["connectionCount"] = len(snapshot.get("connections") or [])
            return self.json(200, {"online": proxy_code == 200, "active": label, "automatic": selected == "auto",
                                   "traffic": traffic})
        if role != "admin" and path != "/api/metrics":
            return self.forbidden()
        if path == "/api/proxies":
            return self.json(*clash("GET", "/proxies"))
        if path == "/api/connections":
            return self.json(*TRAFFIC.response())
        if path == "/api/metrics":
            period = parse_qs(urlsplit(self.path).query).get("minutes", ["15"])[0]
            if period not in {"5", "15", "60"}:
                return self.json(400, {"message": "Доступные периоды: 5, 15 и 60 минут."})
            return self.json(200, TRAFFIC.reports(int(period)))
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

    def report(self, query, details=False):
        args = parse_qs(query)
        now = int(time.time())
        try:
            start = int(args["start"][0])
            end = int(args["end"][0])
            if not now - HISTORY_SECONDS <= start < end <= now + 60 or end - start > MAX_REPORT_SECONDS:
                raise ValueError()
        except (KeyError, ValueError):
            return self.json(400, {"message": "Выберите период до 31 дня за последние 12 месяцев."})
        dimensions = list(dict.fromkeys(args.get("group", ["source"])))
        if dimensions == ["all"]:
            dimensions = []
        measures = list(dict.fromkeys(args.get("measure", ["connections", "download", "upload", "total"])))
        sort = args.get("sort", [measures[0]])[0]
        if (any(item not in (*DIMENSIONS, *INTERVALS) for item in dimensions)
                or sum(item in INTERVALS for item in dimensions) > 1
                or any(item not in MEASURES for item in measures) or sort not in measures):
            return self.json(400, {"message": "Некорректные поля отчёта."})
        source = args.get("source", [""])[0]
        if len(source) > 253:
            return self.json(400, {"message": "Некорректный источник."})
        bucket_start = start // 60 * 60
        bucket_end = (end + 59) // 60 * 60
        try:
            if details:
                values = json.loads(args["values"][0])
                after = json.loads(args.get("after", ["null"])[0])
                if not isinstance(values, list) or len(values) != len(dimensions):
                    raise ValueError()
                for key, value in zip(dimensions, values):
                    if key in INTERVALS:
                        valid = type(value) is int and 0 <= value <= bucket_end
                    else:
                        valid = isinstance(value, str) and len(value) <= 253
                    if not valid:
                        raise ValueError()
                if after is not None and (
                    not isinstance(after, list) or len(after) != 6
                    or type(after[0]) is not int or not bucket_start <= after[0] < bucket_end
                    or not all(isinstance(value, str) and len(value) <= 253 for value in after[1:])
                ):
                    raise ValueError()
                result = TRAFFIC.history.details(bucket_start, bucket_end, source, dimensions, values, after)
                return self.json(200, {**result, "dimensions": ["minute", *DIMENSIONS], "measures": list(MEASURES)})
            result = TRAFFIC.history.report(bucket_start, bucket_end, dimensions, measures, sort, source)
        except (KeyError, ValueError):
            return self.json(400, {"message": "Некорректная группа отчёта."})
        except sqlite3.Error:
            return self.json(503, {"message": "Хранилище метрик временно недоступно."})
        return self.json(200, {**result, "dimensions": dimensions, "measures": measures,
                               "active": TRAFFIC.reports(1)["active"]})

    def login(self, data):
        now = time.monotonic()
        name = data.get("username")
        client = self.client_address[0]
        with SESSION_LOCK:
            for address, (_, until) in list(LOGIN_FAILURES.items()):
                if until <= now:
                    del LOGIN_FAILURES[address]
            attempts, until = LOGIN_FAILURES.get(client, (0, now + 60))
            if attempts >= 8:
                return self.json(429, {"message": "Слишком много попыток. Повторите через минуту."})
            accounts = ACCOUNTS.load()
            record = accounts.get(name) if isinstance(name, str) else None
            password_valid = bool(record and password_ok(record, data.get("password")))
            if password_valid and record.get("totp"):
                if not data.get("code"):
                    return self.json(428, {"message": "Введите код из приложения-аутентификатора."})
                step = otp_step(record["totp"], data["code"], record.get("last_step", -1))
                if step is None:
                    LOGIN_FAILURES[client] = attempts + 1, until
                    return self.json(401, {"message": "Неверный или уже использованный код."})
                record["last_step"] = step
                ACCOUNTS.save(accounts)
            if password_valid:
                LOGIN_FAILURES.pop(client, None)
                token = secrets.token_urlsafe(32)
                for old, (_, expires) in list(SESSIONS.items()):
                    if expires <= now or old == self.session_token():
                        del SESSIONS[old]
                SESSIONS[token] = name, now + SESSION_TTL
            else:
                LOGIN_FAILURES[client] = attempts + 1, until
        if not password_valid:
            time.sleep(0.35)
            return self.json(401, {"message": "Неверный логин или пароль."})
        return self.redirect_home(token, SESSION_TTL)

    def account_action(self, path, data, identity):
        name, role = identity
        with SESSION_LOCK:
            accounts = ACCOUNTS.load()
            if name not in accounts:
                return self.json(401, {"message": "Сеанс завершён."})
            record = accounts[name]
            if path in ("/api/user-add", "/api/user-delete"):
                if role != "admin":
                    return self.forbidden()
                user = data.get("username")
                if not isinstance(user, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{2,40}", user):
                    return self.json(400, {"message": "Логин должен содержать от 2 до 40 латинских букв, цифр или знаков _.-"})
                if path == "/api/user-add":
                    role_new = data.get("role")
                    password = data.get("password")
                    if role_new not in ("admin", "user") or not valid_password(password):
                        return self.json(400, {"message": "Выберите роль и задайте пароль от 10 до 128 символов."})
                    if user in accounts:
                        return self.json(409, {"message": "Этот логин уже занят."})
                    accounts[user] = {"role": role_new, **password_record(password)}
                else:
                    if user in ("admin", name):
                        return self.json(403, {"message": "Эту учётную запись удалить нельзя."})
                    if user not in accounts:
                        return self.json(404, {"message": "Пользователь не найден."})
                    del accounts[user]
                    ACCOUNT_FAILURES.pop(user, None)
                    self.revoke_sessions(user)
                ACCOUNTS.save(accounts)
                return self.json(200, {"message": "Список пользователей обновлён."})

            token = self.session_token()
            if path == "/api/totp-confirm":
                pending = PENDING_TOTP.get(token)
                if not pending or pending[1] <= time.monotonic() or record.get("totp"):
                    return self.json(400, {"message": "Начните настройку двухфакторной аутентификации заново."})
                key, expires, attempts = pending
                step = otp_step(key, data.get("code"))
                if step is None:
                    if attempts >= 4:
                        PENDING_TOTP.pop(token, None)
                    else:
                        PENDING_TOTP[token] = key, expires, attempts + 1
                    return self.json(400, {"message": "Неверный код подтверждения."})
                record.update(totp=key, last_step=step)
                PENDING_TOTP.pop(token, None)
            else:
                now = time.monotonic()
                attempts, until = ACCOUNT_FAILURES.get(name, (0, 0))
                if until <= now:
                    attempts, until = 0, now + 60
                if attempts >= 8:
                    return self.json(429, {"message": "Слишком много попыток. Повторите через минуту."})
                if not password_ok(record, data.get("current_password")):
                    ACCOUNT_FAILURES[name] = attempts + 1, until
                    return self.json(400, {"message": "Текущий пароль указан неверно."})
                if path == "/api/totp-start":
                    if record.get("totp"):
                        return self.json(409, {"message": "Двухфакторная аутентификация уже включена."})
                    key = authenticator_key()
                    now = time.monotonic()
                    for stale in [item for item, pending in PENDING_TOTP.items() if pending[1] <= now]:
                        del PENDING_TOTP[stale]
                    PENDING_TOTP[token] = key, now + 600, 0
                    return self.json(200, {"secret": key,
                        "uri": f"otpauth://totp/SBG:{quote(name, safe='')}?secret={key}&issuer=SBG"})
                if record.get("totp"):
                    step = otp_step(record["totp"], data.get("code"), record.get("last_step", -1))
                    if step is None:
                        ACCOUNT_FAILURES[name] = attempts + 1, until
                        return self.json(400, {"message": "Введите новый код из приложения-аутентификатора."})
                    record["last_step"] = step
                if path == "/api/password":
                    password = data.get("new_password")
                    if not valid_password(password):
                        return self.json(400, {"message": "Новый пароль должен содержать от 10 до 128 символов."})
                    record.update(password_record(password))
                    PENDING_TOTP.pop(token, None)
                else:
                    record.pop("totp", None)
                    record.pop("last_step", None)
            ACCOUNTS.save(accounts)
            self.revoke_sessions(name, except_token=token)
            ACCOUNT_FAILURES.pop(name, None)
        return self.json(200, {"message": "Настройки безопасности сохранены."})

    @staticmethod
    def revoke_sessions(username, except_token=None):
        for token, (name, _) in list(SESSIONS.items()):
            if username == name and token != except_token:
                del SESSIONS[token]
                PENDING_TOTP.pop(token, None)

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
        identity = self.authorize()
        if not identity:
            return
        if path == "/api/logout":
            with SESSION_LOCK:
                SESSIONS.pop(self.session_token(), None)
                PENDING_TOTP.pop(self.session_token(), None)
            return self.redirect_home()
        data = self.form()
        if data is None:
            return
        if path in {"/api/password", "/api/totp-start", "/api/totp-confirm", "/api/totp-disable",
                    "/api/user-add", "/api/user-delete"}:
            return self.account_action(path, data, identity)
        if identity[1] != "admin":
            return self.forbidden()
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
    ACCOUNTS.load()
    TRAFFIC.history.initialise()
    TRAFFIC.history_enabled = True
    server = ThreadingHTTPServer((BIND, PORT), H)
    threading.Thread(target=TRAFFIC.collect, daemon=True).start()
    server.serve_forever()
