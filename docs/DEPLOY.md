# Deploying the public PatchProof showcase

This puts the dashboard on the internet with real runs to look at: the Docker worker, the
verifier and the 18 gates all run for real, on the registered fixtures with simulated GitHub.
Anyone with the link can browse runs, evidence, gates and Trap Pack results. Starting or
stopping runs needs the operator token.

## Why a VM and not Vercel or Render

The API starts a fresh, network-isolated Docker container for every install, build and test.
Serverless and container hosts (Vercel, Render, Railway) give no Docker daemon, so the
verifier could not run there. The dashboard also expects the API on the same origin. One small
Linux VM with Docker, Caddy (HTTPS) and the API under systemd covers all of it.

```
browser ──HTTPS──> Caddy :443 ──/api/*──> API 127.0.0.1:3001 ──docker run──> worker containers
                       └──────/*──────> built dashboard (apps/web/dist)
```

The API listens on loopback only, so its read routes are open through Caddy (sandbox mode
only) while every state-changing route still needs an operator session.

## 1. Create the VM (AWS EC2)

Any Ubuntu 24.04 VM with 2 GB of RAM, 20 GB of disk and ports 80 and 443 open works (Azure,
GCP, Oracle, DigitalOcean). On AWS:

1. Console, region Asia Pacific (Mumbai), EC2, **Launch instance**.
2. Name `patchproof`, image **Ubuntu Server 24.04 LTS**, type **t3.small** (2 GB).
3. Key pair: create one and keep the `.pem` file.
4. Network: allow **SSH from My IP**, allow **HTTPS** and **HTTP** from the internet
   (HTTP is needed once for the certificate).
5. Storage: **20 GiB gp3**. Launch.

Cost: t3.small is Free Tier eligible on AWS's free plan (accounts made after 15 July 2025),
which uses up the sign-up credits. On an older account it is billed by the hour, and every
public IPv4 address is billed by the hour too. Stopping the instance changes its public IP, and
with it the sslip.io address below, unless you attach an Elastic IP.

## 2. Run the setup script

```bash
ssh -i patchproof.pem ubuntu@<public-ip>
git clone https://github.com/ChiragDawra/PatchProof.git
cd PatchProof
bash deploy/setup.sh
```

It takes about 15 to 20 minutes. It installs Docker, Caddy and Node 24.21.0 (checksum
verified), builds the worker image and the dashboard, seeds demo runs from seven fixtures and the Trap Pack
results, then starts the API (systemd unit `patchproof-api`) behind Caddy.

With no argument the address is `<public-ip-with-dashes>.sslip.io`, a free name that points at
your IP, and Caddy gets a Let's Encrypt certificate for it. For your own domain, point an A
record at the VM first, then run `bash deploy/setup.sh demo.yourdomain.com`.

## 3. Check it is live

- `https://<host>` shows Mission Control with the seeded runs.
- `https://<host>/api/v1/ready` returns `"ready":true` and `"canVerify":true`.
- Open the compatibility-repair run: gates, evidence and the verified draft PR body.

The operator token is `OPERATOR_TOKEN` in `~/PatchProof/.env`. Paste it in the dashboard's
sign-in box to start a fixture run live.

## Optional: live repair model

Without a key, repairs use the scripted fixture model, and every screen says so. To use Gemini
(free tier works; Google may use free-tier inputs, which is fine for fixtures):

```bash
nano ~/PatchProof/.env      # set GEMINI_API_KEY=... and MODEL_NAME=gemini-3.5-flash-lite
sudo systemctl restart patchproof-api
```

Runs you start from the dashboard then use the live model.

## Updating

```bash
cd ~/PatchProof && git pull && bash deploy/setup.sh
```

It keeps `.env` and the database, and skips fixtures that already ran.

## Troubleshooting

- No HTTPS: ports 80 and 443 must be open in the security group. `journalctl -u caddy -f`.
- API not ready: `journalctl -u patchproof-api -f`. `canVerify:false` means Docker or the
  worker image is missing: `sg docker -c "docker build -t patchproof-worker:local worker"`.
- Out of memory during install: the script adds 2 GB of swap on small machines; use at least
  2 GB of RAM.
