#!/usr/bin/env bash
# Проверки без установки sing-box: шаблон, разбор подписки, сборка конфига, синтаксис.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
fail() { echo "FAIL: $*"; exit 1; }
ok()   { echo "ok: $*"; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT

sed "s/__SECRET__/test/" container/etc/template.json > "$T/template.json"
jq empty "$T/template.json" || fail "template.json не является корректным JSON"
ok "template.json"

jq -f container/etc/nodes.jq tests/sample-subscription.json > "$T/nodes.json"
GOT=$(jq -c 'map(.tag)' "$T/nodes.json")
WANT='["🇩🇪 Германия #1","🇩🇪 Германия (запасной)","🇳🇱 Нидерланды","🇩🇪 Германия #2"]'
[ "$GOT" = "$WANT" ] || fail "имена серверов: получено $GOT"
ok "разбор подписки и имена (WS-сервер пропущен, дубли пронумерованы)"

printf 'example.com\ntest.org\n' > "$T/p.txt"; printf 'ya.ru\n' > "$T/d.txt"
jq -f container/etc/merge.jq --slurpfile n "$T/nodes.json" --rawfile p "$T/p.txt" --rawfile d "$T/d.txt" \
   "$T/template.json" > "$T/merged.json"
MISSING=$(jq '[.outbounds[].tag] as $t | [.outbounds[] | select(.outbounds) | .outbounds[]] | map(select(. as $x | $t | index($x) | not)) | length' "$T/merged.json")
[ "$MISSING" = "0" ] || fail "в группах есть ссылки на несуществующие серверы"
[ "$(jq -c '.route.rules[2]' "$T/merged.json")" = '{"domain_suffix":["example.com","test.org"],"outbound":"proxy"}' ] || fail "правило «через VPN»"
[ "$(jq -c '.route.rules[3]' "$T/merged.json")" = '{"domain_suffix":["ya.ru"],"outbound":"direct"}' ] || fail "правило «напрямую»"
ok "сборка конфига со своими правилами"

: > "$T/p.txt"; : > "$T/d.txt"
jq -f container/etc/merge.jq --slurpfile n "$T/nodes.json" --rawfile p "$T/p.txt" --rawfile d "$T/d.txt" \
   "$T/template.json" > "$T/merged2.json"
[ "$(jq '.route.rules | length' "$T/merged2.json")" = "$(jq '.route.rules | length' "$T/template.json")" ] || fail "пустые списки не должны добавлять правила"
ok "пустые пользовательские списки"

python3 -c "import ast,sys; ast.parse(open('container/panel/panel.py').read())" || fail "panel.py"
ok "panel.py синтаксис"
for f in install-proxmox.sh container/setup.sh container/bin/sb-update.sh tests/run.sh; do
  bash -n "$f" || fail "синтаксис $f"
done
ok "bash-скрипты синтаксис"
echo "Все проверки пройдены."
