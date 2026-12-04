# M01 OpenClaw compatibility record

Recorded 2026-12-04 on the disposable local K3s cluster in [`infra/dev-k3s`](../infra/dev-k3s). This records one manual smoke test. It is not a production qualification.

## Pinned versions

| Component | Version | Pin |
|---|---|---|
| K3s | `v1.37.3+k3s1` (latest stable on 2026-12-03) | `rancher/k3s:v1.37.3-k3s1@sha256:80bfd663457d6bab8f12c97a6023bd681ceca2a3e9de8279e995665a33a2b956` |
| OpenClaw | `2026.10.34`, revision `c50d7cc`, built 2026-11-25. This is the `extended-stable` channel on 2026-12-03; `latest` was `2026.12.1`. | `ghcr.io/openclaw/openclaw:2026.10.34@sha256:6217432664538c5abf22144681659b5e328d5bdc2749814bc6767701304a8ecc` (multi-arch index) |

The OpenClaw image is based on `node:24.22.1-bookworm-slim`. It is about 700 MB unpacked on amd64.

## Startup contract observed in 2026.10.34

| Item | Observed value |
|---|---|
| User | `node`, UID 1000, GID 1000. The image declares a *named* user, so Kubernetes needs an explicit `runAsUser: 1000` before `runAsNonRoot` can be enforced. |
| Entrypoint | `tini -s -- node /app/docker-entrypoint.mjs` |
| Default command | `node openclaw.mjs gateway` |
| Image activation | For a foreground `gateway` command, the entrypoint first runs `openclaw doctor --fix --non-interactive` against the state, then starts the Gateway. A failing Doctor run stops startup. |
| Port | 18789 (`gateway.port`) |
| Health endpoints | `GET /healthz` (liveness), `GET /startupz` (startup), `GET /readyz` (readiness). None require auth, and all three returned 200. |
| Cold start | About 18 s from container start until the listener and sidecars are up, on a 16-core dev machine. |
| Config | `/home/node/.openclaw/openclaw.json`. The Gateway rewrites it at runtime and keeps `.bak`, `.bak.1` and `.last-good` copies. |
| Required persistent paths | `/home/node/.openclaw` (config, `state/openclaw.sqlite`, agents, logs, media, private temp), `/home/node/.config/openclaw` (auth-profile secret; empty with token auth and no providers), `/home/node/.openclaw.update-captures` (Doctor's pre-repair captures, which can contain credentials). |
| Init without an LLM provider | Works. A non-interactive `openclaw config set --batch-json` of `gateway.mode=local`, `gateway.bind=lan`, `gateway.port=18789` and `gateway.auth.mode=token` is enough to start. No provider key is needed to start or to pass the health checks. |
| Auth | Token mode, with the token in `OPENCLAW_GATEWAY_TOKEN` from a Secret. The token is never written to config. A wrong token is rejected with `unauthorized: gateway token mismatch`. A WebSocket `connect` without credentials is closed with code 1008, `device identity required`. |

## Findings that change the spec or later milestones

1. **Memory: the planned Small profile is too small.** With the spec's Small limits (512Mi request, 1Gi limit), the Gateway was OOMKilled during startup, about 18 s in, while starting its sidecars. With no agents, channels or providers, measured usage was about 1.4–1.6 GiB of anonymous memory at idle, with a peak of 1.86 GiB. The smoke test used a 1536Mi request and a 3Gi limit. Section 4.2 needs re-baselining: Small must be at least about 1.5Gi request and 2.5–3Gi limit, before any agent workload. This also roughly halves the planned per-VPS instance count. Load tests in M07 should measure real agent workloads.
2. **Do not use `fsGroup`.** The kubelet makes volumes, and files inside them, group-writable (setgid 2770/2777). OpenClaw refuses temp and state roots that are group- or world-writable without the sticky bit, so Doctor fails and the Gateway never starts. The pod therefore sets `runAsUser`/`runAsGroup` only.
3. **Volumes must be created as `1000:1000`, mode 0700.** The K3s `local-path` provisioner creates volumes as `root:root 0777`. A restricted pod with no capabilities cannot chown or chmod its own mount points. The dev cluster therefore replaces the provisioner's setup script so it creates volume directories as `1000:1000 0700`. It also writes `local-storage.yaml.skip` so K3s doesn't revert that on restart. For production, M02 must choose one of these: a storage class configured the same way, a provisioner that creates volumes owned by the pod UID without group write, or a per-volume preparation step outside the restricted namespace. The Gateway must not be given root or `CAP_CHOWN`.
4. **No emptyDir at `/tmp`.** OpenClaw always tries `/tmp/openclaw` first and checks every parent directory up to `/`. An emptyDir is 0777 without the sticky bit, so every temp-dir lookup logged an error and fell back. That produced about 2,900 log lines in a few minutes. With no `/tmp` mount and a read-only root filesystem, OpenClaw can't create `/tmp/openclaw`, so it uses `TMPDIR=/home/node/.openclaw/tmp` on the state volume with no warnings. As a result, temporary files count against the state volume, which `local-path` does not size-limit.
5. **Read-only root filesystem works**, given the persistent paths above and `XDG_CACHE_HOME` / `NODE_COMPILE_CACHE` under the state volume.
6. **`gateway.bind=lan` is required in a pod**, and Doctor warns about it on every start. Network policy is what keeps it private: ingress is allowed only from a namespace labelled `entropanel.io/gateway-client=<instance namespace>`.
7. The image emits Plugin SDK deprecation warnings on every start. These come from upstream and need no action.

## Smoke test result

`infra/dev-k3s/openclaw/smoke-test.sh` ran against two instances, each created from scratch by `instance.sh`. Result: 25 passed, 0 failed.

- **Restricted runtime:** UID/GID 1000, read-only root, zero effective capabilities, no service account token, namespace enforces the `restricted` Pod Security level.
- **Health:** `/healthz`, `/startupz` and `/readyz` return 2xx from an allowed client.
- **Auth:**
  - The instance token is accepted by the health RPC.
  - A wrong token is rejected.
  - Instance B's token is rejected by instance A.
  - A raw WebSocket `connect` with no credentials is refused.
- **Private access:**
  - The Service is ClusterIP only, with no NodePort.
  - An unlabelled namespace can't reach the Gateway.
  - Instances A and B can't reach each other in either direction.
  - The Gateway can't reach the Kubernetes API.
  - The client allowed for A can't reach B.
- **Persistence:** marker files on the state and auth-state volumes, the config file hash, the state database, and token auth (valid and wrong) all survive deleting and replacing the Gateway pod.

Each negative check was confirmed against a positive control. A wrong token gets the server's `token mismatch` error. Blocked traffic is refused by the network policy, while the same Gateway answers its own loopback and the allowed client.

## Not covered by M01

- A connection to a real LLM provider, and any agent, channel, skill or browser workload. Memory under real load is unknown.
- The Control UI in a browser, and checks of `Origin` handling or a trusted proxy (AC-15). These belong to M06.
- Instance metadata endpoint blocking (169.254.0.0/16 is excluded in policy, but there is no metadata service in this environment), disk quotas, and backups.
- A VPS installation with host firewall and SSH hardening. This cluster runs on loopback in Docker on a developer machine, and its node container is privileged.
- Upgrade and Doctor-repair behaviour across OpenClaw versions.
