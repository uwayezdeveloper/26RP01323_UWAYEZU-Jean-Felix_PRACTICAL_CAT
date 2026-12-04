# Design and Implement a Digital Platform to Connect Farmers and Veterinarians in Rwanda

Farmer & Vet Connect is a DevOps demonstration for TWITEZE IMBERE CO-OPERATIVE in Gakenke. Farmers can create an account, sign in, review a private dashboard of their care requests, find local veterinarians, and submit new livestock health requests. The mobile-friendly app queues requests offline and syncs through an idempotent API when connectivity returns. New requests are assigned to the least-busy active veterinarian in the farmer's district.

This is a classroom prototype, not a medical or production service. Use fictional data only and do not expose it directly to the public internet.

## Architecture

```text
Farmer browser / offline service worker
             |
        HTTP :3000
             |
      Node.js API (non-root)
             |
   private Docker/Kubernetes network
             |
       MySQL 8.4 + PVC
```

The API uses Node.js built-ins and `mysql2`. Passwords are stored as salted scrypt hashes; opaque session tokens are stored as SHA-256 hashes and delivered in HttpOnly, SameSite cookies. Farmers can register and sign in immediately. Veterinarian applicants must upload a PDF, JPEG, or PNG qualification document (maximum 2 MiB); an administrator reviews it before the account can sign in. Documents are private and removed after the decision. Administrator credentials are configured only through private `ADMIN_EMAIL` and `ADMIN_PASSWORD` environment variables; the password must be at least 16 characters, and public registration cannot create administrators. Without `DATABASE_URL`, the app uses a private JSON file store for local functional tests. Docker Compose and Kubernetes use MySQL. The MySQL port is not published to the host.

## Local development and functional tests

```bash
npm install
npm test
```

The 18 tests cover temporary file-backed state and the isolated `connect_test` database, including veterinarian document review and role restrictions; neither test target uses production application data. Local port 3000 may already be in use; run the file-backed app on another port:

```bash
PORT=3001 node src/server.js
```

In another terminal:

```bash
curl -sS http://127.0.0.1:3001/health
curl -sS http://127.0.0.1:3001/ready
curl -sS 'http://127.0.0.1:3001/api/vets?district=Gakenke'
```

## Docker Compose with MySQL

Generate private local credentials, configure a strong administrator password in `.env`, build the image, and start the application and database:

```bash
./scripts/create_env.sh
./scripts/create_tls.sh
# Edit the private .env file and set ADMIN_EMAIL and a unique ADMIN_PASSWORD of at least 16 characters.
docker compose up --build -d
docker compose ps
curl -sS http://127.0.0.1:8080/health
curl -sS http://127.0.0.1:8080/ready
```

The web endpoint is bound to loopback (`127.0.0.1:8080`). MySQL has no published host port and the application/data services use the private `connect-net` bridge. The named MySQL volume persists across normal container restarts. Do not use `docker compose down -v` unless you intentionally want to erase the database volume.

## Automatic Docker Hub image publishing

The GitHub Actions workflow runs tests for pushes and pull requests. After tests pass on `main`, it builds and publishes `uwayezdeveloper/veterinary-connect:latest` and a commit-SHA tag to Docker Hub. If either Docker Hub credential is missing, CI warns and skips publishing. To enable publishing, add repository Actions secrets named `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` under **Settings → Secrets and variables → Actions**. Set the username to `uwayezdeveloper` and use a Docker Hub access token with write permission; do not put credentials in the repository or workflow file. The published image can be pulled with:

```bash
docker pull uwayezdeveloper/veterinary-connect:latest
```

Kubernetes pulls and runs this container image; Kubernetes manifests and cluster resources are not stored in Docker Hub. After the image is published, a Kubernetes cluster can use the image reference in `k8s/04-deployment.yaml`.

The CI job enables MySQL public-key retrieval only for its disposable database on loopback; the application rejects that option for remote hosts. Use `DB_CA_PATH` with a trusted CA certificate for TLS when connecting to a remote MySQL server.

Run the same suite against the isolated `connect_test` database:

```bash
docker compose --profile test run --build --rm test
```

The test runner refuses to reset a database unless its name ends in `_test`. If the MySQL volume was initialized before `db/10-create-test-database.sql` was mounted, create the isolated test database once:

```bash
docker compose exec -T db sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "CREATE DATABASE IF NOT EXISTS connect_test; GRANT ALL PRIVILEGES ON connect_test.* TO '\''connect_app'\''@'\''%'\'';"'
```

## API examples

```bash
curl -sS -c /tmp/connect.cookies -X POST http://127.0.0.1:8080/api/auth/register \
  -H 'content-type: application/json' \
  -d '{"fullName":"Demo Farmer","email":"farmer@example.test","phone":"0788000100","district":"Gakenke","password":"Replace-this-password"}'
curl -sS -b /tmp/connect.cookies -X POST http://127.0.0.1:8080/api/requests \
  -H 'content-type: application/json' \
  -d '{"animalType":"Goat","symptoms":"Coughing","urgency":"high"}'
```

