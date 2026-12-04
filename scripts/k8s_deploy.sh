#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

for command in docker minikube kubectl; do
    command -v "$command" >/dev/null || {
        printf 'Required command not found: %s\n' "$command" >&2
        exit 1
    }
done
[[ -r .env ]] || { printf 'Create the private .env first: ./scripts/create_env.sh\n' >&2; exit 1; }
for certificate in ca.pem server-cert.pem server-key.pem; do
    [[ -r "local-secrets/$certificate" ]] || {
        printf 'TLS certificate is missing: local-secrets/%s (run ./scripts/create_tls.sh)\n' "$certificate" >&2
        exit 1
    }
done

set -a
# The generated .env file contains only KEY=value entries.
source .env
set +a
: "${MYSQL_DATABASE:?MYSQL_DATABASE is required}"
: "${MYSQL_USER:?MYSQL_USER is required}"
: "${MYSQL_PASSWORD:?MYSQL_PASSWORD is required}"
: "${MYSQL_ROOT_PASSWORD:?MYSQL_ROOT_PASSWORD is required}"
: "${VET_API_TOKEN:?VET_API_TOKEN is required}"

if ! minikube status -p connect 2>/dev/null | grep -q 'host: Running'; then
    minikube start -p connect --driver=docker --cpus=2 --memory=3072 --preload=false
fi
minikube addons enable metrics-server -p connect

kubectl apply -f k8s/00-namespace.yaml
kubectl apply -f k8s/01-configmap.yaml
kubectl -n connect create secret generic connect-secret \
    --from-literal=MYSQL_PASSWORD="$MYSQL_PASSWORD" \
    --from-literal=MYSQL_ROOT_PASSWORD="$MYSQL_ROOT_PASSWORD" \
    --from-literal=VET_API_TOKEN="$VET_API_TOKEN" \
    --from-literal=ADMIN_EMAIL="${ADMIN_EMAIL:-}" \
    --from-literal=ADMIN_PASSWORD="${ADMIN_PASSWORD:-}" \
    --dry-run=client -o yaml | kubectl apply -f -
kubectl -n connect create secret generic connect-db-tls \
    --from-file=ca.pem=local-secrets/ca.pem \
    --from-file=server-cert.pem=local-secrets/server-cert.pem \
    --from-file=server-key.pem=local-secrets/server-key.pem \
    --dry-run=client -o yaml | kubectl apply -f -

docker build -t uwayezerdeveloper/veterinary-connect:latest .
minikube image load uwayezerdeveloper/veterinary-connect:latest -p connect
kubectl apply -f k8s/03-mysql.yaml
kubectl -n connect rollout status statefulset/connect-mysql --timeout=300s
kubectl apply -f k8s/04-deployment.yaml
kubectl apply -f k8s/05-service.yaml
kubectl apply -f k8s/06-hpa.yaml
kubectl -n connect rollout status deployment/connect --timeout=180s
kubectl -n connect get all,pvc -o wide
