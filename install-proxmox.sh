#!/usr/bin/env bash
# Создаёт LXC-контейнер на Proxmox VE и ставит в него шлюз sing-box + панель.
# Запускать на ХОСТЕ Proxmox от root, из корня клонированного репозитория:
#
#   ./install-proxmox.sh                    # диалог в терминале
#   ./install-proxmox.sh --non-interactive  # параметры из окружения и defaults
#
# Параметры (переменные окружения):
#   IP            dhcp (по умолчанию) или статический адрес с маской, например 192.168.88.121/24
#   GW            шлюз и DNS в статическом режиме (по умолчанию 192.168.88.1)
#   BRIDGE        сетевой мост (vmbr0)
#   STORAGE       хранилище диска контейнера (local-lvm)
#   TSTORAGE      хранилище шаблонов (local)
#   CTID          номер контейнера (по умолчанию следующий свободный)
#   CTNAME        имя (sbg)
#   CORES         число ядер (1)
#   DISK, MEM     диск в ГБ (4) и память в МБ (512)
#   SWAP          подкачка в МБ (256, 0 — отключить)
#   ONBOOT        автозапуск контейнера (1 — включить, 0 — отключить)
#   UNPRIVILEGED  1 — непривилегированный (по умолчанию), 0 — привилегированный
#   SUB_URL       необязательная ссылка на подписку (обычно задаётся в панели)
set -euo pipefail
die() { echo "ОШИБКА: $*" >&2; exit 1; }

ask() {
  local key=$1 label=$2 pattern=$3 answer
  while true; do
    read -r -p "$label [${!key}]: " answer || die "ввод прерван"
    answer="${answer:-${!key}}"
    if [[ "$answer" =~ $pattern ]]; then
      printf -v "$key" '%s' "$answer"
      return
    fi
    echo "Недопустимое значение. Повторите ввод." >&2
  done
}

case "${1:-}" in
  --help|-h)
    echo "Использование: $0 [--non-interactive]"
    exit 0
    ;;
  ""|--non-interactive) [ "$#" -le 1 ] || die "ожидается только --non-interactive" ;;
  *) die "неизвестный параметр: $1" ;;
esac

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
[ "$(id -u)" -eq 0 ] || die "запускайте от root на хосте Proxmox"
command -v pct >/dev/null || die "команда pct не найдена: запускайте на хосте Proxmox"
[ -d "$REPO/container" ] || die "не найдена папка container рядом со скриптом"
IP="${IP:-dhcp}"
BRIDGE="${BRIDGE:-vmbr0}"
STORAGE="${STORAGE:-local-lvm}"
TSTORAGE="${TSTORAGE:-local}"
CTID="${CTID:-$(pvesh get /cluster/nextid)}"
CTNAME="${CTNAME:-sbg}"
DISK="${DISK:-4}"
MEM="${MEM:-512}"
CORES="${CORES:-1}"
SWAP="${SWAP:-256}"
ONBOOT="${ONBOOT:-1}"
UNPRIVILEGED="${UNPRIVILEGED:-1}"
SUB_URL="${SUB_URL:-}"

