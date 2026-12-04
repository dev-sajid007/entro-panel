#!/usr/bin/env bash
# M01 smoke test for two OpenClaw Gateway instances on the dev K3s cluster.
#
#   infra/dev-k3s/openclaw/smoke-test.sh <instance-a-namespace> <instance-b-namespace>
#
# Checks: restricted runtime, health endpoints, token auth (valid / wrong / missing), private access
# (ClusterIP only, NetworkPolicy allow + deny, cross-instance deny) and state persistence across a
# Gateway pod replacement. Gateway tokens are piped from the Secret over stdin and never printed.
set -uo pipefail

A="${1:?instance A namespace required}"
B="${2:?instance B namespace required}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
kc() { "$DIR/../cluster.sh" kubectl "$@"; }
IMAGE="$(kc -n "$A" get deploy gateway -o jsonpath='{.spec.template.spec.containers[0].image}')"
CLIENT_NS="m01-client"
OUTSIDER_NS="m01-outsider"
PASS=0
FAIL=0

ok() { echo "PASS  $*"; PASS=$((PASS + 1)); }
bad() { echo "FAIL  $*"; FAIL=$((FAIL + 1)); }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }
check_not() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$name"; else ok "$name"; fi; }
token() { kc -n "$1" get secret gateway-credentials -o jsonpath='{.data.OPENCLAW_GATEWAY_TOKEN}' | base64 -d; }
url() { echo "ws://gateway.$1.svc.cluster.local:18789"; }

# HTTP GET from inside a pod: exits 0 only on a 2xx response within 5 seconds.
FETCH='const [u]=process.argv.slice(1);fetch(u,{signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(2))'
fetch_from() { local ns="$1" target="$2"; kc -n "$ns" exec client -- node -e "$FETCH" "$target"; }
fetch_from_gateway() { local ns="$1" target="$2"; kc -n "$ns" exec deploy/gateway -- node -e "$FETCH" "$target"; }

# Authenticated Gateway RPC from the client pod.
# $1 = target namespace, $2 = token mode, $3 = namespace whose token to send (default: $1).
gateway_health() {
  local ns="$1" mode="$2" from="${3:-$1}"
  case "$mode" in
    valid) token "$from" | kc -n "$CLIENT_NS" exec -i client -- sh -c 'read -r T; exec node /app/openclaw.mjs gateway health --json --timeout 15000 --url "$0" --token "$T"' "$(url "$ns")" ;;
    wrong) kc -n "$CLIENT_NS" exec client -- sh -c 'exec node /app/openclaw.mjs gateway health --json --timeout 15000 --url "$0" --token "$(od -An -tx1 -N32 /dev/urandom | tr -d " \n")"' "$(url "$ns")" ;;
  esac
}

# Raw WebSocket connect with no credentials, bypassing the CLI's own client-side guard.
# Exits 0 only if the Gateway accepts the connect request; the server should refuse it.
RAW_CONNECT='const ws=new WebSocket(process.argv[1]);const t=setTimeout(()=>process.exit(3),10000);
ws.onmessage=(m)=>{const d=JSON.parse(String(m.data));
 if(d.event==="connect.challenge")ws.send(JSON.stringify({type:"req",id:"1",method:"connect",params:{minProtocol:1,maxProtocol:99,client:{id:"cli",version:"0",platform:"linux",mode:"cli"},role:"operator",scopes:["operator.read"]}}));
 else if(d.type==="res"){clearTimeout(t);process.exit(d.ok?0:1)}};
ws.onclose=()=>process.exit(1);ws.onerror=()=>process.exit(2)'
unauthenticated_connect() { kc -n "$CLIENT_NS" exec client -- node -e "$RAW_CONNECT" "$(url "$1")"; }

client_pod() {
  local ns="$1" label="$2"
  kc create namespace "$ns" --dry-run=client -o yaml | kc apply -f - >/dev/null
  kc label namespace "$ns" --overwrite pod-security.kubernetes.io/enforce=restricted ${label:+entropanel.io/gateway-client=$label} >/dev/null
  kc -n "$ns" apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Pod
metadata: {name: client}
spec:
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: client
      image: $IMAGE
      imagePullPolicy: IfNotPresent
      command: [sleep, infinity]
      env: [{name: OPENCLAW_DISABLE_BONJOUR, value: "1"}]
      securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
      resources: {requests: {cpu: 100m, memory: 256Mi}, limits: {cpu: "1", memory: 1Gi}}
EOF
  kc -n "$ns" wait --for=condition=Ready pod/client --timeout=120s >/dev/null
}

echo "== Setup"
client_pod "$CLIENT_NS" "$A"
client_pod "$OUTSIDER_NS" ""
echo "client namespace $CLIENT_NS may reach $A; $OUTSIDER_NS may reach nothing"

