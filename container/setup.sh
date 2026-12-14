#!/usr/bin/env bash
# Установка шлюза sing-box + веб-панели на Debian/Ubuntu (от root).
# Запускается внутри LXC-контейнера (его создаёт install-proxmox.sh)
# либо напрямую на обычной машине/ноутбуке:  sudo ./container/setup.sh
# Необязательная переменная: SUB_URL — ссылка на подписку.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
S=/etc/sing-box-sub

[ "$(id -u)" -eq 0 ] || { echo "Запускайте от root"; exit 1; }

echo "== Пакеты =="
apt-get update -y
apt-get install -y curl jq ca-certificates cron openssl python3 iproute2 util-linux

echo "== sing-box =="
install_repo() {
  mkdir -p /etc/apt/keyrings
  curl -fsSL --max-time 20 https://sing-box.app/gpg.key -o /etc/apt/keyrings/sagernet.asc || return 1
  chmod a+r /etc/apt/keyrings/sagernet.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/sagernet.asc] https://deb.sagernet.org/ * *" \
    > /etc/apt/sources.list.d/sagernet.list
  apt-get update -y && apt-get install -y sing-box
}
install_github() {
  local arch url
  arch=$(dpkg --print-architecture)
  url=$(curl -fsS --max-time 30 https://api.github.com/repos/SagerNet/sing-box/releases/latest \
        | jq -r --arg a "linux_${arch}.deb" '.assets[] | select(.name | endswith($a)) | .browser_download_url' | head -n1)
  [ -n "$url" ] || return 1
  curl -fsSL -o /tmp/sing-box.deb "$url"
  apt-get install -y /tmp/sing-box.deb
}
command -v sing-box >/dev/null || install_repo || install_github \
  || { echo "Не удалось установить sing-box"; exit 1; }
VER=$(sing-box version | head -1 | awk '{print $3}')
echo "Версия sing-box: $VER"
[ "$(printf '%s\n1.12.0\n' "$VER" | sort -V | head -1)" = "1.12.0" ] \
  || { echo "Нужна версия sing-box 1.12 или новее"; exit 1; }

echo "== Форвардинг =="
echo "net.ipv4.ip_forward=1" > /etc/sysctl.d/99-forward.conf
sysctl -w net.ipv4.ip_forward=1 \
  || echo "ВНИМАНИЕ: ip_forward не включился; в LXC включите его на хосте Proxmox."

echo "== Файлы =="
install -d -m 755 "$S" /opt/sb-panel
install -m 644 "$HERE/etc/nodes.jq" "$HERE/etc/merge.jq" "$HERE/etc/normalize-subscription.py" "$HERE/etc/subscriptions.py" "$S/"
touch "$S/proxy.txt" "$S/direct.txt"
chmod 644 "$S/proxy.txt" "$S/direct.txt"

# Шаблон не перезаписываем при повторной установке: в нём могут быть ваши правки.
if [ ! -f "$S/template.json" ]; then
  SECRET=$(openssl rand -hex 12)
  sed "s/__SECRET__/$SECRET/" "$HERE/etc/template.json" > "$S/template.json"
else
  # Миграция прежнего стандартного Clash API. Пользовательские маршруты сохраняются.
  TMP_TEMPLATE=$(mktemp "$S/.template.XXXXXX")
  if ! jq 'if .experimental.clash_api.external_controller == "0.0.0.0:9090"
           then .experimental.clash_api.external_controller = "127.0.0.1:9090"
                | del(.experimental.clash_api.external_ui, .experimental.clash_api.external_ui_download_url)
           else . end' "$S/template.json" > "$TMP_TEMPLATE"; then
    rm -f "$TMP_TEMPLATE"
    exit 1
  fi
  mv "$TMP_TEMPLATE" "$S/template.json"
fi
chmod 600 "$S/template.json"

PANELPASS=""
if [ ! -s "$S/accounts.json" ]; then
  if [ ! -s "$S/panel.pass" ]; then
    (umask 077; openssl rand -hex 8 > "$S/panel.pass")
  fi
  chmod 600 "$S/panel.pass"
  PANELPASS=$(cat "$S/panel.pass")
fi

install -m 755 "$HERE/bin/sb-update.sh" /usr/local/bin/sb-update.sh
install -m 644 "$HERE/panel/panel.py" "$HERE/panel/accounts.py" "$HERE/panel/history.py" /opt/sb-panel/
install -d -m 755 /opt/sb-panel/web/flags
install -m 644 "$HERE/panel/web/"*.html "$HERE/panel/web/app.css" "$HERE/panel/web/app.js" \
  "$HERE/panel/web/VERSION" "$HERE/panel/web/logo.webp" "$HERE/panel/web/favicon.ico" "$HERE/panel/web/github.svg" /opt/sb-panel/web/
install -m 644 "$HERE/panel/web/flags/"*.png "$HERE/panel/web/flags/LICENSE" /opt/sb-panel/web/flags/
install -m 644 "$HERE/systemd/sb-panel.service" /etc/systemd/system/sb-panel.service
echo "0 */6 * * * root /usr/local/bin/sb-update.sh >> /var/log/sb-update.log 2>&1" > /etc/cron.d/sb-update

systemctl daemon-reload
systemctl enable --now cron
systemctl enable sb-panel
systemctl restart sb-panel

if [ -n "${SUB_URL:-}" ]; then
  echo "== Подписка =="
  echo "$SUB_URL" > "$S/sub.url"
  chmod 600 "$S/sub.url"
fi
if [ -s "$S/sub.url" ] || [ -s "$S/subscriptions.json" ]; then
  /usr/local/bin/sb-update.sh || echo "Обновление не удалось. Проверьте подписку в панели SBG."
fi

MYIP="${SBG_PANEL_IP:-$(hostname -I | awk '{print $1}')}"
echo
echo "=================================================="
echo " Панель SBG:  http://$MYIP:8088   (логин admin)"
if [ -n "$PANELPASS" ]; then
  echo " Пароль:      $PANELPASS"
fi
echo "=================================================="
