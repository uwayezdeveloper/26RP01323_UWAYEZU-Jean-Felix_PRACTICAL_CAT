#!/usr/bin/env bash
set -euo pipefail

printf 'User: %s\nHostname: %s\n' "$(id -un)" "$(hostname -f 2>/dev/null || hostname)"
printf '\nAddresses:\n'
ip -brief address
printf '\nRoutes:\n'
ip route
printf '\nListening TCP ports:\n'
ss -tuln

if command -v resolvectl >/dev/null 2>&1; then
    printf '\nDNS configuration:\n'
    resolvectl status
fi

printf '\nLocal application checks:\n'
for url in "${@:-http://127.0.0.1:3000/health}"; do
    if curl --fail --silent --show-error --max-time 5 "$url"; then
        printf '\n'
    else
        printf 'FAILED: %s\n' "$url" >&2
    fi
done