if [ -t 0 ] && [ "${1:-}" != "--non-interactive" ]; then
  echo "Настройка контейнера SBG. Enter — принять значение в скобках."
  ask CTID "ID контейнера" '^[1-9][0-9]{2,8}$'
  ask CTNAME "Имя контейнера" '^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$'
  ask BRIDGE "Сетевой мост" '^[A-Za-z0-9_.-]+$'
  echo "Доступные хранилища для диска контейнера:"
  pvesm status --content rootdir || true
  ask STORAGE "Хранилище диска" '^[A-Za-z][A-Za-z0-9_.-]*$'
  echo "Доступные хранилища для шаблона Debian:"
  pvesm status --content vztmpl || true
  ask TSTORAGE "Хранилище шаблона" '^[A-Za-z][A-Za-z0-9_.-]*$'
  ask CORES "Ядра CPU" '^[1-9][0-9]*$'
  ask MEM "Оперативная память, МБ" '^[1-9][0-9]*$'
  ask DISK "Диск, ГБ" '^[1-9][0-9]*$'
  ask SWAP "Подкачка, МБ (0 — отключить)" '^(0|[1-9][0-9]*)$'
  ask UNPRIVILEGED "Непривилегированный (1 — да, 0 — нет)" '^[01]$'
  ask ONBOOT "Запуск при старте Proxmox (1 — да, 0 — нет)" '^[01]$'
  if pct status "$CTID" >/dev/null 2>&1; then
    die "контейнер $CTID уже существует"
  fi
  echo "Создать $CTNAME ($CTID), CPU: $CORES, RAM: $MEM МБ, диск: $DISK ГБ, сеть: $BRIDGE ($IP)?"
  read -r -p "Начать установку? [д/Н]: " confirm || die "ввод прерван"
  case "$confirm" in
    д|Д|да|Да|ДА|y|Y|yes|YES) ;;
    *) echo "Установка отменена."; exit 0 ;;
  esac
fi

NET0="name=eth0,bridge=$BRIDGE,ip=$IP"
DNS_ARGS=()
if [ "$IP" = "dhcp" ]; then
  echo ">>> Контейнер $CTID ($CTNAME), IPv4 по DHCP на $BRIDGE"
  NETWORK_HINT="проверьте DHCP-сервер, шлюз, DNS и мост $BRIDGE"
else
  GW="${GW:-192.168.88.1}"
  NET0="$NET0,gw=$GW"
  DNS_ARGS=(--nameserver "$GW")
  echo ">>> Контейнер $CTID ($CTNAME), адрес $IP, шлюз $GW"
  NETWORK_HINT="проверьте IP, GW, DNS и мост $BRIDGE"
fi

modprobe tun || true
echo tun > /etc/modules-load.d/tun.conf
[ -e /dev/net/tun ] || die "на хосте нет /dev/net/tun"

pveam update >/dev/null || true
TPL=$(pveam available --section system | awk '/debian-12-standard/ {print $2}' | sort -V | tail -1)
[ -n "$TPL" ] || die "не найден шаблон debian-12-standard (pveam available)"
pveam list "$TSTORAGE" | grep -q "$TPL" || pveam download "$TSTORAGE" "$TPL"

pct create "$CTID" "$TSTORAGE:vztmpl/$TPL" \
  --hostname "$CTNAME" --cores "$CORES" --memory "$MEM" --swap "$SWAP" \
  --rootfs "$STORAGE:$DISK" \
  --net0 "$NET0" "${DNS_ARGS[@]}" \
  --unprivileged "$UNPRIVILEGED" --features nesting=1 --onboot "$ONBOOT"

cat >> "/etc/pve/lxc/$CTID.conf" <<CONF
lxc.cgroup2.devices.allow: c 10:200 rwm
lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
CONF

pct start "$CTID"
echo ">>> Жду сеть в контейнере…"
for i in $(seq 1 30); do
  ADDR=$(pct exec "$CTID" -- ip -o -4 addr show dev eth0 scope global 2>/dev/null \
    | awk 'NR == 1 {sub(/\/.*/, "", $4); print $4}' || true)
  if [ -n "$ADDR" ] && pct exec "$CTID" -- getent ahostsv4 deb.debian.org >/dev/null 2>&1; then
    break
  fi
  [ "$i" -lt 30 ] || die "в контейнере нет IPv4 или DNS: $NETWORK_HINT"
  sleep 2
done

TMP=$(mktemp)
trap 'rm -f -- "$TMP"' EXIT
tar czf "$TMP" -C "$REPO/container" .
pct push "$CTID" "$TMP" /root/sb-container.tgz
pct exec "$CTID" -- bash -c 'rm -rf /root/sb && mkdir -p /root/sb && tar xzf /root/sb-container.tgz -C /root/sb'
pct exec "$CTID" -- env SUB_URL="$SUB_URL" SBG_PANEL_IP="$ADDR" bash /root/sb/setup.sh

echo
echo ">>> Готово. Контейнер: $CTID. Консоль: pct enter $CTID"
