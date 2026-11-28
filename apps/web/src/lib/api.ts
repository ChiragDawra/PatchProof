import type { ErrorEnvelope } from "@patchproof/contracts";

export const CSRF_HEADER = "x-patchproof-csrf";

export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; code: string; message: string };

/**
 * State-changing request: same-origin cookie session plus the CSRF header.
 * Callers show success only when ok is true (never optimistically).
 */
export async function postControl<T>(path: string): Promise<ApiResult<T>> {
  try {
    const res = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { [CSRF_HEADER]: "1" },
    });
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
