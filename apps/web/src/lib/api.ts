import type { ErrorEnvelope } from "@patchproof/contracts";

export const CSRF_HEADER = "x-patchproof-csrf";

export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; code: string; message: string };

async function call<T>(path: string, init: RequestInit): Promise<ApiResult<T>> {
  try {
    const res = await fetch(path, { credentials: "same-origin", ...init });
    const body: unknown = res.status === 204 ? null : await res.json().catch(() => null);
    if (res.ok) return { ok: true, status: res.status, data: body as T };
    const envelope = body as Partial<ErrorEnvelope> | null;
    return {
      ok: false,
      status: res.status,
      code: envelope?.error?.code ?? "HTTP_ERROR",
      message: envelope?.error?.message ?? res.statusText,
    };
  } catch {
    return { ok: false, status: 0, code: "NETWORK", message: "API unreachable" };
  }
}

export const getJson = <T>(path: string, signal?: AbortSignal) =>
  call<T>(path, signal ? { signal } : {});

/**
 * State-changing request: same-origin cookie session plus the CSRF header.
 * Callers show success only when ok is true (never optimistically).
 */
export function postControl<T>(path: string, body?: unknown) {
  return call<T>(path, {
    method: "POST",
    headers: {
      [CSRF_HEADER]: "1",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Exchanges the operator token for an httpOnly cookie. The token is not stored anywhere. */
export const signIn = (token: string) => postControl<null>("/api/v1/auth/session", { token });
