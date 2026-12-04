#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
    printf 'Run this script with sudo.\n' >&2
    exit 1
fi

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }
ensure_group() {
    local group=$1
    if getent group "$group" >/dev/null; then
        log "group exists: $group"
    else
        groupadd "$group"
        log "created group: $group"
    fi
}
ensure_user() {
    local user=$1 primary_group=$2 shell=$3 comment=$4
    if id "$user" >/dev/null 2>&1; then
        log "user exists: $user"
    else
        useradd --create-home --gid "$primary_group" --shell "$shell" --comment "$comment" "$user"
        log "created user: $user"
    fi
}

for group in connect-devops connect-app connect-audit; do
    ensure_group "$group"
done

ensure_user connect_admin connect-devops /bin/bash "Connect DevOps administrator"
ensure_user connect_svc connect-app /usr/sbin/nologin "Connect application service"
ensure_user connect_auditor connect-audit /bin/bash "Connect read-only auditor"

usermod -aG connect-app connect_admin
if getent group sudo >/dev/null; then usermod -aG sudo connect_admin; fi
usermod -aG connect-audit connect_auditor

printf '\nProvisioned accounts:\n'
id connect_admin
id connect_svc
id connect_auditor
