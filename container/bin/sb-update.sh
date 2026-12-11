#!/usr/bin/env bash
# Обновляет /etc/sing-box/config.json из подписки. Рабочий конфиг не трогает,
# пока новый не прошёл `sing-box check`.
set -euo pipefail
C=/etc/sing-box
S=/etc/sing-box-sub
exec 9>"$S/update.lock"
flock -w 45 9 || { echo "Другое обновление ещё выполняется"; exit 1; }
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT

[ -s "$S/sub.url" ] || { echo "Ссылка на подписку не задана"; exit 1; }
touch "$S/proxy.txt" "$S/direct.txt"

curl -fsS --max-time 30 -A "Happ/2.0" "$(cat "$S/sub.url")" -o "$W/sub.raw"
jq -f "$S/nodes.jq" "$W/sub.raw" > "$W/nodes.json"
[ "$(jq length "$W/nodes.json")" -gt 0 ] || { echo "В подписке не найдено серверов"; exit 1; }

jq -f "$S/merge.jq" --slurpfile n "$W/nodes.json" \
   --rawfile p "$S/proxy.txt" --rawfile d "$S/direct.txt" \
   "$S/template.json" > "$W/config.new"
sing-box check -c "$W/config.new"

if ! cmp -s "$W/config.new" "$C/config.json" 2>/dev/null; then
  if [ -f "$C/config.json" ]; then
    install -m 600 "$C/config.json" "$S/config.json.prev"
    cp "$C/config.json" "$W/config.old"
  fi
  install -m 600 "$W/config.new" "$C/.config.new"
  mv "$C/.config.new" "$C/config.json"
  if ! systemctl restart sing-box; then
    if [ -f "$W/config.old" ]; then
      install -m 600 "$W/config.old" "$C/.config.new"
      mv "$C/.config.new" "$C/config.json"
      systemctl restart sing-box || echo "Не удалось запустить прежнюю конфигурацию."
    else
      rm -f "$C/config.json"
    fi
    echo "Не удалось запустить sing-box с новой конфигурацией."
    exit 1
  fi
  echo "Конфиг обновлён, sing-box перезапущен."
else
  systemctl is-active --quiet sing-box || systemctl start sing-box
  echo "Изменений нет."
fi
systemctl enable sing-box >/dev/null
