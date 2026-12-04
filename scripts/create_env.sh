#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT_DIR/.env"

if [[ -e "$ENV_FILE" ]]; then
    printf 'Refusing to overwrite existing %s\n' "$ENV_FILE" >&2
    exit 1
fi

for command in openssl; do
    if ! command -v "$command" >/dev/null 2>&1; then
        printf 'Required command not found: %s\n' "$command" >&2
        exit 1
    fi
done

umask 077
{
    printf 'MYSQL_DATABASE=connect\n'
    printf 'MYSQL_USER=connect_app\n'
    printf 'MYSQL_PASSWORD=%s\n' "$(openssl rand -hex 24)"
    printf 'MYSQL_ROOT_PASSWORD=%s\n' "$(openssl rand -hex 24)"
    printf 'VET_API_TOKEN=%s\n' "$(openssl rand -hex 32)"
    printf 'ADMIN_EMAIL=\n'
    printf 'ADMIN_PASSWORD=\n'
    printf 'PORT=3000\n'
} > "$ENV_FILE"

chmod 600 "$ENV_FILE"
printf 'Created %s with mode 600. Keep it private and do not commit it.\n' "$ENV_FILE"
