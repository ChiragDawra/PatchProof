import { PatchProofError } from "@patchproof/contracts";

/**
 * Guardrail in code (docs/SYSTEM_DESIGN.md section 11): every GitHub request is checked here
 * before it leaves the process. Anything not listed is refused, which includes every merge route,
 * every PUT, PATCH and DELETE, and any ref write outside patchproof/<runId>.
 */
export const API_ORIGIN = "https://api.github.com";

export interface GitHubRequestShape {
  method: string;
  /** Path and query, starting with "/". */
  path: string;
  body?: unknown;
}

export interface DeniedCall {
  method: string;
  route: string;
  reason: string;
}

export interface AllowlistContext {
  /** Lowercase "owner/name" entries (GITHUB_ALLOWED_REPOS). */
  allowedRepos: ReadonlySet<string>;
}

const PATCHPROOF_REF =
  /^refs\/heads\/patchproof\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PATCHPROOF_HEAD = /^patchproof\/[0-9a-f-]{36}$/;
const ALLOWED_LABELS = new Set(["security", "patchproof", "ai-source-edits", "do-not-merge"]);

/** Patterns match the part after /repos/{owner}/{repo}. */
const GET_ROUTES: readonly RegExp[] = [
  /^$/,
  /^\/installation$/,
  /^\/git\/ref\/heads\/[^?#]+$/,
  /^\/git\/commits\/[0-9a-f]{40}$/,
  /^\/git\/trees\/[0-9a-f]{40}$/,
  /^\/tarball\/[0-9a-f]{40}$/,
  /^\/dependabot\/alerts(\/\d+)?$/,
  /^\/pulls(\/\d+)?$/,
  /^\/issues\/\d+\/comments$/,
];

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** Returns null when allowed, otherwise the reason for refusal. */
function refusal(request: GitHubRequestShape, context: AllowlistContext): string | null {
  const { method, path } = request;
  if (!path.startsWith("/") || path.startsWith("//"))
    return "path must be relative to the GitHub API";
  const pathname = path.split("?")[0] ?? "";
  if (/(^|\/)\.{1,2}(\/|$)|%2e|%2f|%5c|\\/i.test(pathname))
    return "path contains traversal or encoded separators";

  if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(pathname)) return null;

  const match = /^\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(\/.*)?$/.exec(pathname);
  if (!match) return "route is not on the allowlist";
  const [, owner = "", name = "", rest = ""] = match;
  if (!context.allowedRepos.has(`${owner}/${name}`.toLowerCase()))
    return "repository is not allowlisted";

  if (method === "GET")
    return GET_ROUTES.some((r) => r.test(rest)) ? null : "route is not on the allowlist";
  if (method !== "POST") return `method ${method} is never allowed`;

  const body = record(request.body);
  if (rest === "/git/blobs" || rest === "/git/trees" || rest === "/git/commits") return null;
  if (rest === "/git/refs") {
    return typeof body.ref === "string" && PATCHPROOF_REF.test(body.ref)
      ? null
      : "only refs/heads/patchproof/<runId> may be created";
  }
  if (rest === "/pulls") {
    if (body.draft !== true) return "only draft pull requests may be created";
    if (typeof body.head !== "string" || !PATCHPROOF_HEAD.test(body.head))
      return "head must be patchproof/<runId>";
    return null;
  }
  if (/^\/issues\/\d+\/comments$/.test(rest)) return null;
  if (/^\/issues\/\d+\/labels$/.test(rest)) {
    const labels = body.labels;
    return Array.isArray(labels) &&
      labels.every((l) => typeof l === "string" && ALLOWED_LABELS.has(l))
      ? null
      : "only PatchProof labels may be added";
  }
  return "route is not on the allowlist";
}

export function assertAllowed(
  request: GitHubRequestShape,
  context: AllowlistContext,
  onDenied?: (call: DeniedCall) => void,
): void {
  const reason = refusal(request, context);
  if (reason === null) return;
  const route = (request.path.split("?")[0] ?? "").slice(0, 300);
  onDenied?.({ method: request.method, route, reason });
  throw new PatchProofError(
    "POLICY_DENIED_GITHUB_CALL",
    `refused ${request.method} ${route}: ${reason}`,
    {
      method: request.method,
      route,
    },
  );
}
