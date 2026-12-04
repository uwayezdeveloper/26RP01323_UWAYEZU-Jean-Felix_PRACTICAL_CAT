#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
CERT_DIR="$ROOT_DIR/local-secrets"

if [[ -e "$CERT_DIR" ]]; then
    printf 'Refusing to overwrite existing TLS material in %s\n' "$CERT_DIR" >&2
    exit 1
fi

command -v openssl >/dev/null || { printf 'openssl is required.\n' >&2; exit 1; }
umask 077
mkdir -m 0700 "$CERT_DIR"
openssl req -x509 -newkey rsa:3072 -sha256 -days 365 -nodes \
    -subj '/CN=Rwanda Connect local CA' \
    -keyout "$CERT_DIR/ca-key.pem" -out "$CERT_DIR/ca.pem"
openssl req -newkey rsa:2048 -nodes -sha256 \
    -subj '/CN=db' \
    -keyout "$CERT_DIR/server-key.pem" -out "$CERT_DIR/server.csr"
printf 'subjectAltName=DNS:db,DNS:connect-mysql,DNS:connect-mysql.connect.svc,DNS:connect-mysql.connect.svc.cluster.local\nextendedKeyUsage=serverAuth\n' \
    > "$CERT_DIR/server.ext"
openssl x509 -req -in "$CERT_DIR/server.csr" -CA "$CERT_DIR/ca.pem" \
    -CAkey "$CERT_DIR/ca-key.pem" -CAcreateserial -out "$CERT_DIR/server-cert.pem" \
    -days 365 -sha256 -extfile "$CERT_DIR/server.ext"
rm "$CERT_DIR/server.csr" "$CERT_DIR/server.ext" "$CERT_DIR/ca.srl"
chmod 0600 "$CERT_DIR/"*-key.pem
chmod 0644 "$CERT_DIR/ca.pem" "$CERT_DIR/server-cert.pem" "$CERT_DIR/server-key.pem"
printf 'Created a private local CA and MySQL TLS certificate in %s\n' "$CERT_DIR"
