[ (if type=="array" then .[] else . end)
  | select(type=="object" and has("outbounds"))
  | (.remarks // "Сервер") as $r
  | [ .outbounds[] | select(.protocol=="vless" and .streamSettings.security=="reality" and (.streamSettings.network//"tcp")=="tcp") ]
  | to_entries[]
  | .key as $j
  | .value
  | {
      type: "vless",
      tag: ($r + (if $j > 0 then " (запасной)" else "" end)),
      server: .settings.vnext[0].address,
      server_port: .settings.vnext[0].port,
      uuid: .settings.vnext[0].users[0].id,
      flow: (.settings.vnext[0].users[0].flow // ""),
      tls: {
        enabled: true,
        server_name: .streamSettings.realitySettings.serverName,
        utls: { enabled: true, fingerprint: (.streamSettings.realitySettings.fingerprint // "firefox") },
        reality: { enabled: true, public_key: .streamSettings.realitySettings.publicKey, short_id: (.streamSettings.realitySettings.shortId // "") }
      }
    }
]
| . as $all
| to_entries
| map(
    .key as $i | .value as $v
    | ($all | map(.tag)) as $tags
    | ($tags | map(select(. == $v.tag)) | length) as $total
    | ($tags[:$i] | map(select(. == $v.tag)) | length) as $before
    | $v | .tag = (if $total > 1 then $v.tag + " #" + (($before + 1) | tostring) else $v.tag end)
  )
