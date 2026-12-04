#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
    printf 'Run this script with sudo on the Ubuntu VM.\n' >&2
    exit 1
fi

command -v systemctl >/dev/null || { printf 'systemctl is required.\n' >&2; exit 1; }
command -v node >/dev/null || { printf 'Install Node.js before deploying the service.\n' >&2; exit 1; }
systemctl is-active --quiet mysql || { printf 'Start and configure mysql.service first.\n' >&2; exit 1; }

SOURCE_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
APP_ROOT="${APP_ROOT:-/opt/connect}"
getent passwd connect_admin >/dev/null
getent passwd connect_svc >/dev/null
getent group connect-app >/dev/null
[[ -r "$APP_ROOT/config/connect.env" ]] || {
    printf 'Create the protected environment file at %s/config/connect.env first.\n' "$APP_ROOT" >&2
    exit 1
}

install -d -o connect_admin -g connect-app -m 2775 "$APP_ROOT/app"
install -d -o connect_svc -g connect-app -m 2770 "$APP_ROOT/runtime-data" "$APP_ROOT/logs"
install -d -o connect_admin -g connect-app -m 2750 "$APP_ROOT/config"
tar -C "$SOURCE_ROOT" \
    --exclude=.git --exclude=node_modules --exclude=.env --exclude=local-secrets \
    --exclude=runtime-data --exclude=logs --exclude=backups --exclude=k8s \
    --exclude='*.log' -cf - . | tar -C "$APP_ROOT/app" -xf -
chown -R root:connect-app "$APP_ROOT/app"
chmod -R u=rwX,g=rX,o= "$APP_ROOT/app"
chown connect_admin:connect-app "$APP_ROOT/config/connect.env"
chmod 0640 "$APP_ROOT/config/connect.env"
cd "$APP_ROOT/app"
npm ci --omit=dev --no-audit --no-fund
chown -R root:connect-app node_modules
chmod -R u=rwX,g=rX,o= node_modules
install -o root -g root -m 0644 "$SOURCE_ROOT/deploy/connect.service" /etc/systemd/system/connect.service
systemctl daemon-reload
systemctl enable --now connect.service
systemctl --no-pager --full status connect.service
