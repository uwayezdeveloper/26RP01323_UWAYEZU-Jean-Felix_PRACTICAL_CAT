#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${MYSQL_DATABASE:?Set MYSQL_DATABASE}"
: "${MYSQL_USER:?Set MYSQL_USER}"
: "${MYSQL_PASSWORD:?Set MYSQL_PASSWORD}"
MYSQL_HOST="${MYSQL_HOST:-127.0.0.1}"
MYSQL_PORT="${MYSQL_PORT:-3306}"
BACKUP_DIR="${BACKUP_DIR:-/opt/connect/backups}"

command -v mysqldump >/dev/null || { printf 'mysqldump is required.\n' >&2; exit 1; }
install -d -m 0700 "$BACKUP_DIR"
credentials="$(mktemp)"
trap 'rm -f "$credentials"' EXIT
chmod 0600 "$credentials"
cat > "$credentials" <<EOF
[client]
host=$MYSQL_HOST
port=$MYSQL_PORT
user=$MYSQL_USER
password=$MYSQL_PASSWORD
EOF

timestamp="$(date -u '+%Y%m%dT%H%M%SZ')"
backup="$BACKUP_DIR/connect-$timestamp.sql.gz"
mysqldump --defaults-extra-file="$credentials" --single-transaction --routines --triggers "$MYSQL_DATABASE" \
    | gzip -c > "$backup"
sha256sum "$backup" > "$backup.sha256"
printf 'Created backup: %s\n' "$backup"
sha256sum --check "$backup.sha256"
