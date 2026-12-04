export const MANAGED_BY_LABEL = "app.kubernetes.io/managed-by";
export const MANAGED_BY_VALUE = "entropanel";
export const INSTANCE_ID_LABEL = "entropanel.io/instance-id";
export const COMPONENT_LABEL = "app.kubernetes.io/component";
/** Namespaces carrying this label with an instance namespace as value may reach that Gateway. */
export const GATEWAY_CLIENT_LABEL = "entropanel.io/gateway-client";
export const GATEWAY_APP_LABEL = "app";
export const GATEWAY_APP_VALUE = "openclaw-gateway";
export const FIELD_MANAGER = "entropanel-worker";
/** Marks the worker's short-lived pods by purpose; network policy keys off it. */
export const ROLE_LABEL = "entropanel.io/role";
export const ROLE_HEALTH_CHECK = "health-check";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAMESPACE = /^oc-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** Instance namespaces are generated from the instance UUID only; no user-supplied names. */
export function instanceNamespace(instanceId: string): string {
  if (!UUID.test(instanceId)) throw new Error("Instance ID must be a lowercase UUID.");
  return `oc-${instanceId}`;
}

export function instanceIdFromNamespace(namespace: string): string | undefined {
  return NAMESPACE.exec(namespace)?.[1];
}

export function instanceLabels(instanceId: string): Record<string, string> {
  return { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE, [INSTANCE_ID_LABEL]: instanceId };
}

/** True only for an object EntroPanel created for exactly this instance. */
export function isManagedBy(
  labels: Record<string, string> | undefined,
  instanceId: string,
): boolean {
  return labels?.[MANAGED_BY_LABEL] === MANAGED_BY_VALUE && labels[INSTANCE_ID_LABEL] === instanceId;
}
