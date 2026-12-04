import type { V1NetworkPolicy } from "@kubernetes/client-node";
import {
  GATEWAY_APP_LABEL,
  GATEWAY_APP_VALUE,
  GATEWAY_CLIENT_LABEL,
  ROLE_LABEL,
  ROLE_HEALTH_CHECK,
} from "../templates/labels.js";

/**
 * Destinations a Gateway must never reach: private, carrier-grade NAT, link-local (cloud metadata),
 * loopback and the cluster's own pod/service ranges (which fall inside 10.0.0.0/8 on K3s defaults).
 */
export const DENIED_EGRESS_CIDRS = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "169.254.0.0/16",
  "127.0.0.0/8",
] as const;

/** Ports Gateways may use on the public internet (LLM provider APIs over HTTPS). */
export const ALLOWED_EGRESS_PORTS = [443] as const;

type Labelled = (component: string) => Record<string, string>;

const KUBE_DNS = {
  to: [
    {
      namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
      podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
    },
  ],
  ports: [
    { protocol: "UDP", port: 53 },
    { protocol: "TCP", port: 53 },
  ],
};

/** Deny all ingress and egress for every pod in the namespace unless another policy allows it. */
export function defaultDenyPolicy(namespace: string, labels: Labelled): V1NetworkPolicy {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "default-deny", namespace, labels: labels("network-policy") },
    spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"] },
  };
}

/**
 * Gateway pods: ingress on the Gateway port only from namespaces labelled as this instance's
 * gateway clients; egress only to cluster DNS and to public addresses on allowed ports.
 * IPv4 only: the supported K3s configuration is single-stack. Revisit before enabling dual-stack.
 * NetworkPolicy cannot allowlist hostnames; use an egress proxy for provider domain allowlists.
 */
export function gatewayPolicy(namespace: string, port: number, labels: Labelled): V1NetworkPolicy {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "gateway", namespace, labels: labels("network-policy") },
    spec: {
      podSelector: { matchLabels: { [GATEWAY_APP_LABEL]: GATEWAY_APP_VALUE } },
      policyTypes: ["Ingress", "Egress"],
      ingress: [
        {
          _from: [
            { namespaceSelector: { matchLabels: { [GATEWAY_CLIENT_LABEL]: namespace } } },
            // The worker's authenticated health-check Job, in this namespace only.
            { podSelector: { matchLabels: { [ROLE_LABEL]: ROLE_HEALTH_CHECK } } },
          ],
          ports: [{ protocol: "TCP", port }],
        },
      ],
      egress: [
        KUBE_DNS,
        {
          to: [{ ipBlock: { cidr: "0.0.0.0/0", except: [...DENIED_EGRESS_CIDRS] } }],
          ports: ALLOWED_EGRESS_PORTS.map((port) => ({ protocol: "TCP", port })),
        },
      ],
    },
  };
}

/** Health-check pods may only resolve DNS and reach this namespace's Gateway on its port. */
export function healthCheckPolicy(namespace: string, port: number, labels: Labelled): V1NetworkPolicy {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "health-check", namespace, labels: labels("network-policy") },
    spec: {
      podSelector: { matchLabels: { [ROLE_LABEL]: ROLE_HEALTH_CHECK } },
      policyTypes: ["Ingress", "Egress"],
      ingress: [],
      egress: [
        KUBE_DNS,
        {
          to: [{ podSelector: { matchLabels: { [GATEWAY_APP_LABEL]: GATEWAY_APP_VALUE } } }],
          ports: [{ protocol: "TCP", port }],
        },
      ],
    },
  };
}