echo "== Restricted runtime ($A)"
check "Gateway runs as uid/gid 1000" sh -c "[ \"\$('$DIR/../cluster.sh' kubectl -n '$A' exec deploy/gateway -- id -u):\$('$DIR/../cluster.sh' kubectl -n '$A' exec deploy/gateway -- id -g)\" = 1000:1000 ]"
check_not "root filesystem is read-only" kc -n "$A" exec deploy/gateway -- touch /app/m01-write-test
check "no Linux capabilities in effect" sh -c "'$DIR/../cluster.sh' kubectl -n '$A' exec deploy/gateway -- grep -q '^CapEff:[[:space:]]*0000000000000000' /proc/self/status"
check "service account token not mounted" sh -c "! '$DIR/../cluster.sh' kubectl -n '$A' exec deploy/gateway -- test -e /var/run/secrets/kubernetes.io/serviceaccount/token"
check "namespace enforces restricted Pod Security" sh -c "[ \"\$('$DIR/../cluster.sh' kubectl get ns '$A' -o jsonpath='{.metadata.labels.pod-security\\.kubernetes\\.io/enforce}')\" = restricted ]"

echo "== Health endpoints ($A, from allowed client)"
for path in healthz startupz readyz; do
  check "GET /$path returns 2xx" fetch_from "$CLIENT_NS" "http://gateway.$A.svc.cluster.local:18789/$path"
done

echo "== Gateway authentication ($A)"
check "health RPC succeeds with the instance token" gateway_health "$A" valid
check_not "health RPC rejected with a wrong token" gateway_health "$A" wrong
check_not "unauthenticated WebSocket connect is refused" unauthenticated_connect "$A"
check_not "instance B token is rejected by instance A" gateway_health "$A" valid "$B"

echo "== Private access"
check "Service is ClusterIP with no NodePort" sh -c "[ \"\$('$DIR/../cluster.sh' kubectl -n '$A' get svc gateway -o jsonpath='{.spec.type}{.spec.ports[0].nodePort}')\" = ClusterIP ]"
check_not "unlabelled namespace cannot reach the Gateway" fetch_from "$OUTSIDER_NS" "http://gateway.$A.svc.cluster.local:18789/healthz"
check_not "instance B Gateway cannot reach instance A" fetch_from_gateway "$B" "http://gateway.$A.svc.cluster.local:18789/healthz"
check_not "instance A Gateway cannot reach instance B" fetch_from_gateway "$A" "http://gateway.$B.svc.cluster.local:18789/healthz"
check_not "Gateway cannot reach the Kubernetes API" fetch_from_gateway "$A" "https://kubernetes.default.svc.cluster.local/version"
check_not "client allowed for A cannot reach B" fetch_from "$CLIENT_NS" "http://gateway.$B.svc.cluster.local:18789/healthz"

echo "== State persistence across pod replacement ($A)"
MARK="m01-$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"
kc -n "$A" exec deploy/gateway -- sh -c "echo $MARK > /home/node/.openclaw/m01-marker && echo $MARK > /home/node/.config/openclaw/m01-marker"
BEFORE_CFG="$(kc -n "$A" exec deploy/gateway -- sha256sum /home/node/.openclaw/openclaw.json | cut -d' ' -f1)"
OLD_POD="$(kc -n "$A" get pod -l app=openclaw-gateway -o jsonpath='{.items[0].metadata.name}')"
kc -n "$A" delete pod "$OLD_POD" --wait=true >/dev/null
kc -n "$A" rollout status deploy/gateway --timeout=300s >/dev/null
NEW_POD="$(kc -n "$A" get pod -l app=openclaw-gateway -o jsonpath='{.items[0].metadata.name}')"
check "Gateway pod was replaced and is Ready" sh -c "[ '$OLD_POD' != '$NEW_POD' ]"
check "state volume kept its data" sh -c "[ \"\$('$DIR/../cluster.sh' kubectl -n '$A' exec deploy/gateway -- cat /home/node/.openclaw/m01-marker)\" = '$MARK' ]"
check "auth-state volume kept its data" sh -c "[ \"\$('$DIR/../cluster.sh' kubectl -n '$A' exec deploy/gateway -- cat /home/node/.config/openclaw/m01-marker)\" = '$MARK' ]"
check "Gateway config unchanged by restart" sh -c "[ \"\$('$DIR/../cluster.sh' kubectl -n '$A' exec deploy/gateway -- sha256sum /home/node/.openclaw/openclaw.json | cut -d' ' -f1)\" = '$BEFORE_CFG' ]"
check "shared state database present" kc -n "$A" exec deploy/gateway -- test -s /home/node/.openclaw/state/openclaw.sqlite
check "health RPC succeeds with the same token after restart" gateway_health "$A" valid
check_not "wrong token still rejected after restart" gateway_health "$A" wrong
kc -n "$A" exec deploy/gateway -- rm -f /home/node/.openclaw/m01-marker /home/node/.config/openclaw/m01-marker

echo "== Cleanup"
kc delete namespace "$CLIENT_NS" "$OUTSIDER_NS" --wait=false >/dev/null
echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
