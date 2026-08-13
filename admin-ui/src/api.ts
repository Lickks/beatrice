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
