#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
    printf 'Run this script with sudo.\n' >&2
    exit 1
fi

APP_ROOT="${APP_ROOT:-/opt/connect}"
getent passwd connect_admin >/dev/null
getent passwd connect_svc >/dev/null
getent group connect-app >/dev/null
getent group connect-audit >/dev/null

install -d -o root -g connect-app -m 2755 "$APP_ROOT"
install -d -o connect_admin -g connect-app -m 2775 "$APP_ROOT/app"
install -d -o connect_svc -g connect-app -m 2770 "$APP_ROOT/runtime-data" "$APP_ROOT/logs"
install -d -o connect_admin -g connect-app -m 2750 "$APP_ROOT/config"
install -d -o connect_admin -g connect-app -m 0700 "$APP_ROOT/backups"

if command -v setfacl >/dev/null 2>&1; then
    setfacl -m g:connect-audit:rx "$APP_ROOT/logs"
    setfacl -d -m g:connect-audit:rx "$APP_ROOT/logs"
fi

printf 'Directory ownership and modes:\n'
find "$APP_ROOT" -maxdepth 1 -type d -printf '%m %u:%g %p\n' | sort
