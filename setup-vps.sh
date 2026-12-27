#!/usr/bin/env bash
# =============================================================================
# One-time VPS setup for the P2P engine. Run as root on the DigitalOcean box
# (Ubuntu 24.04). Installs Node 20, MongoDB (localhost-only), pm2, and git.
#
#   ssh root@162.243.223.132
#   bash setup-vps.sh
# =============================================================================
set -euo pipefail

echo "== updating system =="
apt-get update -y && apt-get upgrade -y

echo "== Node.js 20 =="
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt-get install -y nodejs git ufw

echo "== MongoDB 7 =="
curl -fsSL https://pgp.mongodb.com/server-7.0.asc | gpg -o /usr/share/keyrings/mongodb-server-7.0.gpg --dearmor
echo "deb [ signed-by=/usr/share/keyrings/mongodb-server-7.0.gpg ] https://repo.mongodb.org/apt/ubuntu jammy/mongodb-org/7.0 multiverse" \
  > /etc/apt/sources.list.d/mongodb-org-7.0.list
apt-get update -y
apt-get install -y mongodb-org

# MongoDB ships bound to 127.0.0.1 by default on these packages — localhost
# only, never the internet. Confirm it and start it.
grep -q "127.0.0.1" /etc/mongod.conf || echo "WARNING: check bindIp in /etc/mongod.conf is 127.0.0.1"
systemctl enable mongod
systemctl start mongod

echo "== firewall (allow SSH only; Mongo stays internal) =="
ufw allow OpenSSH
ufw --force enable

echo "== pm2 (keeps the engine running + restarts on reboot) =="
npm install -g pm2

echo
echo "== DONE =="
echo "Next:"
echo "  cd /root/p2p-engine        # after the code is here"
echo "  npm install && npm run build"
echo "  cp .env.example .env       # then paste the real values"
echo "  npm run once               # one test tick (watch mode)"
echo "  pm2 start dist/index.js --name p2p-engine && pm2 save && pm2 startup"
