import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import cookie from "@fastify/cookie";
import { SessionRequestSchema } from "@patchproof/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isLoopbackHost, type AppConfig } from "./config";
import { sendError } from "./http-errors";

export const SESSION_COOKIE = "pp_session";
export const CSRF_HEADER = "x-patchproof-csrf";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** In-memory operator sessions. Restarting the API logs operators out, which is acceptable. */
export class SessionStore {
  private readonly sessions = new Map<string, number>();

  create(now: number = Date.now()): string {
    const id = randomBytes(32).toString("base64url");
    this.sessions.set(id, now + SESSION_TTL_MS);
    return id;
  }

  isValid(id: string | undefined, now: number = Date.now()): boolean {
    if (!id) return false;
    const expiresAt = this.sessions.get(id);
    if (expiresAt === undefined) return false;
    if (expiresAt < now) {
      this.sessions.delete(id);
      return false;
    }
    return true;
  }
}

/** Constant-time comparison over fixed-length digests. An unset token never matches. */
export function tokensMatch(provided: string, expected: string): boolean {
  if (expected.length === 0) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export type AccessLevel = "public" | "read" | "operator";

/**
 * - public: anyone (health, signed webhooks).
 * - read: open only in sandbox mode on a loopback host; otherwise needs a session.
 * - operator: session cookie, plus the CSRF header on every non-GET request.
 */
export function accessGuard(level: AccessLevel, config: AppConfig, sessions: SessionStore) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
    if (level === "public") return undefined;
    if (level === "read" && config.mode === "sandbox" && isLoopbackHost(config.host)) {
      return undefined;
    }
    if (!sessions.isValid(request.cookies[SESSION_COOKIE])) {
      return sendError(request, reply, "UNAUTHORIZED", "operator session required");
    }
    if (request.method !== "GET" && request.headers[CSRF_HEADER] !== "1") {
      return sendError(request, reply, "FORBIDDEN", `missing ${CSRF_HEADER} header`);
    }
    return undefined;
  };
}

export async function registerAuth(
  app: FastifyInstance,
  config: AppConfig,
  sessions: SessionStore,
): Promise<void> {
  await app.register(cookie);

  app.post("/api/v1/auth/session", async (request, reply) => {
    if (!config.operatorToken) {
      return sendError(request, reply, "CONFIG_INVALID", "OPERATOR_TOKEN is not configured", 503);
    }
    const body = SessionRequestSchema.safeParse(request.body);
    if (!body.success) {
      return sendError(request, reply, "INVALID_INPUT", "expected {\"token\": string}");
    }
    if (!tokensMatch(body.data.token, config.operatorToken)) {
      return sendError(request, reply, "UNAUTHORIZED", "invalid operator token");
    }
    reply.setCookie(SESSION_COOKIE, sessions.create(), {
      httpOnly: true,
      sameSite: "strict",
      secure: !isLoopbackHost(config.host),
      path: "/api",
      maxAge: SESSION_TTL_MS / 1000,
    });
    return reply.code(204).send();
  });
}
