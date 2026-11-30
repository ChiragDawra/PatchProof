import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { PatchProofError, type RepoRef } from "@patchproof/contracts";
import type { GitHubClient } from "./client";

const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface AppCredentials {
  appId: string;
  /** PEM text. Read from GITHUB_PRIVATE_KEY_PATH by the caller; never logged. */
  privateKey: string;
}

export function createAppJwt(appId: string, key: KeyObject, nowMs: number = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: appId })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key).toString("base64url")}`;
}

/** GitHub App installation tokens, narrowed to one repository, cached in memory only. */
export class AppAuth {
  private readonly key: KeyObject;
  private readonly cache = new Map<string, { token: string; expiresAt: number }>();

  constructor(
    private readonly credentials: AppCredentials,
    private readonly client: GitHubClient,
    private readonly now: () => number = Date.now,
  ) {
    try {
      this.key = createPrivateKey(credentials.privateKey);
    } catch {
      // The parser error can echo key material, so it is deliberately dropped.
      throw new PatchProofError("CONFIG_INVALID", "GitHub App private key could not be parsed");
    }
  }

  async token(
    repo: Pick<RepoRef, "owner" | "name" | "installationId">,
    signal: AbortSignal,
  ): Promise<string> {
    const cacheKey = `${repo.owner}/${repo.name}`.toLowerCase();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt - REFRESH_MARGIN_MS > this.now()) return cached.token;

    const installationId =
      repo.installationId ?? (await this.installationId(repo.owner, repo.name, signal));
    const { data } = await this.client.request(
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      {
        token: createAppJwt(this.credentials.appId, this.key, this.now()),
        body: { repositories: [repo.name] },
        signal,
      },
    );
    const { token, expires_at: expires } = (data ?? {}) as {
      token?: unknown;
      expires_at?: unknown;
    };
    if (typeof token !== "string" || typeof expires !== "string") {
      throw new PatchProofError("UNAUTHORIZED", "GitHub did not return an installation token");
    }
    this.cache.set(cacheKey, { token, expiresAt: Date.parse(expires) });
    return token;
  }

  async installationId(owner: string, name: string, signal: AbortSignal): Promise<string> {
    const { data } = await this.client.request("GET", `/repos/${owner}/${name}/installation`, {
      token: createAppJwt(this.credentials.appId, this.key, this.now()),
      signal,
    });
    const id = (data as { id?: unknown } | null)?.id;
    if (typeof id !== "number")
      throw new PatchProofError("NOT_FOUND", `the GitHub App is not installed on ${owner}/${name}`);
    return String(id);
  }
}
