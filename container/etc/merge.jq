# Собирает итоговый конфиг sing-box из шаблона.
# Аргументы: --slurpfile n nodes.json --rawfile p proxy.txt --rawfile d direct.txt
($p | split("\n") | map(gsub("\\s"; "")) | map(select(length > 0))) as $pp
| ($d | split("\n") | map(gsub("\\s"; "")) | map(select(length > 0))) as $dd
| .outbounds += $n[0]
| (.outbounds[] | select(.tag == "auto")).outbounds = ($n[0] | map(.tag))
| (.outbounds[] | select(.tag == "proxy")).outbounds = (["auto"] + ($n[0] | map(.tag)))
| .route.rules |= (
    .[0:2]
    + (if ($pp | length) > 0 then [{"domain_suffix": $pp, "outbound": "proxy"}] else [] end)
    + (if ($dd | length) > 0 then [{"domain_suffix": $dd, "outbound": "direct"}] else [] end)
    + .[2:]
  )
