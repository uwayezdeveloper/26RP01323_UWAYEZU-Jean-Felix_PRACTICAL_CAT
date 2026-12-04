#!/usr/bin/env bash
set -uo pipefail

if [[ "$#" -gt 0 ]]; then
    targets=("$@")
else
    targets=(
        "${SYSTEMD_URL:-http://127.0.0.1:3000}"
        "${DOCKER_URL:-http://127.0.0.1:8080}"
        "${KUBERNETES_URL:-http://127.0.0.1:30080}"
    )
fi

failures=0
for target in "${targets[@]}"; do
    if response="$(curl --fail --silent --show-error --max-time 5 "$target/ready" 2>&1)"; then
        printf 'UP   %s/ready %s\n' "$target" "$response"
    else
        printf 'DOWN %s/ready (%s)\n' "$target" "$response"
        failures=$((failures + 1))
    fi
done

printf 'Available targets: %d/%d\n' "$(( ${#targets[@]} - failures ))" "${#targets[@]}"
exit "$failures"
