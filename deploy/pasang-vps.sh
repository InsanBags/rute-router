#!/usr/bin/env bash
# Pasang atau update rute di VPS Ubuntu, sebagai root:
#   bash deploy/pasang-vps.sh <IP publik VPS> [domain]
# Tanpa domain, alamatnya <ip-pakai-strip>.sslip.io. Kalau pakai domain sendiri (misal rute.domainlu.com),
# record A-nya harus udah nunjuk ke IP publik itu, dan jangan di-proxy Cloudflare (DNS only).
# Yang dikerjain:
#   - user sistem "rute", kode di /opt/rute/app, config + log di /var/lib/rute
#   - Node.js resmi (dicek sha256-nya) di /opt/rute/node, khusus buat rute
#   - service systemd "rute" (jalan terus, restart sendiri kalau mati)
#   - Caddy (repo resmi) buat HTTPS otomatis di https://<domain, atau ip-pakai-strip.sslip.io>
# Aman dijalanin ulang buat update kode: config dan key yang udah ada ga disentuh.
set -euo pipefail
IP="${1:?kasih IP publik VPS, misal: bash deploy/pasang-vps.sh 1.2.3.4 [rute.domain.com]}"
HOST="${2:-$(echo "$IP" | tr . -).sslip.io}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
APP=/opt/rute/app
NODE_DIR=/opt/rute/node
DATA=/var/lib/rute
NODE="$NODE_DIR/bin/node"

id rute >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin rute
install -d -o rute -g rute -m 700 "$DATA" "$DATA/data"

if [ ! -x "$NODE" ]; then
  base=https://nodejs.org/dist/latest-v24.x
  tmp="$(mktemp -d)"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  f="$(grep -oE 'node-v[0-9.]+-linux-x64\.tar\.xz' "$tmp/SHASUMS256.txt" | head -1)"
  curl -fsSL "$base/$f" -o "$tmp/$f"
  (cd "$tmp" && grep " $f\$" SHASUMS256.txt | sha256sum -c -)
  install -d "$NODE_DIR"
  tar -xJf "$tmp/$f" -C "$NODE_DIR" --strip-components=1
  rm -rf "$tmp"
fi
echo "node: $("$NODE" -v)"

install -d "$APP"
install -m 644 "$SRC/rute.mjs" "$SRC/dashboard.html" "$APP/"

if [ ! -f "$DATA/rute.config.json" ]; then
  runuser -u rute -- env RUTE_CONFIG="$DATA/rute.config.json" RUTE_DATA="$DATA/data" "$NODE" "$APP/rute.mjs" key >/dev/null
  echo "config baru: $DATA/rute.config.json"
fi
# publicUrl diisi kalau masih kosong. localAdmin selalu false di VPS: di sini "localhost" itu semua
# program di server (agent, web server lain, dll), jadi dashboard wajib pakai admin key walau dari dalam.
runuser -u rute -- "$NODE" -e '
  const fs = require("fs");
  const [p, url] = process.argv.slice(1);
  const j = JSON.parse(fs.readFileSync(p, "utf8"));
  j.server = j.server || {};
  if (!j.server.publicUrl) j.server.publicUrl = url;
  if (j.server.localAdmin === false) process.exit(0);
  j.server.localAdmin = false;
  const tmp = p + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, p);
' "$DATA/rute.config.json" "https://$HOST"

# Caddyfile ditulis duluan, biar waktu paket caddy dipasang dia langsung pakai config ini
# (config bawaan paket dengerin :80 semua alamat, bisa bentrok sama web server lain yang udah ada, misal Apache di 127.0.0.1:80).
if [ ! -f /etc/caddy/Caddyfile ] || grep -q '^# rute' /etc/caddy/Caddyfile; then
  install -d /etc/caddy
  sed "s/__HOST__/$HOST/g; s/__IP__/$IP/g" "$SRC/deploy/Caddyfile" > /etc/caddy/Caddyfile
  # IP publik ga nempel di interface server (cloud pakai NAT): buang blok default_bind,
  # Caddy dengar di semua alamat.
  if ! ip -o -4 addr show | awk '{print $4}' | cut -d/ -f1 | grep -qxF "$IP"; then
    sed -i '/^{$/,/^}$/d' /etc/caddy/Caddyfile
  fi
  chmod 644 /etc/caddy/Caddyfile
  CADDY_OURS=1
else
  echo "/etc/caddy/Caddyfile udah ada isinya dan bukan punya rute, ga gw timpa."
  CADDY_OURS=0
fi
if ! command -v caddy >/dev/null 2>&1; then
  apt-get install -y -q curl gnupg >/dev/null
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt -o /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q -o Dpkg::Options::=--force-confold caddy >/dev/null
fi
if [ "$CADDY_OURS" = 1 ]; then systemctl reload caddy 2>/dev/null || systemctl restart caddy; fi

# rute di-restart paling akhir, setelah Caddy siap nahan request selama rute restart (lb_try_duration).
# Restart-nya nunggu momen ga ada request yang lagi jalan ke platform (maks 120 detik). Request yang
# keburu masuk tetap diselesaiin dulu sama rute sebelum berhenti (maks 60 detik).
install -m 644 "$SRC/deploy/rute.service" /etc/systemd/system/rute.service
systemctl daemon-reload
systemctl enable rute >/dev/null 2>&1
python3 - "$DATA/rute.config.json" <<'PY' || true
import json, sys, time, urllib.request
try:
    key = json.load(open(sys.argv[1]))["server"]["adminKey"]
except Exception:
    sys.exit(0)
t0 = time.time()
while time.time() - t0 < 120:
    try:
        req = urllib.request.Request("http://127.0.0.1:20200/api/stats", headers={"x-rute-admin": key, "user-agent": "rute-installer"})
        d = json.load(urllib.request.urlopen(req, timeout=3))
    except Exception:
        break
    if sum(p.get("inflight", 0) for p in d.get("providers", [])) == 0:
        break
    time.sleep(0.1)
print("restart rute (nunggu idle %.1f detik)" % (time.time() - t0))
PY
systemctl restart rute

sleep 2
systemctl is-active rute caddy
curl -fsS http://127.0.0.1:20200/health && echo
echo "dashboard: https://$HOST/   base URL: https://$HOST/v1"
echo "key: runuser -u rute -- env RUTE_CONFIG=$DATA/rute.config.json $NODE $APP/rute.mjs key"
