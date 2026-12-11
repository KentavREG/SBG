# Настройка MikroTik

Ниже `192.168.88.121` это адрес контейнера, `192.168.88.1` адрес роутера. Подставьте свои. Команды для терминала RouterOS 7.x (WinBox → New Terminal).

> Адрес контейнера должен быть **вне** DHCP-пула или закреплён за ним статической арендой.

## Вариант 1. Выдача шлюза по DHCP (проще)

Выбранные устройства получают шлюз и DNS контейнера.

```
/ip dhcp-server option add name=gw-sb code=3 value="'192.168.88.121'"
/ip dhcp-server option add name=dns-sb code=6 value="'8.8.8.8'"
/ip dhcp-server option sets add name=via-sb options=gw-sb,dns-sb

/ip dhcp-server lease make-static [find mac-address=XX:XX:XX:XX:XX:XX]
/ip dhcp-server lease set [find mac-address=XX:XX:XX:XX:XX:XX] dhcp-option-set=via-sb
```

DNS намеренно `8.8.8.8`: sing-box перехватывает любые DNS-запросы, пришедшие через него. После этого переподключите Wi-Fi на устройстве.

**Минус:** если контейнер выключен, у этих устройств пропадает интернет. Решение: вариант 2.

## Вариант 2. С автоматическим откатом на прямой интернет

Шлюзом остаётся роутер, а трафик выбранных устройств направляется в контейнер, пока тот отвечает на ping.

```
/ip dhcp-server option sets add name=dns-only options=dns-sb
/ip dhcp-server lease set [find mac-address=XX:XX:XX:XX:XX:XX] dhcp-option-set=dns-only

/routing table add name=via-sb fib
/ip route add dst-address=0.0.0.0/0 gateway=192.168.88.121 routing-table=via-sb check-gateway=ping
/routing rule add src-address=192.168.88.50/32 action=lookup table=via-sb

/ip firewall nat add chain=srcnat src-address=192.168.88.50/32 out-interface=bridge action=masquerade comment=hairpin-sb
```

`192.168.88.50` это адрес устройства (правило на каждое устройство). `bridge` замените на имя вашего LAN-интерфейса.

## Устройство

1. Верните Wi-Fi на DHCP.
2. Отключите случайный MAC для этой сети (iOS: «Частный адрес Wi-Fi», Android: «Тип MAC-адреса» → MAC устройства).
3. Отключите DoH в браузере, «Частный DNS» на Android и iCloud Private Relay на iOS: иначе DNS-запросы пойдут мимо шлюза.

## Проверка

Откройте на устройстве сайт, показывающий IP, и проверьте его маршрут в разделе «Соединения» панели SBG. Для проверки VPN выберите сайт, который не указан в правилах direct: `ipinfo.io` и `2ip.io` в стандартном шаблоне идут напрямую.

## Откат

- Одно устройство (вариант 1): `/ip dhcp-server lease set [find mac-address=XX:XX:XX:XX:XX:XX] dhcp-option-set=none`.
- Одно устройство (вариант 2): `/routing rule remove [find src-address=192.168.88.50/32]` и `/ip firewall nat remove [find comment=hairpin-sb]`.
