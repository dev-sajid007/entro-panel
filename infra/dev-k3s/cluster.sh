#!/usr/bin/env bash
# Disposable single-node K3s cluster for local M01 testing, run as one Docker container.
# Not a production bootstrap: the node container is privileged and the API binds to loopback only.
#
#   infra/dev-k3s/cluster.sh up       start (or reuse) the cluster and write the kubeconfig
#   infra/dev-k3s/cluster.sh kubectl  run kubectl inside the node, e.g. `cluster.sh kubectl get pods -A`
#   infra/dev-k3s/cluster.sh down     delete the container and all cluster state
set -euo pipefail

K3S_VERSION="v1.37.3+k3s1"
K3S_IMAGE="rancher/k3s:v1.37.3-k3s1@sha256:80bfd663457d6bab8f12c97a6023bd681ceca2a3e9de8279e995665a33a2b956"
NAME="entropanel-k3s"
VOLUME="entropanel-k3s-data"
API_PORT="${ENTRO_K3S_API_PORT:-56443}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KUBECONFIG_OUT="$ROOT/.kube/config"

kc() { docker exec -i "$NAME" kubectl "$@"; }

up() {
  if ! docker container inspect "$NAME" >/dev/null 2>&1; then
    docker run -d --name "$NAME" --hostname "$NAME" --privileged \
      --tmpfs /run --tmpfs /var/run \
      -p "127.0.0.1:${API_PORT}:6443" \
      -v "$VOLUME:/var/lib/rancher/k3s" \
      "$K3S_IMAGE" server \
      --secrets-encryption \
      --disable traefik --disable servicelb --disable metrics-server \
      --tls-san 127.0.0.1 \
      --write-kubeconfig-mode 600 >/dev/null
  elif [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" != "true" ]; then
    docker start "$NAME" >/dev/null
  fi

  echo "Waiting for K3s ${K3S_VERSION} node to be Ready..."
  for _ in $(seq 1 90); do
    if kc get nodes 2>/dev/null | grep -q ' Ready'; then break; fi
    sleep 2
  done
  kc wait --for=condition=Ready node --all --timeout=120s >/dev/null
  configure_local_path

  mkdir -p "$(dirname "$KUBECONFIG_OUT")"
  umask 077
  docker exec "$NAME" cat /etc/rancher/k3s/k3s.yaml \
    | sed "s#https://127.0.0.1:6443#https://127.0.0.1:${API_PORT}#" > "$KUBECONFIG_OUT"
  chmod 600 "$KUBECONFIG_OUT"
  write_panel_kubeconfig
  kc apply -f - < "$ROOT/rbac/worker.yaml" >/dev/null
  # Admission policies take a few seconds to start enforcing; wait until a forbidden request is denied.
  for _ in $(seq 1 30); do
    if kc create namespace entropanel-policy-probe --dry-run=server \
      --as=system:serviceaccount:entropanel-system:entropanel-worker 2>&1 | grep -q ValidatingAdmissionPolicy; then
      break
    fi
    sleep 1
  done
  write_sa_kubeconfig entropanel-worker "$WORKER_KUBECONFIG_OUT"
  echo "Cluster ready."
  echo "  Admin kubeconfig (operator only): $KUBECONFIG_OUT"
  echo "  EntroPanel API kubeconfig (GET /version, plus read-only status and logs in instance namespaces, token valid ${PANEL_TOKEN_TTL}): $PANEL_KUBECONFIG_OUT"
  echo "  EntroPanel worker kubeconfig (instance namespaces only, token valid ${PANEL_TOKEN_TTL}): $WORKER_KUBECONFIG_OUT"
}

# Scoped credential for the EntroPanel API: a ServiceAccount allowed only GET /version cluster-wide,
# with a time-limited token and TLS verification against the cluster CA. Re-run `up` to renew.
# Read access to an instance (pods, logs, events, metrics) comes from a RoleBinding the worker
# creates in that instance's namespace only (rbac/worker.yaml, entropanel-instance-observer).
PANEL_KUBECONFIG_OUT="$ROOT/.kube/entropanel-readonly"
PANEL_TOKEN_TTL="168h"
write_panel_kubeconfig() {
  kc apply -f - >/dev/null <<'EOF'
apiVersion: v1
kind: Namespace
metadata:
  name: entropanel-system
  labels:
    pod-security.kubernetes.io/enforce: restricted
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: entropanel-readonly
  namespace: entropanel-system
automountServiceAccountToken: false
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: entropanel-version-reader
rules:
  - nonResourceURLs: ["/version"]
    verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: entropanel-version-reader
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: entropanel-version-reader
subjects:
  - kind: ServiceAccount
    name: entropanel-readonly
    namespace: entropanel-system
EOF
  write_sa_kubeconfig entropanel-readonly "$PANEL_KUBECONFIG_OUT"
}

# Kubeconfig for a ServiceAccount in entropanel-system: time-limited token, TLS verified against the cluster CA.
WORKER_KUBECONFIG_OUT="$ROOT/.kube/entropanel-worker"
write_sa_kubeconfig() {
  local sa="$1" out="$2" token ca
  token="$(kc -n entropanel-system create token "$sa" --duration "$PANEL_TOKEN_TTL")"
  ca="$(docker exec "$NAME" cat /etc/rancher/k3s/k3s.yaml | sed -n 's/^ *certificate-authority-data: *//p')"
  umask 077
  cat > "$out" <<EOF
apiVersion: v1
kind: Config
clusters:
  - name: entropanel-dev
    cluster:
      server: https://127.0.0.1:${API_PORT}
      certificate-authority-data: ${ca}
users:
  - name: ${sa}
    user:
      token: ${token}
contexts:
  - name: entropanel-dev
    context: {cluster: entropanel-dev, user: ${sa}}
current-context: entropanel-dev
EOF
  chmod 600 "$out"
}

# OpenClaw refuses state/temp roots that are group- or world-writable without the sticky bit,
# and a restricted (non-root, no capabilities) pod cannot chown or chmod its own mount points.
# K3s local-path creates volumes as root:root 0777, and fsGroup makes them group-writable, so
# provision volumes owned by the OpenClaw UID/GID with mode 0700 instead. The .skip marker
# stops K3s from re-applying its bundled local-storage manifest over this change on restart.
OPENCLAW_UID=1000
OPENCLAW_GID=1000
configure_local_path() {
  docker exec "$NAME" touch /var/lib/rancher/k3s/server/manifests/local-storage.yaml.skip
  local setup
  setup=$(printf '#!/bin/sh\nset -eu\nmkdir -m 0700 -p "${VOL_DIR}"\nchown %s:%s "${VOL_DIR}"\nchmod 700 "${VOL_DIR}/.."\n' "$OPENCLAW_UID" "$OPENCLAW_GID")
  kc -n kube-system patch configmap local-path-config --type merge \
    -p "$(python3 -I -c 'import json,sys; print(json.dumps({"data": {"setup": sys.argv[1]}}))' "$setup")" >/dev/null
}

down() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  rm -f "$KUBECONFIG_OUT"
  echo "Cluster removed."
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  kubectl) shift; kc "$@" ;;
  *) echo "usage: $0 up|down|kubectl ..." >&2; exit 2 ;;
esac
