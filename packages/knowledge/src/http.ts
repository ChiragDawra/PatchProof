import { PatchProofError, throwIfAborted, type ErrorCode } from "@patchproof/contracts";

/** The knowledge service reaches these hosts and no others. */
const ALLOWED_ORIGINS = new Set(["https://api.osv.dev", "https://registry.npmjs.org"]);

export interface FetchOptions {
  signal: AbortSignal;
  fetch: typeof fetch;
  maxBytes: number;
  /** Code reported when the source cannot be reached or answers badly. */
  failureCode: ErrorCode;
  timeoutMs?: number;
  init?: { method?: string; headers?: Record<string, string>; body?: string };
}

export async function fetchBytes(url: string, options: FetchOptions): Promise<Uint8Array> {
  const { signal, failureCode } = options;
  throwIfAborted(signal, "knowledge fetch");
  const target = new URL(url);
  if (!ALLOWED_ORIGINS.has(target.origin) || target.username || target.password) {
    throw new PatchProofError(failureCode, `refused to fetch from ${target.host}`);
  }
  const deadline = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  try {
    const response = await options.fetch(target.href, {
      ...options.init,
      redirect: "error",
      signal: AbortSignal.any([signal, deadline]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new PatchProofError(
        response.status === 404 ? "NOT_FOUND" : failureCode,
        `${target.host} answered ${response.status}`,
      );
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > options.maxBytes)
        throw new PatchProofError(failureCode, `response from ${target.host} is too large`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    if (error instanceof PatchProofError) throw error;
    if (signal.aborted) throw new PatchProofError("CANCELLED", "knowledge fetch cancelled");
    throw new PatchProofError(failureCode, `could not reach ${target.host}`);
  }
}

export async function fetchJson(url: string, options: FetchOptions): Promise<unknown> {
  const bytes = await fetchBytes(url, options);
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
  } catch {
    throw new PatchProofError(options.failureCode, "response was not valid JSON");
  }
}
