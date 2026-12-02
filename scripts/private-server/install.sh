#!/bin/sh
set -eu
if [ "$(id -u)" != 0 ] || [ "$#" != 1 ]; then
  echo 'Usage: sudo sh install.sh SSH_USER' >&2
  exit 1
fi
owner=$1
id "$owner" >/dev/null
cd "$(dirname "$0")"
bundle=$(pwd -P)
case "$bundle" in /opt/openbot-private|/opt/openbot-private/releases/*) ;; *) echo 'Use /opt/openbot-private or a release under /opt/openbot-private/releases.' >&2; exit 1 ;; esac
case "$bundle" in *[!a-zA-Z0-9/._-]*) echo 'Invalid bundle path.' >&2; exit 1 ;; esac
node_bin=${OPENBOT_PRIVATE_NODE:-$(command -v node)}
case "$node_bin" in /*) ;; *) echo 'Set OPENBOT_PRIVATE_NODE to an absolute executable path.' >&2; exit 1 ;; esac
"$node_bin" -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)'
test -x "$bundle/node_modules/bun/bin/bun.exe"
"$node_bin" --input-type=module -e 'await import("miniflare")'
if ! id openbot-private >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /var/lib/openbot-private --shell /usr/sbin/nologin openbot-private
fi
if [ "$owner" != root ] && ! id -nG "$owner" | tr ' ' '\n' | grep -qx openbot-private; then
  usermod -aG openbot-private "$owner"
fi
cat > /etc/systemd/system/openbot-private.service <<UNIT
[Unit]
Description=Private OpenBot account service and Signal
After=local-fs.target

[Service]
Type=simple
User=openbot-private
Group=openbot-private
WorkingDirectory=$bundle
ExecStart=$node_bin $bundle/run.mjs
Environment=OPENBOT_PRIVATE_STATE=/var/lib/openbot-private
Environment=OPENBOT_PRIVATE_SOCKET_DIR=/run/openbot-private
Environment=NODE_ENV=production
Environment=BUN_CONFIG_NO_TELEMETRY=1
StateDirectory=openbot-private
StateDirectoryMode=0700
RuntimeDirectory=openbot-private
RuntimeDirectoryMode=0750
UMask=0077
PrivateNetwork=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
NoNewPrivileges=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
Restart=on-failure
RestartSec=4

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable openbot-private.service
systemctl restart openbot-private.service
