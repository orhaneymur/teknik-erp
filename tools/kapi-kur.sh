#!/bin/bash
# Prova kapisini sunucuya kurar. Orhan BIR KEZ calistirir; root sifresi sorar.
#   bash tools/kapi-kur.sh
# Geri almak (sunucuda): sed -i '/claude-prova-kapisi/d' /root/.ssh/authorized_keys
set -euo pipefail
cd "$(dirname "$0")/.."
ANAHTAR="$HOME/.ssh/teknikerp_prova"
[ -f "$ANAHTAR" ] || ssh-keygen -q -t ed25519 -N '' -C claude-prova-kapisi -f "$ANAHTAR"
PUB="$(cut -d' ' -f1,2 "$ANAHTAR.pub")"
tr -d '\r' < tools/prova-kapisi.sh | ssh -p 23422 root@213.238.168.227 "umask 077; mkdir -p /root/.ssh; cat > /usr/local/sbin/prova-kapisi && bash -n /usr/local/sbin/prova-kapisi && chmod 700 /usr/local/sbin/prova-kapisi && touch /root/.ssh/authorized_keys && cp /root/.ssh/authorized_keys /root/.ssh/authorized_keys.yedek && { [ -z \"\$(tail -c1 /root/.ssh/authorized_keys)\" ] || echo >> /root/.ssh/authorized_keys; } && sed -i '/claude-prova-kapisi/d' /root/.ssh/authorized_keys && echo 'restrict,command=\"/usr/local/sbin/prova-kapisi\" $PUB claude-prova-kapisi' >> /root/.ssh/authorized_keys"
echo "Kuruldu. Deneniyor:"
ssh -i "$ANAHTAR" -o IdentitiesOnly=yes -o BatchMode=yes -p 23422 root@213.238.168.227 durum
