import type { FastifyInstance } from "fastify";
import { accessGuard, type AccessLevel, type SessionStore } from "../auth";
import type { AppConfig } from "../config";
import { sendError } from "../http-errors";

interface StubRoute {
  method: "GET" | "POST";
  url: string;
  access: AccessLevel;
  owner: string;
}

/**
 * Routes from docs/API_CONTRACTS.md section 9 whose work packages have not landed yet.
 * Access control is enforced; the handler answers 501 NOT_IMPLEMENTED.
 */
export const STUB_ROUTES: readonly StubRoute[] = [
  // Signed raw-body intake: Shivraj's webhook verification + normalization (S2), mounted by C6.
  { method: "POST", url: "/api/v1/webhooks/github", access: "public", owner: "S2 + C6" },
  // Trap Pack results: harness work package C8.
  { method: "GET", url: "/api/v1/trap/results", access: "read", owner: "C8" },
];

export function registerStubRoutes(
  app: FastifyInstance,
  deps: { config: AppConfig; sessions: SessionStore },
): void {
  for (const route of STUB_ROUTES) {
    app.route({
      method: route.method,
      url: route.url,
      preHandler: accessGuard(route.access, deps.config, deps.sessions),
      handler: async (request, reply) =>
        sendError(
          request,
          reply,
          "NOT_IMPLEMENTED",
          `${route.method} ${route.url} is not implemented yet (work package ${route.owner})`,
        ),
    });
  }
}
