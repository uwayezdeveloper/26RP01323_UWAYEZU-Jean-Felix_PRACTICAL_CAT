#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -lt 1 || "$#" -gt 3 ]]; then
    printf 'Usage: %s <base-url> [requests=1000] [concurrency=20]\n' "$0" >&2
    exit 2
fi

base_url="${1%/}"
requests="${2:-1000}"
concurrency="${3:-20}"
[[ "$requests" =~ ^[1-9][0-9]*$ && "$concurrency" =~ ^[1-9][0-9]*$ ]] || {
    printf 'requests and concurrency must be positive integers.\n' >&2
    exit 2
}
(( concurrency <= requests )) || concurrency="$requests"

results="$(mktemp)"
trap 'rm -f "$results"' EXIT
started="$(date +%s%N)"
set +e
seq 1 "$requests" | xargs -P "$concurrency" -I '{}' sh -c \
    'curl --silent --show-error --max-time 15 -o /dev/null -w "%{time_total} %{http_code}\n" "$1/api/vets"' _ "$base_url" \
    > "$results"
curl_status=$?
set -e
finished="$(date +%s%N)"
elapsed_ms=$(( (finished - started) / 1000000 ))

awk -v elapsed="$elapsed_ms" -v expected="$requests" -v curl_status="$curl_status" '
  { samples[NR] = $1; if ($2 >= 200 && $2 < 300) success++ }
  END {
    if (NR == 0) { print "No requests completed"; exit 1 }
    for (i = 1; i <= NR; i++) for (j = i + 1; j <= NR; j++)
      if (samples[i] > samples[j]) { tmp = samples[i]; samples[i] = samples[j]; samples[j] = tmp }
    total = 0
    for (i = 1; i <= NR; i++) total += samples[i]
    p95 = int(NR * 0.95); if (p95 < 1) p95 = 1
    printf "Requests: %d/%d successful HTTP responses\n", success, expected
    printf "Elapsed: %.3f s; throughput: %.2f req/s\n", elapsed / 1000, NR / (elapsed / 1000)
    printf "Mean latency: %.1f ms; p95 latency: %.1f ms\n", total / NR * 1000, samples[p95] * 1000
    if (success != expected || curl_status != 0) exit 1
  }
' "$results"
