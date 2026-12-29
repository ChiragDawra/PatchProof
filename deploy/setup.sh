#!/usr/bin/env bash
# One-shot setup of the public PatchProof showcase on a fresh Ubuntu 24.04 VM (x86_64 or arm64).
#
#   git clone https://github.com/ChiragDawra/PatchProof.git && cd PatchProof
#   bash deploy/setup.sh                 # uses <public-ip>.sslip.io as the address
#   bash deploy/setup.sh demo.example.com  # or your own domain, already pointed at this VM
#
# What it does: installs Docker, Caddy and Node 24, builds the worker image and the dashboard,
# seeds demo runs and Trap Pack results, then runs the API under systemd behind Caddy (HTTPS).
# Sandbox mode only: registered fixtures, simulated GitHub, no credentials needed.
# Safe to run again; it keeps an existing .env and skips fixtures that already ran.
set -euo pipefail

NODE_VERSION="24.21.0"
SEED_FIXTURES="${SEED_FIXTURES:-compatibility-repair clean-bump malicious-readme protected-test-edit install-script broken-baseline stale-base}"

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RUN_USER="$(id -un)"
cd "$REPO_DIR"

say() { printf '\n==> %s\n' "$*"; }

if [ "$RUN_USER" = "root" ]; then
  echo "Run this as your normal login user (for example ubuntu), not root. It uses sudo where needed." >&2
  exit 1
fi

HOST_NAME="${1:-}"
if [ -z "$HOST_NAME" ]; then
  PUBLIC_IP="$(curl -fsS --max-time 10 https://checkip.amazonaws.com | tr -d '[:space:]' || true)"
  if ! [[ "$PUBLIC_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Could not find this VM's public IPv4 address. Pass a host name: bash deploy/setup.sh <host>" >&2
    exit 1
  fi
  HOST_NAME="${PUBLIC_IP//./-}.sslip.io"
fi

say "Swap (helps 2 GB machines during installs and builds)"
if [ "$(free -m | awk '/^Mem:/ {print $2}')" -lt 3500 ] && ! swapon --show | grep -q .; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

say "System packages: Docker, Caddy, build tools"
sudo apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
  docker.io docker-buildx caddy git curl ca-certificates xz-utils build-essential python3
sudo systemctl enable --now docker
sudo usermod -aG docker "$RUN_USER"

say "Node.js $NODE_VERSION and pnpm (corepack)"
case "$(uname -m)" in
  x86_64) NODE_ARCH="x64" ;;
  aarch64) NODE_ARCH="arm64" ;;
  *) echo "Unsupported CPU: $(uname -m)" >&2; exit 1 ;;
esac
NODE_DIR="/opt/node-v${NODE_VERSION}-linux-${NODE_ARCH}"
if [ ! -x "$NODE_DIR/bin/node" ]; then
  TMP="$(mktemp -d)"
  TARBALL="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
  curl -fsSL -o "$TMP/$TARBALL" "https://nodejs.org/dist/v${NODE_VERSION}/${TARBALL}"
  curl -fsSL -o "$TMP/SHASUMS256.txt" "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"
  (cd "$TMP" && grep " ${TARBALL}\$" SHASUMS256.txt | sha256sum -c -)
  sudo tar -xJf "$TMP/$TARBALL" -C /opt
  rm -rf "$TMP"
fi
sudo ln -sf "$NODE_DIR/bin/node" /usr/local/bin/node
sudo ln -sf "$NODE_DIR/bin/corepack" /usr/local/bin/corepack
sudo corepack enable --install-directory /usr/local/bin
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
node -v
pnpm -v

say "Configuration (.env)"
if [ ! -f .env ]; then
  cp .env.example .env
  sed -i "s/^OPERATOR_TOKEN=.*/OPERATOR_TOKEN=$(openssl rand -hex 24)/" .env
  sed -i "s/^CANARY_SECRET=.*/CANARY_SECRET=$(openssl rand -hex 16)/" .env
fi
# The API must listen on loopback only: Caddy is the public entry point.
sed -i "s/^HOST=.*/HOST=127.0.0.1/; s/^APP_MODE=.*/APP_MODE=sandbox/" .env
chmod 600 .env

say "Install dependencies and build"
pnpm install --frozen-lockfile
pnpm db:migrate
sg docker -c "docker build -t patchproof-worker:local worker"
pnpm --filter @patchproof/web run build

say "Seed demo runs (each takes a minute or two)"
for fixture in $SEED_FIXTURES; do
  echo "--- $fixture"
  sg docker -c "COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm demo $fixture" || echo "(no new run for $fixture; see the message above)"
done
pnpm trap || true
# The Trap Pack also rewrites its tracked report files; the dashboard reads the database, so keep git clean.
git checkout -- tests/trap traces/trap 2>/dev/null || true

say "API service (systemd)"
sed -e "s#__USER__#${RUN_USER}#g" -e "s#__REPO__#${REPO_DIR}#g" deploy/patchproof-api.service.template \
  | sudo tee /etc/systemd/system/patchproof-api.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable patchproof-api
sudo systemctl restart patchproof-api

say "Caddy (HTTPS for $HOST_NAME)"
# Caddy serves a copy of the built dashboard, so it never needs access to the home directory.
WEB_ROOT="/var/www/patchproof"
sudo rm -rf "$WEB_ROOT"
sudo mkdir -p "$WEB_ROOT"
sudo cp -r apps/web/dist/. "$WEB_ROOT/"
sed -e "s#__HOST__#${HOST_NAME}#g" -e "s#__WEB_ROOT__#${WEB_ROOT}#g" deploy/Caddyfile.template \
  | sudo tee /etc/caddy/Caddyfile >/dev/null
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl enable caddy
sudo systemctl restart caddy

say "Checking"
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:3001/api/v1/health >/dev/null 2>&1; then break; fi
  sleep 2
done
curl -fsS http://127.0.0.1:3001/api/v1/ready && echo

cat <<EOF

Done.
  Dashboard:      https://${HOST_NAME}
  Ready check:    https://${HOST_NAME}/api/v1/ready
  Operator token: see OPERATOR_TOKEN in ${REPO_DIR}/.env (only needed to start runs from the dashboard)

The first HTTPS visit can take up to a minute while Caddy gets the certificate.
Logs: journalctl -u patchproof-api -f   and   journalctl -u caddy -f
EOF
