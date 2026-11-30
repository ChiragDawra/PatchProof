import { PatchProofError, throwIfAborted } from "@patchproof/contracts";
import { API_ORIGIN, assertAllowed, type DeniedCall } from "./http-allowlist";

export interface CallRecord {
  method: string;
  route: string;
  status: number;
  durationMs: number;
}

export interface GitHubClientOptions {
  allowedRepos: readonly string[];
  fetch?: typeof fetch;
  timeoutMs?: number;
  onCall?: (call: CallRecord) => void;
  onDenied?: (call: DeniedCall) => void;
}

export interface RequestOptions {
  /** Bearer token. Never logged and never included in errors. */
  token: string;
  body?: unknown;
  signal: AbortSignal;
}

export interface GitHubResponse {
  status: number;
  data: unknown;
  /** Path of the next page, if GitHub sent one. */
  next: string | null;
}

const MAX_JSON_BYTES = 20 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;

/** The only code in PatchProof that talks to api.github.com. */
export class GitHubClient {
  private readonly fetch: typeof fetch;
  private readonly allowed: ReadonlySet<string>;

  constructor(private readonly options: GitHubClientOptions) {
    this.fetch = options.fetch ?? fetch;
    this.allowed = new Set(options.allowedRepos.map((r) => r.toLowerCase()));
  }

  isAllowedRepo(owner: string, name: string): boolean {
    return this.allowed.has(`${owner}/${name}`.toLowerCase());
  }

  /** Throws PatchProofError for every non-2xx status except those listed in `accept`. */
  async request(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    options: RequestOptions,
    accept: readonly number[] = [],
  ): Promise<GitHubResponse> {
    const response = await this.send(method, path, options);
    if (!response.ok && !accept.includes(response.status))
      throw await failure(method, path, response);
    const raw = await this.readBody(response, MAX_JSON_BYTES, method, options.signal);
    let data: unknown = null;
    if (raw.byteLength > 0) {
      try {
        data = JSON.parse(Buffer.from(raw).toString("utf8"));
      } catch {
        throw new PatchProofError(uncertain(method), `GitHub returned invalid JSON for ${method}`);
      }
    }
    return { status: response.status, data, next: nextPage(response.headers.get("link")) };
  }

  /** Downloads a repository tarball. The redirect target is followed without credentials. */
  async download(path: string, options: RequestOptions): Promise<Uint8Array> {
    let response = await this.send("GET", path, options);
    if (response.status === 302 || response.status === 301) {
      const location = response.headers.get("location") ?? "";
      if (!location.startsWith("https://codeload.github.com/")) {
        throw new PatchProofError(
          "POLICY_DENIED_GITHUB_CALL",
          "tarball redirect left codeload.github.com",
        );
      }
      response = await this.guard("GET", options.signal, (signal) =>
        this.fetch(location, { method: "GET", redirect: "error", signal }),
      );
    }
    if (!response.ok) throw await failure("GET", path, response);
    return this.readBody(response, MAX_ARCHIVE_BYTES, "GET", options.signal);
  }

  private async send(method: string, path: string, options: RequestOptions): Promise<Response> {
    throwIfAborted(options.signal, "GitHub request");
    assertAllowed(
      { method, path, body: options.body },
      { allowedRepos: this.allowed },
      this.options.onDenied,
    );
    const started = Date.now();
    const response = await this.guard(method, options.signal, (signal) =>
      this.fetch(`${API_ORIGIN}${path}`, {
        method,
        redirect: "manual",
        signal,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${options.token}`,
          "user-agent": "patchproof",
          "x-github-api-version": "2022-11-28",
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      }),
    );
    this.options.onCall?.({
      method,
      route: path.split("?")[0] ?? path,
      status: response.status,
      durationMs: Date.now() - started,
    });
    return response;
  }

  private async guard(
    method: string,
    signal: AbortSignal,
    run: (signal: AbortSignal) => Promise<Response>,
  ): Promise<Response> {
    const deadline = AbortSignal.timeout(this.options.timeoutMs ?? 30_000);
    try {
      return await run(AbortSignal.any([signal, deadline]));
    } catch (error) {
      if (error instanceof PatchProofError) throw error;
      if (signal.aborted) throw new PatchProofError("CANCELLED", "GitHub request cancelled");
      // The request may or may not have reached GitHub.
      throw new PatchProofError(
        deadline.aborted && method === "GET" ? "TIMEOUT" : uncertain(method),
        `GitHub ${method} request failed before a response arrived`,
      );
    }
  }

  private async readBody(
    response: Response,
    limit: number,
    method: string,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > limit)
          throw new PatchProofError("UNSUPPORTED_REPO", "GitHub response exceeds the size limit");
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof PatchProofError) throw error;
      if (signal.aborted) throw new PatchProofError("CANCELLED", "GitHub request cancelled");
      throw new PatchProofError(uncertain(method), "GitHub response was interrupted");
    }
    return Buffer.concat(chunks);
  }
}

/** A failed write has an unknown outcome until reconciled; a failed read does not. */
function uncertain(method: string) {
  return method === "GET" ? ("INTERNAL_ERROR" as const) : ("PUBLICATION_UNKNOWN" as const);
}

async function failure(method: string, path: string, response: Response): Promise<PatchProofError> {
  await response.body?.cancel().catch(() => undefined);
  const route = path.split("?")[0] ?? path;
  const { status } = response;
  const limited =
    status === 429 ||
    (status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" ||
        response.headers.has("retry-after")));
  const code = limited
    ? "RATE_LIMITED"
    : status === 401
      ? "UNAUTHORIZED"
      : status === 403
        ? "FORBIDDEN"
        : status === 404
          ? "NOT_FOUND"
          : status === 409 || status === 422
            ? "CONFLICT"
            : uncertain(method);
  return new PatchProofError(code, `GitHub ${method} ${route} answered ${status}`, { status });
}

function nextPage(link: string | null): string | null {
  const match = link ? /<([^<>]+)>;\s*rel="next"/.exec(link) : null;
  const url = match?.[1];
  return url?.startsWith(`${API_ORIGIN}/`) ? url.slice(API_ORIGIN.length) : null;
}

/**
 * GitHub's pagination links can use /repositories/{id}/... paths, which the allowlist rejects on
 * purpose. Only the cursor parameters are carried over onto the original, already-allowed path.
 */
export function followCursor(basePath: string, next: string): string {
  const base = new URL(basePath, API_ORIGIN);
  const upcoming = new URL(next, API_ORIGIN);
  for (const key of ["page", "after"]) {
    const value = upcoming.searchParams.get(key);
    if (value !== null) base.searchParams.set(key, value);
  }
  return `${base.pathname}${base.search}`;
}