Request creation, offline sync, and request listing require the farmer's session. The server associates each request with the signed-in account and takes the farmer's name, phone, and district from that profile. Vet status changes are protected by a token. Load it from the private environment file without printing it:

Use an unused email address for the registration example. When the app is served behind HTTPS, set `COOKIE_SECURE=true` so browsers only send the session cookie over TLS.

```bash
set -a
source .env
set +a
curl -sS -X PATCH http://127.0.0.1:8080/api/requests/REQUEST_UUID \
  -H "x-api-token: $VET_API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"status":"resolved","vetAdvice":"Demo advice"}'
```

Other endpoints: `GET /api/vets?district=Gakenke`, authenticated `GET /api/me/requests` and `GET /api/requests`, authenticated `POST /api/sync`, `GET /api/stats`, and `GET /metrics`.

The browser app provides farmer and veterinarian registration and sign-in; the corresponding endpoints are `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, and `GET /api/me`. Veterinarian applications are reviewed through the administrator-only `GET /api/admin/vet-applications`, `GET /api/admin/vet-applications/:id/document`, and `POST /api/admin/vet-applications/:id/review` endpoints. Farmer-only dashboard data is available from `GET /api/me/requests`. Administrator accounts are bootstrapped from private environment configuration and cannot be created through public registration.

## Linux and networking practice

The scripts under `scripts/` are evidenceable, repeatable utilities. `setup_users.sh` and `setup_directories.sh` require root and create lab accounts/directories on the machine where run. Review them first and use a disposable Ubuntu VM. The sample Netplan file under `deploy/` is for a VirtualBox VM with a host-only adapter; do not apply it in WSL or before confirming interface names. Test network changes with `netplan try` before applying them.

```bash
./scripts/network_check.sh http://127.0.0.1:8080/health
./scripts/healthcheck.sh http://127.0.0.1:8080
./scripts/load_test.sh http://127.0.0.1:8080 1000 20
```

`healthcheck.sh` checks the systemd, Compose, and Kubernetes URLs by default. Pass only the target URLs that are running, or override `SYSTEMD_URL`, `DOCKER_URL`, or `KUBERNETES_URL`; a failed check is returned as a non-zero exit status. `backup_mysql.sh` requires a local `mysqldump` client and explicitly supplied database credentials.

The `deploy/connect.service` unit is a template for an Ubuntu VM with MySQL installed on loopback. `deploy/connect.env.example` is a template only; copy it to a root-readable environment file and replace every placeholder before enabling the unit. This unit is not installed by Docker Compose.

On a disposable Ubuntu VM, run `setup_users.sh`, configure MySQL and create the protected `/opt/connect/config/connect.env`, then use `sudo -A ./scripts/install_systemd.sh`. Test SSH changes with `sshd -t` and retain an active session before restarting SSH; the sample `deploy/ssh-hardening.conf.example` is not installed automatically.

## Kubernetes on Minikube

Install Docker, `kubectl`, and Minikube using the official installation instructions for your host. Confirm that Docker has enough resources for a 3 GiB Minikube cluster and that the cluster CIDR does not overlap your host or Docker networks. Then:

```bash
./scripts/k8s_deploy.sh
kubectl -n connect get all,pvc -o wide
curl -sS "http://$(minikube ip -p connect):30080/health"
kubectl -n connect scale deployment/connect --replicas=4
kubectl -n connect rollout status deployment/connect
kubectl -n connect scale deployment/connect --replicas=2
```

The script creates the Kubernetes Secret from `.env` at deploy time; no credential values are committed in YAML. The Kubernetes deployment uses a MySQL StatefulSet with a persistent claim, two app replicas, probes, resource limits, restricted security contexts, a NodePort Service, and an HPA. Minikube's node IP may not be reachable from the host in every WSL setup; use `kubectl -n connect port-forward --address 127.0.0.1 service/connect-service 30081:80` when needed, then test `http://127.0.0.1:30081`.

## Git and evidence

Initialize the local repository and make short, meaningful commits. Configure a Git identity locally before the first commit:

```bash
git init -b main
git config user.name "Jean Felix UWAYEZU"
git config user.email "YOUR_GITHUB_EMAIL"
git add .
git commit -m "feat: build farmer and veterinarian platform"
git switch -c develop
git log --oneline --graph --all
```

Add your GitHub remote only after confirming the repository URL and access:

```bash
git remote add origin YOUR_REPOSITORY_URL
git remote -v
```

Capture screenshots from your own terminal after running each command successfully. Do not paste example outputs or report text as evidence for an operation you have not actually run. In particular, a WSL terminal does not prove a VirtualBox static IP or an active Minikube deployment.
