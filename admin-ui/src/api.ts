export async function rpc<T = any>(
  token: string,
  method: string,
  params: Record<string, unknown> = {}
): Promise<T> {
  const r = await fetch("/rpc", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ method, params }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = body?.detail?.error || body?.error || r.statusText;
    const code = body?.detail?.code || body?.code || String(r.status);
    throw new Error(`${err} (${code})`);
  }
  if (body.error) throw new Error(body.error);
  return body.result as T;
}

export async function adminGet(token: string, path: string) {
  const r = await fetch(path, { headers: { Authorization: `Bearer ${token}` } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.detail?.error || r.statusText);
  return body;
}

export async function adminPost(token: string, path: string) {
  const r = await fetch(path, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.detail?.error || r.statusText);
  return body;
}

export type NodeStatus = "online" | "offline" | "maintenance" | "degraded" | string;

export type NodeResourceSnapshot = {
  cpu_percent?: number | null;
  memory_used_bytes?: number | null;
  memory_total_bytes?: number | null;
  memory_percent?: number | null;
  disk_used_bytes?: number | null;
  disk_total_bytes?: number | null;
  disk_percent?: number | null;
  active_sessions?: number | null;
  process_count?: number | null;
  collected_at?: string | null;
  [key: string]: unknown;
};

export type ControlPlaneNode = {
  id: string;
  name: string;
  public_url?: string | null;
  status: NodeStatus;
  maintenance?: boolean;
  enabled?: boolean;
  version?: string | null;
  last_heartbeat_at?: string | null;
  users_count?: number;
  resource?: NodeResourceSnapshot | null;
  credential_rotated_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  [key: string]: unknown;
};

export type NodeCredentialResult = {
  node?: ControlPlaneNode;
  node_id?: string;
  credential: string;
  warnings?: string[];
};

export type ControlPlaneOperator = {
  id: string;
  username: string;
  display_name?: string | null;
  active: boolean;
  home_node_id?: string | null;
  home_node_name?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
};

export type OperatorMutationResult = {
  operator?: ControlPlaneOperator;
  password?: string;
  initial_password?: string;
  warnings?: string[];
};

function unwrapNodes(result: { nodes: ControlPlaneNode[] } | ControlPlaneNode[]): ControlPlaneNode[] {
  return Array.isArray(result) ? result : result.nodes || [];
}

export async function listNodes(token: string): Promise<ControlPlaneNode[]> {
  return unwrapNodes(await rpc<{ nodes: ControlPlaneNode[] } | ControlPlaneNode[]>(token, "admin_node_list"));
}

export async function getNode(token: string, nodeId: string): Promise<ControlPlaneNode> {
  const result = await rpc<ControlPlaneNode | { node: ControlPlaneNode }>(token, "admin_node_get", {
    node_id: nodeId,
  });
  const wrapped = (result as { node?: ControlPlaneNode }).node;
  return wrapped || (result as ControlPlaneNode);
}

export function createNode(
  token: string,
  params: { name: string; public_url: string; maintenance: boolean }
) {
  return rpc<NodeCredentialResult>(token, "admin_node_create", params);
}

export function updateNode(token: string, nodeId: string, changes: Record<string, unknown>) {
  return rpc<ControlPlaneNode | { node: ControlPlaneNode }>(token, "admin_node_update", {
    node_id: nodeId,
    ...changes,
  });
}

export function rotateNodeCredential(token: string, nodeId: string) {
  return rpc<NodeCredentialResult>(token, "admin_node_rotate_credential", {
    node_id: nodeId,
  });
}

export async function listOperators(token: string): Promise<ControlPlaneOperator[]> {
  const result = await rpc<{ operators: ControlPlaneOperator[] }>(token, "admin_operator_list");
  return result.operators || [];
}

export async function getOperator(token: string, userId: string): Promise<ControlPlaneOperator> {
  const result = await rpc<ControlPlaneOperator | { operator: ControlPlaneOperator }>(
    token,
    "admin_operator_get",
    { user_id: userId }
  );
  return "operator" in result ? result.operator : result;
}

export function createOperator(
  token: string,
  params: { username: string; password: string; node_id: string }
) {
  return rpc<OperatorMutationResult>(token, "admin_operator_create", params);
}

export function updateOperator(
  token: string,
  userId: string,
  changes: { username?: string; display_name?: string }
) {
  return rpc<OperatorMutationResult>(token, "admin_operator_update", { user_id: userId, ...changes });
}

export function assignOperatorNode(token: string, userId: string, nodeId: string) {
  return rpc<OperatorMutationResult>(token, "admin_operator_assign", {
    user_id: userId,
    node_id: nodeId,
  });
}

export function resetOperatorPassword(token: string, userId: string) {
  return rpc<OperatorMutationResult>(token, "admin_operator_reset_password", { user_id: userId });
}

export function setOperatorActive(token: string, userId: string, active: boolean) {
  return rpc<OperatorMutationResult>(token, "admin_operator_set_active", { user_id: userId, active });
}

export function deleteOperator(token: string, userId: string) {
  return rpc<{ deleted: boolean }>(token, "admin_operator_delete", { user_id: userId });
}
