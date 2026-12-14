"""Prepare subscription changes while sb-update.sh holds the update lock."""
import json
import subprocess
import sys
import uuid
from pathlib import Path


def load(path):
    return json.loads(path.read_text())


def legacy_subscriptions(settings, config):
    legacy = settings / "sub.url"
    if not legacy.exists() or not legacy.read_text().strip():
        return []
    outbounds = load(config).get("outbounds", []) if config.exists() else []
    nodes = [node for node in outbounds if node.get("type") == "vless"]
    return [{"id": "legacy", "name": "Основная подписка",
             "url": legacy.read_text().strip(), "nodes": filter_notices(nodes)[0]}]


def filter_notices(nodes):
    banner = ("приложение не поддерживается", "application not supported", "unsupported application")
    notices = (*banner, "поддержка:", "бот:")
    marked = any(any(marker in node["tag"].casefold() for marker in banner) for node in nodes)
    if marked:
        nodes = [node for node in nodes if not any(marker in node["tag"].casefold() for marker in notices)]
    return nodes, marked


def fetch(settings, url):
    try:
        raw = subprocess.check_output([
            "curl", "-fsSL", "--max-time", "25", "--max-filesize", "4194304",
            "--proto", "=http,https", "--proto-redir", "=http,https",
            "-A", "Happ/2.0", "--", url
        ], stderr=subprocess.DEVNULL)
    except subprocess.CalledProcessError:
        raise ValueError("Не удалось скачать подписку.") from None
    converted = subprocess.run(
        [sys.executable, settings / "normalize-subscription.py", "/dev/stdin"],
        input=raw, capture_output=True,
    )
    if converted.returncode:
        raise ValueError(converted.stderr.decode().strip())
    result = subprocess.run(["jq", "-f", settings / "nodes.jq"], input=converted.stdout,
                            capture_output=True)
    if result.returncode:
        raise ValueError("Не удалось прочитать узлы из JSON подписки.")
    nodes = json.loads(result.stdout)
    nodes, had_notice = filter_notices(nodes)
    if had_notice and not nodes:
        raise ValueError("Провайдер вернул «Приложение не поддерживается» вместо серверов.")
    if not nodes:
        raise ValueError("В подписке нет поддерживаемых узлов VLESS TCP.")
    return nodes


def prepare(settings, config, work, mode):
    manifest = settings / "subscriptions.json"
    sources = load(manifest) if manifest.exists() else legacy_subscriptions(settings, config)
    errors = []
    if mode == "--subscription-add":
        data = json.load(sys.stdin)
        if any(source["url"] == data["url"] for source in sources):
            raise ValueError("Эта ссылка уже добавлена.")
        sources.append({"id": uuid.uuid4().hex[:12], "name": data["name"],
                        "url": data["url"], "nodes": fetch(settings, data["url"])})
    elif mode == "--subscription-delete":
        source_id = sys.stdin.read().strip()
        remaining = [source for source in sources if source["id"] != source_id]
        if len(remaining) == len(sources):
            raise ValueError("Подписка уже удалена или не найдена.")
        sources = remaining
    else:
        if not sources:
            return
        for source in sources:
            try:
                source["nodes"] = fetch(settings, source["url"])
                source.pop("error", None)
            except ValueError as error:
                source["error"] = str(error)
                errors.append(f'{source["name"]}: {error}')

    nodes = []
    used = {"auto", "proxy", "direct"}
    for source in sources:
        source["entries"] = []
        for raw in source["nodes"]:
            label = raw["tag"]
            tag = f'{source["id"]} · {label[:180]}'
            base = tag
            suffix = 2
            while tag in used:
                tag = f"{base} #{suffix}"
                suffix += 1
            used.add(tag)
            source["entries"].append({"tag": tag, "label": label})
            nodes.append({**raw, "tag": tag})
    (work / "subscriptions.json").write_text(json.dumps(sources))
    (work / "nodes.json").write_text(json.dumps(nodes))
    for error in errors:
        print(error, file=sys.stderr)


if __name__ == "__main__":
    try:
        prepare(*(Path(value) for value in sys.argv[1:4]), sys.argv[4])
    except (OSError, ValueError) as error:
        sys.exit(str(error))
