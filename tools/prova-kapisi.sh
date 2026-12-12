#!/bin/bash
# PROVA KAPISI — Claude'un sunucudaki tek giris noktasi.
#
# authorized_keys'te bu betige KILITLI bir anahtarla cagrilir; istemci ne
# yazarsa yazsin yalnizca asagidaki komutlar calisir. Serbest kabuk yoktur.
#
# YAZMA yalnizca tenant-shenzhen-test'e yapilir. Ad alani sabittir,
# parametre olarak VERILEMEZ. Canliya surum kurma / SQL komutu bilerek YOK;
# canliya gecis elle yapilir (karar: 11 Aralik 2026). Canlidan yalnizca
# surum, durum ve gunluk okunur; "tazele" canliyi dokum alarak okur.
#
# "git pull" de bilerek yok: depodaki betik ve chart degisiklikleri
# sunucuya elle alinir, yoksa depoya yazan root olarak kod calistirabilirdi.
set -uo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
readonly PROVA=tenant-shenzhen-test
readonly CANLI=tenant-shenzhen
readonly KOK=/root/teknikerp

set -f
read -r -a IST <<< "${SSH_ORIGINAL_COMMAND:-}"
KOMUT="${IST[0]:-}"; ARG="${IST[1]:-}"
logger -t prova-kapisi -- "${KOMUT} ${ARG}" 2>/dev/null || true

satir() { [[ "$ARG" =~ ^[0-9]{1,4}$ ]] && echo "$ARG" || echo 100; }

case "$KOMUT" in
  durum)
    helm list -A -f '^teknikerp$'
    kubectl get pods -n "$PROVA"; kubectl get pods -n "$CANLI"
    free -m; df -h / ;;
  log)       kubectl logs -n "$PROVA" deploy/teknikerp-backend --tail="$(satir)" ;;
  canli-log) kubectl logs -n "$CANLI" deploy/teknikerp-backend --tail="$(satir)" ;;
  surum)
    [[ "$ARG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Surum bicimi: v1.23.0" >&2; exit 1; }
    helm upgrade teknikerp "$KOK/charts/teknikerp" -n "$PROVA" --reuse-values --set "image.tag=$ARG" --timeout 10m \
      && kubectl rollout status deploy/teknikerp-backend -n "$PROVA" --timeout=600s \
      && kubectl rollout status deploy/teknikerp-frontend -n "$PROVA" --timeout=300s ;;
  tazele)    bash "$KOK/k8s/prova-tazele.sh" shenzhen </dev/null ;;
  sql)       kubectl exec -i -n "$PROVA" deploy/teknikerp-mysql -- sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot teknikerp -t' ;;
  *) echo "Komutlar: durum | log [n] | canli-log [n] | surum vX.Y.Z | tazele | sql (<stdin)" >&2; exit 1 ;;
esac
