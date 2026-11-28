import type { ErrorCode, ErrorEnvelope } from "@patchproof/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";

const STATUS: Partial<Record<ErrorCode, number>> = {
  INVALID_INPUT: 400,
  INVALID_ALERT: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  POLICY_DENIED_GITHUB_CALL: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  ILLEGAL_TRANSITION: 409,
  RATE_LIMITED: 429,
  NOT_IMPLEMENTED: 501,
  STOP_ACTIVE: 503,
};

export function httpStatusFor(code: ErrorCode): number {
  return STATUS[code] ?? 500;
}

/** Shared error envelope (docs/API_CONTRACTS.md section 9). */
export function sendError(
  request: FastifyRequest,
  reply: FastifyReply,
  code: ErrorCode,
  message: string,
  status: number = httpStatusFor(code),
): FastifyReply {
  const body: ErrorEnvelope = { error: { code, message, requestId: request.id } };
  return reply.code(status).send(body);
}
