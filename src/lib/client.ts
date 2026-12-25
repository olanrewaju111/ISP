// Client-side API helper
export type ApiResponse<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  const body = (await res.json()) as ApiResponse<T>;
  if (!body.ok) {
    const err = new Error(body.error.message || "Request failed") as Error & { code?: string };
    err.code = body.error.code;
    throw err;
  }
  return body.data;
}

export const post = <T,>(path: string, body: unknown, headers?: HeadersInit) =>
  api<T>(path, { method: "POST", body: JSON.stringify(body), headers });

export const patch = <T,>(path: string, body: unknown) =>
  api<T>(path, { method: "PATCH", body: JSON.stringify(body) });
