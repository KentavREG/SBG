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

save_subscriptions() {
  install -m 600 "$W/subscriptions.json" "$S/.subscriptions.new"
  mv "$S/.subscriptions.new" "$S/subscriptions.json"
  rm -f "$S/sub.url"
}

touch "$S/proxy.txt" "$S/direct.txt"
if [ "${1:-}" = "--rules-only" ]; then
  [ -s "$C/config.json" ] || { echo "Сначала импортируйте подписку в разделе «Подписка»."; exit 1; }
  printf '[]\n' > "$W/nodes.json"
else
  python3 "$S/subscriptions.py" "$S" "$C/config.json" "$W" "${1:-}"
  [ -f "$W/subscriptions.json" ] || exit 0
  if [ "$(jq length "$W/nodes.json")" -eq 0 ]; then
    if [ "${1:-}" != "--subscription-delete" ]; then
      save_subscriptions
      echo "Рабочих узлов для обновления нет."
      exit 1
    fi
    systemctl stop sing-box
    systemctl disable sing-box >/dev/null
    if [ -f "$C/config.json" ]; then
      install -m 600 "$C/config.json" "$S/config.json.prev"
      rm -f "$C/config.json"
    fi
    save_subscriptions
    echo "Подписка удалена. Рабочих узлов не осталось, sing-box остановлен."
    exit 0
  fi
fi

jq -f "$S/merge.jq" --slurpfile n "$W/nodes.json" \
   --rawfile p "$S/proxy.txt" --rawfile d "$S/direct.txt" \
   "$S/template.json" > "$W/config.merged"

if [ "${1:-}" = "--rules-only" ]; then
  jq --slurpfile merged "$W/config.merged" '.route.rules = $merged[0].route.rules' \
     "$C/config.json" > "$W/config.new"
else
  mv "$W/config.merged" "$W/config.new"
fi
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
if [ -f "$W/subscriptions.json" ]; then
  save_subscriptions
fi
