#!/usr/bin/env bash
# Create or delete one M01 smoke-test OpenClaw Gateway instance on the dev K3s cluster.
#
#   infra/dev-k3s/openclaw/instance.sh create [namespace]   default namespace: oc-<random uuid>
#   infra/dev-k3s/openclaw/instance.sh delete <namespace>
#
# The Gateway token is generated here and stored only in the instance Secret; it is never printed.
set -euo pipefail

# OpenClaw 2026.10.34 (extended-stable channel on 2026-12-03), multi-arch index digest.
IMAGE="ghcr.io/openclaw/openclaw:2026.10.34@sha256:6217432664538c5abf22144681659b5e328d5bdc2749814bc6767701304a8ecc"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLUSTER="$DIR/../cluster.sh"
kc() { "$CLUSTER" kubectl "$@"; }

create() {
  local ns="${1:-oc-$(cat /proc/sys/kernel/random/uuid)}"
  if kc get namespace "$ns" >/dev/null 2>&1; then
    echo "Namespace $ns already exists; refusing to adopt it." >&2
    exit 1
  fi
  sed -e "s#__NAMESPACE__#$ns#g" -e "s#__IMAGE__#$IMAGE#g" "$DIR/gateway.yaml" > "$DIR/.rendered.yaml"

  # Namespace first, then the credential, then everything else.
  kc apply -f - <<<"$(awk 'NR==1,/^---$/' "$DIR/.rendered.yaml")" >/dev/null
  openssl rand -hex 32 | tr -d '\n' \
    | kc -n "$ns" create secret generic gateway-credentials --from-file=OPENCLAW_GATEWAY_TOKEN=/dev/stdin >/dev/null

  # Run the init Job to completion before the Gateway takes the volumes.
  python3 -I - "$DIR/.rendered.yaml" > "$DIR/.pre.yaml" <<'PY'
import sys
docs = open(sys.argv[1]).read().split("\n---\n")
print("\n---\n".join(d for d in docs if "kind: Deployment" not in d and "kind: Service\n" not in d))
PY
  kc apply -f - < "$DIR/.pre.yaml" >/dev/null
  kc -n "$ns" wait --for=condition=complete job/init-config --timeout=300s >/dev/null
  kc apply -f - < "$DIR/.rendered.yaml" >/dev/null
  rm -f "$DIR/.pre.yaml" "$DIR/.rendered.yaml"
  kc -n "$ns" rollout status deployment/gateway --timeout=180s >/dev/null
  echo "$ns"
}

delete() {
  local ns="${1:?namespace required}"
  kc delete namespace "$ns" --wait=true
}

case "${1:-}" in
  create) shift; create "$@" ;;
  delete) shift; delete "$@" ;;
  *) echo "usage: $0 create [namespace] | delete <namespace>" >&2; exit 2 ;;
esac
