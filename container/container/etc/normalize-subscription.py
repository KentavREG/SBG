"""Normalise Xray JSON or VLESS share links for nodes.jq."""

import base64
import binascii
import json
import sys
import uuid
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit


def parse_share_link(line):
    try:
        link = urlsplit(line)
        query = parse_qs(link.query, keep_blank_values=True)
        params = {name: values[0] for name, values in query.items()}
        user_id = str(uuid.UUID(unquote(link.username or "")))
        host, port = link.hostname, link.port
    except ValueError:
        return None

    security = params.get("security", "none")
    if (
        link.scheme != "vless" or not host or not port
        or security not in {"none", "reality"}
        or (security == "reality" and not params.get("pbk"))
        or (security == "none" and params.get("flow"))
        or params.get("type", "tcp") not in {"tcp", "raw"}
        or params.get("headerType", "none") not in {"", "none"}
        or params.get("encryption", "none") not in {"", "none"}
        or params.get("flow", "") not in {"", "xtls-rprx-vision"}
    ):
        return None

    stream_settings = {"network": "tcp", "security": security}
    if security == "reality":
        stream_settings["realitySettings"] = {
            "serverName": params.get("sni") or host,
            "fingerprint": params.get("fp") or "firefox",
            "publicKey": params["pbk"], "shortId": params.get("sid", ""),
        }
    return {
        "remarks": unquote(link.fragment).strip() or host,
        "outbounds": [{
            "protocol": "vless",
            "settings": {"vnext": [{
                "address": host, "port": port,
                "users": [{"id": user_id, "flow": params.get("flow", "")}],
            }]},
            "streamSettings": stream_settings,
        }],
    }


def decoded_text(raw):
    try:
        compact = b"".join(raw.split())
        return base64.b64decode(
            compact + b"=" * (-len(compact) % 4), altchars=b"-_", validate=True,
        ).decode("utf-8-sig")
    except (binascii.Error, UnicodeError):
        return ""


def normalise(raw):
    text = raw.decode("utf-8-sig", errors="replace").strip()
    if not text:
        raise ValueError("Сервер подписки вернул пустой ответ.")
    if text.startswith("<"):
        raise ValueError("Сервер подписки вернул веб-страницу вместо списка узлов. "
                         "Проверьте ссылку и срок действия подписки.")
    if text.startswith(("{", "[")):
        try:
            return json.loads(text)
        except ValueError:
            raise ValueError("Сервер подписки вернул некорректный JSON.") from None

    lines = (text if "vless://" in text else decoded_text(text.encode())).splitlines()
    nodes = []
    for line in lines:
        line = line.strip()
        if line.startswith("vless://"):
            node = parse_share_link(line)
            if node is not None:
                nodes.append(node)
    if nodes:
        return nodes
    if any("://" in line for line in lines):
        raise ValueError("В подписке нет поддерживаемых узлов VLESS по TCP (Reality или security=none).")
    raise ValueError("Формат подписки не распознан. Нужен Xray JSON или список ссылок "
                     "VLESS TCP, в том числе в Base64.")


if __name__ == "__main__":
    try:
        data = normalise(Path(sys.argv[1]).read_bytes())
    except (OSError, ValueError) as error:
        sys.exit(str(error))
    print(json.dumps(data))
