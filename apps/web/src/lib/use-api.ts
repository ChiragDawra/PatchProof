import { useEffect, useState } from "react";
import { getJson, type ApiResult } from "./api";

/**
 * Polls a GET route. The last good data stays visible while a later request fails, and `error`
 * says so. A change of path or `bump` refetches immediately.
 */
export function useApi<T>(path: string | null, intervalMs = 2000, bump = 0) {
  const [result, setResult] = useState<{
    path: string;
    data: T | null;
    error: Extract<ApiResult<T>, { ok: false }> | null;
  }>();

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const response = await getJson<T>(path, controller.signal);
      if (controller.signal.aborted) return;
      setResult((previous) =>
        response.ok
          ? { path, data: response.data, error: null }
          : { path, data: previous?.path === path ? previous.data : null, error: response },
      );
      timer = setTimeout(() => void load(), intervalMs);
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, intervalMs, bump]);

  const current = result?.path === path ? result : undefined;
  return { data: current?.data ?? null, error: current?.error ?? null };
}
